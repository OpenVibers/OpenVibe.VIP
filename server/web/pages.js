'use strict';

/**
 * Page bodies (HTML strings) for the server-rendered routes. Everything here works without
 * JavaScript: forms post to the server, which redirects back with a notice.
 *
 * Copy rules: say what a plan includes and what Billing charges; never "free", "$0" or "no ads", and
 * no begging copy.
 */
const showcase = require('openvibe-shared/showcase');
const kit = require('openvibe-shared/kit');
const glyphs = require('openvibe-shared/glyphs');
const { esc } = require('../util');
const { creatorPath } = require('../creator-links');
const { paymentsFrom } = require('../domain/checkout');

const fmtDate = (s) => {
    if (!s) return '';
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
};
const money = (cents) => `$${(Number(cents) / 100).toFixed(2)}`;
const csrf = (t) => `<input type="hidden" name="_csrf" value="${esc(t)}">`;

function notice(q) {
    if (!q) return '';
    if (q.error) return `<p class="notice notice-error" role="alert">${esc(q.error)}</p>`;
    if (q.ok) return `<p class="notice" role="status">${esc(q.ok)}</p>`;
    return '';
}

/** The plan summary is shown beside a fixed-day Billing interval: say the real interval instead of "monthly"
 * (VIP @Nivelachs, UI notes #1546/#1753/#2318). */
function planSummary(description, periodDays) {
    const days = Number(periodDays);
    const period = Number.isFinite(days) && days > 0 ? ` renewed every ${days} days` : '';
    return String(description || '')
        .replace(/\bA monthly subscription\b/gi, `A subscription${period}`)
        .replace(/\bmonthly subscription\b/gi, `subscription${period}`);
}

function priceLine(rates, cents) {
    const sub = rates && rates.subscription;
    const price = cents != null ? cents : sub && sub.price_cents;
    if (!price) return '<p class="price muted">OpenVibe.Billing charges the price; it is shown at checkout.</p>';
    const days = sub && Number(sub.period_days) > 0 ? Number(sub.period_days) : null;
    return `<p class="price"><b>${money(price)}</b>${days ? ` every ${esc(days)} days` : ''}, charged and renewed by OpenVibe.Billing.</p>`;
}

/**
 * What a join screen shows while Billing takes no money, once above the plans: Billing's own two sentences, else plain
 * words (no answer at all, or no words). Words only, so the page works without JavaScript. With it, public/js/vip.js
 * draws Shared's note (openvibe-shared/ov-payments-note, loaded by web/layout.js on a page that has this) inside the box:
 * with Billing's words when they are Billing's (data-title, data-message), else Shared's own "we can't check" note.
 */
function paymentsNote(pay, answered) {
    const words = pay.title && pay.message;
    const said = words ? ` data-title="${esc(pay.title)}" data-message="${esc(pay.message)}"` : '';
    return `<div class="card payments-note" role="note" data-payments="closed" data-heading="h2"${said}>${words
        ? `<p class="payments-note-title">${esc(pay.title)}</p><p>${esc(pay.message)}</p>`
        : `<p>${answered ? 'Joining is closed for now: OpenVibe.Billing is not taking payments yet.' : 'Joining is closed for now: OpenVibe.Billing did not answer. Please try again later.'}</p>`}</div>`;
}

/**
 * Under the closed note: Vibes a person already has still pay for a membership (Billing allows spending them while it
 * takes no money), so the one way in that still works is offered, and only that one. Offered only when `credit` is a
 * configured provider and Billing answered: when Billing did not answer, nothing is offered.
 * The note sits once above the plans; this goes in each plan, under its "Joining is closed for now.".
 */
function vibesJoin({ creator, plan, viewer, token }) {
    if (!viewer) return `<p><a class="button join-vibes-signin" href="/auth/login?next=${encodeURIComponent(creatorPath(creator))}">Sign in to join with Vibes you already have</a></p>`;
    return `<form method="post" action="${creatorPath(creator)}/join" class="join join-vibes">${csrf(token)}<input type="hidden" name="plan_id" value="${esc(plan.id)}"><input type="hidden" name="provider" value="credit">
<label class="check"><input type="checkbox" name="auto_renew" value="1" checked> Renew automatically</label>
<button type="submit">Join with Vibes you already have</button></form>`;
}

function perkList(perks) {
    if (!perks || !perks.length) return '';
    return `<ul class="perks">${perks.map((p) => `<li><span class="perk-name">${esc(p.name)}</span>${p.where ? `: ${esc(p.where)}` : ''}</li>`).join('')}</ul>`;
}
/**
 * A plan's benefits and perks, each said once (12-16, UI note #1282: "A subscriber badge next to your name in X's chat"
 * as a bullet and "Subscriber badge" again as the only perk). A benefit that names a perk becomes that perk's where.
 */
function benefitsAndPerks(v) {
    const rest = (v.benefits || []).slice();
    const perks = (v.perks || []).map((p) => {
        const name = String(p.name || '');
        const k = name.toLowerCase();
        const i = k ? rest.findIndex((b) => String(b).toLowerCase().includes(k)) : -1;
        if (i < 0) return p;
        const b = String(rest.splice(i, 1)[0]);
        const where = b.slice(b.toLowerCase().indexOf(k) + k.length).replace(/^[\s,:;—–-]+/, '').trim();
        return { ...p, where };
    });
    return `${benefitList(rest)}${perks.length ? `<h3>Perks</h3>${perkList(perks)}` : ''}`;
}
function benefitList(benefits) {
    if (!benefits || !benefits.length) return '';
    return `<ul class="benefits">${benefits.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>`;
}

