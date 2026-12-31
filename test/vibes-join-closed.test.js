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

    await run().finally(async () => { await t.close(); await t2.close(); });
})();
