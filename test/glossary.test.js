'use strict';
/**
 * OpenVibe.VIP's glossary (plan-link-graph-1218 piece 7): a per-site, indexable glossary built from the
 * network term registry, keeping only terms whose official page is on openvibe.vip, with DefinedTerm
 * JSON-LD, JSON at /api/glossary, Markdown twin and sitemap/llms discovery; an unavailable registry shows
 * an honest empty state with no-store.
 */
const assert = require('assert');
const { boot } = require('./helpers/app');

const TERMS = {
    version: '2026-12-19.1',
    terms: [
        { id: 'site:vip', label: 'OpenVibe.VIP', aliases: ['VIP'], url: 'https://openvibe.vip/', summary: 'Creator memberships across OpenVibe', site: 'vip', kind: 'site', sameAs: 'https://www.wikidata.org/wiki/Q1' },
        { id: 'plans', label: 'Creator plans', aliases: ['plans'], url: 'https://openvibe.vip/u/usr_test/plans/gold', summary: 'Versioned plan terms and perks.', site: 'vip', kind: 'page' },
        { id: 'updates', label: 'What shipped', url: 'https://openvibe.vip/updates', site: 'vip', kind: 'page' },
        { id: 'bad-sameas', label: 'Bad sameAs', url: 'https://openvibe.vip/terms', summary: 'Terms of service.', site: 'vip', kind: 'page', sameAs: 'http://insecure.example/x' },
        { id: 'live', label: 'OpenVibe.Live', url: 'https://openvibe.live/', summary: 'A live site.', site: 'live', kind: 'site' },
        { id: 'bad-js', label: 'Bad JS', url: 'javascript:alert(1)', summary: 'x', site: 'vip' },
        { id: 'bad-http', label: 'Insecure', url: 'http://openvibe.vip/x', summary: 'x', site: 'vip' },
        { id: 'other', label: 'Other vip', url: 'https://vip.example/x', summary: 'x', site: 'vip' },
        { id: 'site:vip', label: 'Duplicate', url: 'https://openvibe.vip/', summary: 'dupe', site: 'vip' },
    ],
};

function termsFetch({ status = 200, payload = TERMS, calls } = {}) {
    return async (url, init) => {
        const raw = String(url);
        if (raw.includes('/api/v1/terms')) {
            if (calls) calls.push(raw);
            return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
        }
        return globalThis.fetch(url, init);
    };
}

(async () => {
    const calls = [];
    const t = await boot({ fetchImpl: termsFetch({ calls }) });
    try {
        const api = await t.call('GET', '/api/glossary');
        assert.strictEqual(api.status, 200);
        assert.match(api.headers.get('content-type') || '', /^application\/json/);
        assert.match(api.headers.get('cache-control') || '', /^public, max-age=300$/);
        const j = api.json;
        assert.strictEqual(j.version, TERMS.version);
        assert.deepStrictEqual(j.terms.map((x) => x.label), ['Bad sameAs', 'Creator plans', 'OpenVibe.VIP', 'What shipped']);
        assert.deepStrictEqual(j.terms.find((x) => x.label === 'OpenVibe.VIP'), {
            id: 'site:vip', label: 'OpenVibe.VIP', summary: 'Creator memberships across OpenVibe',
            url: 'https://openvibe.vip/', site: 'vip', kind: 'site', sameAs: 'https://www.wikidata.org/wiki/Q1',
        });
        assert.strictEqual(j.terms.find((x) => x.label === 'What shipped').summary, 'Official page on the OpenVibe network.');
        assert.ok(!('sameAs' in j.terms.find((x) => x.label === 'Bad sameAs')), 'an insecure sameAs is dropped');
        const all = JSON.stringify(j);
        assert.ok(!all.includes('OpenVibe.Live') && !all.includes('javascript:') && !all.includes('insecure') && !all.includes('vip.example') && !all.includes('Duplicate'),
            'other hosts, non-https targets and duplicates never reach the glossary');
        assert.strictEqual(calls.length, 1, 'the first request reads the registry once');

        const page = await t.page('/glossary');
        assert.strictEqual(page.status, 200);
        assert.ok(page.text.includes('<link rel="canonical" href="http://vip.test/glossary">'), 'canonical');
        assert.match(page.text, /<meta name="robots" content="index,follow">/);
        assert.ok(page.text.includes('<h1>OpenVibe.VIP glossary</h1>') && page.text.includes('The OpenVibe terms whose official page lives on OpenVibe.VIP'), 'page heading');
        assert.ok(page.text.includes('href="https://openvibe.vip/u/usr_test/plans/gold"') && page.text.includes('Versioned plan terms and perks.'), 'term link and summary rendered');
        assert.ok(!page.text.includes('OpenVibe.Live') && !page.text.includes('javascript:') && !page.text.includes('vip.example'), 'no out-of-scope or unsafe term rendered');
        const ld = [...page.text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1])).flatMap((b) => (Array.isArray(b) ? b : b['@graph'] || [b]));
        const set = ld.find((x) => x['@type'] === 'DefinedTermSet');
        assert.ok(set, 'DefinedTermSet JSON-LD');
        assert.strictEqual(set.url, 'http://vip.test/glossary');
        assert.strictEqual(set.hasDefinedTerm.length, 4);
        const vip = set.hasDefinedTerm.find((x) => x.name === 'OpenVibe.VIP');
        assert.ok(vip && vip.url === 'https://openvibe.vip/' && vip.sameAs === 'https://www.wikidata.org/wiki/Q1');
        const bad = set.hasDefinedTerm.find((x) => x.name === 'Bad sameAs');
        assert.ok(bad && !('sameAs' in bad), 'only a safe https sameAs is in JSON-LD');
        assert.strictEqual(calls.length, 1, 'the page shares the cached registry read');

        const sitemap = await t.page('/sitemap.xml');
        assert.ok(sitemap.text.includes('<loc>http://vip.test/glossary</loc>'), 'sitemap lists /glossary');
        const llms = await t.page('/llms.txt');
        assert.ok(llms.text.includes('http://vip.test/glossary.md'), 'llms names the glossary twin');
        const full = await t.page('/llms-full.txt');
        assert.ok(full.text.includes('OpenVibe.VIP glossary') && full.text.includes('/glossary'), 'llms-full describes the glossary');
        const twin = await t.page('/glossary.md');
        assert.strictEqual(twin.status, 200, twin.text.slice(0, 120));
        assert.ok(twin.text.toLowerCase().includes('glossary') && twin.text.includes('OpenVibe.VIP'), 'Markdown twin renders the glossary');
    } finally { await t.close(); }

    const failCalls = [];
    const down = await boot({ fetchImpl: termsFetch({ status: 503, payload: { error: 'down' }, calls: failCalls }) });
    try {
        const page = await down.page('/glossary');
        assert.strictEqual(page.status, 200);
        assert.ok(page.text.includes('The glossary is being rebuilt from the OpenVibe term registry.'), 'honest empty state');
        assert.ok(!page.text.includes('hasDefinedTerm'), 'no invented DefinedTerm entries');
        assert.strictEqual(page.cacheControl, 'private, no-store');
        const api = await down.call('GET', '/api/glossary');
        assert.strictEqual(api.status, 200);
        assert.deepStrictEqual(api.json, { version: null, terms: [] });
        assert.strictEqual(api.headers.get('cache-control'), 'no-store');
        assert.strictEqual(failCalls.length, 1, 'a failed registry read is not hammered on every request');
        console.log('glossary: VIP serves registry terms only from openvibe.vip, with JSON-LD, JSON API, twin and sitemap/llms; unavailable registry is empty and uncached');
    } finally { await down.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
