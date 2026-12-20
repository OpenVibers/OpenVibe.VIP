'use strict';
const { isUserSubject } = require('./util');

// Only a locally bound public creator or its typed presentation can produce a destination.
function creatorPath(creator) {
    if (!creator || creator.kind !== 'creator' || creator.status !== 'active') return null;
    const ref = creator.subject;
    const subject = ref?.type === 'user' ? ref.id : ref;
    return isUserSubject(subject) ? `/u/${encodeURIComponent(subject)}` : null;
}

// A bare /name legacy URL must never shadow a site endpoint.
const RESERVED = new Set(['u', 'me', 'dashboard', 'auth', 'api', 'internal', 'css', 'js', 'terms', 'privacy', 'dmca', 'robots.txt', 'sitemap.xml', 'llms.txt', 'llms-full.txt', 'release.json', 'metrics', 'favicon.ico', 'embed', 'updates', 'glossary', 'glossary.md', 'index.md']);
const isHandle = (name) => typeof name === 'string' && /^[a-zA-Z0-9_]{3,24}$/.test(name);

// Only VIP destinations are ours to upgrade. The purchased plan (not any supplied name or
// subject) owns the return path. Keep other products' callbacks, plan anchors and query strings.
function checkoutReturn(value, baseUrl, creator) {
    let url;
    try { url = new URL(value); } catch { return value; }
    if (url.origin !== new URL(baseUrl).origin) return value;
    const path = creatorPath(creator);
    if (!path) return null;
    const parts = url.pathname.split('/').slice(1).filter(Boolean);
    try {
        const first = decodeURIComponent(parts[0] || '');
        const isEmbed = first.toLowerCase() === 'embed';
        const target = isEmbed ? decodeURIComponent(parts[1] || '') : first;
        const byId = target.toLowerCase() === 'u';
        const name = target.replace(/^@/, '');
        const tail = parts.slice((isEmbed ? 1 : 0) + (byId ? 2 : 1)).join('/');
        const profile = !isEmbed && (!tail || /^plans\/[^/]+$/i.test(tail));
        const embed = isEmbed && /^(badge\.svg|card\.json|widget)$/i.test(tail);
        if ((profile || embed) && (byId || (isHandle(name) && (isEmbed || target.startsWith('@') || !RESERVED.has(name.toLowerCase()))))) {
            url.pathname = `${isEmbed ? '/embed' : ''}${path}${tail ? '/' + tail : ''}`;
        }
    } catch { return null; }
    if (url.searchParams.has('joined') && (url.searchParams.get('joined') !== '1' || url.searchParams.getAll('joined').length !== 1)) {
        url.searchParams.set('joined', creator.subject);
    }
    return url.toString();
}

module.exports = { creatorPath, checkoutReturn, RESERVED, isHandle };
