'use strict';

/**
 * The public face of a creator's memberships, reused by other products and other sites (roadmap
 * §11.3 "reusable membership badge/card/widget endpoints"; rendered by server/web/embeds.js):
 *
 *   card(creator)    plan names and terms (the current published version), perks, each plan's tier and
 *                    Billing's price for it (domain/prices.js), the join and terms links, the member
 *                    count, and the badge and widget URLs
 *   badge(creator)   what a member's badge reads: the name of the badge perk in the plan new members
 *                    buy ("Subscriber badge" → "Subscriber"), else "Member"
 *
 * Only public things: published plans (never drafts or archived ones), public terms, perk names and
 * kinds (never product binding configs), and a member COUNT (never who), which the creator can switch
 * off (vip_creators.show_member_count). A creator with no published plan has no card.
 *
 * The member count is Billing's (active subscriptions to the creator), reused for
 * config.embeds.memberCountTtlMs; when Billing does not answer the last count is kept (flagged
 * stale), or none is shown. VIP's projection is not used for it: it only holds members someone asked
 * about recently.
 */
const { creatorPath } = require('../creator-links');
const { paymentsFrom } = require('./checkout');
const BADGE_SUFFIX = /\s+badge$/i;

function createCards({ db, config, creators, plans, perks, billing, prices = null, now, log = console }) {
    const counts = new Map();   // creator id → { at, count, stale, pending }
    let rates = { at: -Infinity, value: null };

    /**
     * Billing's rates, cached like the plan pages do: { sub } the price new members pay, and { open } whether Billing
     * takes money now. When Billing does not answer the last price stays, but payments count as closed.
     */
    async function price() {
        if (now() - rates.at >= config.billing.ratesTtlMs) {
            try { rates = { at: now(), value: await billing.rates() }; } catch { rates = { at: now() - config.billing.ratesTtlMs + 30_000, value: rates.value ? { ...rates.value, payments: null } : null }; }
        }
        const sub = rates.value && rates.value.subscription;
        return { sub: sub && sub.price_cents ? sub : null, open: paymentsFrom(rates.value).open };
    }

    /**
     * { count, shown, stale }: Billing's count of active members, or count null when the creator hides
     * it or nothing is known yet. One Billing call at a time per creator; after a failure the last
     * count is served (stale) and Billing is asked again 30 s later.
     */
    async function memberCount(c) {
        if (!c || c.kind !== 'creator' || !c.show_member_count) return { count: null, shown: false, stale: false };
        const hit = counts.get(c.id);
        if (hit && hit.pending) return hit.pending;
        if (hit && now() - hit.at < config.embeds.memberCountTtlMs) return { count: hit.count, shown: true, stale: hit.stale };
        const pending = billing.listSubscriptions({ streamer: c.subject, status: 'active' })
            .then((out) => {
                const count = new Set((out.subscriptions || []).map((x) => x.subscriber && x.subscriber.id).filter(Boolean)).size;
                counts.set(c.id, { at: now(), count, stale: false });
                return { count, shown: true, stale: false };
            })
            .catch((e) => {
                log.warn(`[VIP] member count for ${c.id}: ${e.message}`);
                const count = hit ? hit.count : null;
                counts.set(c.id, { at: now() - config.embeds.memberCountTtlMs + 30_000, count, stale: count != null });
                return { count, shown: true, stale: count != null };
            });
        counts.set(c.id, { ...(hit || { at: -Infinity, count: null, stale: false }), pending });
        return pending;
    }

    const kindOf = async (perkId) => { const p = await perks.byId(perkId); return p ? p.kind : 'other'; };

    /** The published plans of a creator, each at the version new members buy, with its tier's price. */
    async function publicPlans(c) {
        const list = (await Promise.all((await plans.list({ creatorId: c.id })).map(async (p) => await plans.present(p)))).filter((p) => p.current_version);
        return prices ? await prices.withPrices(c.subject, list) : list;
    }

    async function badge(c, list = null) {
        if (!list) list = await publicPlans(c);
        const plan = list.find((p) => p.purchasable) || list[0];
        const v = plan && plan.current_version;
        const kinds = v ? await Promise.all(v.perks.map(async (x) => await kindOf(x.id))) : [];
        const perk = v && v.perks.find((_, i) => kinds[i] === 'badge');
        const label = perk ? perk.name.replace(BADGE_SUFFIX, '').trim() || perk.name : 'Member';
        return { label: label.slice(0, 24) };
    }

    const urls = (c) => {
        const path = creatorPath(c);
        if (!path) return null;
        return {
            page: `${config.baseUrl}${path}`, badge: `${config.baseUrl}/embed${path}/badge.svg`,
            widget: `${config.baseUrl}/embed${path}/widget`, card: `${config.baseUrl}/embed${path}/card.json`,
        };
    };

    /** The public card of a creator row, or null when it has none (no handle, suspended, no published plan). */
    async function card(c) {
        const u = urls(c);
        if (!u || !c.username) return null;
        const list = await publicPlans(c);
        if (!list.length) return null;
        const [members, charge] = await Promise.all([memberCount(c), list.some((p) => p.purchasable) ? await price() : null]);
        const sub = charge && charge.sub;
        // The plan page shows Billing's words in place of the form while it takes no money: the card does not say "Join".
        const joiningOpen = config.billing.providers.length > 0 && !!charge && charge.open;
        return {
            creator: { username: c.username, display_name: c.display_name || c.username, url: u.page },
            plans: (await Promise.all(list.map(async (p) => {
                const v = p.current_version;
                return {
                    id: p.id, slug: p.slug, name: v.name, description: v.description, benefits: v.benefits, version: v.version,
                    perks: (await Promise.all(v.perks.map(async (x) => ({ key: x.key, name: x.name, kind: await kindOf(x.id) })))),
                    purchasable: p.purchasable, tier: p.tier,
                    price_cents: p.price_cents != null ? p.price_cents : null,
                    join_url: `${u.page}#plan-${encodeURIComponent(p.slug)}`,
                    terms_url: `${u.page}/plans/${encodeURIComponent(p.slug)}`,
                };
            }))),
            join_url: u.page,
            joining_open: joiningOpen,
            // The lowest price a new member can join at (one plan per tier, each priced by Billing).
            price: sub ? { price_cents: lowest(list, sub), period_days: sub.period_days, charged_by: 'OpenVibe.Billing' } : null,
            members: { count: members.count, shown: members.shown, stale: members.stale },
            badge: { ...await badge(c, list), svg_url: u.badge },
            widget_url: u.widget,
            card_url: u.card,
        };
    }

    function lowest(list, sub) {
        const priced = list.filter((p) => p.purchasable && p.price_cents != null).map((p) => p.price_cents);
        return priced.length ? Math.min(...priced) : sub.price_cents;
    }

    return { card, badge, memberCount, publicPlans, urls };
}

module.exports = { createCards };
