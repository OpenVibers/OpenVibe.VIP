'use strict';
const assert = require('assert');
const { boot, harness } = require('./helpers/app');
const { test, run } = harness('vip-mcp-card');
test('MCP discovery card answers for an anonymous agent', async () => {
    const t = await boot();
    try {
        const r = await t.call('GET', '/.well-known/mcp.json', { token: null });
        assert.strictEqual(r.status, 200, r.text);
        assert.match(r.headers.get('content-type') || '', /json/);
        assert.strictEqual(r.json.network, 'OpenVibe');
        assert.ok(r.json.servers.some((s) => /openvibe\.services\/mcp/.test(s.url)));
        assert.match(r.json.auth, /Reading needs nothing/);
    } finally { await t.close(); }
});
void run();
