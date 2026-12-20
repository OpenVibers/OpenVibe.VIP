'use strict';
// The Markdown twins of openvibe.vip' public pages (openvibe-shared/agent-layer), rendered by the same
// public data readers and page builders the routes use (web/pages.js through web/layout.js). They are
// signed out, so no member state, join form token or owner view can leak into a twin. Private pages
// (/me, /dashboard, auth, API) are never rendered here, and a creator page with no published plan is
// noindex on the site, so it has no twin either.
const pages = require('./web/pages');
const glossaryView = require('./web/glossary');
const { markdownTwin } = require('openvibe-shared/agent-layer');

const { creatorPath } = require('./creator-links');

function createAgentPages({ domain, config, layout, liveNow, glossary }) {
    const { creators, plans, prices, billing } = domain;

    async function home() {
        const list = (await creators.listPublic()).map(creators.present);
        const live = liveNow ? await liveNow.list() : [];
        return {
            html: layout.page({
                title: pages.HOME_TITLE, description: pages.HOME_DESCRIPTION, jsonLd: [pages.homeFaqJsonLd()],
                active: 'home', canonicalPath: '/', styles: [require('openvibe-shared/showcase').STYLESHEET], viewer: null,
                body: pages.home({ creators: list, live, networkUrl: config.network.url }),
            }),
        };
    }

    function updates() {
        return {
            html: layout.page({
                canonicalPath: '/updates', title: 'What shipped on OpenVibe.VIP', viewer: null,
                body: require('openvibe-shared/frame').updatesBody({ service: 'vip', siteName: 'OpenVibe.VIP' }) + `<script src="${require('openvibe-shared/serve').url('shipped.js')}" defer></script>`,
            }),
        };
    }

    async function creatorPage(c, { readOnly = false } = {}) {
        if (!c || c.status !== 'active') return null;
        const publicPlans = await Promise.all((await plans.list({ creatorId: c.id })).map(p => plans.present(p)));
        const list = readOnly ? publicPlans : await prices.withPrices(c.subject, publicPlans);
        if (!list.length) return null;   // the site keeps a planless creator page noindex
        // The price line reads Billing's published charge; a Billing outage leaves the page's honest fallback.
        let chargeRates = null;
        if (!readOnly && list.some((p) => p.purchasable)) { try { chargeRates = await billing.rates(); } catch { chargeRates = null; } }
        const creator = creators.present(c);
        const name = creator.display_name || creator.username;
        const canonicalPath = readOnly ? null : creatorPath(c);
        const posts = readOnly ? (await domain.posts.publicHeadlines(c.id)).map(p => ({ ...p, tiers: domain.posts.tiersOf(p) })) : [];
        return {
            canonical: canonicalPath ? layout.abs(canonicalPath) : null,
            html: layout.page({
                title: `${name} memberships`, active: 'creator', canonicalPath, readOnly, robots: readOnly ? 'noindex,follow' : 'index,follow',
                description: c.bio || `Membership plans from ${name} on OpenVibe.`, viewer: null,
                body: pages.creatorPage({
                    creator, plans: list, viewer: null, member: null, rates: chargeRates,
                    providers: config.billing.providers, token: '', query: {}, isOwner: false, readOnly, posts,
                }),
            }),
        };
    }

    // Bypass the shared Markdown cache policy in this one degraded mode. Even a previously
    // authorized reader sees only public content and no form until Network can verify the account.
    async function serveLegacyCreator(res, c, { markdown = false } = {}) {
        res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex').vary('Accept');
        const page = await creatorPage(c, { readOnly: true });
        if (!page) return res.sendStatus(404);
        // Shared's twin always prints an HTML counterpart. The degraded page intentionally has no recipient link.
        const body = markdown ? markdownTwin(page).replace(/\nHTML: [^\n]*\n/, '') : page.html;
        // Do not let a validator turn this no-store answer into an instruction to reuse a saved page.
        return res.set('Content-Type', markdown ? 'text/markdown; charset=utf-8' : 'text/html; charset=utf-8').status(200).end(body);
    }

    async function glossaryPage() {
        const g = await glossary.get();
        return {
            html: layout.page({
                canonicalPath: '/glossary', title: 'Glossary', description: glossaryView.DESCRIPTION, viewer: null,
                jsonLd: glossaryView.jsonLd({ terms: g.terms, baseUrl: config.baseUrl }),
                body: glossaryView.glossary({ terms: g.terms, registryVersion: g.version }),
            }),
        };
    }

    async function renderPublicPage(path) {
        const p = String(path || '/').replace(/\/+$/, '') || '/';
        if (p === '/') return home();
        if (p === '/updates') return updates();
        if (p === '/glossary') return glossaryPage();
        const m = /^\/u\/(usr_[A-Z0-9]+)$/.exec(p);
        if (!m) return null;
        return creatorPage(await creators.person(decodeURIComponent(m[1])));
    }

    return { renderPublicPage, serveLegacyCreator };
}

module.exports = { createAgentPages };
