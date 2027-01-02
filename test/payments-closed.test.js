'use strict';
/**
 * Payments closed at Billing (OpenVibe.Billing #525: `payments` in GET /api/v1/rates). While Billing takes no money the
 * join screens show Billing's own title and message in place of the form (signed in or not), the card does not say
 * "Join", a page opened before the close gets Billing's sentence as a plain notice and the note from then on, and the
 * API answers 409 vip.payments_closed with Billing's words. Paying with Vibes a person already has still works. Billing
 * not answering is closed, in plain words. Open again, the form comes back by itself. The default plan is $5.
 */
const assert = require('assert');
const { boot, harness } = require('./helpers/app');
const { paymentsFrom } = require('../server/domain/checkout');
const { BillingCallError } = require('../server/billing-client');

const { test, run } = harness('payments-closed');

const CLOSED = {
    open: false,
    title: 'We\u2019re not taking your money yet',
    message: 'OpenVibe is open source and still being built. We\u2019ll turn payments on when it\u2019s worth paying for.',
};
const esc = (s) => s.replace(/'/g, '&#39;');

(async () => {
    const t = await boot();
    const creator = t.network.newUser('paula', { role: 'streamer' });
    const fan = t.network.newUser('quinn');
    const saver = t.network.newUser('rosa');
    const ttl = t.config.billing.ratesTtlMs;
    const pageOf = async (user) => (await t.page(`/@${creator.username}`, user ? { user } : {})).text;
    const card = async () => (await t.call('GET', `/api/v1/creators/${creator.username}/card`)).json.card;
    let plan;

    test('open: the form, the "Join" card and Billing\'s $5', async () => {
        plan = (await t.call('POST', '/api/v1/plans', { user: creator, body: { name: 'Club', benefits: ['A badge'], publish: true } })).json.plan;
        assert.strictEqual(plan.price_cents, 500, 'the price is Billing\'s, $5');
        const html = await pageOf(fan);
        assert.ok(html.includes(`<form method="post" action="/u/${creator.subject}/join" class="join">`));
        assert.match(html, /<b>\$5\.00<\/b> every 30 days/);
        assert.doesNotMatch(html, /payments-note/);
        assert.strictEqual((await card()).joining_open, true);
    });

    test('closed: Billing\'s two sentences in place of the form, signed in or not; the price stays as information', async () => {
        t.billing.state.payments = { ...CLOSED };
        t.clock.advance(ttl + 1);
        for (const user of [fan, null]) {
            const html = await pageOf(user);
            assert.ok(html.includes(`<div class="card payments-note" role="note" data-payments="closed" data-heading="h2" data-title="${esc(CLOSED.title)}" data-message="${esc(CLOSED.message)}"><p class="payments-note-title">${esc(CLOSED.title)}</p><p>${esc(CLOSED.message)}</p></div>`), 'Billing\'s words, as Billing wrote them, for Shared\'s note too');
            assert.strictEqual(html.match(/data-payments="closed"/g).length, 1, 'one note above the plans');
            assert.ok(html.indexOf('data-payments="closed"') < html.indexOf('<section class="plans">'), 'the note sits above the plans');
            assert.match(html, /<p class="muted">Joining is closed for now\.<\/p>/, 'the plan says it cannot be joined now');
            assert.match(html, /ov-payments-note\.css\?v=[0-9a-f]+" data-ov-payments-note>/, 'Shared\'s look, from this site\'s pinned copy');
            assert.match(html, /<script src="\/shared\/ov-payments-note\.js\?v=[0-9a-f]+" defer><\/script>\s*<script src="\/js\/vip\.[^"]*" defer>/, 'Shared\'s note before vip.js');
            assert.doesNotMatch(html, /class="join"|<select name="provider">|>Sign in to join<|Join Club|notice-error/);
            assert.match(html, /join with Vibes you already have/i, 'the one way in that still works (test/vibes-join-closed.test.js)');
            assert.match(html, /<b>\$5\.00<\/b> every 30 days/);
        }
        const c = await card();
        assert.strictEqual(c.joining_open, false, 'the card does not offer "Join"');
        assert.strictEqual(c.price.price_cents, 500);
        const widget = await fetch(`${t.base}/embed/${creator.username}/widget`).then((r) => r.text());
        assert.match(widget, />See the plans<\/a>/);
    });

    test('the API refuses with Billing\'s words, and nothing is handed off', async () => {
        const r = await t.call('POST', '/api/v1/checkout', { user: fan, body: { plan_id: plan.id, provider: 'stripe' } });
        assert.strictEqual(r.status, 409, r.text);
        assert.strictEqual(r.json.code, 'vip.payments_closed');
        assert.match(r.json.detail, /Nothing was charged/);
        assert.deepStrictEqual(r.json.details.payments, CLOSED);
        const rows = await t.domain.db.prepare('SELECT status FROM vip_checkouts WHERE member_subject = ?').all(fan.subject);
        assert.ok(rows.every((x) => x.status === 'failed'), 'no checkout link was handed out');
    });

    test('spending Vibes a person already has still works while closed', async () => {
        t.billing.state.credit.set(saver.subject, 1000);
        const r = await t.call('POST', '/api/v1/checkout', { user: saver, body: { plan_id: plan.id, provider: 'credit' } });
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.json.membership_started, true);
        assert.strictEqual(t.billing.state.credit.get(saver.subject), 500);
    });

    test('a page opened while open: the join gets Billing\'s sentence as a plain notice, and the note at once', async () => {
        t.billing.state.payments = { open: true };
        t.clock.advance(ttl + 1);
        const before = await pageOf(fan);
        assert.match(before, /class="join"/);
        t.billing.state.payments = { ...CLOSED };   // closed at Billing; VIP's cache still says open
        const res = await t.page(`/@${creator.username}/join`, { user: fan, method: 'POST', form: { _csrf: t.csrf(before), plan_id: plan.id, provider: 'stripe', auto_renew: '1' } });
        assert.strictEqual(res.status, 303);
        const to = new URL(res.location, t.base);
        assert.strictEqual(to.pathname, `/u/${creator.subject}`);
        assert.match(to.searchParams.get('ok'), /^We\u2019re not taking payments yet.*Nothing was charged\.$/);
        assert.strictEqual(to.searchParams.get('error'), null);
        const after = (await t.page(`${to.pathname}${to.search}`, { user: fan })).text;
        assert.match(after, /<p class="notice" role="status">We\u2019re not taking payments yet/);
        assert.ok(after.includes(esc(CLOSED.message)), 'the note shows now, not when the cache runs out');
        assert.doesNotMatch(after, /class="join"|notice-error/);
    });

    test('an "open" answer asked for before Billing refused does not bring the form back', async () => {
        t.billing.state.payments = { open: true };
        t.clock.advance(ttl + 1);
        const before = await pageOf(fan);
        t.clock.advance(ttl + 1);
        let release;
        t.billing.state.ratesGate = new Promise((r) => { release = r; });
        const late = pageOf(null);   // asks Billing while open; the answer is held back
        await new Promise((r) => setTimeout(r, 100));
        t.billing.state.payments = { ...CLOSED };
        t.clock.advance(1);
        const res = await t.page(`/@${creator.username}/join`, { user: fan, method: 'POST', form: { _csrf: t.csrf(before), plan_id: plan.id, provider: 'stripe' } });
        assert.match(new URL(res.location, t.base).searchParams.get('ok') || '', /not taking payments/);
        release();
        t.billing.state.ratesGate = null;
        await late;
        const after = await pageOf(fan);
        assert.doesNotMatch(after, /class="join"/, 'the late "open" did not overwrite Billing\'s refusal');
        assert.ok(after.includes(esc(CLOSED.message)));
    });

    test('Billing not answering: closed, in plain words, never Billing\'s words typed here', async () => {
        t.billing.state.payments = { open: true };
        t.billing.state.down = true;
        t.clock.advance(ttl + 1);
        try {
            for (const user of [fan, null]) {
                const html = await pageOf(user);
                assert.match(html, /<div class="card payments-note" role="note" data-payments="closed" data-heading="h2"><p>Joining is closed for now: OpenVibe\.Billing did not answer\. Please try again later\.<\/p><\/div>/, 'no words Billing did not send');
                assert.doesNotMatch(html, /class="join"|name="provider"|Sign in to join|not taking your money/);
            }
            assert.strictEqual((await card()).joining_open, false, 'no answer is not "open"');
        } finally { t.billing.state.down = false; }
    });

    test('open again: the form comes back by itself', async () => {
        t.clock.advance(ttl + 1);
        const html = await pageOf(fan);
        assert.match(html, /class="join"/);
        assert.doesNotMatch(html, /payments-note/);
        assert.strictEqual((await card()).joining_open, true);
    });

    test('closed without words: plain words that do not say Billing was silent', async () => {
        t.billing.state.payments = { open: false };
        t.clock.advance(ttl + 1);
        const html = await pageOf(fan);
        assert.match(html, /<div class="card payments-note" role="note" data-payments="closed" data-heading="h2"><p>Joining is closed for now: OpenVibe\.Billing is not taking payments yet\.<\/p><\/div>/);
        assert.doesNotMatch(html, /class="join"|did not answer/);
        t.billing.state.payments = { open: true };
        t.clock.advance(ttl + 1);
    });

    test('only an explicit open is open; words that are not text are not shown', () => {
        assert.deepStrictEqual(paymentsFrom({ payments: { open: true } }), { open: true });
        for (const answer of [null, {}, { payments: null }, { payments: { open: 'true' } }, { payments: { open: false, title: '', message: 'x' } }, { payments: { open: false, title: { a: 1 }, message: 'x' } }]) {
            assert.deepStrictEqual(paymentsFrom(answer), { open: false, title: null, message: null }, JSON.stringify(answer));
        }
        assert.deepStrictEqual(paymentsFrom({ payments: { ...CLOSED, extra: 1 } }), CLOSED);
    });

    test('a members-only post shows "See the plan" in place of "Become a member" while joining is closed', async () => {
        const d = await t.page('/dashboard', { user: creator });
        const w = await t.page('/dashboard/posts', { user: creator, method: 'POST', form: { title: 'Studio notes', body: 'The mix.', tiers: '1', _csrf: t.csrf(d.text) } });
        assert.strictEqual(w.status, 303, w.text.slice(0, 200));
        const toPlan = `href="/u/${creator.subject}#plan-${encodeURIComponent(plan.slug)}"`;
        t.billing.state.payments = { open: true };
        t.clock.advance(ttl + 1);
        for (const user of [fan, null]) {
            const html = await pageOf(user);
            assert.ok(html.includes(`<a class="button" ${toPlan}>Become a member</a>`), 'open: the post leads to the plan to join');
            assert.doesNotMatch(html, /See the plan</);
        }
        try {
            for (const closed of [{ ...CLOSED }, 'down']) {
                if (closed === 'down') t.billing.state.down = true; else t.billing.state.payments = closed;
                t.clock.advance(ttl + 1);
                for (const user of [fan, null]) {
                    const html = await pageOf(user);
                    assert.match(html, /Studio notes/);
                    assert.doesNotMatch(html, /Become a member/, `${closed === 'down' ? 'Billing silent' : 'closed'}: nothing says join`);
                    assert.ok(html.includes(`<a class="button button-quiet" ${toPlan}>See the plan</a>`), 'the post leads to the plan and its note');
                    assert.ok(html.includes('This post is for the members of Tier 1.</p>'));
                    assert.doesNotMatch(html, /which is not open to join yet|The mix\./);
                }
            }
        } finally {
            t.billing.state.down = false;
            t.billing.state.payments = { open: true };
            t.clock.advance(ttl + 1);
        }
        assert.match(await pageOf(fan), /Become a member/, 'open again: the join comes back by itself');
    });

    test('a refusal is closed even when the words it carries say open', async () => {
        const before = await pageOf(fan);
        assert.match(before, /class="join"/);
        const createIntent = t.domain.billing.createIntent;
        t.domain.billing.createIntent = async () => {
            throw new BillingCallError('Billing 409 billing.payments_closed', { status: 409, code: 'billing.payments_closed', body: { code: 'billing.payments_closed', detail: 'Not now. Nothing was charged.', details: { payments: { ...CLOSED, open: true } } } });
        };
        try {
            const r = await t.call('POST', '/api/v1/checkout', { user: fan, body: { plan_id: plan.id, provider: 'stripe' } });
            assert.strictEqual(r.status, 409, r.text);
            assert.strictEqual(r.json.code, 'vip.payments_closed');
            assert.deepStrictEqual(r.json.details.payments, CLOSED, 'a refusal never answers open');
            const res = await t.page(`/@${creator.username}/join`, { user: fan, method: 'POST', form: { _csrf: t.csrf(before), plan_id: plan.id, provider: 'stripe' } });
            assert.match(new URL(res.location, t.base).searchParams.get('ok') || '', /^Not now/);
            const after = await pageOf(fan);
            assert.doesNotMatch(after, /class="join"/, 'the refusal closed the page, it did not keep the form for the cache time');
            assert.ok(after.includes(esc(CLOSED.message)));
        } finally {
            t.domain.billing.createIntent = createIntent;
            t.clock.advance(ttl + 1);
        }
    });

    test('a refusal without words of its own: VIP\'s plain sentence, in the API and on the join notice', async () => {
        const FALLBACK = 'Payments are closed while OpenVibe is being built, so nothing was charged.';
        const createIntent = t.domain.billing.createIntent;
        try {
            for (const detail of [undefined, '', '   ', 42]) {
                t.billing.state.payments = { open: true };
                t.clock.advance(ttl + 1);
                const before = await pageOf(fan);
                assert.match(before, /class="join"/);
                const body = { code: 'billing.payments_closed', details: { payments: { open: false } } };
                if (detail !== undefined) body.detail = detail;
                t.domain.billing.createIntent = async () => {
                    throw new BillingCallError('Billing 409 billing.payments_closed', { status: 409, code: 'billing.payments_closed', body });
                };
                const r = await t.call('POST', '/api/v1/checkout', { user: fan, body: { plan_id: plan.id, provider: 'stripe' } });
                assert.strictEqual(r.status, 409, r.text);
                assert.strictEqual(r.json.code, 'vip.payments_closed');
                assert.strictEqual(r.json.detail, FALLBACK, `detail ${JSON.stringify(detail)}`);
                const res = await t.page(`/@${creator.username}/join`, { user: fan, method: 'POST', form: { _csrf: t.csrf(before), plan_id: plan.id, provider: 'stripe' } });
                assert.strictEqual(res.status, 303);
                const to = new URL(res.location, t.base);
                assert.strictEqual(to.searchParams.get('ok'), FALLBACK);
                assert.strictEqual(to.searchParams.get('error'), null);
                const after = (await t.page(`${to.pathname}${to.search}`, { user: fan })).text;
                assert.ok(after.includes(`<p class="notice" role="status">${FALLBACK}</p>`), 'the join page shows the plain sentence as a notice');
                assert.doesNotMatch(after, /class="join"|notice-error/);
            }
        } finally {
            t.domain.billing.createIntent = createIntent;
            t.billing.state.payments = { open: true };
            t.clock.advance(ttl + 1);
        }
    });

    test('the price form\'s example is $5', async () => {
        const d = await t.page('/dashboard', { user: creator });
        const no = await t.page(`/dashboard/plans/${plan.id}/price`, { user: creator, method: 'POST', form: { _csrf: t.csrf(d.text), price: 'five' } });
        assert.match(decodeURIComponent(new URL(no.location, t.base).searchParams.get('error')), /like 5\.00\./);
    });

    await run().finally(async () => await t.close());
})();
