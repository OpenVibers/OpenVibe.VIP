'use strict';
// Rehearse the entire lifecycle against the local Network and Billing fixtures. Keep both
// creators' plans live, even when the name is gone or reassigned; a missing B is not a proof.
const assert = require('node:assert/strict');
const { boot, harness } = require('./helpers/app');
const { creatorPath, checkoutReturn } = require('../server/creator-links');
const { test, run } = harness('recipient-links');

(async () => {
    const t = await boot();
    const a = t.network.newUser('northstar');
    const b = t.network.newUser('southstar');
    const fan = t.network.newUser('supporter');
    const { identity } = t.network;
    const path = `/u/${a.subject}`;
    const other = `/u/${b.subject}`;
    const base = t.config.baseUrl;
    const embed = `/embed${path}`;
    const api = (ref) => t.call('GET', `/api/v1/creators/${ref}`, { token: null });
    const charges = () => t.billing.calls.filter(c => c.method === 'POST' && ['/api/v1/intents', '/api/v1/subscriptions'].includes(c.path));
    async function publish(user, name) {
        const result = await t.call('POST', '/api/v1/plans', { user, body: { name, slug: 'support', publish: true } });
        assert.equal(result.status, 201, result.text);
        return result.json.plan;
    }
    const plan = await publish(a, 'Alpha originals');
    const otherPlan = await publish(b, 'Beta copies');
    const opened = await t.page('/@northstar', { user: fan });
    const saved = { user: fan, method: 'POST', form: { _csrf: t.csrf(opened.text), plan_id: plan.id, provider: 'credit' } };
    const card = JSON.parse((await t.page('/embed/northstar/card.json')).text);
    const terms = `${path}/plans/${plan.slug}`;

    test('before rename: share snippets, embeds, SSO, forms and provider returns pin A', async () => {
        assert.equal(opened.status, 200);
        assert.ok(opened.text.includes(`action="${path}/join"`) && saved.form._csrf);
        assert.equal(plan.slug, otherPlan.slug, 'same slug on two real published plans');
        assert.equal(card.creator.url, base + path);
        assert.equal(card.join_url, base + path);
        assert.equal(card.plans[0].join_url, `${base}${path}#plan-${plan.slug}`);
        assert.equal(card.plans[0].terms_url, base + terms);
        assert.equal(card.card_url, `${base}${embed}/card.json`);
        assert.equal(card.badge.svg_url, `${base}${embed}/badge.svg`);
        assert.equal(card.widget_url, `${base}${embed}/widget`);
        const dashboard = await t.page('/dashboard', { user: a });
        for (const link of [path, card.card_url, card.badge.svg_url, card.widget_url]) assert.ok(dashboard.text.includes(link), link);
        assert.ok((await t.page(path)).text.includes(`/auth/login?next=${encodeURIComponent(path)}`));
        assert.equal((await t.page('/northstar.md')).location, `${path}.md`);
        assert.equal((await t.page('/@northstar.md')).location, `${path}.md`);
        assert.match((await t.page(`${path}.md`)).text, /Alpha originals/);

        const handoff = await t.call('POST', '/api/v1/checkout', { user: fan, body: { plan_id: plan.id, provider: 'stripe',
            success_url: `${base}/me?joined=northstar`, cancel_url: `${base}/@northstar/plans/${plan.slug}?from=join#terms` } });
        assert.equal(handoff.status, 201, handoff.text);
        const { body } = charges().at(-1);
        assert.equal(body.streamer.id, a.subject);
        assert.equal(body.success_url, `${base}/me?joined=${a.subject}`);
        assert.equal(body.cancel_url, `${base}${terms}?from=join#terms`);
        assert.match(handoff.json.checkout_url, /^https:\/\/checkout\.stripe\.test\//);
    });

    test('rename: a still-held alias resolves by guarded service lookup; stale forms do not follow it', async () => {
        a.username = 'newnorth'; a.display_name = 'NewNorth';
        identity.aliases.set('northstar', a.subject);
        const legacy = await t.page('/@NorthStar?source=old');
        assert.deepEqual([legacy.status, legacy.location, legacy.cacheControl], [302, `${path}?source=old`, 'no-store']);
        assert.ok(identity.calls.includes('/internal/identity/resolve?legacy_username=NorthStar'));
        assert.equal((await api('northstar')).json.creator.subject.id, a.subject);
        assert.equal(JSON.parse((await t.page('/embed/northstar/card.json')).text).creator.display_name, 'NewNorth');
        assert.equal((await t.page('/@northstar/join', saved)).status, 404);
        assert.equal(charges().length, 1);
        identity.aliases.delete('northstar');
        assert.equal((await t.page('/@northstar')).status, 404, 'expired before reuse');
    });

    test('reuse: legacy pages, twins, embeds, API and both forms stay neutral even with B publishing', async () => {
        b.username = 'northstar'; b.display_name = 'NorthStar';
        identity.reused.add('northstar');
        assert.match((await t.page(other)).text, /Beta copies/);
        for (const stale of ['/northstar', '/@northstar', '/@NorthStar.md', '/northstar.md',
            '/northstar/plans/support', '/@northstar/plans/support', '/embed/northstar/card.json',
            '/embed/northstar/widget', '/embed/northstar/badge.svg', '/api/v1/creators/northstar', '/api/v1/creators/northstar/card']) {
            const r = await t.page(stale);
            assert.deepEqual([r.status, r.location, r.cacheControl], [404, null, 'no-store'], stale);
            assert.ok(!r.text.includes(b.subject) && !r.text.includes('Beta copies'), stale);
        }
        for (const stale of ['/northstar/join', '/@northstar/join']) {
            assert.equal((await t.page(stale, saved)).status, 404);
        }
        const swapped = await t.page(`${other}/join`, saved);
        assert.match(swapped.location, /error=/);
        assert.equal(charges().length, 1, 'neither a reused name nor a mismatched plan can reach Billing');
    });

    test('saved links stay on A without a mutable redirect, including the already-open credit form', async () => {
        const before = identity.calls.length;
        const stable = await t.page(new URL(card.creator.url).pathname);
        assert.deepEqual([stable.status, stable.location], [200, null]);
        assert.match(stable.text, /NewNorth/);
        assert.doesNotMatch(stable.text, /Beta copies/);
        const history = await t.page(new URL(card.plans[0].terms_url).pathname);
        assert.ok(history.text.includes('Alpha originals') && history.text.includes(`${path}#plan-${plan.slug}`));
        assert.equal(JSON.parse((await t.page(new URL(card.card_url).pathname)).text).creator.display_name, 'NewNorth');
        assert.match((await t.page(new URL(card.badge.svg_url).pathname)).text, /NewNorth/);
        assert.ok((await t.page(new URL(card.widget_url).pathname)).text.includes(card.join_url));
        assert.equal((await api(a.subject)).json.creator.subject.id, a.subject);
        t.billing.state.credit.set(fan.subject, 1000);
        const ok = await t.page(`${path}/join`, saved);
        assert.match(ok.location, /^\/me\?ok=/);
        assert.equal(charges().at(-1).body.streamer.id, a.subject);
        assert.ok(t.billing.byPair(fan.subject, a.subject));
        assert.ok(!t.billing.byPair(fan.subject, b.subject));
        const mine = await t.page('/me', { user: fan });
        assert.ok(mine.text.includes(`href="${path}">NewNorth</a>`));
        assert.ok(!mine.text.includes(other));
        const memberships = await t.call('GET', `/api/v1/memberships/${fan.subject}`, { user: fan });
        assert.equal(memberships.json.memberships[0].creator.display_name, 'NewNorth');
        assert.ok(identity.calls.slice(before).every(p => p === '/internal/identity/resolve-batch'));
    });

    test('unmarked N-1 answers, inconsistent subjects, outages and tombstones cannot trust VIP caches', async () => {
        for (const bad of [{ legacy_link: undefined }, { legacy_link: 'true' }, { renamed: true }, { subject_id: b.subject },
            { current: 'northstar' }, { network_id: b.networkId }]) {
            identity.legacy = data => ({ ...data, ...bad });
            assert.equal((await t.page('/@newnorth')).status, 404, JSON.stringify(bad));
        }
        identity.legacy = null;
        for (const bad of [{ subject: { id: b.subject, type: 'user' } }, { subject: { id: a.subject, type: 'guest' } },
            { deleted: true }, { banned: true }]) {
            identity.project = data => ({ ...data, ...bad });
            assert.equal((await t.page(path)).status, 404);
        }
        identity.project = null;
        identity.down = true;
        for (const lost of [path, terms, '/@newnorth', '/newnorth', `${embed}/card.json`, '/embed/newnorth/widget']) {
            assert.equal((await t.page(lost)).status, 404, lost);
        }
        assert.equal((await t.page(`${path}/join`, saved)).status, 404);
        const offline = await t.call('POST', '/api/v1/checkout', { user: b, body: { plan_id: plan.id, provider: 'stripe' } });
        assert.equal(offline.status, 409);
        assert.equal(offline.json.code, 'vip.checkout.unavailable');
        const mine = await t.page('/me', { user: fan });
        assert.ok(!mine.text.includes(`href="${path}"`) && mine.text.includes('Cancel at period end'));
        const history = await t.call('GET', `/api/v1/memberships/${fan.subject}`, { user: fan });
        assert.equal(history.json.memberships[0].creator.subject.id, a.subject);
        assert.equal(history.json.memberships[0].creator.username, null);
        identity.down = false;
        a.deleted = true;
        assert.equal((await t.page(path)).status, 404);
        assert.equal((await api(a.subject)).status, 404);
        assert.equal(charges().length, 2);
    });

    test('only public creators get links; VIP upgrades owned callbacks without rewriting external service callbacks', () => {
        const c = { status: 'active', kind: 'creator', subject: a.subject };
        for (const bad of [{ subject: a.username }, { subject: { type: 'guest', id: a.subject } }, { status: 'suspended' }, { kind: 'network' }]) {
            assert.equal(creatorPath({ ...c, ...bad }), null);
            assert.equal(t.domain.cards.urls({ ...c, ...bad }), null);
        }
        assert.equal(checkoutReturn(`${base}/%40northstar#plan-support`, base, c), `${base}${path}#plan-support`);
        assert.equal(checkoutReturn(`${base}${other}`, base, c), base + path);
        assert.equal(checkoutReturn(`${base}/embed/northstar/widget`, base, c), `${base}${embed}/widget`);
        const external = 'https://partner.test/@northstar?callback=1';
        assert.equal(checkoutReturn(external, base, c), external);
    });

    await run();
})().catch(e => { console.error(e); process.exit(1); });
