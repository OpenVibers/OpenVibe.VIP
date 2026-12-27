'use strict';

/**
 * vip_creators: who offers memberships. A creator is a canonical Network user subject (never a
 * product's integer id); cached labels are never proof of identity or ownership.
 * The network itself is the creator `network` (staff manage its plans and network-wide perks).
 */
const { fail, prefixedId, iso, text, isUserSubject } = require('../util');

const { isHandle } = require('../creator-links');

function createCreators({ db, now, directory, legacyProfileStrict }) {
    const byId = async (id) => await db.prepare('SELECT * FROM vip_creators WHERE id = ?').get(id) || null;
    const bySubject = async (s) => await db.prepare('SELECT * FROM vip_creators WHERE subject = ?').get(s) || null;
    const network = async () => await byId('network');
    const projection = (row, name) => row?.kind === 'creator' && row.status === 'active' && name && row.subject === name.subject
        ? { ...row, username: name.username, display_name: name.display_name } : null;
    async function byUsername(name, options) {
        if (!directory) return null;
        const identity = await directory.byName(name, options);
        return identity ? projection(await bySubject(identity.subject), identity) : null;
    }
    /** Only the legacy public profile GET can use this pre-reuse display; never an identity input. */
    async function legacyPublicPage(name) {
        if (!directory?.legacyName || legacyProfileStrict) return { creator: await byUsername(name), local: false };
        const result = await directory.legacyName(name);
        if (result.status === 'ok') return { creator: projection(await bySubject(result.person.subject), result.person), local: false };
        if (result.status !== 'unavailable' || !isHandle(name)) return { creator: null, local: false };
        // username_lc can be NULL on rows seeded from a real subject in newer releases. Do not
        // choose between conflicting cached names, and do not resolve or update a subject here.
        const rows = await db.prepare(`SELECT * FROM vip_creators
            WHERE kind = 'creator' AND status = 'active' AND lower(username) = ? LIMIT 2`).all(name.toLowerCase());
        const [row] = rows;
        if (rows.length !== 1 || (result.subject && result.subject !== row.subject)) {
            return { creator: null, local: false };
        }
        return { creator: row, local: true };
    }

    async function person(subject) {
        if (!isUserSubject(subject) || !directory) return null;
        const row = await bySubject(subject);
        if (!row || row.status !== 'active') return null;
        return (await project([row]))[0];
    }

    /** Registration of a creator never claims a username. Cached columns are compatibility labels, not authority. */
    async function ensure({ subject, origin = 'self' }) {
        if (!isUserSubject(subject)) fail(422, 'vip.invalid_subject', 'a creator needs a subject');
        const row = await bySubject(subject);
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
        // A directory with no names because Network did not answer is an outage, not an empty list.
        const names = await directory.names(rows.map(r => r?.subject));
        if (names.unavailable) fail(503, 'vip.identity_unavailable', 'creator names cannot be read right now; try again in a minute');
        return rows.map(r => projection(r, names.get(r?.subject))).filter(Boolean).sort((a, b) => a.username.localeCompare(b.username));
    }

    /** Never let an old local display label describe a new owner's plan or membership. */
    async function project(rows) {
        const names = directory ? await directory.names(rows.map(r => r?.subject)) : new Map();
        return rows.map(r => projection(r, names.get(r?.subject)));
    }

    function present(c) {
        if (!c) return null;
        return {
            id: c.id, kind: c.kind, subject: c.subject ? { type: 'user', id: c.subject } : null,
            username: c.username, display_name: c.kind === 'network' ? 'OpenVibe' : (c.username && c.display_name?.toLowerCase() === c.username.toLowerCase() ? c.display_name : c.username),
            bio: c.bio || null, status: c.status,
        };
    }

    return { byId, bySubject, byUsername, legacyPublicPage, person, project, network, ensure, update, listPublic, present };
}

module.exports = { createCreators };
