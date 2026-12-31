'use strict';
/**
 * Joining with Vibes a person already has while Billing takes no money. Under Billing's closed note the plan page offers
 * one way in, "Join with Vibes you already have" (signed out: a sign-in to it), only when `credit` is a configured
 * provider and Billing answered. It spends Vibes and starts the membership; a double click pays one period, not two.
 */
const assert = require('assert');
const { boot, harness } = require('./helpers/app');

const { test, run } = harness('vibes-join-closed');

const CLOSED = {
    open: false,
    title: 'We\u2019re not taking your money yet',
    message: 'OpenVibe is open source and still being built. We\u2019ll turn payments on when it\u2019s worth paying for.',
};
const esc = (s) => s.replace(/'/g, '&#39;');
const VIBES = /class="join join-vibes"|Vibes you already have/;

(async () => {
    const t = await boot();
    const creator = t.network.newUser('tess', { role: 'streamer' });
    const fan = t.network.newUser('uma');
    const twice = t.network.newUser('vic');
    const ttl = t.config.billing.ratesTtlMs;
    const pageOf = async (user) => (await t.page(`/@${creator.username}`, user ? { user } : {})).text;
    const close = () => { t.billing.state.payments = { ...CLOSED }; t.clock.advance(ttl + 1); };
    const join = (user, html) => t.page(`/u/${creator.subject}/join`, { user, method: 'POST', form: { _csrf: t.csrf(html), plan_id: plan.id, provider: 'credit', auto_renew: '1' } });
    let plan;

    test('closed: under Billing\'s note, a join with Vibes only; signed out, a sign-in to it', async () => {
        plan = (await t.call('POST', '/api/v1/plans', { user: creator, body: { name: 'Club', benefits: ['A badge'], publish: true } })).json.plan;
        close();
        const html = await pageOf(fan);
        const note = html.indexOf(esc(CLOSED.message));
        const form = html.indexOf(`<form method="post" action="/u/${creator.subject}/join" class="join join-vibes">`);
        assert.ok(note > 0, 'Billing\'s note');
        assert.ok(form > note, 'the Vibes join sits under the note');
        const f = html.slice(form, html.indexOf('</form>', form));
        assert.ok(f.includes(`<input type="hidden" name="plan_id" value="${plan.id}">`));
        assert.ok(f.includes('<input type="hidden" name="provider" value="credit">'), 'Vibes only, no other way to pay');
        assert.match(f, /<button type="submit">Join with Vibes you already have<\/button>/);
        assert.doesNotMatch(html, /<select name="provider">|Join Club|class="join">/, 'no other payment form');
        const out = await pageOf(null);
        assert.ok(out.includes(`<a class="button join-vibes-signin" href="/auth/login?next=${encodeURIComponent(`/u/${creator.subject}`)}">Sign in to join with Vibes you already have</a>`));
        assert.ok(out.indexOf('Sign in to join with Vibes') > out.indexOf(esc(CLOSED.message)));
        assert.doesNotMatch(out, /<form method="post" action="[^"]*\/join"|>Sign in to join<\/a>/);
    });

    test('the Vibes join spends Vibes and starts the membership while closed', async () => {
        t.billing.state.credit.set(fan.subject, 1000);
        const res = await join(fan, await pageOf(fan));
        assert.strictEqual(res.status, 303, res.text.slice(0, 300));
        const to = new URL(res.location, t.base);
        assert.strictEqual(to.pathname, '/me');
        assert.match(to.searchParams.get('ok') || '', /you are now a member/);
        assert.strictEqual(t.billing.state.credit.get(fan.subject), 500);
        assert.doesNotMatch(await pageOf(fan), VIBES, 'a member is not offered it again');
    });

    test('a double click pays one period, not two', async () => {
        t.billing.state.credit.set(twice.subject, 1000);
        const html = await pageOf(twice);
        const asked = () => t.billing.calls.filter((c) => c.method === 'POST' && c.path === '/api/v1/subscriptions' && c.body.subscriber.id === twice.subject).length;
        let release;
        t.billing.state.subscribeGate = new Promise((r) => { release = r; });
        let both;
        try {
            both = [join(twice, html), join(twice, html)];
            await new Promise((r) => setTimeout(r, 300));
        } finally { release(); t.billing.state.subscribeGate = null; }
        const [a, b] = await Promise.all(both);
        assert.strictEqual(t.billing.state.credit.get(twice.subject), 500, 'one period paid');
        assert.strictEqual(asked(), 1, 'Billing was asked to take Vibes once');
        const said = [a, b].map((r) => new URL(r.location, t.base));
        assert.ok(said.some((u) => u.pathname === '/me' && /you are now a member/.test(u.searchParams.get('ok') || '')));
        assert.ok(said.some((u) => /already a member/.test(u.searchParams.get('error') || '')), 'the second click finds the membership');
    });

    test('Billing not answering: nothing is offered', async () => {
        t.billing.state.down = true;
        t.clock.advance(ttl + 1);
        try {
            for (const user of [t.network.newUser('wes'), null]) {
                const html = await pageOf(user);
                assert.match(html, /OpenVibe\.Billing did not answer/);
                assert.doesNotMatch(html, VIBES);
            }
        } finally { t.billing.state.down = false; }
    });

    test('open: the usual form, no separate Vibes offer', async () => {
        t.billing.state.payments = { open: true };
        t.clock.advance(ttl + 1);
        const html = await pageOf(t.network.newUser('xena'));
        assert.match(html, /class="join">/);
        assert.doesNotMatch(html, VIBES);
    });

    const t2 = await boot({ env: { VIP_CHECKOUT_PROVIDERS: 'powerchat,stripe' } });
    test('credit not configured: the note alone', async () => {
        const c = t2.network.newUser('yara', { role: 'streamer' });
        await t2.call('POST', '/api/v1/plans', { user: c, body: { name: 'Club', publish: true } });
        t2.billing.state.payments = { ...CLOSED };
        t2.clock.advance(t2.config.billing.ratesTtlMs + 1);
        for (const user of [t2.network.newUser('zed'), null]) {
            const html = (await t2.page(`/@${c.username}`, user ? { user } : {})).text;
            assert.ok(html.includes(esc(CLOSED.message)));
            assert.doesNotMatch(html, VIBES);
            assert.doesNotMatch(html, /name="provider"|Sign in to join/);
        }
    });

    // Billing slower than VIP waits: the first click's answer is lost to the timeout while Billing still takes the Vibes.
    const t3 = await boot({ env: { VIP_BILLING_TIMEOUT_MS: '150' } });
    test('Billing slower than the timeout: a second click retries the first payment, it does not pay again', async () => {
        const c = t3.network.newUser('abe', { role: 'streamer' });
        const p3 = (await t3.call('POST', '/api/v1/plans', { user: c, body: { name: 'Club', publish: true } })).json.plan;
        t3.billing.state.payments = { ...CLOSED };
        t3.clock.advance(t3.config.billing.ratesTtlMs + 1);
        const fan3 = t3.network.newUser('bea');
        t3.billing.state.credit.set(fan3.subject, 1000);
        const html = (await t3.page(`/@${c.username}`, { user: fan3 })).text;
        const click = (renew) => t3.page(`/u/${c.subject}/join`, { user: fan3, method: 'POST', form: { _csrf: t3.csrf(html), plan_id: p3.id, provider: 'credit', ...(renew ? { auto_renew: '1' } : {}) } });
        const keys = [];
        let arrived2;
        const second = new Promise((r) => { arrived2 = r; });
        t3.billing.state.onSubscribe = (body, key) => { keys.push(key); if (keys.length === 2) arrived2(); };
        let release;
        t3.billing.state.subscribeGate = new Promise((r) => { release = r; });
        let b;
        try {
            const a = await click(true);
            assert.strictEqual(a.status, 303);
            const said = new URL(a.location, t3.base).searchParams.get('error') || '';
            assert.doesNotMatch(said, /nothing was charged/i, 'Billing may have taken it: never "nothing was charged"');
            // The second click also changed its mind about renewing: Billing holds the first payment under that key.
            b = click(false);
            await second;
        } finally { release(); t3.billing.state.subscribeGate = null; t3.billing.state.onSubscribe = null; }
        const res = await b;
        assert.strictEqual(t3.billing.state.credit.get(fan3.subject), 500, 'one period paid');
        assert.strictEqual(keys[0], keys[1], 'the retry carries the first payment\'s key');
        const to = new URL(res.location, t3.base);
        assert.strictEqual(to.pathname, '/me', res.location);
        assert.match(to.searchParams.get('ok') || '', /you are now a member/);
    });

    test('a reply lost after Billing took the Vibes: the person is not told nothing was charged, and the retry finds the membership', async () => {
        const c = t3.network.newUser('cal', { role: 'streamer' });
        const p3 = (await t3.call('POST', '/api/v1/plans', { user: c, body: { name: 'Club', publish: true } })).json.plan;
        const fan4 = t3.network.newUser('dee');
        t3.billing.state.credit.set(fan4.subject, 1000);
        const html = (await t3.page(`/@${c.username}`, { user: fan4 })).text;
        const click = (renew) => t3.page(`/u/${c.subject}/join`, { user: fan4, method: 'POST', form: { _csrf: t3.csrf(html), plan_id: p3.id, provider: 'credit', ...(renew ? { auto_renew: '1' } : {}) } });
        t3.billing.state.loseSubscribeReply = true;
        const a = await click(true);
        assert.match(new URL(a.location, t3.base).searchParams.get('error') || '', /did not confirm this payment/);
        assert.strictEqual(t3.billing.state.credit.get(fan4.subject), 500, 'Billing took it');
        const b = await click(true);
        assert.match(new URL(b.location, t3.base).searchParams.get('error') || '', /already a member/, b.location);
        assert.strictEqual(t3.billing.state.credit.get(fan4.subject), 500, 'one period paid');
    });

    test('the API too: a lost reply is "not confirmed", and the retry pays nothing more', async () => {
        const c = t3.network.newUser('gus', { role: 'streamer' });
        const p3 = (await t3.call('POST', '/api/v1/plans', { user: c, body: { name: 'Club', publish: true } })).json.plan;
        const fan6 = t3.network.newUser('hal');
        t3.billing.state.credit.set(fan6.subject, 1000);
        const body = { plan_id: p3.id, provider: 'credit' };
        t3.billing.state.loseSubscribeReply = true;
        const a = await t3.call('POST', '/api/v1/checkout', { user: fan6, body });
        assert.strictEqual(a.status, 503, a.text);
        assert.strictEqual(a.json.code, 'vip.checkout.unconfirmed');
        const b = await t3.call('POST', '/api/v1/checkout', { user: fan6, body });
        assert.strictEqual(b.json.code, 'vip.already_member', b.text);
        assert.strictEqual(t3.billing.state.credit.get(fan6.subject), 500, 'one period paid');
    });

    test('refunded before the retry: the old answer replayed for its key grants nothing', async () => {
        const c = t3.network.newUser('eli', { role: 'streamer' });
        const p3 = (await t3.call('POST', '/api/v1/plans', { user: c, body: { name: 'Club', publish: true } })).json.plan;
        const fan5 = t3.network.newUser('fay');
        t3.billing.state.credit.set(fan5.subject, 1000);
        const html = (await t3.page(`/@${c.username}`, { user: fan5 })).text;
        const click = () => t3.page(`/u/${c.subject}/join`, { user: fan5, method: 'POST', form: { _csrf: t3.csrf(html), plan_id: p3.id, provider: 'credit', auto_renew: '1' } });
        t3.billing.state.loseSubscribeReply = true;
        await click();
        t3.billing.refund(fan5.subject, c.subject);
        const b = await click();
        assert.match(new URL(b.location, t3.base).searchParams.get('error') || '', /already settled your earlier payment/, b.location);
        assert.strictEqual(t3.billing.state.credit.get(fan5.subject), 500, 'nothing more taken');
        const ent = await t3.domain.entitlements.check(fan5.subject, c.subject, { mode: 'projection' });
        assert.notStrictEqual(ent.status, 'active', 'no access from a refunded payment');
        // The next join is a new payment, under a new key.
        const n = await click();
        assert.match(new URL(n.location, t3.base).searchParams.get('ok') || '', /you are now a member/, n.location);
        assert.strictEqual(t3.billing.state.credit.get(fan5.subject), 0);
    });

    await run().finally(async () => { await t.close(); await t2.close(); await t3.close(); });
})();
