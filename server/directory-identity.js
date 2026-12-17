'use strict';
const { serviceAuth, ids } = require('openvibe-contracts');
const { VipError } = require('./util');

function createDirectoryIdentity(config, { fetchImpl = globalThis.fetch } = {}) {
    const base = config.network.internalUrl;
    const auth = serviceAuth.createTokenClient({
        tokenUrl: `${base}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network', scope: 'identity.subject.resolve', fetchImpl,
    });
    const gone = () => new VipError(503, 'vip.identity_unavailable', 'Could not check the current OpenVibe account.');
    async function json(path, { subjects = null } = {}) {
        try {
            const r = await fetchImpl(base + path, {
                method: subjects ? 'POST' : 'GET',
                headers: subjects ? { ...(await auth.authHeaders()), 'Content-Type': 'application/json' } : {},
                body: subjects ? JSON.stringify({ subject_ids: subjects }) : undefined, signal: AbortSignal.timeout(3000),
            });
            if (r.status === 404 && !subjects) return null;
            if (!r.ok) throw gone();
            return await r.json();
        } catch { throw gone(); }
    }
    const checked = (subject, username, display) => {
        if (!ids.isSubjectId('user', subject) || !/^[a-z0-9_]{3,24}$/.test(username || '')) return null;
        return { subject, username, display_name: typeof display === 'string' && display.toLowerCase() === username ? display : username };
    };
    async function byName(name, { aliases = true } = {}) {
        if (typeof name !== 'string' || !/^[A-Za-z0-9_]{3,24}$/.test(name)) return null;
        const r = await json(`/api/v1/users/names/${encodeURIComponent(name)}`);
        if (!r || (!aliases && r.renamed)) return null;
        return checked(r.subject_id, r.current, r.display_name);
    }
    async function names(references) {
        const subjects = [...new Set(references.filter(s => ids.isSubjectId('user', s)))];
        const out = new Map();
        for (let i = 0; i < subjects.length; i += 500) {
            const batch = subjects.slice(i, i + 500);
            const r = await json('/internal/identity/resolve-batch', { subjects: batch });
            for (const s of batch) {
                const p = r?.results?.[s];
                const known = p && p.subject?.id === s && checked(s, p.username, p.display_name);
                if (known) out.set(s, known);
            }
        }
        return out;
    }
    return { byName, names };
}

module.exports = { createDirectoryIdentity };
