'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const pages = fs.readFileSync(path.join(__dirname, '..', 'server/web/pages.js'), 'utf8');
assert.ok(pages.includes('Creators can offer one for their channel; developers can check a membership from their own app.'));
assert.ok(!pages.includes('Back the creators you watch with a monthly membership'));
assert.ok(!pages.includes('A monthly plan from one creator'));
console.log('vip ui-notes-targets: pass');
