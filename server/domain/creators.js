'use strict';

/**
 * vip_creators: who offers memberships. A creator is a canonical Network user subject (never a
 * product's integer id); the row's username is a cached handle for the public page /:username,
 * refreshed whenever the creator signs in. The network itself is the creator `network` (staff
 * manage its plans and network-wide perks).
 */
const { fail, prefixedId, iso, text } = require('../util');


function createCreators({ db, now, directory }) {
    const byId = async (id) => await db.prepare('SELECT * FROM vip_creators WHERE id = ?').get(id) || null;
    const bySubject = async (s) => await db.prepare('SELECT * FROM vip_creators WHERE subject = ?').get(s) || null;
    const network = async () => await byId('network');
    const projection = (row, name) => row && name && ({ ...row, username: name.username, display_name: name.display_name });
    async function byUsername(name, options) {
        if (!directory) return null;
        const identity = await directory.byName(name, options);
        return identity ? projection(await bySubject(identity.subject), identity) : null;
    }
    async function person(subject) {
        const row = await bySubject(subject);
        if (!row || !directory) return null;
        return projection(row, (await directory.names([subject])).get(subject));
    }

    /** Registration of a creator never claims a username. Cached columns are compatibility labels, not authority. */
    async function ensure({ subject, origin = 'self' }) {
        if (!subject) fail(422, 'vip.invalid_subject', 'a creator needs a subject');
        let row = await bySubject(subject);
        if (row) return row;
        const label = directory ? (await directory.names([subject])).get(subject) : null;
        const at = iso(now());
        await db.prepare(`INSERT INTO vip_creators (id, kind, subject, username, username_lc, display_name, origin, created_at, updated_at)
            VALUES (?, 'creator', ?, ?, NULL, ?, ?, ?, ?) ON CONFLICT (subject) DO NOTHING`)
            .run(prefixedId('vcr', now()), subject, label?.username || null, label?.display_name || null, origin, at, at);
        return bySubject(subject);
    }

    async function update(id, { bio, showMemberCount }) {
        const row = await byId(id);
        if (!row) fail(404, 'vip.creator_not_found', `no creator ${id}`);
        const about = bio !== undefined ? text(bio, 'bio', 2000) : row.bio;
        const count = showMemberCount !== undefined ? (showMemberCount ? 1 : 0) : row.show_member_count;
        await db.prepare('UPDATE vip_creators SET bio = ?, show_member_count = ?, updated_at = ? WHERE id = ?').run(about, count, iso(now()), id);
        return await byId(id);
    }

    /** Creators with at least one published plan, for the directory and the sitemap. */
    async function listPublic({ limit = 200 } = {}) {
        const rows = await db.prepare(`SELECT c.* FROM vip_creators c WHERE c.status = 'active' AND c.kind = 'creator'
            AND EXISTS (SELECT 1 FROM vip_plans p WHERE p.creator_id = c.id AND p.status = 'published')
            ORDER BY c.id LIMIT ?`).all(limit);
        if (!directory) return [];
        const names = await directory.names(rows.map(r => r.subject));
        return rows.map(r => projection(r, names.get(r.subject))).filter(Boolean);

    }

    function present(c) {
        if (!c) return null;
        return {
            id: c.id, kind: c.kind, subject: c.subject ? { type: 'user', id: c.subject } : null,
            username: c.username, display_name: c.kind === 'network' ? 'OpenVibe' : (c.username && c.display_name?.toLowerCase() === c.username.toLowerCase() ? c.display_name : c.username),
            bio: c.bio || null, status: c.status,
        };
    }

    return { byId, bySubject, byUsername, person, network, ensure, update, listPublic, present };
}

module.exports = { createCreators };
