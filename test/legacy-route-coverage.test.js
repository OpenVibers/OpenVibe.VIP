'use strict';

// Real VIP HTTP and database; RSA-authenticated Network and Billing on loopback fixtures only.
// Network's suite owns the SQL/coverage proof. This suite verifies VIP consumers for the 200
// attestation and uniform 404 that the Network resolver returns as coverage/ownership changes.
const assert = require('node:assert/strict');
const { boot, harness } = require('./helpers/app');
const { test, run } = harness('legacy-route-coverage');

(async () => {
    const t = await boot();
    const A = t.network.newUser('northstar', { role: 'streamer' });
    const B = t.network.newUser('southstar', { role: 'streamer' });
    const member = t.network.newUser('review_member');
    const cancelMember = t.network.newUser('review_cancel');
    const unaffiliated = t.network.newUser('review_outside');
    const joiners = [t.network.newUser('join_bare'), t.network.newUser('join_at')];
    const { identity } = t.network;
    const route = '/api/v1';
    const name = 'northstar';
    const subjectPath = `/u/${A.subject}`;
    const legacyCreator = `/creators/${name}`;
    const resource = { service: 'blog', type: 'post', id: 'rollout-review' };
    const modes = [
        ['flags off, reconciliation empty, current holder has a marker', false, false, true, false, 200],
        ['flags off, current name lacks its continuity marker', false, false, false, false, 404],
        ['renames on, reconciliation empty', true, false, true, false, 404],
        ['renames on, coverage reconciled but no marker for the current name', true, true, false, false, 404],
        ['renames on, name reassigned to B', true, true, false, true, 404],
        ['flags off again, name still reassigned to B', false, false, false, true, 404],
    ];

    async function api(method, p, options = {}) {
        return t.call(method, route + p, { token: options.user || options.cap ? undefined : null, ...options });
    }

    async function html(p, { method = 'GET', accept } = {}) {
        const r = await fetch(t.base + p, { method, redirect: 'manual', headers: accept ? { Accept: accept } : {} });
        return { status: r.status, location: r.headers.get('location'), cacheControl: r.headers.get('cache-control'), text: await r.text() };
    }

    async function created(p, user, body, field) {
        const r = await api('POST', p, { user, body });
        assert.equal(r.status, 201, `${p}: ${r.text}`);
        return r.json[field];
    }

    async function seed(user, letter) {
        const perk = await created('/perks', user, { name: `${letter} badge`, key: `badge-${letter.toLowerCase()}`, kind: 'badge' }, 'perk');
        const plan = await created('/plans', user, { name: `${letter} plan`, slug: 'support', perks: [perk.key], publish: true }, 'plan');
        const rule = await created('/policies', user, { resource, requirement: 'member' }, 'rule');
        const post = await created(`/creators/${user.subject}/posts`, user, { title: `${letter} story`, body: `${letter} gated notes`, tiers: [1] }, 'post');
        return { user, perk, plan, rule, post, row: await t.domain.creators.bySubject(user.subject) };
    }

    const a = await seed(A, 'Alpha');
    const b = await seed(B, 'Beta');
    assert.equal(a.plan.slug, b.plan.slug);
    for (const [buyer, seller] of [[member, A], [member, B], [cancelMember, A]]) {
        await t.deliverAll(t.billing.pay(buyer.subject, seller.subject, { tier: 1 }).events);
    }

    const expectedProblem = status => status === 422 ? 'vip.invalid_input' : 'vip.creator_not_found';
    function misses(r, status, where) {
        assert.equal(r.status, status, `${where}: ${r.text.slice(0, 160)}`);
        assert.equal(r.headers.get('cache-control'), 'no-store', where);
        assert.equal(r.json.code, expectedProblem(status), where);
        assert.equal(r.headers.get('location'), null, where);
        for (const hidden of [A.subject, B.subject, 'Alpha', 'Beta']) assert.ok(!r.text.includes(hidden), where);
    }

    async function matrix(check) {
        for (const [label, renamesEnabled, reconciled, marked, reused, expected] of modes) {
            A.username = reused ? 'newnorth' : name;
            A.display_name = reused ? 'NewNorth' : 'NorthStar';
            B.username = reused ? name : 'southstar';
            B.display_name = reused ? 'NorthStar' : 'SouthStar';
            identity.legacyGate = { renamesEnabled, reconciled, continuous: new Set(marked ? [name] : []) };
            if (reused) identity.reused.add(name);
            const from = identity.calls.length;
            t.clock.advance(60_001); // endpoint limits remain enabled; each phase has its own window
            try {
                await check({ label, allowed: expected === 200, holder: reused ? b : a });
                assert.ok(identity.calls.slice(from).some(p => p.startsWith('/internal/identity/resolve?legacy_username=')), label);
            } catch (err) {
                throw new Error(`${label}: ${err.message}`, { cause: err });
            } finally {
                identity.legacyGate = null;
                identity.reused.delete(name);
                A.username = name; A.display_name = 'NorthStar';
                B.username = 'southstar'; B.display_name = 'SouthStar';
            }
        }
    }

    test('public panel links: bare/@, nested terms, case, HEAD and explicit Markdown negotiation', async () => {
        const paths = [
            ['/northstar?from=twitch', 302, `${subjectPath}?from=twitch`],
            ['/@northstar?m=markdown', 200, null, 'Alpha plan'],
            ['/@NorthStar', 302, subjectPath],
            ['/NorthStar/plans/support', 302, `${subjectPath}/plans/support`],
            ['/@northstar/plans/support', 200, null, 'Alpha plan'],
            ['/@NorthStar/plans/support', 302, `${subjectPath}/plans/support`],
            ['/northstar.md', 302, `${subjectPath}.md`],
            ['/@NorthStar.md', 302, `${subjectPath}.md`],
            ['/@northstar?format=markdown', 302, `${subjectPath}?format=markdown`],
            ['/@northstar', 302, subjectPath, null, { accept: 'text/markdown' }],
            ['/northstar', 302, subjectPath, null, { method: 'HEAD' }],
        ];
        await matrix(async ({ allowed }) => {
            for (const [url, status, location, body, init] of paths) {
                const r = await html(url, init);
                assert.deepEqual([r.status, r.location, r.cacheControl],
                    allowed ? [status, location, 'no-store'] : [404, null, 'no-store'], url);
                if (allowed && body) assert.ok(r.text.includes(body), url);
                if (!allowed) assert.doesNotMatch(r.text, /Alpha plan|Beta plan/);
            }
            assert.match((await html(`${subjectPath}.md`)).text, /Alpha plan/, 'pinned recipient does not require name coverage');
        });
    });

    test('legacy card, badge and widget serve A only when attested', async () => {
        await matrix(async ({ allowed }) => {
            for (const [url, expect] of [
                ['/embed/NorthStar/card.json', `${t.config.baseUrl}${subjectPath}`],
                ['/embed/northstar/badge.svg', 'NorthStar'],
                ['/embed/northstar/widget?theme=dark', `${t.config.baseUrl}${subjectPath}`],
            ]) {
                const r = await html(url);
                assert.deepEqual([r.status, r.location, r.cacheControl], [allowed ? 200 : 404, null, 'no-store'], url);
                if (allowed) assert.ok(r.text.includes(expect), url);
                else assert.doesNotMatch(r.text, /Alpha plan|Beta plan|NorthStar/);
            }
        });
    });

    test('creator, card, plan and perk APIs use the same guard', async () => {
        await matrix(async ({ allowed }) => {
            const cases = [
                [legacyCreator, j => j.creator.subject.id, A.subject],
                [`${legacyCreator}/card`, j => j.card.creator.url, t.config.baseUrl + subjectPath],
                [`/plans?creator=${name}`, j => j.plans[0].id, a.plan.id],
                [`/perks?creator=${name}&network=false`, j => j.perks[0].id, a.perk.id],
            ];
            for (const [url, pick, expected] of cases) {
                const r = await api('GET', url);
                if (allowed) {
                    assert.equal(r.status, 200, r.text);
                    assert.equal(pick(r.json), expected, url);
                } else misses(r, 404, url);
            }
        });
        assert.equal((await api('GET', `/creators/${A.subject}`)).json.creator.subject.id, A.subject);
    });

    test('owner policy listing stays private and a valid policy decision stays pinned by subject', async () => {
        const url = `/policies?creator=${name}`;
        await matrix(async ({ allowed, holder }) => {
            const r = await api('GET', url, { user: holder.user });
            if (allowed) {
                assert.equal(r.status, 200, r.text);
                assert.equal(r.json.rules[0].id, a.rule.id);
                assert.equal((await api('GET', url, { user: unaffiliated })).status, 403);
                assert.equal((await api('GET', url)).status, 401);
            } else misses(r, 404, url);
            const pinned = await api('POST', '/policies/evaluate', { user: member, body: { owner: A.subject, resource, rule_id: a.rule.id } });
            assert.equal(pinned.json.allow, true, pinned.text);
            const wrong = await api('POST', '/policies/evaluate', { user: member, body: { owner: B.subject, resource, rule_id: a.rule.id } });
            assert.equal(wrong.json.reason, 'owner_mismatch');
        });
    });

    test('GET and POST entitlement checks fail before Billing on an unverified name', async () => {
        await matrix(async ({ allowed }) => {
            for (const [method, url, body] of [
                ['GET', `/entitlements/check?creator=${name}&mode=authoritative`],
                ['POST', '/entitlements/check', { creator: name, mode: 'authoritative' }],
            ]) {
                const first = t.billing.entitlementCalls();
                const r = await api(method, url, { user: member, body });
                if (allowed) {
                    assert.equal(r.status, 200, r.text);
                    assert.equal(r.json.active, true);
                    assert.equal(r.json.membership.plan_version.name, 'Alpha plan');
                    assert.equal(t.billing.entitlementCalls(), first + 1);
                } else {
                    misses(r, 422, method + ' ' + url);
                    assert.equal(t.billing.entitlementCalls(), first);
                }
            }
            const r = await api('POST', '/entitlements/check', { user: unaffiliated, body: { subject: member.subject, creator: name } });
            assert.equal(r.status, 403);
        });
    });

    test('members, post list/detail/body and post creation keep owner and member boundaries', async () => {
        await matrix(async ({ allowed, holder }) => {
            const posts = `${legacyCreator}/posts`;
            const urls = [
                [`${legacyCreator}/members`, holder.user, j => j.creator.subject.id, A.subject],
                [posts, member, j => j.posts[0].title, a.post.title],
                [`${posts}/${holder.post.id}`, member, j => j.post.id, a.post.id],
                [`${posts}/${holder.post.id}/body`, member, j => j.body, 'Alpha gated notes'],
            ];
            for (const [url, user, pick, expected] of urls) {
                const r = await api('GET', url, { user });
                if (allowed) {
                    assert.equal(r.status, 200, r.text);
                    assert.equal(pick(r.json), expected, url);
                } else misses(r, 404, url);
            }

            const snapshot = async () => Promise.all([a, b].map(async c => (await t.domain.posts.rows({ creatorId: c.row.id })).map(p => p.id)));
            const before = await snapshot();
            const body = { title: 'Rollout post', body: 'Member-only', tiers: [1] };
            if (allowed) {
                assert.equal((await api('GET', `${legacyCreator}/members`, { user: member })).status, 403);
                assert.equal((await api('GET', `${posts}/${a.post.id}/body`)).status, 401);
                assert.equal((await api('GET', `${posts}/${a.post.id}/body`, { user: unaffiliated })).status, 403);
                assert.equal((await api('POST', posts, { user: unaffiliated, body })).status, 403);
                assert.deepEqual(await snapshot(), before);
                const r = await api('POST', posts, { user: A, body });
                assert.equal(r.status, 201, r.text);
                assert.equal((await t.domain.posts.byId(r.json.post.id)).creator_id, a.row.id);
                assert.deepEqual((await snapshot())[1], before[1]);
            } else {
                // Use the current holder's own credential: their role alone must not authorize a bare link.
                misses(await api('POST', posts, { user: holder.user, body }), 404, posts);
                assert.deepEqual(await snapshot(), before, 'neither creator gets a new post');
            }
        });
    });

    test('membership preferences and cancellation cannot mutate either recipient on a refused link', async () => {
        const mutation = method => `/memberships/${name}/${method}`;
        const state = async () => Promise.all([a, b].map(async c => ({
            preferences: await t.domain.memberships.preferences(member.subject, c.row.id),
            canceled: !!t.billing.byPair(member.subject, c.user.subject).cancel_at_period_end,
        })));
        const billingWrites = () => t.billing.calls.filter(c => c.method === 'POST').length;
        await matrix(async ({ allowed }) => {
            if (allowed) {
                const before = await state();
                const pref = await api('PUT', mutation('preferences'), { user: member, body: { show_badge: false, listed: true } });
                assert.equal(pref.status, 200, pref.text);
                assert.deepEqual(pref.json.preferences, { show_badge: false, listed: true });
                assert.equal((await state())[0].preferences.show_badge, false);
                assert.deepEqual((await state())[1], before[1]);
                assert.equal((await api('POST', mutation('cancel'), { cap: ['vip.membership.checkout'] })).status, 403);
                const r = await api('POST', mutation('cancel'), { user: cancelMember });
                assert.equal(r.status, 200, r.text);
                assert.equal(t.billing.byPair(cancelMember.subject, A.subject).cancel_at_period_end, true);
            } else {
                const before = await state();
                const writes = billingWrites();
                misses(await api('PUT', mutation('preferences'), { user: member, body: { show_badge: true, listed: false } }), 404, 'preferences');
                misses(await api('POST', mutation('cancel'), { user: member }), 404, 'cancel');
                assert.deepEqual(await state(), before);
                assert.equal(billingWrites(), writes);
                const paid = await api('GET', `/memberships/${member.subject}`, { user: member });
                assert.equal(paid.json.memberships.length, 2, 'rejecting a legacy action cannot hide the member’s pinned history');
            }
        });
    });

    test('bare/@ legacy Join requires CSRF and the intended plan, refusing before checkout when unverified', async () => {
        const paths = ['/northstar/join', '/@northstar/join'];
        const storedCheckoutIds = async () => (await t.domain.db.prepare('SELECT id FROM vip_checkouts ORDER BY id').all()).map(row => row.id);
        const intents = () => t.billing.calls.filter(c => c.method === 'POST' && c.path === '/api/v1/intents');
        await matrix(async ({ allowed, holder }) => {
            const before = await storedCheckoutIds();
            const count = intents().length;
            for (let i = 0; i < paths.length; i++) {
                const url = paths[i];
                const buyer = joiners[i];
                const p = await t.page(`/u/${holder.user.subject}`, { user: buyer });
                const token = t.csrf(p.text);
                assert.ok(token, 'a current subject renders a valid form');
                const form = { _csrf: token, plan_id: holder.plan.id, provider: 'stripe' };
                if (allowed) {
                    assert.equal((await t.page(url, { method: 'POST', form })).location, `/auth/login?next=${encodeURIComponent(subjectPath)}`);
                    for (const bad of [{ ...form, _csrf: 'old-csrf' }, { ...form, plan_id: b.plan.id }]) {
                        const denied = await t.page(url, { method: 'POST', user: buyer, form: bad });
                        assert.match(denied.location, /^\/u\/usr_.+\?error=/);
                        assert.equal(intents().length, count + i, 'CSRF and plan binding still run');
                    }
                    const ok = await t.page(url, { method: 'POST', user: buyer, form });
                    assert.match(ok.location, /^https:\/\/checkout\.stripe\.test\//);
                    assert.equal(intents().at(-1).body.streamer.id, A.subject);
                } else {
                    const refused = await t.page(url, { method: 'POST', user: buyer, form });
                    assert.deepEqual([refused.status, refused.location, refused.cacheControl], [404, null, 'no-store']);
                }
            }
            if (!allowed) {
                assert.equal(intents().length, count);
                assert.deepEqual(await storedCheckoutIds(), before);
            }
        });
    });

    await run();
})().catch(e => { console.error(e); process.exit(1); });