function errorPage({ status, title, message }) {
    return `<section class="card narrow"><p class="eyebrow">${esc(status)}</p><h1>${esc(title)}</h1><p>${esc(message)}</p><p><a href="/">OpenVibe.VIP home</a></p></section>`;
}

/** The home's title and description (layout adds " · OpenVibe.VIP"). */
const HOME_TITLE = 'Creator memberships across OpenVibe';
const HOME_DESCRIPTION = "Back creators with a membership on every OpenVibe site. Creators can offer one for their channel; developers can check one from their app.";

/** The questions the home answers, shown on the page and given to search engines as FAQPage data (the same text). */
const HOME_FAQ = [
    { q: 'What is a membership?', a: "A plan from one creator. The plan lists what it includes, such as a members badge by your name in chat, members-only posts and a members' room, and each OpenVibe site that honours a perk recognises it." },
    { q: 'How do I pay, and can I stop?', a: 'OpenVibe.Billing charges and renews every membership. Pay from your Vibes credit or another way Billing offers, and turn renewal off whenever you like: you keep the membership until the end of the period you paid for.' },
    { q: 'What if the creator changes the plan?', a: 'Plans are versioned. The version you joined stays yours while your membership lasts, and every version stays public in the plan\'s terms history.' },
    { q: 'Is a channel subscription on OpenVibe.Live the same thing?', a: "Yes. A creator's channel subscription on OpenVibe.Live is their plan here: the same Billing subscription, with its terms and perks written down." },
    { q: 'How do I offer a plan?', a: 'Sign in and open your dashboard. Choose a tier from 1 to 10 and its price, pick the perks, and publish. Billing takes the payments and your earnings follow Billing\'s payouts.' },
    { q: 'Can I sell a subscription to my own app?', a: 'Yes. Publish a plan, then have your app ask VIP whether the person signed in with OpenVibe is a member, with the SDK or one HTTPS call. The answer is no as soon as a membership ends.' },
];

/** FAQPage structured data for the home, from the same questions the page shows. */
function homeFaqJsonLd() {
    return {
        '@context': 'https://schema.org', '@type': 'FAQPage',
        mainEntity: HOME_FAQ.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })),
    };
}

const S = require('./short');
// The shared lock glyph (openvibe-shared/glyphs), drawn on the server: the same drawing the network's
// icons use, without a script or a font. It carries its own aria-hidden, so a screen reader reads the
// line, not the lock.
const lockGlyph = '<span style="display:inline-block;width:1.05em;height:1.05em;line-height:1;vertical-align:-.18em;margin-right:.3em">' + glyphs.svg('lock', { size: 16 }) + '</span>';
const avatar = (networkUrl, creator, size) => `<img class="vip-avatar" src="${esc(networkUrl)}/avatar${creatorPath(creator)}?s=${size}" width="${size}" height="${size}" alt="" loading="lazy" decoding="async">`;
const plural = (n, one, many) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/**
 * The home: who it is for in one line, the real numbers beside it, creators with a plan who are live on OpenVibe.Live
 * right now, every creator with a plan (live ones first), what a plan can include, how a membership works, how a creator
 * offers one, selling a subscription to software, and the questions people ask. No prices here: OpenVibe.Billing prices
 * each plan, and a creator's page shows it before anyone joins. live: server/live-now.js (Live's public stream list).
 */
