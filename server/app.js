'use strict';

/**
 * OpenVibe.VIP — memberships: plans, versioned plan terms, perks, product bindings and gated-resource
 * policy. OpenVibe.Billing holds subscriptions, charges, renewals, refunds and the canonical
 * entitlements (ADR-012); VIP projects them and never authorizes past the projection's validity.
 * Express app factory; server/index.js listens, tests build their own instance.
 *
 *   GET  /api/health, /api/ready, /release.json, /metrics (loopback only)
 *   /api/v1/*                     API (service tokens + user tokens, see api/v1.js)
 *   POST /internal/events         Billing events from OpenVibe.Events (signed webhook + inbox)
 *   /auth/*                       Network SSO session for the pages
 *   /embed/u/:subject/card.json|badge.svg|widget   public card, badge and widget (no cookies, see web/embeds.js)
 *   /, /me, /dashboard, /u/:subject …  server-rendered pages
 *
 * createApp({ config, db, keys, billing, outbox, now, fetchImpl, eventsFetch, liveNow, log }) — all injectable.
 */
const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const { http } = require('openvibe-contracts');
const cache = require('openvibe-shared/cache-policy');
const { createIndexNow } = require('openvibe-shared/indexnow');
const { loadConfig } = require('./config');
const { openDb } = require('./db');
const { createKeyProvider, createUserAuth } = require('./network');
const { createBillingClient } = require('./billing-client');
const { createMediaClient } = require('./media-client');
const { createVipOutbox } = require('./events/outbox');
const { consumerRouter } = require('./events/consumer');
const accountDataLib = require('./domain/account-data');
const { createNetworkSender } = require('openvibe-sdk/account-data');
const { createDomain } = require('./domain');
const { createApiAuth } = require('./api/auth');
const { v1Router } = require('./api/v1');
const { createActorLimits } = require('./api/actor-limits');
const { createSessionRoutes } = require('./web/session');
const { createWebRoutes } = require('./web/routes');
const { createEmbedRoutes } = require('./web/embeds');
const { createLayout, assetVersion, setRelease } = require('./web/layout');
const { createVipReadiness } = require('./observability');
const pages = require('./web/pages');
const { VipError } = require('./util');

const VERSION = require('../package.json').version;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const { creatorPath, RESERVED, isHandle } = require('./creator-links');

