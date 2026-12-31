'use strict';
/**
 * Stand-ins for the services VIP talks to, each on a random port with a real RS256 key pair.
 *
 *   startNetwork()        JWKS, client-credentials token endpoint (scope → cap), user JWTs
 *                         (signUser)
 *   startBilling(net, clock)  the parts of OpenVibe.Billing VIP uses — intents, credit subscriptions,
 *                         cancel, subscriptions list/get, entitlements, rates, health — with
 *                         Billing's rules that matter here (service token audience + capability,
 *                         Idempotency-Key replay, self-dealing, one subscription per pair, periods
 *                         on the injected clock), plus the envelopes Billing would publish for each
 *                         change (grant, renew, cancel, expire, refund) so tests deliver them
 */
const http = require('http');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { serviceAuth, ids } = require('openvibe-contracts');

const DAY = 86_400_000;

function listen(server) {
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}
function readBody(req) {
    return new Promise((resolve) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => resolve(Buffer.concat(c).toString('utf8'))); });
}
const send = (res, status, obj) => { res.writeHead(status, { 'Content-Type': status >= 400 ? 'application/problem+json' : 'application/json' }); res.end(JSON.stringify(obj)); };

async function startNetwork() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const grants = [];
    const users = new Map();
    const aliases = new Map();
    // legacyGate is opt-in. Tests that set it model the public contract of Network's resolver,
    // not the registry write paths or the production evidence behind a continuity marker.
    const identity = { users, aliases, reused: new Set(), calls: [], down: false, legacy: null, project: null, legacyGate: null, faults: {} };
    // The sign-in codes Network issued (openvibe-sdk/sso exchanges one with the PKCE verifier): code → tokens.
    const codes = new Map();
    let issuer = 'http://network.test';
    let n = 0;

    function signService({ sub = 'svc:live', aud = ['openvibe.vip'], cap = [], expSec = 300 } = {}) {
        const now = Math.floor(Date.now() / 1000);
        return serviceAuth.signServiceToken({ iss: issuer, sub, actor_type: 'service', aud, cap, iat: now, exp: now + expSec, jti: crypto.randomBytes(8).toString('hex') }, privatePem);
    }
    function signUser(u) {
        return jwt.sign({ sub: String(++n), subject_id: u.subject, username: u.username, display_name: u.display_name || u.username, role: u.role || 'user' },
            privatePem, { algorithm: 'RS256', issuer, expiresIn: '1h' });
    }
    function newUser(username, { role = 'user' } = {}) {
        const subject = ids.newId('user');
        const user = { networkId: users.size + 1, subject, username, display_name: username[0].toUpperCase() + username.slice(1), role };
        users.set(subject, user);
        return user;
    }

    function failIdentity(res, key) {
        const fault = identity.faults[key];
        if (!fault) return false;
        if (fault.hang) return true;
        if (fault.disconnect) {
            res.destroy();
        } else if (fault.raw != null) {
            res.writeHead(fault.status, { 'Content-Type': 'application/json' });
            res.end(fault.raw);
        } else {
            send(res, fault.status, fault.body || {});
        }
        return true;
    }

    const server = http.createServer(async (req, res) => {
        const raw = await readBody(req);
        if (req.url.startsWith('/internal/identity/')) {
            const token = serviceAuth.verifyServiceToken(String(req.headers.authorization || '').slice(7), { publicKey: publicPem, issuer, audience: 'openvibe.network' });
            if (!token.ok || !token.claims.cap.includes('identity.subject.resolve')) return send(res, 403, {});
            identity.calls.push(req.url);
            if (identity.down) return send(res, 503, {});
            if (req.url.startsWith('/internal/identity/resolve?legacy_username=') && req.method === 'GET') {
                if (failIdentity(res, 'legacy')) return;
                const name = new URL(req.url, issuer).searchParams.get('legacy_username').toLowerCase();
                const u = [...users.values()].find(u => u.username.toLowerCase() === name) || users.get(aliases.get(name));
                const gate = identity.legacyGate;
                if (!u || u.deleted || u.banned || identity.reused.has(name) ||
                    (gate && (!gate.continuous.has(name) || (gate.renamesEnabled && !gate.reconciled)))) {
                    return send(res, 404, { code: 'identity.subject_not_found', detail: 'no subject for that id' });
                }
                const data = { network_id: u.networkId, subject_id: u.subject, current: u.username.toLowerCase(), renamed: name !== u.username.toLowerCase(), legacy_link: true };
                return send(res, 200, identity.legacy ? identity.legacy(data) : data);
            }
            if (req.url === '/internal/identity/resolve-batch' && req.method === 'POST') {
                if (failIdentity(res, 'projection')) return;
                const results = Object.fromEntries((JSON.parse(raw).subject_ids || []).map(s => {
                    const u = users.get(s);
                    if (!u) return [s, null];
                    const data = { subject: { type: 'user', id: s }, network_user_id: u.networkId, username: u.username.toLowerCase(),
                        display_name: u.display_name, deleted: !!u.deleted, banned: !!u.banned };
                    return [s, identity.project ? identity.project(data) : data];
                }));
                return send(res, 200, { results });
            }
        }
        if (req.url === '/api/.well-known/jwks') return send(res, 200, { public_key: publicPem, algorithm: 'RS256' });
        if (req.url === '/oauth/token' && req.method === 'POST') {
            if (failIdentity(res, 'oauth')) return;
            // The Network takes the token grant as JSON (openvibe-sdk/sso) or as a form (the service clients).
            const body = raw.trim().startsWith('{') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
            grants.push(body);
            if (body.client_secret !== 'shh') return send(res, 401, { error: 'invalid_client' });
            // A sign-in's code: the Network answers invalid_grant for a code it never issued.
            if (body.grant_type === 'authorization_code') {
                const c = codes.get(String(body.code || ''));
                if (!c) return send(res, 400, { error: 'invalid_grant', error_description: 'unknown or expired code' });
                codes.delete(String(body.code));
                return send(res, 200, { access_token: c.access_token, refresh_token: c.refresh_token || null, token_type: 'Bearer', expires_in: 300 });
            }
            const cap = String(body.scope || '').split(/\s+/).filter(Boolean);
            return send(res, 200, { access_token: signService({ sub: `svc:${body.client_id}`, aud: [body.audience], cap }), token_type: 'Bearer', expires_in: 300 });
        }
        if (req.url === '/internal/subject-assertions' && req.method === 'POST') {
            // The mint route (ADR-003, the 2026-11-06 amendment): a first-party service hands over the
            // person's own token and gets back a 60-second assertion naming the person.
            const v = serviceAuth.verifyServiceToken(String(req.headers.authorization || '').slice(7), { publicKey: publicPem, issuer, audience: 'openvibe.network' });
            if (!v.ok) return send(res, 401, { code: v.code });
            if (!/^svc:[a-z][a-z0-9-]{1,39}$/.test(String(v.claims.sub || ''))) return send(res, 403, { code: 'assertion.not_a_service' });
            const body = JSON.parse(raw || '{}');
            if (!body.user_token) return send(res, 401, { code: 'assertion.no_user_token' });
            let claims;
            try { claims = jwt.verify(String(body.user_token), publicPem, { issuer }); } catch { return send(res, 401, { code: 'assertion.invalid_user_token' }); }
            const subject = claims.subject_id;
            if (body.subject && body.subject !== subject) return send(res, 403, { code: 'assertion.subject_mismatch' });
            const audience = Array.isArray(body.audience) ? body.audience : [body.audience];
            const forServices = [...new Set([v.claims.sub, ...(Array.isArray(body.for) ? body.for : [])])];
            const jti = `as_${crypto.randomBytes(8).toString('hex')}`;
            const now = Math.floor(Date.now() / 1000);
            const b64 = (b) => Buffer.from(b).toString('base64url');
            const header = b64(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: 'ov-network-assertion-1' }));
            const payload = b64(JSON.stringify({ iss: issuer, sub: subject, aud: audience, act: v.claims.sub, for: forServices, jti, iat: now, exp: now + 60 }));
            return send(res, 200, { assertion: `${header}.${payload}.${b64('signed')}`, subject, audience: body.audience, act: v.claims.sub, for: forServices, jti, expires_in: 60 });
        }
        send(res, 404, { error: 'not found' });
    });
    const url = await listen(server);
    issuer = url;
    /** A sign-in code the stand-in Network accepts: the code the browser comes back with. */
    function issueCode({ access_token = null, refresh_token = 'refresh_test' } = {}) {
        const code = `code_${crypto.randomBytes(8).toString('hex')}`;
        codes.set(code, { access_token: access_token || signUser({ subject: 'usr_test', username: 'someone' }), refresh_token });
        return code;
    }
    return { url, publicPem, signService, signUser, newUser, grants, issueCode, identity, aliases, close: () => new Promise((r) => server.close(r)) };
}