function home({ creators, live = [], networkUrl = 'https://openvibe.network' }) {
    // A cached Live stream can outlast a rename. Never join its title or Watch link to a plan by name.
    creators = creators.filter((c) => creatorPath(c) && c.username);
    const onAir = new Map(live.map((s) => [s.subject, s]));
    const liveCreators = creators.filter((c) => onAir.has(c.subject.id)).map((c) => ({ c, s: onAir.get(c.subject.id) }));
    const ordered = [...liveCreators.map((x) => x.c), ...creators.filter((c) => !onAir.has(c.subject.id))];

    const stats = [];
    if (creators.length) stats.push(`<div><dt>${plural(creators.length, 'creator', 'creators')}</dt><dd>offer a membership</dd></div>`);
    if (liveCreators.length) stats.push(`<div><dt>${plural(liveCreators.length, 'creator', 'creators')}</dt><dd>live on OpenVibe.Live now</dd></div>`);
    stats.push('<div><dt>10 tiers</dt><dd>each creator prices their own</dd></div>');
    stats.push('<div><dt>1 membership</dt><dd>recognised on every OpenVibe site that honours it</dd></div>');

    const liveSection = liveCreators.length ? `
<section class="sc-sec" id="live" aria-labelledby="live-h"><h2 id="live-h">Live now</h2><p class="sc-lede">Creators with a membership who are streaming on OpenVibe.Live right now.</p>
<ul class="vip-live">${liveCreators.map(({ c, s }) => `<li>${avatar(networkUrl, c, 48)}<div class="vip-live-main"><p class="vip-live-name"><b>${esc(c.display_name || c.username)}</b> <span class="vip-live-pill">Live</span></p>${s.title ? `<p class="vip-live-title">${esc(s.title)}</p>` : ''}<p class="muted small">${s.category ? `${esc(s.category)} · ` : ''}${plural(s.viewers, 'viewer', 'viewers')}</p><p class="vip-live-links"><a href="${esc(s.url)}" rel="noopener">Watch</a><a href="${creatorPath(c)}">See the plan</a></p></div></li>`).join('')}</ul></section>` : '';

    const list = ordered.length
        ? `<ul class="creator-list">${ordered.map((c) => `<li><a href="${creatorPath(c)}">${avatar(networkUrl, c, 40)}<span class="vip-creator-text"><b>${esc(c.display_name || c.username)}</b><span class="muted">@${esc(c.username)}</span></span>${onAir.has(c.subject.id) ? '<span class="vip-live-pill">Live</span>' : ''}</a></li>`).join('')}</ul>`
        : kit.empty({ icon: 'members', title: 'No creator has published a plan here yet', text: 'A membership is a creator\'s plan: a badge in chat, members-only posts and a members\' room. Be the first to offer one.', action: { href: '#for-creators', label: 'Offer a plan', icon: 'plus' } });

    const body = showcase.hero({
        eyebrow: 'OpenVibe.VIP',
        title: 'Memberships across', accent: 'OpenVibe',
        lede: "Back the creators you watch with a membership, recognised across OpenVibe: a badge in chat, members-only posts and a members' room.",
        actions: creators.length
            // Two, so they sit side by side on a phone; your memberships are in the app bar.
            ? [{ label: 'Find a creator', href: '#creators', primary: true }, { label: 'Offer a plan', href: '#for-creators' }]
            : [{ label: 'Offer a plan', href: '/dashboard', primary: true }, { label: 'Your memberships', href: '/me' }],
        note: 'Payments, renewals, cancellations and refunds are handled by OpenVibe.Billing.',
        html: `<dl class="vip-stats">${stats.join('')}</dl>`,
    }) + liveSection + `
<section class="sc-sec" id="creators" aria-labelledby="creators-h"><h2 id="creators-h">Creators with a membership</h2><p class="sc-lede">Each page lists the creator's plan, what it includes and its price before you join.</p>${list}<p class="muted creators-cta">Are you a creator? <a href="/dashboard">Offer a plan</a>.</p></section>`
    + '<section class="sc-sec" aria-labelledby="how-h"><details class="vip-fold"><summary><h2 id="how-h">How a membership works</h2><span>perks, joining, the terms you keep</span></summary>'
    + showcase.features({
        title: 'What a plan can include',
        lede: 'A creator builds each plan from perks; the plan lists exactly which, and each OpenVibe site that honours a perk recognises it.',
        items: [
            { icon: 'ov:vip', title: 'Badges', text: 'A members badge by your name, where the site shows it.' },
            { icon: 'ov:blog', title: 'Members-only content', text: 'Posts and pages only members read in full.' },
            { icon: 'ov:chat', title: 'Rooms', text: "A members' room to talk in." },
            { icon: 'ov:community', title: 'Roles and emotes', text: 'A role in the community, emotes to use in chat.' },
        ],
    }) + showcase.steps({
        items: [
            { title: "Pick a creator's plan", text: 'Each creator page lists their plan, what it includes and its price.' },
            { title: 'Join through OpenVibe.Billing', text: 'Pay from your Vibes credit or another way Billing offers; renew automatically or not, your choice.' },
            { title: 'Keep the terms you joined under', text: 'Plans are versioned: the version you joined stays yours while your membership lasts, and every version stays public in the terms history.' },
        ],
    }) + '</details></section>'
    + '<section class="sc-sec" id="for-creators" aria-labelledby="offer-h"><details class="vip-fold"><summary><h2 id="offer-h">Offer a membership</h2><span>creator plans, and subscriptions sold in your software</span></summary>'
    + showcase.steps({
        lede: 'Streaming on OpenVibe.Live already? Your channel subscription is your plan here, ready to describe and price.',
        items: [
            { title: 'Open your dashboard', href: '/dashboard', text: 'Sign in with your OpenVibe account; your plan and its members are all on one page.' },
            { title: 'Choose a tier and a price', text: 'Tiers run from 1 to 10. Set each tier\'s monthly price within Billing\'s limits; tier 1 sells at Billing\'s standard price until you set your own.' },
            { title: 'Say what members get', text: 'Write what the plan includes and pick its perks. Each change becomes a new version, and members keep the one they joined.' },
            { title: 'Get paid through Billing', text: 'Billing takes the payments and handles renewals and refunds; your earnings follow its payouts.' },
        ],
    }) + showcase.code({
        id: 'software',
        title: 'Sell a subscription to your software',
        lede: 'Publish a plan for your app or tool, then have it ask VIP whether the person signed in with OpenVibe is a member. '
            + 'Whoever joins your plan gets in; when their membership ends, the answer says so.',
        samples: [
            {
                label: 'Node (openvibe-sdk)', lang: 'js',
                code: `const { createVipClient } = require('openvibe-sdk/vip');

// personToken: the person's token from Sign in with OpenVibe
const vip = createVipClient({ baseUrl: 'https://openvibe.vip', getToken: async () => personToken });
const e = await vip.checkEntitlement({ creator: 'yourname' });
if (e.active) unlockPro();   // expired, unknown or unreachable all answer no`,
            },
            {
                label: 'Any language (HTTPS)', lang: 'bash',
                code: `curl -s -X POST https://openvibe.vip/api/v1/entitlements/check \\
  -H "Authorization: Bearer $PERSON_TOKEN" \\
  -H 'Content-Type: application/json' \\
  -d '{"creator":"yourname"}'
# {"active":true,"status":"active","expires_at":"…",…}`,
            },
        ],
    }) + `</details></section>
<section class="sc-sec" id="questions" aria-labelledby="questions-h"><h2 id="questions-h">Questions</h2><div class="vip-faq">${HOME_FAQ.map((f) => `<details><summary>${esc(f.q)}</summary><p>${esc(f.a)}</p></details>`).join('')}</div></section>`;
    // The questions are a fold on a phone (the owner's short-pages rule, 2026-10-30): they stay in the page for the
    // crawlers, and the script closes them where the reader has room for more.
    return S.foldSection(body, 'id="questions"', 'questions-fold');
}

