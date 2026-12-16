'use strict';
// A plan's benefits and perks are each said once (12-16, Codex's UI note #1282: the channel subscription listed "A
// subscriber badge next to your name in ayush1234's chat" and again "Subscriber badge" as the only perk).
const assert = require('assert');
const { benefitsAndPerks } = require('../server/web/pages');

const html = benefitsAndPerks({
    benefits: ["A subscriber badge next to your name in ayush1234's chat", 'Early access to clips'],
    perks: [{ key: 'badge', name: 'Subscriber badge' }],
});
assert.strictEqual((html.match(/subscriber badge/gi) || []).length, 1, `the badge once: ${html}`);
assert.ok(html.includes('<span class="perk-name">Subscriber badge</span>: next to your name in ayush1234&#39;s chat'), `the perk says where: ${html}`);
assert.ok(html.includes('<li>Early access to clips</li>'), 'other benefits stay');

const plain = benefitsAndPerks({ benefits: ['A monthly thank-you post'], perks: [{ key: 'emotes', name: 'Custom emotes' }] });
assert.ok(plain.includes('<li>A monthly thank-you post</li>') && plain.includes('<span class="perk-name">Custom emotes</span></li>'), 'unrelated ones are unchanged');
assert.strictEqual(benefitsAndPerks({ benefits: [], perks: [] }), '', 'nothing to say');
console.log('perks-once: a benefit that names a perk becomes where the perk shows');
