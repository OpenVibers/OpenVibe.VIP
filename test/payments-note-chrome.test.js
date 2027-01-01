'use strict';
// Payments closed, in a real browser at 390 and 1280 px, dark and light: a creator page with two plans shows Shared's
// payments note (openvibe-shared/ov-payments-note, Shared #1012) once above the plans, with Billing's words and an h2
// under the page's h1, its two links a finger's size and inside the page, readable, no sideways scroll, no payment form:
// only each plan's "Join with Vibes you already have" (main #586), a finger's size.
// Billing not answering: Shared's own "we can't check" note, nothing said to be switched off. Open: the forms are back,
// no note. Without JavaScript the server's words stay where the note goes.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { boot } = require('./helpers/app');
if (!h.findChrome()) throw new Error('Chrome is required for payments-note-chrome');

const WORDS = { title: 'Test title from Billing', message: 'Test message from Billing, two sentences. The second one.' };
const UNKNOWN = 'We can’t check payments right now Nothing can be bought until we can, so nobody is charged. Try again in a few minutes.';

// What the page shows, measured in the page: the note, its heading, its links, the contrast of its words, the forms.
const MEASURE = `(() => {
    const notes = document.querySelectorAll('[data-payments="closed"]');
    const note = notes[0];
    const rgb = (c) => (c.match(/[\\d.]+/g) || []).slice(0, 3).map(Number);
    const lum = (c) => { const v = rgb(c).map((x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
    const bg = (n) => { for (; n; n = n.parentElement) { const c = getComputedStyle(n).backgroundColor; if (rgb(c).length === 3 && !/rgba\\(.*,\\s*0\\)$/.test(c)) return c; } return 'rgb(255,255,255)'; };
    let ratio = null, box = null, links = null, heading = null;
    if (note) {
        const p = note.querySelector('p');
        const a = lum(getComputedStyle(p).color), b = lum(bg(p));
        ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        const r = note.getBoundingClientRect(); box = { left: r.left, right: r.right };
        links = [...note.querySelectorAll('a')].map((x) => { const q = x.getBoundingClientRect(); return { text: x.innerText.trim(), h: q.height, left: q.left, right: q.right }; });
        const hd = note.querySelector('h2, h3'); heading = hd ? hd.tagName.toLowerCase() : null;
    }
    return JSON.stringify({
        count: notes.length, ratio, box, links, heading,
        text: note ? [...note.querySelectorAll('h2, h3, p')].map((x) => x.innerText.trim()).join(' ') : null,
        shared: !!(note && note.querySelector('.ov-paynote')), styled: !!(note && note.querySelector('.ov-paynote') && getComputedStyle(note.querySelector('.ov-paynote')).display === 'grid'),
        off: note ? [...note.querySelectorAll('.ov-paynote-off li')].map((x) => x.innerText.trim()) : null,
        forms: document.querySelectorAll('form.join:not(.join-vibes)').length,
        vibes: [...document.querySelectorAll('form.join-vibes button')].map((x) => x.getBoundingClientRect().height),
        shut: [...document.querySelectorAll('.plan p.muted')].filter((x) => x.innerText.trim() === 'Joining is closed for now.').length,
        wide: document.documentElement.scrollWidth - window.innerWidth,
        mode: document.documentElement.getAttribute('data-theme-mode') || 'dark',
    });
})()`;