/**
 * The creator page's members-only posts. The title is public; the text is only ever rendered for a
 * member of a tier the post is written for (the route decides that, after the entitlement check).
 */
function postsSection(posts) {
    if (!posts.length) return '';
    const items = posts.map((p) => {
        const tiers = p.tiers.length ? p.tiers.map((t) => `Tier ${t}`).join(', ') : 'a tier';
        const meta = `<p class="muted small">${esc(tiers)}${p.published_at ? ` · ${fmtDate(p.published_at)}` : ''}</p>`;
        const image = p.image && p.image.url ? `<p><img src="${esc(p.image.url)}" alt="" style="max-width:100%;height:auto"></p>` : '';
        // A locked post: the line, and a way in only when a tier that reads it can be joined. While payments
        // are closed the plan is still there to read, so the post points at it as "See the plan", never "Become a
        // member". A button that leads nowhere is worse than no button.
        const way = p.join_url ? `<p><a class="button" href="${esc(p.join_url)}">Become a member</a></p>`
            : p.plan_url ? `<p><a class="button button-quiet" href="${esc(p.plan_url)}">See the plan</a></p>` : '';
        const body = p.unlocked
            ? `<div class="post-body">${p.body_html}</div>`
            : `<p class="muted">${lockGlyph}This post is for the members of ${esc(tiers)}${way ? '.' : ', which is not open to join yet.'}</p>` + way;
        return `<article class="card post"><h3>${esc(p.title)}</h3>${meta}${image}${body}</article>`;
    }).join('');
    return `<section class="posts" aria-labelledby="posts-h"><h2 id="posts-h">Members-only posts</h2>
<p class="muted small">Posts for the members of a tier. The title is public; the text is not.</p>
<div class="post-list">${items}</div></section>`;
}

/**
 * The dashboard's posts: the composer, the creator's own posts (with the text they wrote) and, for
 * staff, the moderation list over every creator's posts.
 */
function postsAdmin({ posts, tiers, moderation, token, base }) {
    const composer = tiers.length ? `<details class="card"><summary>New post</summary>
<form method="post" action="${base}/posts" data-post-upload-form>${csrf(token)}
<label>Title <input name="title" maxlength="140" required></label>
<label>Text (Markdown) <textarea name="body" rows="6" required></textarea></label>
<fieldset><legend>Who reads it</legend>${tiers.map((t) => `<label class="check"><input type="checkbox" name="tiers" value="${t}"> Tier ${t}</label>`).join('')}</fieldset>
<div class="field"><span>Image (optional)</span>
<div data-post-upload data-accept="image/png,image/jpeg,image/webp,image/gif"></div>
<p class="muted small" data-post-upload-status role="status" aria-live="polite"></p>
<div data-post-upload-progress hidden></div>
</div>
<p class="muted small">A member of a higher tier reads posts written for a lower tier too. The text is only ever sent to members.</p>
<button type="submit">Publish post</button></form></details>`
        : '<p class="muted">Publish a plan first: a post is written for the members of one of your tiers.</p>';
    const mine = posts.length ? posts.map((p) => `<article class="card post"><h3>${esc(p.title)}</h3>
<p class="muted small">${esc(p.tiers.map((t) => `Tier ${t}`).join(', '))} · ${fmtDate(p.published_at)} · <span class="pill">${esc(p.status)}</span></p>
${p.image && p.image.url ? `<p><img src="${esc(p.image.url)}" alt="" style="max-width:100%;height:auto"></p>` : ''}
<div class="post-body">${p.body_html}</div>
<form method="post" action="${base}/posts/${esc(p.id)}/${p.status === 'hidden' ? 'unhide' : 'hide'}" class="inline">${csrf(token)}<button type="submit" class="button-quiet">${p.status === 'hidden' ? 'Show again' : 'Hide'}</button></form>
</article>`).join('') : kit.empty({ icon: 'file', title: 'No posts yet', text: 'Write a members-only post below and it appears here.' });
    const mod = moderation && moderation.length ? `<section><h2>Moderation</h2>
<ul class="rules">${moderation.map((m) => `<li><b>${esc(m.title)}</b> · ${esc(m.creator)} · ${esc(m.tiers.map((t) => `Tier ${t}`).join(', '))} · <span class="pill">${esc(m.status)}</span>
<form method="post" action="/dashboard/moderation/posts/${esc(m.id)}/hide" class="inline">${csrf(token)}<button type="submit" class="button-quiet">Hide</button></form>
<form method="post" action="/dashboard/moderation/posts/${esc(m.id)}/unhide" class="inline">${csrf(token)}<button type="submit" class="button-quiet">Show again</button></form></li>`).join('')}</ul></section>` : '';
    return `<section><h2>Members-only posts</h2>
<p class="muted small">A post is written for the members of one or more of your tiers. Only a member of that tier reads the text; everyone else sees the title and a way to join.</p>
${composer}
${mine}</section>${mod}`;
}

