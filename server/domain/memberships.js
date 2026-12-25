'use strict';

/**
 * vip_memberships: VIP's record of WHICH PLAN VERSION a membership was bought under, plus member
 * preferences. Whether the membership is active is never stored here — that is Billing's
 * entitlement (projected in vip_entitlement_projection, re-checked with Billing when stale).
 *
 * Version rules (plan terms are never rewritten):
 *   - a new membership (first grant, or a grant after the previous one lapsed) takes the version of
 *     the member's own checkout hand-off when there is one for the tier Billing charged, else the
 *     creator's current purchasable version at that tier (a subscription bought elsewhere, e.g. on
 *     Live before its cutover, is tier 1); a hand-off for another tier is never used;
 *   - a renewal keeps the version the membership already has, however often the plan was edited,
 *     unless Billing's tier is not the tier of that plan (then it is filed under the plan of Billing's tier);
 *   - a membership Billing grants for a creator with no VIP plan is recorded with no plan.
 */
const { prefixedId, iso, json } = require('../util');

const CHECKOUT_WINDOW_MS = 14 * 86_400_000;

/** Billing's tier when it reported a whole number from 1 up, else null. */
function reportedTier(tier) {
    const n = Number(tier);
    return tier != null && Number.isSafeInteger(n) && n >= 1 ? n : null;
}
const tierOrOne = (tier) => reportedTier(tier) || 1;

