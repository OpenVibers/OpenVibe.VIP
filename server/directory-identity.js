'use strict';
const { serviceAuth } = require('openvibe-contracts');
const { isUserSubject } = require('./util');
const { isHandle } = require('./creator-links');

// No identity cache. A saved handle is *not* current-name discovery; Network alone can say
// whether it ever belonged to another subject. Older Network versions must fail closed.
function createDirectoryIdentity(config, { fetchImpl = globalThis.fetch } = {}) {
    const base = config.network.internalUrl;
    const auth = serviceAuth.createTokenClient({
        tokenUrl: `${base}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network', scope: 'identity.subject.resolve', fetchImpl,
    });
    async function json(path, subjects) {
        try {
            const headers = await auth.authHeaders();
            const r = await fetchImpl(base + path, {
                method: subjects ? 'POST' : 'GET', redirect: 'error', cache: 'no-store',
                headers: subjects ? { ...headers, 'Content-Type': 'application/json' } : headers,
                body: subjects ? JSON.stringify({ subject_ids: subjects }) : undefined, signal: AbortSignal.timeout(3000),
            });
            return r.status === 200 ? await r.json() : null;
        } catch { return null; }
    }

    async function names(references) {
        const subjects = [...new Set(references.filter(isUserSubject))];
        const out = new Map();
        for (let i = 0; i < subjects.length; i += 500) {
            const batch = subjects.slice(i, i + 500);
            const r = await json('/internal/identity/resolve-batch', batch);
            if (!r?.results) break;
            for (const subject of batch) {
                const p = r.results[subject];
                if (p?.subject?.type !== 'user' || p.subject.id !== subject || p.deleted || p.banned) continue;
                if (!isHandle(p.username)) continue;
                const username = p.username.toLowerCase();
                const display = isHandle(p.display_name) && p.display_name.toLowerCase() === username ? p.display_name : p.username;
                out.set(subject, { subject, username, display_name: display, networkId: p.network_user_id });
            }
        }
        return out;
    }

    async function byName(name, { aliases = true } = {}) {
        if (!isHandle(name)) return null;
        const r = await json(`/internal/identity/resolve?legacy_username=${encodeURIComponent(name)}`);
        if (r?.legacy_link !== true || !isUserSubject(r.subject_id) || !isHandle(r.current) ||
            !Number.isSafeInteger(r.network_id) || r.network_id <= 0 || r.current !== r.current.toLowerCase() ||
            r.renamed !== (r.current !== name.toLowerCase()) || (!aliases && r.renamed)) return null;
        // Bind the display projection to the same subject and reject a rename racing these reads.
        const person = (await names([r.subject_id])).get(r.subject_id);
        return person && person.username === r.current && person.networkId === r.network_id ? person : null;
    }

    return { byName, names };
}

module.exports = { createDirectoryIdentity };