/** The creator's public plan page. */
function creatorPage({ creator, plans, viewer, member, rates, providers, token, query, isOwner, posts = [], readOnly = false }) {
    const name = creator.display_name || creator.username;
    const status = member && member.status === 'active'
        ? `<div class="card member-box"><p><b>You are a member.</b> ${member.cancel_at_period_end ? `Your membership ends on ${fmtDate(member.expires_at)}.` : `Paid through ${fmtDate(member.expires_at)}.`}</p>
${member.membership && member.membership.plan_version ? `<p class="muted">You joined under ${esc(member.membership.plan_version.name)} v${esc(member.membership.plan_version.version)}. Those terms stay yours while the membership lasts.</p>` : ''}<p><a href="/me">Manage your memberships</a></p></div>`
        : member && member.status === 'unknown'
            ? '<div class="card member-box"><p class="muted">We could not confirm your membership with OpenVibe.Billing just now. Nothing about it has changed; try again shortly.</p></div>'
            : '';
    const periodDays = rates && rates.subscription ? Number(rates.subscription.period_days) : null;
    // Billing says whether it takes money now; the form comes back by itself the moment it does.
    const pay = paymentsFrom(rates);
    let closed = false;   // a plan someone could join if Billing took money: the note goes once above the plans
    const planCards = plans.length ? plans.map((p) => {
        const v = p.current_version;
        const join = readOnly ? '' : !p.purchasable
            ? `<p class="muted">${p.billing_kind && p.status === 'published' ? 'This plan has no price yet, so it cannot be joined.' : 'This plan is not sold through Billing yet.'}</p>`
            : isOwner ? '<p class="muted">The plan you offer your members (you are not subscribed to it).</p>'
                : member && member.status === 'active' ? ''
                    : !providers.length ? '<p class="muted">Joining through OpenVibe.Billing is not open yet.</p>'
                    // Closed: Billing's note once above the plans; each plan says so, and offers the Vibes join under it when it can.
                    : !pay.open ? ((closed = true), '<p class="muted">Joining is closed for now.</p>' + (rates && providers.includes('credit') ? vibesJoin({ creator, plan: p, viewer, token }) : ''))
                    : viewer
                        ? `<form method="post" action="${creatorPath(creator)}/join" class="join">${csrf(token)}<input type="hidden" name="plan_id" value="${esc(p.id)}">
<label>Pay with <select name="provider">${providers.map((x) => `<option value="${esc(x)}">${esc(x === 'credit' ? 'your Vibes credit' : x === 'powerchat' ? 'PowerChat' : x)}</option>`).join('')}</select></label>
<label class="check"><input type="checkbox" name="auto_renew" value="1" checked> Renew automatically</label>
<button type="submit">Join ${esc(v.name)}</button></form>`
                        : `<p><a class="button" href="/auth/login?next=${encodeURIComponent(creatorPath(creator))}">Sign in to join</a></p>`;
        return `<article class="card plan" id="plan-${esc(p.slug)}">
<h2>${esc(v.name)}${plans.filter((x) => x.billing_kind).length > 1 && p.tier ? ` <span class="pill">Tier ${esc(p.tier)}</span>` : ''}</h2>
${v.description ? `<p>${esc(planSummary(v.description, p.billing_kind === 'channel_subscription' ? periodDays : null))}</p>` : ''}
${benefitsAndPerks(v)}
${!readOnly && p.purchasable ? priceLine(rates, p.price_cents) : ''}
${join}
<p class="muted small">Version ${esc(v.version)} · published ${fmtDate(v.published_at)}${readOnly ? '' : ` · <a href="${creatorPath(creator)}/plans/${encodeURIComponent(p.slug)}">terms history</a>`}</p>
</article>`;
    }).join('') : kit.empty({ icon: 'members', title: 'No plan is published yet', text: 'This creator has not published a membership yet.', action: { href: '/', label: 'Find another creator', icon: 'search' } });
    return `<section class="creator-head"><p class="eyebrow">Membership</p><h1>${esc(name)}</h1><p class="muted">@${esc(creator.username)}</p>
${creator.bio ? `<p>${esc(creator.bio)}</p>` : ''}</section>
${notice(query)}
${readOnly ? '<p class="notice" role="status">Joining is temporarily unavailable while OpenVibe.Network checks are offline.</p>' : status}
${closed ? paymentsNote(pay, !!rates) : ''}
<section class="plans">${planCards}</section>
${postsSection(posts)}`;
}

/** Public terms history of one plan: every published version, unchanged. */
function planHistory({ creator, plan, versions }) {
    return `<section><p class="eyebrow"><a href="${creatorPath(creator)}">${esc(creator.display_name || creator.username)}</a></p>
<h1>Terms history</h1>
<p class="muted">Each edit of a plan is a new version. Members keep the version they joined under; earlier versions are never rewritten.</p>
${versions.map((v) => `<article class="card version"><h2>${esc(v.name)} <span class="muted">v${esc(v.version)}</span></h2>
<p class="muted small">Published ${fmtDate(v.published_at)}${v.change_note ? ` · ${esc(v.change_note)}` : ''}</p>
${v.description ? `<p>${esc(v.description)}</p>` : ''}${benefitsAndPerks(v)}</article>`).join('')}
<p><a href="${creatorPath(creator)}#plan-${esc(plan.slug)}">Back to the plan</a></p></section>`;
}