/**
 * Billing stub. Periods are 30 days on `clock.now()`. Each mutation returns the envelopes Billing
 * would emit; tests deliver them (or not, to simulate loss).
 */
async function startBilling(network, clock) {
    const subs = new Map();          // id → sub
    const periods = [];              // { sub_id, subject, scope, starts, ends, revoked, txn }
    const idem = new Map();
    const calls = [];
    // payments: Billing's `payments` (OpenVibe.Billing #525); a test closes it with { open: false, title, message }.
    const state = { down: false, frozen: false, credit: new Map(), tiers: new Map(), payments: { open: true } };   // tiers: creator → Map(tier → { price_cents, status })
    /** Billing's tier price (contracts 0.201.0): a row, else tier 1 at the default 500 (OpenVibe.Billing #528); [status, code] when not for sale. */
    function tierPrice(creator, tier) {
        const row = (state.tiers.get(creator) || new Map()).get(tier);
        if (row) return row.status === 'active' ? row.price_cents : [409, 'billing.tier_archived'];
        return tier === 1 ? 500 : [422, 'billing.tier_unknown'];
    }
    const now = () => clock.now();
    const iso = (ms) => new Date(ms).toISOString();
    let seq = 0;
    const nextId = (p) => `${p}_${ids.ulid(now())}${(++seq).toString(36)}`.slice(0, 40);

    const pairKey = (a, b) => `${a}:${b}`;
    const byPair = (a, b) => [...subs.values()].find((s) => s.subscriber === a && s.streamer === b) || null;
    function entitlement(subject, scope) {
        const t = now();
        const live = periods.filter((p) => p.subject === subject && p.scope === scope && !p.revoked && p.starts <= t && p.ends > t);
        let exp = live.length ? Math.max(...live.map((p) => p.ends)) : null;
        if (exp) {
            for (;;) {
                const next = periods.filter((p) => p.subject === subject && p.scope === scope && !p.revoked && p.starts <= exp && p.ends > exp);
                if (!next.length) break;
                exp = Math.max(...next.map((p) => p.ends));
            }
        }
        const s = byPair(subject, scope);
        return {
            subject: { type: 'user', id: subject }, streamer: { type: 'user', id: scope }, kind: 'channel_subscription', active: !!exp, expires_at: exp ? iso(exp) : null,
            tier: s ? s.tier || 1 : null,
            subscription: s ? { id: s.id, status: s.status, auto_renew: s.auto_renew, cancel_at_period_end: s.cancel_at_period_end, provider: s.provider } : null,
        };
    }
    const present = (s) => ({
        id: s.id, subscriber: { type: 'user', id: s.subscriber }, streamer: { type: 'user', id: s.streamer }, tier: s.tier || 1, provider: s.provider,
        status: s.status, auto_renew: s.auto_renew, cancel_at_period_end: s.cancel_at_period_end, price_cents: s.price_cents || 500,
        current_period_end: s.current_period_end, created_at: s.created_at, updated_at: s.updated_at, legacy_live_id: s.legacy_live_id ?? null,
    });
    function envelope(type, subject, payload) {
        return {
            event_id: ids.newId('event', now()), event_type: type, version: 1, source: 'billing', actor: { type: 'service', id: 'billing' },
            timestamp: iso(now()), priority: 'important', visibility: 'internal', subject, payload,
        };
    }
    const entEvent = (member, creator, reason, extra = {}) => envelope('billing.entitlement.changed', { type: 'entitlement', id: `${member}:channel_subscription:${creator}` }, { ...entitlement(member, creator), reason, ...extra });

    /** Pay one period (grant or renew). Returns { sub, events }. */
    function pay(member, creator, { provider = 'credit', autoRenew = true, legacyLiveId = null, tier = null, priceCents = null } = {}) {
        const t = now();
        let s = byPair(member, creator);
        const renewal = !!(s && s.status === 'active');
        const start = s && s.current_period_end && Date.parse(s.current_period_end) > t ? Date.parse(s.current_period_end) : t;
        const end = start + 30 * DAY;
        const txn = nextId('txn');
        if (!s) {
            s = { id: nextId('sub'), subscriber: member, streamer: creator, provider, created_at: iso(t), legacy_live_id: legacyLiveId };
            subs.set(s.id, s);
        }
        Object.assign(s, { status: 'active', auto_renew: autoRenew, cancel_at_period_end: false, current_period_end: iso(end), updated_at: iso(t) });
        if (tier != null) Object.assign(s, { tier, price_cents: priceCents || s.price_cents || 500 });
        periods.push({ sub_id: s.id, subject: member, scope: creator, starts: start, ends: end, revoked: false, txn });
        return { sub: s, txn, events: [envelope('billing.transaction.settled', { type: 'transaction', id: txn }, { transaction_id: txn, type: 'subscription', from_subject: member, to_subject: creator }), entEvent(member, creator, renewal ? 'renewed' : 'granted', { transaction_id: txn })] };
    }
    function cancel(id) {
        const s = subs.get(id);
        s.cancel_at_period_end = true; s.auto_renew = false; s.updated_at = iso(now());
        return { sub: s, events: [envelope('billing.subscription.canceled', { type: 'subscription', id }, { subscription: present(s), provider_sync: 'not_needed' })] };
    }
    /** The renewal sweep for one subscription whose period ended without renewal. */
    function expire(id, status = 'canceled') {
        const s = subs.get(id);
        s.status = status; s.auto_renew = false; s.updated_at = iso(now());
        return { sub: s, events: [entEvent(s.subscriber, s.streamer, status)] };
    }
    /** Refund the latest period's payment: revokes it. */
    function refund(member, creator) {
        const s = byPair(member, creator);
        const p = [...periods].reverse().find((x) => x.sub_id === s.id && !x.revoked);
        p.revoked = true;
        const left = periods.filter((x) => x.sub_id === s.id && !x.revoked && x.ends > now());
        if (!left.length) { s.status = 'expired'; s.current_period_end = iso(now()); s.auto_renew = false; }
        const rtx = nextId('txn');
        return {
            sub: s,
            events: [
                envelope('billing.transaction.reversed', { type: 'transaction', id: rtx }, { transaction_id: rtx, type: 'refund', from_subject: creator, to_subject: member, reverses_txn: p.txn, entitlements_revoked: 1 }),
                entEvent(member, creator, 'refund', { revoked_period: { starts_at: iso(p.starts), ends_at: iso(p.ends) } }),
            ],
        };
    }

    function auth(req, cap) {
        const v = serviceAuth.verifyServiceToken(String(req.headers.authorization || '').slice(7), { publicKey: network.publicPem, issuer: network.url, audience: 'openvibe.billing' });
        if (!v.ok) return [401, { code: v.code }];
        if (cap && !(v.claims.cap || []).includes(cap)) return [403, { code: 'capability.denied', detail: `${cap} not granted` }];
        return null;
    }

    const server = http.createServer(async (req, res) => {
        const raw = await readBody(req);
        const u = new URL(req.url, 'http://x');
        const p = u.pathname;
        calls.push({ method: req.method, path: p, query: Object.fromEntries(u.searchParams), key: req.headers['idempotency-key'] || null, body: raw ? JSON.parse(raw) : null, assertion: req.headers['x-ov-subject-assertion'] || null });
        if (p === '/api/health') return state.down ? send(res, 503, { ok: false }) : send(res, 200, { ok: true });
        if (state.down) { req.socket.destroy(); return undefined; }
        const need = (cap) => { const e = auth(req, cap); if (e) { send(res, e[0], e[1]); return false; } return true; };
        const body = raw ? JSON.parse(raw) : {};
        const replay = () => { const k = req.headers['idempotency-key']; if (k && idem.has(k)) { const r = idem.get(k); send(res, r.status, r.body); return true; } return false; };
        const store = (status, out) => { const k = req.headers['idempotency-key']; if (k) idem.set(k, { status, body: out }); send(res, status, out); };

        if (p === '/api/v1/rates' && req.method === 'GET') {
            // ratesGate: a promise that holds the answer (as it was when asked) back, the way a slow Billing would.
            const payments = state.payments; const open = payments.open === true;
            if (state.ratesGate) await state.ratesGate;
            return send(res, 200, { currency: 'vibes-bits', subscription: { price_cents: 500, streamer_share_pct: 70, site_route_fee_pct: 10, period_days: 30 }, payments, providers: { powerchat: open, stripe: open } });
        }
        if (p === '/api/v1/intents' && req.method === 'POST') {
            if (!need('billing.intent.create')) return undefined;
            // Billing refuses before its idempotency store, so the same key works the day payments open.
            if (state.payments.open !== true) return send(res, 409, { code: 'billing.payments_closed', detail: 'We\u2019re not taking payments yet: OpenVibe is still being built. Nothing was charged.', details: { payments: state.payments } });
            if (replay()) return undefined;
            if (body.subject.id === body.streamer.id) return send(res, 422, { code: 'billing.self_dealing' });
            if (!['powerchat', 'stripe'].includes(body.provider)) return send(res, 409, { code: 'billing.provider_disabled' });
            const tier = Number(body.tier || 1);
            const price = tierPrice(body.streamer.id, tier);
            if (Array.isArray(price)) return send(res, price[0], { code: price[1] });
            const held = byPair(body.subject.id, body.streamer.id);
            if (held && held.status === 'active' && (held.tier || 1) !== tier) return send(res, 409, { code: 'billing.tier_change_unsupported' });
            const id = nextId('pi');
            const intent = { id, provider: body.provider, kind: 'subscription', subject: body.subject, streamer: body.streamer, tier, amount_cents: body.provider === 'powerchat' ? Math.round(price * 1.1) : price, status: 'created', checkout_ref: body.provider === 'powerchat' ? `pcsub:${id}` : undefined };
            return store(201, { intent, checkout_url: body.provider === 'stripe' ? `https://checkout.stripe.test/${id}` : null });
        }
        if (p === '/api/v1/subscriptions' && req.method === 'POST') {
            if (!need('billing.subscription.manage')) return undefined;
            // subscribeGate: a promise that holds a Vibes payment back before it is taken, the way a slow Billing would.
            // onSubscribe: told of each Vibes payment as it arrives, before the gate (a test waits on it, never on a timer).
            if (state.onSubscribe) state.onSubscribe(body, req.headers['idempotency-key'] || null);
            if (state.subscribeGate) await state.subscribeGate;
            // Billing's rule (server/api/idempotency.js): the same key with another request is refused, 422 idempotency.key_reused.
            const kept = idem.get(req.headers['idempotency-key']);
            if (kept && kept.raw !== undefined && kept.raw !== raw) return send(res, 422, { code: 'idempotency.key_reused' });
            if (replay()) return undefined;
            if (state.frozen) return send(res, 503, { code: 'billing.frozen' });
            const member = body.subscriber.id; const creator = body.streamer.id;
            if (member === creator) return send(res, 422, { code: 'billing.self_dealing' });
            const tier = Number(body.tier || 1);
            const price = tierPrice(creator, tier);
            if (Array.isArray(price)) return send(res, price[0], { code: price[1] });
            const held = byPair(member, creator);
            if (held && held.status === 'active' && (held.tier || 1) !== tier) return send(res, 409, { code: 'billing.tier_change_unsupported' });
            const credit = state.credit.get(member) || 0;
            if (credit < price) return send(res, 409, { code: 'billing.insufficient_funds', detail: 'not enough credit' });
            state.credit.set(member, credit - price);
            const out = pay(member, creator, { autoRenew: body.auto_renew !== false, tier, priceCents: price });
            state.lastEvents = out.events;
            const answer = { subscription: present(out.sub), entitlement: entitlement(member, creator), transaction: { id: out.txn } };
            // loseSubscribeReply: the Vibes are taken and the answer kept for the key, but the reply never reaches VIP.
            if (state.loseSubscribeReply) { state.loseSubscribeReply = false; idem.set(req.headers['idempotency-key'], { status: 201, body: answer, raw }); return res.destroy(); }
            store(201, answer);
            if (req.headers['idempotency-key']) idem.get(req.headers['idempotency-key']).raw = raw;
            return undefined;
        }
        let m = p.match(/^\/api\/v1\/subscriptions\/([^/]+)\/cancel$/);
        if (m && req.method === 'POST') {
            if (!need('billing.subscription.manage')) return undefined;
            if (replay()) return undefined;
            const s = subs.get(m[1]);
            if (!s) return send(res, 404, { code: 'billing.subscription_not_found' });
            const out = cancel(s.id);
            state.lastEvents = out.events;
            return store(200, { subscription: present(out.sub), provider_sync: 'not_needed' });
        }
        m = p.match(/^\/api\/v1\/subscriptions\/([^/]+)$/);
        if (m && req.method === 'GET') {
            if (!need('billing.entitlement.check')) return undefined;
            const s = subs.get(m[1]);
            if (!s) return send(res, 404, { code: 'billing.subscription_not_found' });
            return send(res, 200, { subscription: present(s), entitlement: entitlement(s.subscriber, s.streamer) });
        }
        if (p === '/api/v1/subscriptions' && req.method === 'GET') {
            if (!need('billing.entitlement.check')) return undefined;
            const q = Object.fromEntries(u.searchParams);
            const list = [...subs.values()].filter((s) => (!q.streamer || s.streamer === q.streamer) && (!q.subscriber || s.subscriber === q.subscriber) && (!q.status || s.status === q.status));
            return send(res, 200, { subscriptions: list.map(present) });
        }
        m = p.match(/^\/api\/v1\/tiers\/([^/]+)$/);
        if (m && req.method === 'GET') {
            const e = auth(req, null);
            if (e) return send(res, e[0], e[1]);
            const tiers = [...(state.tiers.get(m[1]) || new Map()).entries()].sort((a, b) => a[0] - b[0]).map(([tier, r]) => ({ tier, price_cents: r.price_cents, status: r.status }));
            return send(res, 200, { streamer: { type: 'user', id: m[1] }, tiers, default_price_cents: 500, min_price_cents: 100, max_price_cents: 50000, max_tiers: 10 });
        }
        m = p.match(/^\/api\/v1\/tiers\/([^/]+)\/(\d+)$/);
        if (m && req.method === 'PUT') {
            if (!need('billing.tier.manage')) return undefined;
            if (!req.headers['idempotency-key']) return send(res, 400, { code: 'idempotency.key_required' });
            if (replay()) return undefined;
            if (state.frozen) return send(res, 503, { code: 'billing.frozen' });
            const cents = Number(body.price_cents);
            if (!Number.isSafeInteger(cents) || cents < 100 || cents > 50000) return send(res, 422, { code: 'billing.invalid_amount', detail: 'price_cents must be from 100 to 50000' });
            if (!state.tiers.has(m[1])) state.tiers.set(m[1], new Map());
            const row = { price_cents: cents, status: body.status || 'active' };
            state.tiers.get(m[1]).set(Number(m[2]), row);
            return store(200, { tier: { tier: Number(m[2]), ...row } });
        }
        m = p.match(/^\/api\/v1\/entitlements\/([^/]+)$/);
        if (m && req.method === 'GET') {
            if (!need('billing.entitlement.check')) return undefined;
            return send(res, 200, entitlement(m[1], u.searchParams.get('streamer')));
        }
        return send(res, 404, { code: 'not_found' });
    });
    const url = await listen(server);
    const entitlementCalls = () => calls.filter((c) => c.path.startsWith('/api/v1/entitlements/')).length;
    return { url, subs, periods, calls, state, pay, cancel, expire, refund, entitlement, envelope, entitlementCalls, byPair, pairKey, close: () => new Promise((r) => server.close(r)) };
}

module.exports = { startNetwork, startBilling, DAY };
