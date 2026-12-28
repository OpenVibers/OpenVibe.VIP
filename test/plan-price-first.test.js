'use strict';
/**
 * A new plan with a price (the dashboard's "New plan" form and POST /api/v1/plans) is published only after Billing
 * took its price. When Billing refuses the price or does not answer, the plan is kept as a draft, nothing is sold at
 * a price the creator did not set, and the notice says the plan was saved as a draft without its price.
 */
const assert = require('assert');
const { boot, harness } = require('./helpers/app');
const { test, run } = harness('plan-price-first');

(async () => {
    const t = await boot();
    const creator = t.network.newUser('pricefirst', { role: 'streamer' });
    const other = t.network.newUser('apifirst', { role: 'streamer' });
    const tierOf = (who, tier) => (t.billing.state.tiers.get(who.subject) || new Map()).get(tier) || null;
    const planNamed = async (who, name) => {
        const c = await t.domain.creators.bySubject(who.subject);
        for (const p of await t.domain.plans.list({ creatorId: c.id, includeDrafts: true, includeArchived: true })) {
            if ((await t.domain.plans.presentVersion(await t.domain.plans.latestVersion(p.id))).name === name) return p;
        }
        return null;
    };
    const notice = (r) => decodeURIComponent(String(r.location || '').replace(/\+/g, ' '));
    const newPlan = async (form) => {
        const d = await t.page('/dashboard', { user: creator });
        return await t.page('/dashboard/plans', { user: creator, method: 'POST', form: { _csrf: t.csrf(d.text), ...form } });
    };

    test('dashboard: a price Billing refuses keeps the new plan a draft, and the notice says so', async () => {
        const published = (await t.outboxEvents('vip.plan.published')).length;
        const r = await newPlan({ name: 'Early', benefits: 'Badge', price: '0.50', publish: '1' });
        assert.strictEqual(r.status, 303);
        assert.match(notice(r), /error=The plan was saved as a draft and its price was not set: .*Set its price, then publish it\./, notice(r));
        const plan = await planNamed(creator, 'Early');
        assert.ok(plan, 'the plan is kept');
        assert.strictEqual(plan.status, 'draft', 'not published at a price nobody set');
        assert.strictEqual(tierOf(creator, 1), null, 'Billing has no price for the tier');
        assert.strictEqual((await t.outboxEvents('vip.plan.published')).length, published, 'no publish event');
        const c = await t.domain.creators.bySubject(creator.subject);
        assert.strictEqual(await t.domain.plans.purchasable(c.id, 'channel_subscription', 1), null, 'tier 1 is not on sale');

        // The draft is priced and published from the dashboard afterwards.
        const d = await t.page('/dashboard', { user: creator });
        const token = t.csrf(d.text);
        const priced = await t.page(`/dashboard/plans/${plan.id}/price`, { user: creator, method: 'POST', form: { _csrf: token, price: '4.00' } });
        assert.match(notice(priced), /Price set: \$4\.00 a month/);
        const pub = await t.page(`/dashboard/plans/${plan.id}/publish`, { user: creator, method: 'POST', form: { _csrf: token } });
        assert.match(notice(pub), /ok=Published\./);
        assert.strictEqual((await t.domain.plans.byId(plan.id)).status, 'published');
    });

    test('dashboard: when Billing does not answer, the new plan stays a draft without a price', async () => {
        t.billing.state.down = true;
        let r;
        try { r = await newPlan({ name: 'Second row', tier: '2', price: '12.00', publish: '1' }); } finally { t.billing.state.down = false; }
        assert.match(notice(r), /error=The plan was saved as a draft and its price was not set: Billing is not answering right now/, notice(r));
        const plan = await planNamed(creator, 'Second row');
        assert.strictEqual(plan.status, 'draft', 'a higher tier is not live without a price');
        assert.strictEqual(tierOf(creator, 2), null);
    });

    test('dashboard: a price Billing takes publishes the new plan at that price', async () => {
        const r = await newPlan({ name: 'Third row', tier: '3', price: '$7', publish: '1' });
        assert.match(notice(r), /ok=Plan created and published at \$7\.00 a month\./, notice(r));
        assert.strictEqual((await planNamed(creator, 'Third row')).status, 'published');
        assert.deepStrictEqual(tierOf(creator, 3), { price_cents: 700, status: 'active' });
        const draft = await newPlan({ name: 'Fourth row', tier: '4', price: '9.00' });
        assert.match(notice(draft), /ok=Plan created at \$9\.00 a month\./, notice(draft));
        assert.strictEqual((await planNamed(creator, 'Fourth row')).status, 'draft', 'without "Publish now" it stays a draft');
    });

    test('API: a refused price answers with the error and the draft plan\'s id, and nothing is published', async () => {
        const r = await t.call('POST', '/api/v1/plans', { user: other, body: { name: 'Supporter', price_cents: 50, publish: true } });
        assert.strictEqual(r.status, 422, r.text);
        assert.match(r.json.detail, /^The plan was saved as a draft and its price was not set/);
        assert.strictEqual(r.json.details.plan_status, 'draft');
        const plan = await t.domain.plans.byId(r.json.details.plan_id);
        assert.strictEqual(plan.status, 'draft');
        assert.strictEqual(tierOf(other, 1), null);

        t.billing.state.down = true;
        let down;
        try { down = await t.call('POST', '/api/v1/plans', { user: other, body: { name: 'Superfan', tier: 2, price_cents: 1500, publish: true } }); } finally { t.billing.state.down = false; }
        assert.strictEqual(down.status, 503, down.text);
        assert.match(down.json.detail, /^The plan was saved as a draft and its price was not set: Billing is not answering/);
        assert.strictEqual((await planNamed(other, 'Superfan')).status, 'draft');
        assert.strictEqual(tierOf(other, 2), null);
    });

    test('API: a price that is not an amount is refused before any plan is made', async () => {
        const r = await t.call('POST', '/api/v1/plans', { user: other, body: { name: 'Not an amount', price_cents: 'five', publish: true } });
        assert.strictEqual(r.status, 422, r.text);
        assert.strictEqual(await planNamed(other, 'Not an amount'), null);
    });

    test('API: a tier another published plan sells is refused before its price changes', async () => {
        const first = await t.call('POST', '/api/v1/plans', { user: other, body: { name: 'Live one', tier: 5, price_cents: 800, publish: true } });
        assert.strictEqual(first.status, 201, first.text);
        assert.deepStrictEqual([first.json.plan.status, first.json.plan.price_cents], ['published', 800]);
        const second = await t.call('POST', '/api/v1/plans', { user: other, body: { name: 'Same tier', tier: 5, price_cents: 100, publish: true } });
        assert.strictEqual(second.status, 409, second.text);
        assert.strictEqual(second.json.code, 'vip.plan.billing_product_taken');
        assert.strictEqual(tierOf(other, 5).price_cents, 800, 'the live plan keeps its price');
        assert.strictEqual(await planNamed(other, 'Same tier'), null);
    });

    test('API: two plans for the same tier sent at once: one is published at its price, the other is refused', async () => {
        const realSet = t.domain.billing.setTier;
        t.domain.billing.setTier = async (...a) => { await new Promise((r) => setTimeout(r, 150)); return await realSet.apply(t.domain.billing, a); };   // a slow Billing, so the two overlap
        let both;
        try {
            both = await Promise.all([
                t.call('POST', '/api/v1/plans', { user: other, body: { name: 'Twin A', tier: 6, price_cents: 600, publish: true } }),
                t.call('POST', '/api/v1/plans', { user: other, body: { name: 'Twin B', tier: 6, price_cents: 900, publish: true } }),
            ]);
        } finally { t.domain.billing.setTier = realSet; }
        const won = both.filter((r) => r.status === 201);
        assert.strictEqual(won.length, 1, both.map((r) => r.text).join(' | '));
        assert.strictEqual(both.find((r) => r.status !== 201).status, 409);
        assert.strictEqual(tierOf(other, 6).price_cents, won[0].json.plan.price_cents, 'the live plan sells at the price it was published with');
    });

    test('a plan published at the tier while Billing is asked keeps its price', async () => {
        const c = await t.domain.creators.bySubject(other.subject);
        const waiting = await t.domain.plans.create({ creatorId: c.id, name: 'Waiting', tier: 7 });
        const realSet = t.domain.billing.setTier;
        let calls = 0;
        t.domain.billing.setTier = async (...a) => { calls++; return await realSet.apply(t.domain.billing, a); };
        const realCreate = t.domain.plans.create;
        t.domain.plans.create = async (...a) => { const out = await realCreate(...a); await t.domain.plans.publish(waiting.id); return out; };
        let r;
        try { r = await t.call('POST', '/api/v1/plans', { user: other, body: { name: 'Late tier', tier: 7, price_cents: 3000, publish: true } }); } finally { t.domain.plans.create = realCreate; t.domain.billing.setTier = realSet; }
        assert.strictEqual(r.status, 409, r.text);
        assert.match(r.json.detail, /^The plan was saved as a draft and its price was not set: another published plan/);
        assert.strictEqual(calls, 0, 'Billing was not asked to change the tier');
        assert.strictEqual(tierOf(other, 7), null);
    });

    test('a tier has one live plan and one price: a draft at that tier does not change it', async () => {
        const owner = t.network.newUser('onetier', { role: 'streamer' });
        const live = await t.call('POST', '/api/v1/plans', { user: owner, body: { name: 'Gold', tier: 2, price_cents: 1000, publish: true } });
        assert.strictEqual(live.status, 201, live.text);
        const realSet = t.domain.billing.setTier;
        let calls = 0;
        t.domain.billing.setTier = async (...a) => { calls++; return await realSet.apply(t.domain.billing, a); };
        let draft, patched, form;
        try {
            // A new draft at the live plan's tier, with a price and no "publish".
            draft = await t.call('POST', '/api/v1/plans', { user: owner, body: { name: 'Gold draft', tier: 2, price_cents: 100 } });
            assert.strictEqual(draft.status, 409, draft.text);
            assert.strictEqual(draft.json.code, 'vip.plan.billing_product_taken');
            assert.match(draft.json.detail, /^The plan was saved as a draft and its price was not set: another published plan/);
            assert.strictEqual(draft.json.details.plan_status, 'draft');
            // The draft's own price, from the API and from the dashboard.
            patched = await t.call('PATCH', `/api/v1/plans/${draft.json.details.plan_id}`, { user: owner, body: { price_cents: 200 } });
            const d = await t.page('/dashboard', { user: owner });
            form = await t.page(`/dashboard/plans/${draft.json.details.plan_id}/price`, { user: owner, method: 'POST', form: { _csrf: t.csrf(d.text), price: '3.00' } });
        } finally { t.domain.billing.setTier = realSet; }
        assert.strictEqual(patched.status, 409, patched.text);
        assert.strictEqual(patched.json.code, 'vip.plan.billing_product_taken');
        assert.match(notice(form), /error=.*another published plan is already sold at this tier/, notice(form));
        assert.strictEqual(calls, 0, 'Billing was not asked to change the tier');
        assert.deepStrictEqual(tierOf(owner, 2), { price_cents: 1000, status: 'active' }, 'the live plan keeps its price');

        // The owner still prices the live plan, and so does a service holding the capability.
        const own = await t.call('PATCH', `/api/v1/plans/${live.json.plan.id}`, { user: owner, body: { price_cents: 1200 } });
        assert.strictEqual(own.status, 200, own.text);
        assert.strictEqual(tierOf(owner, 2).price_cents, 1200);
        const svc = await t.call('PATCH', `/api/v1/plans/${live.json.plan.id}`, { cap: ['vip.plan.update'], body: { price_cents: 1300 } });
        assert.strictEqual(svc.status, 200, svc.text);
        assert.strictEqual(tierOf(owner, 2).price_cents, 1300);

        // Once the live plan is archived, the draft at its tier is priced and published.
        assert.strictEqual((await t.call('POST', `/api/v1/plans/${live.json.plan.id}/archive`, { user: owner })).status, 200);
        const next = await t.call('PATCH', `/api/v1/plans/${draft.json.details.plan_id}`, { user: owner, body: { price_cents: 900 } });
        assert.strictEqual(next.status, 200, next.text);
        assert.strictEqual(tierOf(owner, 2).price_cents, 900);
        const pub = await t.call('POST', `/api/v1/plans/${draft.json.details.plan_id}/publish`, { user: owner });
        assert.strictEqual(pub.status, 200, pub.text);
        assert.deepStrictEqual([pub.json.plan.status, pub.json.plan.price_cents], ['published', 900]);
    });

    await run();
    await t.close();
})().catch((e) => { console.error(e); process.exit(1); });