/** The member's own status page. */
function memberPage({ viewer, rows, token, query }) {
    if (!viewer) {
        return `<section class="card narrow"><h1>Your memberships</h1><p>Sign in with your OpenVibe account to see the plans you belong to and the terms you joined under.</p>
<p><a class="button" href="/auth/login?next=%2Fme">Sign in</a> <a class="button button-quiet" href="/#creators">Browse creators</a></p></section>`;
    }
    const body = rows.length ? rows.map(({ membership: m, creator: c, entitlement: e, preferences: pref }) => {
        const who = creatorPath(c) ? `<a href="${creatorPath(c)}">${esc(c.display_name || c.username)}</a>` : 'a creator';
        const state = !e ? '<span class="pill">unknown</span>'
            : e.status === 'active' ? `<span class="pill pill-on">active</span> ${e.cancel_at_period_end ? `ends ${fmtDate(e.expires_at)}` : `paid through ${fmtDate(e.expires_at)}`}`
                : e.status === 'inactive' ? `<span class="pill">ended</span>${e.expires_at ? ` ${fmtDate(e.expires_at)}` : ''}`
                    : '<span class="pill">unconfirmed</span> OpenVibe.Billing did not answer just now; nothing changed';
        const v = m.plan_version;
        const cancel = e && e.status === 'active' && !e.cancel_at_period_end
            ? `<form method="post" action="/me/${encodeURIComponent(m.creator_id)}/cancel">${csrf(token)}<button type="submit" class="button-quiet">Cancel at period end</button></form>` : '';
        return `<article class="card membership"><h2>${who}</h2><p>${state}</p>
${v ? `<p>Joined under <b>${esc(v.name)}</b> v${esc(v.version)}${v.terms && v.terms.perks && v.terms.perks.length ? ` · perks: ${v.terms.perks.map((p) => esc(p.name)).join(', ')}` : ''}</p>` : '<p class="muted">Billing records this membership; the creator has no VIP plan for it.</p>'}
<form method="post" action="/me/${encodeURIComponent(m.creator_id)}/preferences" class="prefs">${csrf(token)}
<label class="check"><input type="checkbox" name="show_badge" value="1"${pref.show_badge ? ' checked' : ''}> Show my member badge</label>
<button type="submit" class="button-quiet">Save</button></form>
${cancel}</article>`;
    // UI note #161 (12-08): the empty state was a dead end; it offers the way to the creators.
    }).join('') : '<p class="muted">You have no memberships yet.</p><p><a class="button" href="/#creators">Find a creator</a></p>';
    return `<section><h1>Your memberships</h1>${notice(query)}${body}
<p class="muted small">Charges, renewals and refunds are OpenVibe.Billing's; the status shown here is confirmed with Billing when it is not recent.</p></section>`;
}

function checkoutPage({ creator, out }) {
    const ref = out.checkout_ref;
    return `<section class="card narrow"><h1>Finish joining ${esc(creator.display_name || creator.username)}</h1>
${out.checkout_url ? `<p><a class="button" href="${esc(out.checkout_url)}" rel="noopener">Continue to payment</a></p>` : ''}
${ref && !out.checkout_url ? `<p>Complete the payment on PowerChat with this reference: <code>${esc(ref)}</code>${out.amount_cents ? ` (${money(out.amount_cents)})` : ''}.</p>` : ''}
<p class="muted">Your membership starts as soon as OpenVibe.Billing confirms the payment; <a href="/me">your memberships</a> shows it then.</p></section>`;
}

// ── Dashboard ────────────────────────────────────────────────
function perkChoices(allPerks, selectedKeys) {
    if (!allPerks.length) return kit.empty({ icon: 'gift', title: 'No perks yet', text: 'Define a perk below and it can be included in a plan.' });
    return `<fieldset class="perk-choices"><legend>Perks</legend>${allPerks.map((p) => `<label class="check"><input type="checkbox" name="perks" value="${esc(p.key)}"${selectedKeys.includes(p.key) ? ' checked' : ''}> ${esc(p.name)}${p.scope === 'network' ? ' <span class="muted small">(network)</span>' : ''}</label>`).join('')}</fieldset>`;
}

function planEditor({ plan, allPerks, token, base, priceTable }) {
    const v = plan.draft_version || plan.current_version;
    const keys = v ? v.perks.map((p) => p.key) : [];
    const versions = (plan.versions || []).map((x) => `<li>v${esc(x.version)} · ${esc(x.name)} · ${x.published_at ? `published ${fmtDate(x.published_at)}` : 'draft'}${x.change_note ? ` · ${esc(x.change_note)}` : ''}${x.perks.length ? ` · perks: ${x.perks.map((p) => esc(p.key)).join(', ')}` : ''}</li>`).join('');
    const actions = [
        plan.status === 'draft' ? `<form method="post" action="${base}/plans/${esc(plan.id)}/publish" class="inline">${csrf(token)}<button type="submit">Publish</button></form>` : '',
        plan.status !== 'archived' ? `<form method="post" action="${base}/plans/${esc(plan.id)}/archive" class="inline">${csrf(token)}<button type="submit" class="button-quiet">Archive</button></form>` : '',
    ].join(' ');
    return `<article class="card plan-editor"><h3>${esc(v ? v.name : plan.slug)} <span class="pill">${esc(plan.status)}</span></h3>
<p class="muted small">${plan.billing_kind ? `Tier ${esc(plan.tier)}, sold through OpenVibe.Billing as a channel subscription${plan.price_cents != null ? ` at <b>${money(plan.price_cents)}</b> a month` : priceTable ? ', with no price yet: set one so members can join' : ''}.` : 'Not sold through Billing (terms only).'} ${plan.current_version ? `New members buy v${esc(plan.current_version.version)}.` : ''}</p>
${plan.billing_kind && plan.status !== 'archived' ? `<form method="post" action="${base}/plans/${esc(plan.id)}/price" class="inline price-form">${csrf(token)}<label>Monthly price ($) <input name="price" inputmode="decimal" required pattern="\\$?[0-9]{1,6}(\\.[0-9]{1,2})?" size="8" value="${plan.price_cents != null ? esc((plan.price_cents / 100).toFixed(2)) : ''}"${priceTable && priceTable.minCents ? ` placeholder="${esc((priceTable.minCents / 100).toFixed(2))} to ${esc((priceTable.maxCents / 100).toFixed(2))}"` : ''}></label> <button type="submit" class="button-quiet">Set price</button></form>` : ''}
${plan.status !== 'archived' ? `<details><summary>Edit (creates version ${esc((plan.versions || []).length + 1)})</summary>
<form method="post" action="${base}/plans/${esc(plan.id)}">${csrf(token)}
<label>Name <input name="name" maxlength="80" required value="${esc(v ? v.name : '')}"></label>
<label>Description <textarea name="description" maxlength="2000" rows="3">${esc(v && v.description ? v.description : '')}</textarea></label>
<label>Benefits, one per line <textarea name="benefits" rows="3">${esc(v ? v.benefits.join('\n') : '')}</textarea></label>
${perkChoices(allPerks, keys)}
<label>What changed <input name="change_note" maxlength="300"></label>
<p class="muted small">Members who already joined keep the version they joined under.</p>
<button type="submit">Save as a new version</button></form></details>` : ''}
${actions}
<details><summary>Versions (${esc((plan.versions || []).length)})</summary><ul class="versions">${versions}</ul></details></article>`;
}

