'use strict';
const { serviceAuth } = require('openvibe-contracts');
const { isUserSubject } = require('./util');
const { isHandle } = require('./creator-links');

const REFUSED = { status: 'refused' };
const UNAVAILABLE = { status: 'unavailable' };
const temporary = status => status === 429 || (status >= 500 && status <= 599);
const transportCodes = new Set([
    'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT',
    'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);
function explicitDenial(body) {
    const status = body?.status;
    return body?.legacy_link === false || body?.denied === true || body?.unsafe === true ||
        body?.code === 'identity.subject_not_found' ||
        (Number.isInteger(status) && status >= 400 && status < 500 && status !== 429);
}

async function rejectedResponse(res) {
    if (!temporary(res.status)) return REFUSED;
    // Gateways may return HTML or no body. Neither changes the temporary HTTP signal.
    return explicitDenial(await res.json().catch(() => null)) ? REFUSED : UNAVAILABLE;
}

function requestError(err) {
    return temporary(err?.status) || ['TimeoutError', 'AbortError'].includes(err?.name) ||
        transportCodes.has(err?.cause?.code || err?.code) ? UNAVAILABLE : REFUSED;
}

// No identity cache. A saved handle is not current-name discovery. Keep an actual denial,
// malformed answer or disagreement distinct from a temporary transport failure.
function createDirectoryIdentity(config, { fetchImpl = globalThis.fetch } = {}) {
    const base = config.network.internalUrl;
    const auth = serviceAuth.createTokenClient({
        tokenUrl: `${base}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network', scope: 'identity.subject.resolve',
        fetchImpl: async (url, opts) => {
            const r = await fetchImpl(url, { ...opts, redirect: 'manual' });
            if (temporary(r.status)) {
                const failure = await rejectedResponse(r);
                throw Object.assign(new Error('Network token unavailable'), { status: failure === REFUSED ? 403 : r.status });
            }
            if (r.status !== 200) return r;
            // Keep transport errors while reading a 200 token body distinct from invalid JSON;
            // the token client interprets malformed credentials as refusal, not an outage.
            const raw = await r.text();
            return { ok: true, status: r.status, json: async () => JSON.parse(raw) };
        },
    });
    async function json(path, subjects) {
        try {
            const headers = await auth.authHeaders();
            const r = await fetchImpl(base + path, {
                method: subjects ? 'POST' : 'GET', redirect: 'manual', cache: 'no-store',
                headers: subjects ? { ...headers, 'Content-Type': 'application/json' } : headers,
                body: subjects ? JSON.stringify({ subject_ids: subjects }) : undefined, signal: AbortSignal.timeout(3000),
            });
            if (r.status === 200) return { status: 'ok', body: await r.json() };
            return await rejectedResponse(r);
        } catch (err) {
            return requestError(err);
        }
    }

    function person(body, subject) {
        const p = body?.results?.[subject];
        if (p?.subject?.type !== 'user' || p.subject.id !== subject || p.deleted || p.banned || !isHandle(p.username)) return null;
        const username = p.username.toLowerCase();
        const display = isHandle(p.display_name) && p.display_name.toLowerCase() === username ? p.display_name : p.username;
        return { subject, username, display_name: display, networkId: p.network_user_id };
    }

    /**
     * The current names of these subjects. A batch that did not come back 'ok' leaves its names out and
     * sets `unavailable` on the result, so a caller can tell "no names" from "names not known now".
     */
    async function names(references) {
        const subjects = [...new Set(references.filter(isUserSubject))];
        const out = new Map();
        for (let i = 0; i < subjects.length; i += 500) {
            const batch = subjects.slice(i, i + 500);
            const result = await json('/internal/identity/resolve-batch', batch);
            if (result.status !== 'ok' || !result.body?.results) {
                out.unavailable = true;
                break;
            }
            for (const subject of batch) {
                const p = person(result.body, subject);
                if (p) out.set(subject, p);
            }
        }
        return out;
    }

    async function legacyName(name, { aliases = true } = {}) {
        if (!isHandle(name)) return REFUSED;
        const lookup = await json(`/internal/identity/resolve?legacy_username=${encodeURIComponent(name)}`);
        if (lookup.status !== 'ok') return lookup;
        const r = lookup.body;
        if (r?.legacy_link !== true || !isUserSubject(r.subject_id) || !isHandle(r.current) ||
            !Number.isSafeInteger(r.network_id) || r.network_id <= 0 || r.current !== r.current.toLowerCase() ||
            r.renamed !== (r.current !== name.toLowerCase()) || (!aliases && r.renamed)) return REFUSED;
        // With a positive read followed by an outage, even a read-only display must not ignore
        // a known rename or attribute the page to a different local subject.
        const projection = await json('/internal/identity/resolve-batch', [r.subject_id]);
        if (projection.status === 'unavailable' && !r.renamed) return { ...UNAVAILABLE, subject: r.subject_id };
        if (projection.status !== 'ok') return REFUSED;
        const p = person(projection.body, r.subject_id);
        return p && p.username === r.current && p.networkId === r.network_id ? { status: 'ok', person: p } : REFUSED;
    }

    async function byName(name, options) {
        const result = await legacyName(name, options);
        return result.status === 'ok' ? result.person : null;
    }

    return { byName, legacyName, names };
}

module.exports = { createDirectoryIdentity };
