'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const pages = fs.readFileSync(path.join(__dirname, '..', 'server/web/pages.js'), 'utf8');
assert.ok(pages.includes('Back creators with a membership on every OpenVibe site. Creators can offer one for their channel; developers can check one from their app.'));
assert.ok(!pages.includes('Back the creators you watch with a monthly membership'));
assert.ok(!pages.includes('A monthly plan from one creator'));
console.log('vip ui-notes-targets: pass');