/** The dashboard's "Share" card: the public card, badge and widget, and the member count switch. */
function shareCard({ creator, embeds, hasPlan }) {
    if (!embeds) return '';
    if (!hasPlan) return '<section class="card"><h2>Share your memberships</h2><p class="muted">Publish a plan to get a member badge, a card and a widget for your other sites.</p></section>';
    // The snippets are HTML the creator pastes elsewhere: escaped as HTML first, then again for the input.
    const name = esc(creator.display_name || creator.username);
    const img = `<a href="${esc(embeds.page)}"><img src="${esc(embeds.badge)}" alt="Member of ${name} on OpenVibe.VIP" height="20"></a>`;
    const frame = `<iframe src="${esc(embeds.widget)}" title="${name} memberships" width="320" height="180" style="border:0" loading="lazy"></iframe>`;
    return `<section class="card"><h2>Share your memberships</h2>
<p class="muted small">For your stream page, your site or anywhere else. They show your published plans${creator.show_member_count ? ' and how many members you have' : ''}, never who your members are, and they set no cookies.</p>
<p><img src="${esc(embeds.badge)}" alt="" height="20"></p>
<label>Badge (HTML) <input readonly value="${esc(img)}"></label>
<label>Widget (HTML; add <code>?theme=light</code> or <code>?theme=dark</code> to fix its colours) <input readonly value="${esc(frame)}"></label>
<label>Card for developers (JSON, open to any site) <input readonly value="${esc(embeds.card)}"></label></section>`;
}

