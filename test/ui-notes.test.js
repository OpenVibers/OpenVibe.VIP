'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot } = require('./helpers/app');

(async () => {
    const t = await boot();
    try {
        const creator = t.network.newUser('lena', { role: 'streamer' });
        const dashboard = await t.page('/dashboard', { user: creator });
        assert.match(dashboard.text, /<summary>New plan<\/summary>/);
        assert.match(dashboard.text, /<summary>New perk<\/summary>/);
        assert.match(dashboard.text, /<summary>Gate a resource<\/summary>/);
        assert.match(dashboard.text, /<label class="check"><input type="checkbox" name="publish" value="1"> Publish now<\/label>/);

        const home = await t.page('/');
        assert.match(home.text, />Your memberships<\/a>/);
        const me = await t.page('/me');
        assert.match(me.text, /<a class="button button-quiet" href="\/#creators">Browse creators<\/a>/);

        const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'vip.css'), 'utf8');
        assert.match(css, /@media \(pointer: coarse\) \{[\s\S]*details\.card > summary::after \{[^}]*top: -10px; bottom: -10px/);
        assert.match(css, /@media \(pointer: coarse\) \{[\s\S]*form label\.check \{ min-height: 44px; \}/);
        console.log('ui-notes: VIP dashboard targets and guest memberships are fixed');
    } finally {
        await t.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
