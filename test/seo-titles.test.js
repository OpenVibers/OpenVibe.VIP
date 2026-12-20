'use strict';
// M6-1 (layout slice; server/web/routes.js and server/agent-pages.js are held
// by #458): the layout fallback description is the one shared summary the
// home route already serves, and the default title leads with the searched
// words and carries the brand suffix instead of the em-dash brand-first form.
delete process.env.NODE_USE_ENV_PROXY;
process.env.NO_PROXY = '127.0.0.1,localhost';
const assert = require('assert');
const { createLayout, DEFAULT_DESCRIPTION } = require('../server/web/layout');
const pages = require('../server/web/pages');

const SHARED = 'Back creators with a membership on every OpenVibe site. Creators can offer one for their channel; developers can check one from their app.';
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const titleOf = (html) => decode((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
const metaOf = (html, name) => decode((html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) || [])[1] || '');

assert.strictEqual(pages.HOME_DESCRIPTION, SHARED, 'home route description is the shared summary');
assert.strictEqual(DEFAULT_DESCRIPTION, SHARED, 'layout DEFAULT_DESCRIPTION is the shared summary');
assert.ok(SHARED.length <= 160, `shared summary too long (${SHARED.length})`);

const layout = createLayout({ config: { baseUrl: 'https://openvibe.vip' } });
const html = String(layout.page({ canonicalPath: '/', robots: 'index,follow', body: '<p>x</p>' }));
assert.strictEqual(titleOf(html), 'Memberships across OpenVibe · OpenVibe.VIP', 'default title is searched-words first with the brand suffix');
assert.ok(titleOf(html).length <= 60, `default title too long (${titleOf(html).length})`);
assert.strictEqual(metaOf(html, 'og:title'), titleOf(html), 'og:title matches');
assert.strictEqual(metaOf(html, 'twitter:title'), titleOf(html), 'twitter:title matches');
assert.strictEqual(metaOf(html, 'description'), SHARED, 'default description is the shared summary');
assert.strictEqual(metaOf(html, 'og:description'), SHARED, 'og:description matches');
assert.strictEqual(metaOf(html, 'twitter:description'), SHARED, 'twitter:description matches');
assert.ok(html.includes(SHARED), 'ai-summary/WebPage JSON-LD carries the shared summary');

const titled = String(layout.page({ canonicalPath: '/x', robots: 'index,follow', title: 'Dashboard', body: '<p>x</p>' }));
assert.strictEqual(titleOf(titled), 'Dashboard · OpenVibe.VIP', 'a short title still carries the site suffix');

console.log('seo-titles: ok');
