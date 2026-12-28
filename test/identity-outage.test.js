'use strict';
/**
 * While Network cannot say the creators' names (a timeout, a 429 or a 5xx), the home, the sitemap,
 * /llms-full.txt and the home's Markdown twin answer a short no-store 503 instead of an empty list,
 * the hour-long /llms-full.txt copy is not written from it, and they list the creators again once
 * Network answers. The member's own page keeps working.
 */
const assert = require('assert');
const { boot, harness } = require('./helpers/app');
const { createDirectoryIdentity } = require('../server/directory-identity');

const { test, run } = harness('identity outage');

(async () => {
    const t = await boot();
    const creator = t.network.newUser('dana', { role: 'streamer' });
    const member = t.network.newUser('mika');
    const stable = `/u/${creator.subject}`;
    const get = async (path, headers = {}) => {
        const res = await fetch(t.base + path, { headers, redirect: 'manual' });
        return { status: res.status, cacheControl: res.headers.get('cache-control'), text: await res.text() };
    };

    test('names() says a batch did not come back, and an empty list is not an outage', async () => {
        const config = { network: { internalUrl: 'http://net.test' }, oauth: { clientId: 'vip', clientSecret: 'shh' } };
        const fetchImpl = async (url) => {
            if (url.endsWith('/oauth/token')) return new Response(JSON.stringify({ access_token: 'x', token_type: 'Bearer', expires_in: 300 }), { status: 200 });
            return new Response('{}', { status: 429 });
        };
        const dir = createDirectoryIdentity(config, { fetchImpl });
        const down = await dir.names([creator.subject]);
        assert.strictEqual(down.size, 0);
        assert.strictEqual(down.unavailable, true, 'a 429 marks the answer unavailable');
        const none = await dir.names([]);
        assert.ok(!none.unavailable, 'no subjects asked is no outage');
    });

    test('the home, the sitemap, llms-full and the home twin answer 503 no-store while names are down', async () => {
        const res = await t.call('POST', '/api/v1/plans', { user: creator, body: { name: 'Backstage', description: 'First description', publish: true } });
        assert.strictEqual(res.status, 201, res.text);
        const paid = await t.billing.pay(member.subject, creator.subject);
        await t.deliverAll(paid.events);

        t.network.identity.down = true;
        try {
            for (const path of ['/', '/sitemap.xml', '/llms-full.txt', '/index.md']) {
                const out = await get(path);
                assert.strictEqual(out.status, 503, `${path} answers 503, got ${out.status}: ${out.text.slice(0, 120)}`);
                assert.strictEqual(out.cacheControl, 'no-store', `${path} is not kept`);
                assert.ok(!out.text.includes('No creator has published a plan here yet'), `${path} does not say there are no creators`);
            }
            // The member's own page stays tolerant: their membership is still listed.
            const me = await t.page('/me', { user: member });
            assert.strictEqual(me.status, 200, me.text.slice(0, 200));
        } finally { t.network.identity.down = false; }

        // Once Network answers, the same addresses list the creator, and llms-full was not cached empty.
        const home = await get('/');
        assert.strictEqual(home.status, 200);
        assert.ok(home.text.includes(`href="${stable}"`), 'the home lists the creator again');
        const sitemap = await get('/sitemap.xml');
        assert.ok(sitemap.text.includes(`http://vip.test${stable}`), 'the sitemap lists the creator again');
        const full = await get('/llms-full.txt');
        assert.strictEqual(full.status, 200);
        assert.ok(full.text.includes(`URL: http://vip.test${stable}\n`), 'llms-full lists the creator within the hour');
    });

    await run().finally(async () => await t.close());
})();
