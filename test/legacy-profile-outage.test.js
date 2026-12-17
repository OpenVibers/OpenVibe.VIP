'use strict';

// Only VIP's legacy HTML/Markdown GET may degrade. These are real localhost HTTP requests and VIP
// storage; Network's resolver and Billing are fixtures, not a test of the deployed registry.
const assert = require('node:assert/strict');
const { boot, harness } = require('./helpers/app');
const { test, run } = harness('legacy-profile-outage');

(async () => {
    const t = await boot();
    const a = t.network.newUser('page_owner');
    a.display_name = 'Page_Owner';
    const b = t.network.newUser('other_owner');
    const member = t.network.newUser('membership_viewer');
    const buyer = t.network.newUser('new_buyer');
    const { identity } = t.network;
    const name = '/@page_owner';
    const subject = `/u/${a.subject}`;

    async function makePlan(user, title) {
        const r = await t.call('POST', '/api/v1/plans', { user, body: { name: title, slug: 'support', publish: true } });
        assert.equal(r.status, 201, r.text);
        return r.json.plan;
    }
    const plan = await makePlan(a, 'A verified membership');
    await makePlan(b, 'Unrelated membership');
    const c = await t.domain.creators.bySubject(a.subject);
    const other = await t.domain.creators.bySubject(b.subject);
    const post = await t.call('POST', `/api/v1/creators/${a.subject}/posts`, {
        user: a, body: { title: 'Public headline', body: 'Private paid text', tiers: [1] },
    });
    assert.equal(post.status, 201, post.text);
    await t.deliverAll(t.billing.pay(member.subject, a.subject, { tier: 1 }).events);
    const normal = await t.page(name, { user: buyer });
    const joinToken = t.csrf(normal.text);
    assert.ok(joinToken && normal.text.includes(`action="${subject}/join"`));

    async function get(path, { user, accept, validator, method = 'GET', app = t } = {}) {
        const headers = {};
        if (user) headers.Cookie = `ov_token=${app.network.signUser(user)}`;
        if (accept) headers.Accept = accept;
        if (validator) headers['If-None-Match'] = validator;
        const r = await fetch(app.base + path, { method, headers, redirect: 'manual' });
        return { status: r.status, location: r.headers.get('location'), cache: r.headers.get('cache-control'),
            type: r.headers.get('content-type'), vary: r.headers.get('vary'), text: await r.text() };
    }

    function publicPage(r, markdown = false) {
        assert.deepEqual([r.status, r.location, r.cache], [200, null, 'no-store'], r.text.slice(0, 200));
        assert.match(r.vary, /Accept/i);
        assert.match(r.type, markdown ? /^text\/markdown/ : /^text\/html/);
        assert.ok(r.text.includes('A verified membership'));
        assert.ok(r.text.includes('Page_Owner'));
        assert.ok(r.text.includes('Public headline'));
        assert.match(r.text, /Joining is temporarily unavailable/);
        assert.doesNotMatch(r.text, /Private paid text|You are a member|class="join"|plan_id|name="_csrf"|Sign in to join|Become a member|\/u\/usr_/);
    }

    async function fault(key, value, action, f = identity) {
        f.faults[key] = value;
        try { await action(); } finally { delete f.faults[key]; }
    }

    test('timeout, socket loss, 429 and 5xx serve only the same local public HTML/Markdown with no-store', async () => {
        for (const outage of [{ hang: true }, { disconnect: true }, { status: 429 }, { status: 502 }, { status: 503 }]) {
            await fault('legacy', outage, async () => {
                const r = await Promise.all([
                    get('/Page_Owner'),
                    get('/@Page_Owner', { user: member }),
                    get('/page_owner.md', { user: a }),
                    get('/@Page_Owner.md', { validator: '*' }),
                    get('/@page_owner?format=markdown'),
                    get('/@page_owner', { accept: 'text/markdown' }),
                ]);
                for (const [i, response] of r.entries()) publicPage(response, i >= 2);
            });
        }
        // Keep normal canonical routing and identity checks on recovery.
        assert.deepEqual([(await get('/Page_Owner')).location, (await get('/@Page_Owner.md')).location], [subject, `${subject}.md`]);
        assert.match((await get(name, { user: member })).text, /Private paid text/);
    });

    test('a newer authoritative 404/deny, old-server response, malformed data or redirect does not fall back', async () => {
        await fault('legacy', { status: 503 }, async () => publicPage(await get(name)));
        for (const bad of [{ status: 400 }, { status: 401 }, { status: 403 }, { status: 404 },
            { status: 410 }, { status: 302 }, { status: 200, raw: 'not JSON' },
            { status: 503, body: { legacy_link: false } }, { status: 503, body: { unsafe: true } }, { status: 503, body: { status: 404 } }]) {
            await fault('legacy', bad, async () => {
                for (const url of [name, `${name}.md`]) {
                    const r = await get(url);
                    assert.deepEqual([r.status, r.location, r.cache], [404, null, 'no-store'], JSON.stringify(bad));
                    assert.doesNotMatch(r.text, /A verified membership/);
                }
            });
        }
        for (const rewrite of [({ legacy_link, ...rest }) => rest, r => ({ ...r, legacy_link: false }), r => ({ ...r, current: 'wrong_name' })]) {
            identity.legacy = rewrite;
            try { assert.equal((await get(name)).status, 404); } finally { identity.legacy = null; }
        }
    });

    test('a second-read outage permits a matching local subject only, never a different verified identity', async () => {
        await fault('projection', { status: 503 }, async () => {
            publicPage(await get(name));
            identity.legacy = r => ({ ...r, subject_id: b.subject, network_id: b.networkId });
            try { assert.equal((await get(name)).status, 404); } finally { identity.legacy = null; }
            identity.legacy = r => ({ ...r, renamed: true, current: 'other_owner' });
            try { assert.equal((await get(name)).status, 404); } finally { identity.legacy = null; }
        });
        for (const bad of [{ banned: true }, { deleted: true }, { network_user_id: b.networkId }, { subject: { type: 'user', id: b.subject } }]) {
            identity.project = r => ({ ...r, ...bad });
            try { assert.equal((await get(name)).status, 404); } finally { identity.project = null; }
        }
    });

    test('fallback requires exactly one stored active creator with published plans; no lookup by pin or nested route', async () => {
        await fault('legacy', { status: 503 }, async () => {
            assert.equal((await get('/@not_local')).status, 404);
            assert.equal((await get(name, { method: 'HEAD' })).status, 404);
            assert.equal((await get(`${name}/plans/support`)).status, 404);
            assert.equal((await get('/page_owner/plans/support')).status, 404);
            const set = (row, username, status = 'active', id = row.subject) =>
                t.domain.db.prepare('UPDATE vip_creators SET username = ?, status = ?, subject = ? WHERE id = ?').run(username, status, id, row.id);
            // The schema requires a non-null string but can carry an old local identifier.
            // An unlinked duplicate must still count, and a sole unlinked row never creates a new subject.
            await set(other, 'PAGE_OWNER', 'active', 'legacy-local-other');
            try { assert.equal((await get(name)).status, 404); } finally { await set(other, other.username); }
            await set(c, c.username, 'active', 'legacy-local-creator');
            try {
                publicPage(await get(name));
                publicPage(await get(`${name}.md`), true);
                assert.equal((await t.domain.creators.byId(c.id)).subject, 'legacy-local-creator');
            } finally { await set(c, c.username); }
            await set(c, c.username, 'suspended');
            try { assert.equal((await get(name)).status, 404); } finally { await set(c, c.username); }
            const draft = t.network.newUser('draft_only');
            const r = await t.call('POST', '/api/v1/plans', { user: draft, body: { name: 'Draft unpublished' } });
            assert.equal(r.status, 201, r.text);
            const page = await get('/@draft_only');
            assert.equal(page.status, 404);
            assert.doesNotMatch(page.text, /Draft unpublished/);
        });
        await fault('projection', { status: 503 }, async () => {
            assert.equal((await get(subject)).status, 404);
            assert.equal((await get(`${subject}.md`)).status, 404);
        });
    });

    test('cold service-token failures: socket/429/5xx may degrade, auth denial or invalid JSON do not', async () => {
        const cold = await boot({ testdb: t.testdb });
        try {
            for (const temp of [{ hang: true }, { disconnect: true }, { status: 429 }, { status: 503 }]) {
                await fault('oauth', temp, async () => publicPage(await get(name, { app: cold })), cold.network.identity);
            }
            for (const deny of [{ status: 400 }, { status: 403 }, { status: 200, raw: 'broken token payload' }, { status: 503, body: { status: 403 } }]) {
                await fault('oauth', deny, async () => assert.equal((await get(name, { app: cold })).status, 404), cold.network.identity);
            }
        } finally { await cold.close(); }
    });

    test('the sticky strict flag or injected Network rollout flag disables fallback, including Markdown', async () => {
        for (const env of [{ VIP_LEGACY_PROFILE_STRICT: '1' }, { NETWORK_USERNAME_ENABLED: '1' }, { VIP_LEGACY_PROFILE_STRICT: 'typo' }]) {
            const strict = await boot({ testdb: t.testdb, env });
            try {
                assert.equal(strict.config.network.legacyProfileStrict, true);
                await fault('legacy', { status: 503 }, async () => {
                    for (const url of [name, '/page_owner.md', `${name}?format=markdown`]) {
                        assert.equal((await get(url, { app: strict })).status, 404, url);
                    }
                }, strict.network.identity);
            } finally { await strict.close(); }
        }
    });

    test('outage never authorizes stale Join, post creation, member preferences or cancellation', async () => {
        const snapshot = async () => ({
            checkouts: await t.domain.db.prepare('SELECT id FROM vip_checkouts ORDER BY id').all(),
            posts: (await t.domain.posts.rows({ creatorId: c.id })).map(p => p.id),
            preferences: await t.domain.memberships.preferences(member.subject, c.id),
            billing: t.billing.calls.length,
            credit: t.billing.state.credit.get(buyer.subject),
            canceled: t.billing.byPair(member.subject, a.subject).cancel_at_period_end,
        });
        t.billing.state.credit.set(buyer.subject, 1000);
        await fault('legacy', { status: 503 }, async () => {
            publicPage(await get(name, { user: buyer }));
            const before = await snapshot();
            for (const path of ['/page_owner/join', `${name}/join`]) {
                const r = await t.page(path, { user: buyer, method: 'POST', form: { _csrf: joinToken, plan_id: plan.id, provider: 'credit' } });
                assert.deepEqual([r.status, r.location, r.cacheControl], [404, null, 'no-store']);
            }
            const requests = [
                ['POST', '/creators/page_owner/posts', { user: a, body: { title: 'Refused post', body: 'Should not be stored', tiers: [1] } }, 404],
                ['PUT', '/memberships/page_owner/preferences', { user: member, body: { listed: true } }, 404],
                ['POST', '/memberships/page_owner/cancel', { user: member }, 404],
                ['GET', '/creators/page_owner/members', { user: a }, 404],
                ['GET', '/creators/page_owner/card', { token: null }, 404],
                ['GET', '/plans?creator=page_owner', { token: null }, 404],
                ['GET', '/perks?creator=page_owner', { token: null }, 404],
                ['GET', '/policies?creator=page_owner', { user: a }, 404],
                ['GET', '/entitlements/check?creator=page_owner', { user: member }, 422],
            ];
            for (const [method, route, options, status] of requests) {
                const r = await t.call(method, `/api/v1${route}`, options);
                assert.equal(r.status, status, `${route}: ${r.text}`);
            }
            for (const suffix of ['card.json', 'widget', 'badge.svg']) assert.equal((await get(`/embed/page_owner/${suffix}`)).status, 404);
            assert.deepEqual(await snapshot(), before);
        });
    });

    await run();
})().catch(err => { console.error(err); process.exit(1); });