function createMemberships({ db, now, creators, plans }) {
    const get = async (member, creatorId) => await db.prepare('SELECT * FROM vip_memberships WHERE member_subject = ? AND creator_id = ?').get(member, creatorId) || null;
    const byId = async (id) => await db.prepare('SELECT * FROM vip_memberships WHERE id = ?').get(id) || null;

    /** The member's newest recent hand-off for a plan sold at `tier` (a hand-off for another tier is not this payment). */
    async function pendingCheckout(member, creatorId, tier = 1) {
        const since = iso(now() - CHECKOUT_WINDOW_MS);
        return await db.prepare(`SELECT k.* FROM vip_checkouts k JOIN vip_plans p ON p.id = k.plan_id
            WHERE k.member_subject = ? AND k.creator_id = ? AND k.status IN ('handed_off', 'paid') AND k.created_at >= ?
            AND p.billing_kind IS NOT NULL AND p.billing_tier = ? ORDER BY k.created_at DESC LIMIT 1`).get(member, creatorId, since, tierOrOne(tier)) || null;
    }

    /** The tier of a plan as Billing sells it, or null for a plan Billing does not sell (or none). */
    async function planTier(planId) {
        const plan = planId ? await plans.byId(planId) : null;
        return plan && plan.billing_kind ? Number(plan.billing_tier) || 1 : null;
    }

    /** Record the version a membership is under. Inside the projection's transaction. */
    async function onProjection({ prev, next, reason, origin = null, checkoutId = null, tier = null }) {
        const creator = await creators.bySubject(next.creator_subject) || await creators.ensure({ subject: next.creator_subject, origin: 'system' });
        const member = next.member_subject;
        let m = await get(member, creator.id);
        const at = iso(now());
        if (!next.active) return { membership: m, creator };
        // A membership that exists keeps its version unless this is a NEW purchase after a lapse:
        // Billing says 'granted' after we saw it inactive, or the member's own checkout settled.
        // Billing's tier is what the member pays for; without one, a subscription is tier 1 (what Billing sells elsewhere).
        const billingTier = reportedTier(tier);
        const paidTier = billingTier || 1;
        const pending = checkoutId ? null : await pendingCheckout(member, creator.id, paidTier);
        const lapsed = prev && !prev.active;
        // A membership filed under a plan of another tier than Billing's is filed again, under Billing's.
        const heldTier = m && billingTier ? await planTier(m.plan_id) : null;
        const otherTier = heldTier !== null && heldTier !== billingTier;
        const newPurchase = !!checkoutId || otherTier || (lapsed && (reason === 'granted' || (reason !== 'renewed' && !!pending)));
        if (m && !newPurchase) {
            if (next.subscription_id && next.subscription_id !== m.billing_subscription_id) {
                await db.prepare('UPDATE vip_memberships SET billing_subscription_id = ?, updated_at = ? WHERE id = ?').run(next.subscription_id, at, m.id);
                m = await get(member, creator.id);
            }
            return { membership: m, creator };
        }
        // A new membership, or a new purchase after a lapse: which terms did the member buy?
        let planId = null;
        let versionId = null;
        let how = origin || 'billing';
        let checkout = checkoutId ? await db.prepare('SELECT * FROM vip_checkouts WHERE id = ?').get(checkoutId) || null : pending;
        // VIP's own checkout charged its plan's tier; when Billing reports another, Billing's tier decides.
        if (checkout && checkoutId && billingTier && (await planTier(checkout.plan_id)) !== billingTier) checkout = null;
        if (checkout) {
            planId = checkout.plan_id; versionId = checkout.plan_version_id; how = 'checkout';
            await db.prepare("UPDATE vip_checkouts SET status = 'used', billing_subscription_id = COALESCE(billing_subscription_id, ?), updated_at = ? WHERE id = ?").run(next.subscription_id || null, at, checkout.id);
        } else {
            const plan = await plans.purchasable(creator.id, next.kind === 'channel_subscription' ? 'channel_subscription' : next.kind, paidTier);
            if (plan) { planId = plan.id; versionId = plan.current_version_id; }
        }
        if (m) {
            await db.prepare(`UPDATE vip_memberships SET plan_id = ?, plan_version_id = ?, billing_subscription_id = COALESCE(?, billing_subscription_id), origin = ?,
                terms_since = ?, updated_at = ? WHERE id = ?`).run(planId, versionId, next.subscription_id || null, how, at, at, m.id);
        } else {
            await db.prepare(`INSERT INTO vip_memberships (id, member_subject, creator_id, plan_id, plan_version_id, billing_subscription_id, origin, joined_at, terms_since, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(prefixedId('vms', now()), member, creator.id, planId, versionId, next.subscription_id || null, how, at, at, at);
        }
        return { membership: await get(member, creator.id), creator };
    }

    async function preferences(member, creatorId) {
        const p = await db.prepare('SELECT * FROM vip_member_preferences WHERE member_subject = ? AND creator_id = ?').get(member, creatorId);
        return { show_badge: p ? !!p.show_badge : true, listed: p ? !!p.listed : false };
    }
    async function setPreferences(member, creatorId, { showBadge, listed }) {
        const cur = await preferences(member, creatorId);
        const sb = showBadge === undefined ? cur.show_badge : !!showBadge;
        const li = listed === undefined ? cur.listed : !!listed;
        await db.prepare(`INSERT INTO vip_member_preferences (member_subject, creator_id, show_badge, listed, updated_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (member_subject, creator_id) DO UPDATE SET show_badge = excluded.show_badge, listed = excluded.listed, updated_at = excluded.updated_at`)
            .run(member, creatorId, sb ? 1 : 0, li ? 1 : 0, iso(now()));
        return await preferences(member, creatorId);
    }

    const forMember = async (member) => await db.prepare('SELECT * FROM vip_memberships WHERE member_subject = ? ORDER BY joined_at DESC').all(member);
    const forCreator = async (creatorId) => await db.prepare('SELECT * FROM vip_memberships WHERE creator_id = ? ORDER BY joined_at DESC').all(creatorId);

    /** The perk keys a membership's version grants (its own snapshot, never the plan's latest). */
    async function perkKeys(m) {
        if (!m || !m.plan_version_id) return [];
        return (await plans.versionPerks(m.plan_version_id)).map((p) => p.perk_key);
    }

    async function present(m) {
        if (!m) return null;
        const v = m.plan_version_id ? await plans.version(m.plan_version_id) : null;
        return {
            id: m.id, member: { type: 'user', id: m.member_subject }, creator_id: m.creator_id,
            plan_id: m.plan_id, plan_version: v ? { id: v.id, version: v.version, name: v.name, terms: json(v.terms, {}) } : null,
            perks: await perkKeys(m), origin: m.origin, joined_at: m.joined_at, terms_since: m.terms_since,
        };
    }

    return { get, byId, onProjection, pendingCheckout, preferences, setPreferences, forMember, forCreator, perkKeys, present };
}

module.exports = { createMemberships };