function dashboard({ viewer, creator, isNetwork, isStaff, plans, allPerks, ownPerks, members, membersSource, rules, token, query, base, embeds, priceTable = null, posts = [], postTiers = [], moderation = [] }) {
    if (!viewer) {
        return `<section class="card narrow"><h1>Creator dashboard</h1><p>Sign in with your OpenVibe account to offer a membership plan.</p>
<p><a class="button" href="/auth/login?next=%2Fdashboard">Sign in</a></p></section>`;
    }
    const title = isNetwork ? 'Network plans' : 'Your membership plans';
    const pageLink = !isNetwork && creatorPath(creator) ? `<p class="muted">Your public page: <a href="${creatorPath(creator)}">openvibe.vip${creatorPath(creator)}</a></p>` : '';
    const planOptions = plans.filter((p) => p.status !== 'archived').map((p) => `<option value="${esc(p.id)}">${esc((p.current_version || p.draft_version || {}).name || p.slug)}</option>`).join('');
    return `<section><h1>${title}</h1>${isStaff ? `<p class="muted small">${isNetwork ? '<a href="/dashboard">Your own plans</a>' : '<a href="/dashboard?as=network">Network plans (staff)</a>'}</p>` : ''}${pageLink}${notice(query)}</section>
${isNetwork ? '' : `<section class="card"><h2>Profile</h2><form method="post" action="${base}/profile">${csrf(token)}
<p>Your username is managed in <a href="https://openvibe.network/account/username">OpenVibe account settings</a>.</p>
<label>About your memberships <textarea name="bio" maxlength="2000" rows="3">${esc(creator.bio || '')}</textarea></label>
<label class="check"><input type="checkbox" name="show_member_count" value="1"${creator.show_member_count ? ' checked' : ''}> Show how many members you have on your card and widget</label>
<button type="submit">Save</button></form></section>
${shareCard({ creator, embeds, hasPlan: plans.some((p) => p.status === 'published') })}`}
<section><h2>Plans</h2>${plans.length ? plans.map((p) => planEditor({ plan: p, allPerks, token, base, priceTable })).join('') : kit.empty({ icon: 'members', title: 'No plans yet', text: 'Make the first tier below: a name, what it includes and a monthly price.' })}
<details class="card"><summary>New plan</summary><form method="post" action="${base}/plans">${csrf(token)}
<label>Name <input name="name" maxlength="80" required></label>
<label>Description <textarea name="description" maxlength="2000" rows="3"></textarea></label>
<label>Benefits, one per line <textarea name="benefits" rows="3"></textarea></label>
${perkChoices(allPerks, [])}
${isNetwork ? '' : `<label>Tier <select name="tier"><option value="">the next free tier</option>${Array.from({ length: 10 }, (_, i) => `<option value="${i + 1}"${plans.some((p) => p.billing_kind && p.status !== 'archived' && p.tier === i + 1) ? ' disabled' : ''}>Tier ${i + 1}</option>`).join('')}</select></label>
<label>Monthly price ($) <input name="price" inputmode="decimal" pattern="\\$?[0-9]{1,6}(\\.[0-9]{1,2})?" size="8"${priceTable && priceTable.minCents ? ` placeholder="${esc((priceTable.minCents / 100).toFixed(2))} to ${esc((priceTable.maxCents / 100).toFixed(2))}"` : ''}></label>`}
<label class="check"><input type="checkbox" name="publish" value="1"> Publish now</label>
<p class="muted small">${isNetwork ? 'Network plans are terms only until Billing sells a network membership.' : `Each plan is one tier of your membership, sold through OpenVibe.Billing as your channel subscription at the price you set${priceTable && priceTable.defaultCents ? ` (tier 1 without a price sells at ${money(priceTable.defaultCents)})` : ''}. A member holds one tier at a time; put everything a tier includes in its perks and benefits.`}</p>
<button type="submit">Create plan</button></form></details></section>
<section><h2>Perks</h2>
${ownPerks.length ? `<ul class="perk-admin">${ownPerks.map((p) => `<li><details><summary><b>${esc(p.name)}</b> <span class="muted small">${esc(p.key)} · ${esc(p.kind)} · ${esc(p.status)}</span></summary>
<form method="post" action="${base}/perks/${esc(p.id)}">${csrf(token)}
<label>Name <input name="name" maxlength="80" value="${esc(p.name)}"></label>
<label>Description <input name="description" maxlength="500" value="${esc(p.description || '')}"></label>
<label>Product bindings, one "product binding" per line <textarea name="bindings" rows="2">${esc(p.bindings.map((b) => `${b.product} ${b.binding}`).join('\n'))}</textarea></label>
<label>Status <select name="status"><option value="active"${p.status === 'active' ? ' selected' : ''}>active</option><option value="retired"${p.status === 'retired' ? ' selected' : ''}>retired</option></select></label>
<p class="muted small">Renaming a perk does not change the terms of published versions.</p>
<button type="submit">Save perk</button></form></details></li>`).join('')}</ul>` : kit.empty({ icon: 'gift', title: 'No perks of your own yet', text: 'Add one below and include it in a plan.' })}
<details class="card"><summary>New perk</summary><form method="post" action="${base}/perks">${csrf(token)}
<label>Name <input name="name" maxlength="80" required></label>
<label>Key (a-z, 0-9, -) <input name="key" maxlength="48" pattern="[a-z0-9][a-z0-9-]*"></label>
<label>Description <input name="description" maxlength="500"></label>
<label>Kind <select name="kind">${['badge', 'emote', 'gated_content', 'room', 'role', 'other'].map((k) => `<option>${k}</option>`).join('')}</select></label>
<label>Product bindings, one "product binding" per line (e.g. <code>chat badge</code>) <textarea name="bindings" rows="2"></textarea></label>
<button type="submit">Create perk</button></form></details></section>
${isNetwork ? '' : `${postsAdmin({ posts, tiers: postTiers, moderation, token, base })}<section><h2>Members</h2>
${members.length ? `<table class="members"><thead><tr><th>Member</th><th>Plan version</th><th>Paid through</th></tr></thead><tbody>${members.map((m) => `<tr><td><code>${esc(m.member.id)}</code></td><td>${m.membership && m.membership.plan_version ? `${esc(m.membership.plan_version.name)} v${esc(m.membership.plan_version.version)}` : '—'}</td><td>${fmtDate(m.current_period_end)}${m.cancel_at_period_end ? ' (ends)' : ''}</td></tr>`).join('')}</tbody></table>` : kit.empty({ icon: 'members', title: 'No active members yet', text: 'When someone joins one of your plans their membership appears here.' })}
<p class="muted small">${membersSource === 'billing' ? 'From OpenVibe.Billing.' : 'OpenVibe.Billing did not answer; this is VIP\'s recent projection and may be incomplete.'}</p></section>
<section><h2>Members-only resources</h2>
<p class="muted small">A product (Blog, Wiki, Community, Chat, Live) asks VIP whether a viewer may see a resource you gate here; anything VIP cannot confirm is refused.</p>
${rules.length ? `<ul class="rules">${rules.map((r) => `<li><code>${esc(r.resource.service)}/${esc(r.resource.type)}/${esc(r.resource.id)}</code> · ${esc(r.requirement)}${r.perk_key ? ` ${esc(r.perk_key)}` : ''}${r.sensitive ? ' · always checked with Billing' : ''}
<form method="post" action="${base}/rules/${esc(r.id)}/disable" class="inline">${csrf(token)}<button type="submit" class="button-quiet">Remove</button></form></li>`).join('')}</ul>` : ''}
<details class="card"><summary>Gate a resource</summary><form method="post" action="${base}/rules">${csrf(token)}
<label>Product <input name="service" required placeholder="blog" pattern="[a-z][a-z0-9-]{1,39}"></label>
<label>Type <input name="type" required placeholder="post" pattern="[a-z][a-z0-9_]{1,39}"></label>
<label>Id <input name="id" required maxlength="128"></label>
<label>Who may see it <select name="requirement"><option value="member">any member</option><option value="plan">members of one plan</option><option value="perk">members whose plan includes a perk</option></select></label>
<label>Plan <select name="plan_id"><option value="">—</option>${planOptions}</select></label>
<label>Perk <select name="perk_key"><option value="">—</option>${allPerks.map((p) => `<option value="${esc(p.key)}">${esc(p.name)}</option>`).join('')}</select></label>
<label class="check"><input type="checkbox" name="sensitive" value="1"> Always check with Billing (slower; for sensitive content)</label>
<button type="submit">Save rule</button></form></details></section>`}`;
}

module.exports = {
    HOME_TITLE, HOME_DESCRIPTION, HOME_FAQ, homeFaqJsonLd,
    errorPage, home, creatorPage, planHistory, memberPage, checkoutPage, dashboard, postsSection, fmtDate, benefitsAndPerks,
};