(async () => {
    const t = await boot();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-paynote-'));
    const browser = await h.launch({ tmpDir: tmp });
    const ttl = t.config.billing.ratesTtlMs;
    const creator = t.network.newUser('paula', { role: 'streamer' });
    const fan = t.network.newUser('quinn');
    for (const [name, tier] of [['Club', 1], ['Inner circle', 2]]) {
        const r = await t.call('POST', '/api/v1/plans', { user: creator, body: { name, benefits: ['A badge'], tier, publish: true } });
        assert.ok(r.status < 300, r.text);
        if (tier > 1) assert.strictEqual((await t.call('PATCH', `/api/v1/plans/${r.json.plan.id}`, { user: creator, body: { price_cents: 1500 } })).status, 200);
    }
    const turn = (payments, { down = false } = {}) => { t.billing.state.payments = payments; t.billing.state.down = down; t.clock.advance(ttl + 1); };
    const seen = [];
    async function look(state, width, theme, { js = true } = {}) {
        const p = await h.openPage(browser, await browser.newContext(), { width, height: 900, js });
        try {
            await p.send('Network.setCookie', { name: 'ov_token', value: t.network.signUser(fan), url: t.base });
            if (theme) await p.send('Network.setCookie', { name: 'ov_theme_id', value: theme, url: t.base });
            await p.goto(`${t.base}/@${creator.username}`);
            if (js) await p.evaluate('new Promise((r) => setTimeout(r, 300))');   // no timers on a page without scripts
            const m = JSON.parse(await p.evaluate(MEASURE));
            // A boost swap wires the page again: the note is drawn once, not stacked.
            if (js) m.again = await p.evaluate(`(document.dispatchEvent(new Event('ov:boost:load')), document.dispatchEvent(new Event('ov:boost:load')), document.querySelectorAll('.ov-paynote').length)`);
            const where = `${state} ${width}px ${m.mode}${js ? '' : ' no-js'}`;
            assert.ok(m.wide <= 0, `${where}: scrolls sideways by ${m.wide}px`);
            for (const l of m.links || []) assert.ok(l.h >= 44 && l.left >= 0 && l.right <= width, `${where}: ${l.text} is ${l.h}px tall, ${l.left}-${l.right}`);
            if (m.box) assert.ok(m.box.left >= 0 && m.box.right <= width, `${where}: the note is inside the page`);
            if (m.ratio != null) assert.ok(m.ratio >= 4.5, `${where}: contrast ${m.ratio}`);
            seen.push(`${where}${m.ratio ? ` ${m.ratio.toFixed(1)}:1` : ''}`);
            return { m, where };
        } finally { await p.close(); }
    }
    try {
        for (const width of [390, 1280]) {
            for (const theme of [null, 'daylight']) {
                turn({ open: false, ...WORDS });
                const closed = await look('closed', width, theme);
                assert.ok(closed.m.shared && closed.m.styled, `${closed.where}: Shared's note with its look, not VIP's words`);
                assert.strictEqual(closed.m.count, 1, `${closed.where}: one note for the two plans`);
                assert.strictEqual(closed.m.again, 1, `${closed.where}: drawn once after two boost loads`);
                assert.strictEqual(closed.m.text, `${WORDS.title} ${WORDS.message}`, `${closed.where}: Billing's words`);
                assert.strictEqual(closed.m.heading, 'h2', `${closed.where}: a heading under the page's h1`);
                assert.deepStrictEqual(closed.m.off, ['Cards', 'PayPal', 'Crypto'], `${closed.where}: what is switched off`);
                assert.deepStrictEqual(closed.m.links.map((l) => l.text), ['Read the code', 'Report a bug'], `${closed.where}: the note's two links`);
                assert.ok(closed.m.forms === 0 && closed.m.shut === 2, `${closed.where}: no payment form, each plan says it is closed`);
                assert.ok(closed.m.vibes.length === 2 && closed.m.vibes.every((x) => x >= 44), `${closed.where}: each plan's Vibes join, a finger's size: ${closed.m.vibes}`);

                turn({ open: true }, { down: true });
                const away = await look('billing-away', width, theme);
                assert.ok(away.m.shared, `${away.where}: Shared's note`);
                assert.strictEqual(away.m.text, UNKNOWN, `${away.where}: Shared's own words when Billing sent none`);
                assert.deepStrictEqual(away.m.off, [], `${away.where}: nothing said to be switched off`);
                assert.ok(away.m.forms === 0 && away.m.vibes.length === 0, `${away.where}: no join form, no Vibes join`);

                turn({ open: true });
                const open = await look('open', width, theme);
                assert.ok(open.m.count === 0 && open.m.forms === 2 && open.m.vibes.length === 0, `${open.where}: both forms are back, no note`);
            }
        }
        // Without JavaScript the server's words stay where the note goes.
        turn({ open: false, ...WORDS });
        const plain = await look('closed', 390, null, { js: false });
        assert.ok(!plain.m.shared && plain.m.count === 1, `${plain.where}: the server's words`);
        assert.strictEqual(plain.m.text, `${WORDS.title} ${WORDS.message}`, `${plain.where}: Billing's words`);
        assert.ok(seen.some((s) => / light/.test(s)), 'the light theme was painted');
        console.log('payments-note-chrome: ok\n  ' + seen.join('\n  '));
    } finally { await browser.close(); await t.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
