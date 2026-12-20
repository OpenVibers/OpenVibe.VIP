'use strict';

/**
 * The Glossary page body and structured data (plan-link-graph-1218 piece 7): the OpenVibe terms whose
 * official page lives on OpenVibe.VIP, from the network registry, readable without JavaScript.
 */
const { esc } = require('../util');

const DESCRIPTION = 'OpenVibe.VIP glossary: the OpenVibe sites, tools and creator-membership terms whose official page lives on OpenVibe.VIP, each with a plain summary and its registry page.';

function listOf(terms) {
    return Array.isArray(terms) ? terms.filter((t) => t && t.id && t.label && t.url) : [];
}

function glossary({ terms = [], registryVersion = null } = {}) {
    const list = listOf(terms);
    const items = list.map((t) => `<li><a href="${esc(t.url)}" rel="noopener"><strong>${esc(t.label)}</strong></a><span>${esc(t.summary)}</span></li>`).join('');
    return `<h1>OpenVibe.VIP glossary</h1>
<p class="muted">The OpenVibe terms whose official page lives on OpenVibe.VIP, straight from the network term registry: each with a plain summary and the page it names.</p>
${list.length ? `<ul class="vip-glossary">${items}</ul>` : '<p class="muted">The glossary is being rebuilt from the OpenVibe term registry. Try again in a few minutes.</p>'}
<p class="muted small">Also as JSON at <a href="/api/glossary"><code>/api/glossary</code></a>${registryVersion ? ` · registry version ${esc(registryVersion)}` : ''} · every OpenVibe site is listed at <a href="https://openvibe.network/glossary" rel="noopener">openvibe.network/glossary</a>.</p>`;
}

function jsonLd({ terms = [], baseUrl = 'https://openvibe.vip' } = {}) {
    const site = String(baseUrl || 'https://openvibe.vip').replace(/\/+$/, '');
    const list = listOf(terms);
    return [{
        '@context': 'https://schema.org',
        '@type': 'DefinedTermSet',
        '@id': `${site}/glossary#termset`,
        name: 'OpenVibe.VIP glossary',
        url: `${site}/glossary`,
        description: DESCRIPTION,
        ...(list.length ? {
            hasDefinedTerm: list.map((t) => ({
                '@type': 'DefinedTerm',
                '@id': `${site}/glossary#${encodeURIComponent(t.id)}`,
                name: t.label,
                description: t.summary,
                url: t.url,
                ...(t.sameAs ? { sameAs: t.sameAs } : {}),
            })),
        } : {}),
    }];
}

module.exports = { glossary, jsonLd, DESCRIPTION };