async function createApp(opts = {}) {
    const config = opts.config || loadConfig();
    const log0 = opts.log || console;
    // PostgreSQL (ADR-035): opened and migrated here unless the caller (a test, a script) hands in a migrated handle.
    const db = opts.db || await openDb(config, { log: log0 });
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    const log = opts.log || console;
    const now = opts.now || (() => Date.now());
    const keys = opts.keys || createKeyProvider(config, { fetchImpl, log });
    const userAuth = createUserAuth(config, keys);
    const billing = opts.billing || createBillingClient(config, { fetchImpl });
    const outbox = opts.outbox || createVipOutbox({ db, config, fetchImpl: opts.eventsFetch, now, log });
    // IndexNow (openvibe-shared/indexnow): created once at boot from INDEXNOW_KEY. Unset → off, no key
    // file, nothing sent; a published plan tells the engines its page changed. Tests inject a spy.
    const indexnow = opts.indexnow !== undefined ? opts.indexnow : createIndexNow({
        host: config.baseUrl, key: config.indexnow.key, fetch: fetchImpl, log,
    });
    // OpenVibe.Media (the image on a members-only post). Tests inject a stand-in through opts.media.
    const media = opts.media || createMediaClient({ config, fetchImpl });
    const directory = opts.directory || require('./directory-identity').createDirectoryIdentity(config, { fetchImpl });
    const domain = createDomain({ db, config, outbox, billing, now, log, indexnow, media, directory });
    const apiAuth = createApiAuth({ config, keys, userAuth });
    const release = require('openvibe-shared/release').createRelease({ service: 'vip', root: path.join(__dirname, '..') });
    setRelease(release.release);
    const layout = createLayout({ config, release });

    const app = express();
    // GET /openapi.json (SEO-3): this service's public API as OpenAPI 3.1, generated from the contracts
    // (openvibe-contracts); the operations they mark internal-only are left out.
    app.get('/openapi.json', (_req, res) => {
        const doc = require('openvibe-contracts').openapi.document('vip');
        if (!doc) return res.status(404).type('text/plain').send('No API document.');
        const METHODS = new Set(['get', 'put', 'post', 'delete', 'patch', 'head', 'options']);
        const paths = {};
        for (const [p, item] of Object.entries(doc.paths || {})) {
            const kept = {};
            for (const [k, op] of Object.entries(item || {})) {
                if (!METHODS.has(k)) { kept[k] = op; continue; }
                const vis = [].concat((op && op['x-openvibe-visibility']) || []);
                if (vis.length && vis.every((v) => v === 'internal')) continue;
                kept[k] = op;
            }
            if (Object.keys(kept).some((k) => METHODS.has(k))) paths[p] = kept;
        }
        res.set('Cache-Control', 'public, max-age=3600').set('Access-Control-Allow-Origin', '*').json({ ...doc, paths });
    });
    app.disable('x-powered-by');
    app.set('trust proxy', config.trustProxy);
    // HTTP golden signals by route template, process metrics, release_info; GET /metrics answers
    // direct loopback callers only (Track O). Gauges: outbox backlog and projection staleness.
    const metrics = require('openvibe-shared/metrics').instrument(app, { service: 'vip', release: release.release });
    app.use(require('openvibe-sdk/service').telemetryMiddleware);   // request telemetry: a no-op until server/index.js calls telemetry.init()
    metrics.registry.gauge({ name: 'vip_outbox_pending', help: 'Events waiting in the outbox', collect: async () => await outbox.outbox.pending() });
    metrics.registry.gauge({
        name: 'vip_projection_rows', help: 'Entitlement projection rows by freshness', labelNames: ['state'],
        collect: async () => {
            const t = now();
            const r = await db.prepare('SELECT SUM(CASE WHEN valid_until >= ? THEN 1 ELSE 0 END) AS fresh, SUM(CASE WHEN valid_until < ? THEN 1 ELSE 0 END) AS stale FROM vip_entitlement_projection').get(t, t);
            return [{ labels: { state: 'fresh' }, value: r.fresh || 0 }, { labels: { state: 'stale' }, value: r.stale || 0 }];
        },
    });
    metrics.registry.gauge({ name: 'vip_period_audit_offenders', help: 'Active memberships the last period audit found without a paid period record', collect: () => domain.periods.stats.offenders });
    app.use(http.middleware());
    app.use((req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
        // connect-src openvibe.events: release notifications (release-watch's EventSource, openvibe-shared 1.17).
        res.setHeader('Content-Security-Policy', [
            "default-src 'self'", "script-src 'self' 'unsafe-inline' https://openvibe.network https://static.cloudflareinsights.com", "style-src 'self' 'unsafe-inline' https://openvibe.network",
            "img-src 'self' data: https:", "connect-src 'self' https://openvibe.network https://openvibe.media https://openvibe.chat https://openvibe.events https://cloudflareinsights.com", "frame-src 'self' https://openvibe.network https://openvibe.chat",
            "frame-ancestors 'self'", "object-src 'none'", "base-uri 'self'", "form-action 'self' https://openvibe.network https:",
        ].join('; '));
        next();
    });
    // Embeds come before the cookie parser: they are the same for everyone and never read a cookie.
    app.use('/embed', createEmbedRoutes({ domain, config }));
    app.use(cookieParser());

    app.get('/api/health', async (req, res) => res.json({ ok: true, service: 'vip', version: VERSION, release: release.release, events: await outbox.status() }));
    // Valkey (ADR-035): shared, never-authoritative state (per-actor limit counters). Optional.
    const valkey = opts.valkey !== undefined ? opts.valkey : (config.valkey.url ? require('openvibe-sdk/valkey').createValkey({ url: config.valkey.url, prefix: config.valkey.prefix, log }) : null);
    const readiness = createVipReadiness({ db, keys, config, outbox, now, release: release.release, fetchImpl, valkey });
    app.get('/api/ready', readiness.handler);
    // GET /release.json (ADR-016) and POST /release-metrics: open tabs' update reports into /metrics.
    release.mount(app, { registry: metrics.registry });

    // Account export and deletion (ADR-033, domain/account-data.js), pushed to Network's internal routes with VIP's own
    // client-credentials token; a test injects a stand-in through opts.accountSend.
    const accountData = accountDataLib.create({ db: domain.db, log });
    const accountSend = opts.accountSend || (config.oauth.clientSecret
        ? createNetworkSender({ networkInternalUrl: config.network.internalUrl, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret, fetch: fetchImpl })
        : null);
    const consumer = consumerRouter({ domain, config, log, accountData, accountSend });
    app.use('/internal', consumer.router);
    // Per-actor limits on /api/v1 (api/actor-limits.js), counted once apiAuth resolved the caller.
    // opts.limitsNow: the limiter's clock (tests).
    const limits = createActorLimits({ config, now: opts.limitsNow || now, registry: metrics.registry, log, valkey });
    // The person's own subject assertion on the money routes (ADR-003, the 2026-11-06 amendment; plan H1).
    const assertionFor = require('./subject-assertion').createSubjectAssertionMinter(config);
    app.use('/api/v1', express.json({ limit: '64kb' }), (req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); }, apiAuth.middleware, v1Router({ domain, apiAuth, limits, assertionFor }));
    app.use('/auth', createSessionRoutes(config, userAuth, { fetchImpl, log }));
    { const legal = require('openvibe-shared/legal'); app.get(legal.PATHS, legal.handler({ id: 'vip', service: 'vip', host: 'openvibe.vip', name: 'OpenVibe.VIP', profile: 'ugc' })); }

    // This site's own pinned copy of the OpenVibe Frame's browser files (openvibe-shared/serve).
    app.use('/shared', require('openvibe-shared/serve').handler());
    // GET /<key>.txt — the IndexNow key file (mounted only when a key is configured; it serves itself
    // and steps aside for every other path). Before static, so the key can never be shadowed by a file.
    if (indexnow.enabled) app.use(indexnow.keyFile);
    app.use(express.static(PUBLIC_DIR, {
        index: false, redirect: false,
        setHeaders(res, filePath) {
            const rel = path.relative(PUBLIC_DIR, filePath).split(path.sep).join('/');
            const v = res.req && res.req.query && res.req.query.v;
            res.setHeader('Cache-Control', cache.assetHeaders(rel, { hashed: v && v === assetVersion(rel) }));
        },
    }));
    const liveNow = opts.liveNow || require('./live-now').createLiveNow({ config, fetchImpl, log });
    const agentPages = require('./agent-pages').createAgentPages({ domain, config, layout, liveNow });
    // Bare historical links and all handle-addressed Markdown twins move directly to the
    // subject before the agent layer can publish a mutable canonical URL or cache the answer.
    app.use(async (req, res, next) => {
        if (!['GET', 'HEAD'].includes(req.method)) return next();
        const m = /^\/(@?)([^/]+?)(\/plans\/[a-zA-Z0-9-]+)?(\.md)?\/?$/.exec(req.path);
        if (!m || RESERVED.has(req.path.slice(1).toLowerCase())) return next();
        const twin = m[4] || req.query.format === 'markdown' || String(req.headers.accept || '').includes('text/markdown');
        if (m[1] && !twin) return next(); // ordinary /@name pages are checked in the web router
        let name;
        try { name = decodeURIComponent(m[2]); } catch { return next(); }
        if (!isHandle(name) || RESERVED.has(name.toLowerCase())) return next();
        res.set('Cache-Control', 'no-store');
        try {
            const found = req.method === 'GET' && !m[3]
                ? await domain.creators.legacyPublicPage(name)
                : { creator: await domain.creators.byUsername(name) };
            if (found.local) {
                const markdown = Boolean(m[4] || req.query.format === 'markdown' || req.accepts(['html', 'text/markdown']) === 'text/markdown');
                return await agentPages.serveLegacyCreator(res, found.creator, { markdown });
            }
            const path = creatorPath(found.creator);
            if (!path) return res.sendStatus(404);
            const q = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
            return res.redirect(302, `${path}${m[3] || ''}${m[4] || ''}${q}`);
        } catch (err) { return next(err); }
    });
    // The agent layer (openvibe-shared/agent-layer): /.well-known/agent.json and the Markdown twins of the
    // public pages (server/agent-pages.js). The pages keep their own routes — a signed-in viewer's member
    // state, join form and anti-forgery token are theirs — so only the manifest and twin requests reach
    // this mount; the pages advertise the twin themselves (web/layout.js and web/routes.js).
    const webRoutes = createWebRoutes({ domain, config, layout, userAuth, liveNow, serveLegacyCreator: agentPages.serveLegacyCreator });
    const agentLayer = express();
    require('openvibe-shared/agent-layer').mount(agentLayer, {
        descriptor: require('./agent-descriptor'),
        render: agentPages.renderPublicPage,
    });
    app.use((req, res, next) => {
        const twin = req.path.endsWith('.md') || (req.query && req.query.format === 'markdown') || String(req.headers.accept || '').includes('text/markdown');
        if (!['/.well-known/agent.json', '/.well-known/mcp.json', '/.well-known/mcp'].includes(req.path) && !twin) return next();
        return agentLayer(req, res, next);
    });
    app.use(webRoutes);

    app.use((req, res) => {
        if (req.path.startsWith('/api/') || req.path.startsWith('/internal/')) return http.sendProblem(res, 404, 'not_found', { ctx: req.ov });
        return res.status(404).type('html').send(layout.page({ title: 'Not found', robots: 'noindex', body: pages.errorPage({ status: 404, title: 'Nothing here', message: 'That page does not exist.' }) }));
    });
    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => {
        if (err && err.type === 'entity.parse.failed') return http.sendProblem(res, 400, 'request.malformed_json', { ctx: req.ov });
        if (err && err.type === 'entity.too.large') return http.sendProblem(res, 413, 'request.too_large', { ctx: req.ov });
        if (res.headersSent) { log.error('[VIP] unhandled error:', err); return undefined; }
        // A page that needs a service which did not answer (creator names): a short no-store 503, never a cached empty page.
        if (err instanceof VipError && err.status === 503) {
            log.warn(`[VIP] ${req.path}: ${err.code}`);
            res.set('Cache-Control', 'no-store').set('Retry-After', '30');
            if (req.path.startsWith('/api/')) return http.sendProblem(res, 503, err.code, { ctx: req.ov, detail: err.detail });
            if (/\.(md|txt|xml)$/.test(req.path) || req.query?.format === 'markdown') return res.status(503).type('text/plain').send('Not available right now. Please try again in a minute.\n');
            return res.status(503).type('html').send(layout.page({ title: 'Not available right now', robots: 'noindex', body: pages.errorPage({ status: 503, title: 'Not available right now', message: 'This page could not load the creators. Please try again in a minute.' }) }));
        }
        log.error('[VIP] unhandled error:', err);
        if (req.path.startsWith('/api/')) return http.sendProblem(res, 500, 'vip.internal', { ctx: req.ov });
        return res.status(500).type('html').send(layout.page({ title: 'Error', robots: 'noindex', body: pages.errorPage({ status: 500, title: 'Something went wrong', message: 'This one is on us. Please try again.' }) }));
    });

    Object.assign(app.locals, { config, db, domain, keys, outbox, billing, consumer, metrics, indexnow, accountData });
    return app;
}

module.exports = { createApp, VERSION };
