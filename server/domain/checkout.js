'use strict';

/**
 * Checkout hand-off and cancellation — both done BY Billing (ADR-012); VIP only records which plan
 * version the member chose so the membership Billing grants is filed under those terms.
 *
 *   start()   provider 'credit'      Billing POST /subscriptions (source credit): the period is paid
 *                                    from the member's Vibes credit at once
 *             any other provider    Billing POST /intents (kind subscription): Billing returns the
 *                                    provider checkout (a URL, or a PowerChat checkout_ref); the
 *                                    membership starts when Billing's settlement event arrives
 *   cancel()  Billing POST /subscriptions/:id/cancel (at period end)
 *
 * Both first ask Billing directly (a sensitive action never trusts the projection). Idempotency
 * keys come from VIP's own ids, so a retried call returns Billing's first answer.
 */
const { fail, prefixedId, iso } = require('../util');
const { creatorPath, checkoutReturn } = require('../creator-links');
const { BillingCallError } = require('../billing-client');

/**
 * Whether Billing takes money now (Billing's `payments` in GET /api/v1/rates, or in a refusal's details). Open only when
 * Billing says so; anything else is closed, with Billing's own title and message, or none when Billing did not say
 * (no answer, an older answer without the field, words that are not text): the page then says so in its own plain words.
 */
function paymentsFrom(answer) {
    const p = answer && typeof answer === 'object' ? answer.payments : null;
    if (p && p.open === true) return { open: true };
    const said = (v) => typeof v === 'string' && v.trim() !== '';
    return p && said(p.title) && said(p.message) ? { open: false, title: p.title, message: p.message } : { open: false, title: null, message: null };
}

function billingProblem(err) {
    if (!(err instanceof BillingCallError)) throw err;
    const code = err.code || '';
    if (code === 'billing.payments_closed') {
        // A decision, not an outage: Billing's own sentence (it alone knows whether anything was charged), and its words.
        const body = err.body && typeof err.body === 'object' ? err.body : {};
        const detail = typeof body.detail === 'string' && body.detail.trim() ? body.detail : 'Payments are closed while OpenVibe is being built, so nothing was charged.';
        // A refusal is closed whatever its words say: an `open: true` carried inside it never reopens a page or answers open.
        const said = body.details && body.details.payments ? body.details.payments : body.payments;
        fail(409, 'vip.payments_closed', detail, { payments: paymentsFrom({ payments: { ...(said && typeof said === 'object' ? said : {}), open: false } }) });
    }
    if (code === 'billing.frozen') fail(503, 'vip.billing_frozen', 'payments are paused right now; please try again later');
    if (code === 'billing.insufficient_funds') fail(409, 'vip.checkout.insufficient_credit', 'your Vibes credit does not cover this membership');
    if (code === 'billing.provider_disabled' || code === 'billing.invalid_input') fail(409, 'vip.checkout.provider_unavailable', 'that payment method is not available right now');
    if (code === 'billing.self_dealing') fail(422, 'vip.checkout.self', 'you cannot join your own plan');
    if (code === 'billing.tier_change_unsupported') fail(409, 'vip.checkout.other_tier', 'you already hold another tier of this creator; cancel it and join this one when it ends');
    if (code === 'billing.tier_unknown' || code === 'billing.tier_archived') fail(409, 'vip.checkout.unavailable', 'this plan has no price on Billing yet, so it cannot be joined');
    if (err.status === 403 || err.status === 401) fail(503, 'vip.billing_unavailable', 'VIP is not allowed to reach Billing for this yet');
    fail(503, 'vip.billing_unavailable', 'Billing is not answering right now; nothing was charged');
}

/** How long a Vibes payment Billing never answered may still land there: within it, the next join retries it under its key. */
const UNANSWERED_MS = 15 * 60_000;

/** Billing may have taken it: no answer (a timeout, a lost connection) or a 5xx, other than its own frozen refusal. */
const unanswered = (e) => e instanceof BillingCallError && (e.status == null || (e.status >= 500 && e.code !== 'billing.frozen'));

function createCheckout({ db, now, config, billing, creators, plans, entitlements, periods }) {
    const byId = async (id) => await db.prepare('SELECT * FROM vip_checkouts WHERE id = ?').get(id) || null;

    /**
     * One join at a time per member. Billing takes a second Vibes payment for a running membership as an early renewal,
     * so a double click (two checkouts, two keys) would pay two periods: the second waits for the first, then asks Billing
     * again and finds the membership. VIP runs as one process, so a map here sees every join.
     */
    const joining = new Map();
    function start(args) {
        const k = String((args && args.member) || '');
        const run = (joining.get(k) || Promise.resolve()).then(() => startNow(args));
        const done = run.then(() => {}, () => {});
        joining.set(k, done);
        done.then(() => { if (joining.get(k) === done) joining.delete(k); });
        return run;
    }

    async function startNow({ member, planId, provider, successUrl, cancelUrl, autoRenew = true, traceparent, assertion }) {
        const plan = await plans.byId(String(planId || ''));
        if (!plan || plan.status !== 'published') fail(404, 'vip.plan_not_found', 'no published plan with that id');
        if (!plan.billing_kind) fail(409, 'vip.checkout.unavailable', 'this plan is not sold through Billing yet');
        // The checkout API can receive a saved plan ID without a preceding visit to its page.
        // Check the same active subject here too, before creating an intent or charging credit.
        const [creator] = await creators.project([await creators.byId(plan.creator_id)]);
        if (!creatorPath(creator)) fail(409, 'vip.checkout.unavailable', 'this creator is not taking new members');
        if (creator.subject === member) fail(422, 'vip.checkout.self', 'you cannot join your own plan');
        const p = String(provider || '').toLowerCase();
        if (!config.billing.providers.includes(p)) fail(422, 'vip.checkout.provider_unavailable', `provider must be one of ${config.billing.providers.join(', ') || '(none configured)'}`);

        // Sensitive: ask Billing, not the projection. An active member renews through Billing, not here.
        let current;
        try { current = await entitlements.authoritative(member, creator.subject, { traceparent, assertion }); } catch (e) { billingProblem(e); }
        if (current && current.active && current.expires_at && Date.parse(current.expires_at) > now()) {
            fail(409, 'vip.already_member', 'you are already a member; your membership renews through Billing');
        }

        const at = iso(now());
        // A Vibes payment of this member to this creator that Billing never answered (a timeout, a lost reply, a 5xx, an
        // answer VIP could not read or write) may still be taken, after VIP stopped waiting. The retry carries its key, so
        // Billing replays it or takes it once; a new key would pay a second period (Billing takes it as an early renewal).
        const open = p === 'credit' ? await db.prepare(`SELECT id FROM vip_checkouts WHERE member_subject = ? AND creator_id = ? AND provider = 'credit'
            AND status = 'created' AND created_at >= ? ORDER BY created_at DESC, id DESC LIMIT 1`).get(member, creator.id, iso(now() - UNANSWERED_MS)) : null;
        const id = open ? open.id : prefixedId('vco', now());
        if (open) {
            await db.prepare('UPDATE vip_checkouts SET plan_id = ?, plan_version_id = ?, updated_at = ? WHERE id = ?').run(plan.id, plan.current_version_id, at, id);
        } else {
            await db.prepare(`INSERT INTO vip_checkouts (id, member_subject, creator_id, plan_id, plan_version_id, provider, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, 'created', ?, ?)`).run(id, member, creator.id, plan.id, plan.current_version_id, p, at, at);
        }
        const mark = async (fields) => {
            const cols = Object.keys(fields);
            await db.prepare(`UPDATE vip_checkouts SET ${cols.map((c) => `${c} = @${c}`).join(', ')}, updated_at = @updated_at WHERE id = @id`).run({ ...fields, updated_at: iso(now()), id });
        };

        if (p === 'credit') {
            // Not answered: the row stays 'created' (open above), and the person is never told nothing was charged.
            const unconfirmed = async (why) => {
                await mark({ error: String(why).slice(0, 200) });
                fail(503, 'vip.checkout.unconfirmed', 'OpenVibe.Billing did not confirm this payment in time. Try again: the same payment is retried, never taken twice.');
            };
            let out;
            let taken = false;
            try {
                out = await billing.subscribeWithCredit({ subscriber: member, creator: creator.subject, tier: Number(plan.billing_tier) || 1, autoRenew, key: `vip:checkout:${id}`, traceparent, assertion });
            } catch (e) {
                if (unanswered(e)) await unconfirmed(e.code || e.message);
                // Billing holds an answer for this key with other terms (a renewal choice changed since): it took the earlier payment.
                if (open && e instanceof BillingCallError && e.code === 'idempotency.key_reused') taken = true;
                else { await mark({ status: 'failed', error: String(e.code || e.message).slice(0, 200) }); billingProblem(e); }
            }
            if (!taken && (!out || typeof out !== 'object')) await unconfirmed('unreadable answer');
            out = taken ? {} : out;
            const sub = out.subscription || {};
            let ent = out.entitlement || {};
            if (open) {
                // A retried key may be answered with the first payment as it was then (since refunded, say): ask Billing now.
                try { ent = await billing.entitlement(member, creator.subject, { assertion }) || {}; } catch (e) { if (e instanceof BillingCallError) await unconfirmed(e.code || e.message); throw e; }
                if (!ent.active) {
                    await mark({ status: 'failed', error: 'retried payment not active' });
                    fail(409, 'vip.checkout.settled', 'OpenVibe.Billing already settled your earlier payment and nothing more was taken. Please join again.');
                }
                if (ent.subscription && !sub.id) Object.assign(sub, ent.subscription);
            }
            await mark({ status: 'paid', billing_subscription_id: sub.id || null });
            // The projection and the charge that paid the first period land together (the event may come before or after).
            await db.tx(async () => {
                await entitlements.apply({
                    member, creator: creator.subject, active: !!ent.active, expiresAt: ent.expires_at || sub.current_period_end || null,
                    cancelAtPeriodEnd: !!sub.cancel_at_period_end, subscriptionId: sub.id || null, subscriptionStatus: sub.status || null,
                    reason: 'granted', source: 'billing_check', asOf: now(), checkoutId: id, tier: ent.tier, traceparent,
                });
                const txn = out.transaction && out.transaction.id;
                if (txn) {
                    await periods.recordPaid({
                        member, creator: creator.subject, subscriptionId: sub.id || null, transactionId: txn,
                        periodStart: iso(now()), periodEnd: ent.expires_at || sub.current_period_end || null, reason: 'granted',
                    });
                }
            });
            return { checkout: present(await byId(id)), membership_started: !!ent.active, checkout_url: null, checkout_ref: null };
        }

        let out;
        try {
            out = await billing.createIntent({
                provider: p, subject: member, creator: creator.subject, tier: Number(plan.billing_tier) || 1, autoRenew,
                successUrl: checkoutReturn(successUrl, config.baseUrl, creator) || `${config.baseUrl}/me?joined=${encodeURIComponent(creator.subject)}`,
                cancelUrl: checkoutReturn(cancelUrl, config.baseUrl, creator) || `${config.baseUrl}${creatorPath(creator)}`,
                key: `vip:checkout:${id}`, traceparent, assertion,
            });
        } catch (e) { await mark({ status: 'failed', error: String(e.code || e.message).slice(0, 200) }); billingProblem(e); }
        const intent = out.intent || {};
        let url = out.checkout_url || null;
        if (!url && intent.checkout_ref && config.billing.powerchatLinkTemplate) {
            url = config.billing.powerchatLinkTemplate.replace('{ref}', encodeURIComponent(intent.checkout_ref)).replace('{cents}', String(intent.amount_cents || ''));
        }
        // Only ever send a member to an http(s) page (never javascript:/data: from a bad answer).
        if (url && !/^https?:\/\//i.test(url)) url = null;
        await mark({ status: 'handed_off', billing_intent_id: intent.id || null, checkout_url: url, checkout_ref: intent.checkout_ref || null });
        return { checkout: present(await byId(id)), membership_started: false, checkout_url: url, checkout_ref: intent.checkout_ref || null, amount_cents: intent.amount_cents || null };
    }

    /** Cancel at period end, through Billing. Only the member themself. */
    async function cancel({ member, creatorId, traceparent, assertion }) {
        const creator = await creators.byId(creatorId);
        if (!creator || !creator.subject) fail(404, 'vip.creator_not_found', `no creator ${creatorId}`);
        let row;
        try { row = await entitlements.authoritative(member, creator.subject, { traceparent, assertion }); } catch (e) { billingProblem(e); }
        if (!row || !row.active || !row.subscription_id) fail(404, 'vip.membership_not_found', 'there is no active membership to cancel');
        if (row.cancel_at_period_end) return { already: true, expires_at: row.expires_at };
        let sub;
        try {
            const s = await billing.getSubscription(row.subscription_id, { assertion });
            sub = s.subscription;
        } catch (e) { billingProblem(e); }
        if (!sub || !sub.subscriber || sub.subscriber.id !== member) fail(403, 'vip.not_yours', 'that membership is not yours');
        let out;
        try {
            out = await billing.cancelSubscription({ id: sub.id, key: `vip:cancel:${sub.id}:${sub.current_period_end || 'open'}`, traceparent, assertion });
        } catch (e) { billingProblem(e); }
        const s = (out && out.subscription) || {};
        await entitlements.applyCanceled({
            member, creator: creator.subject, subscriptionId: s.id || sub.id, subscriptionStatus: s.status || 'active',
            currentPeriodEnd: s.current_period_end || null, asOf: now(), tier: s.tier || sub.tier || undefined, traceparent, source: 'billing_check',
        });
        return { already: false, expires_at: row.expires_at, provider_sync: out && out.provider_sync };
    }

    function present(c) {
        if (!c) return null;
        return {
            id: c.id, member: { type: 'user', id: c.member_subject }, creator_id: c.creator_id, plan_id: c.plan_id, plan_version_id: c.plan_version_id,
            provider: c.provider, status: c.status, billing_intent_id: c.billing_intent_id, billing_subscription_id: c.billing_subscription_id,
            checkout_url: c.checkout_url, checkout_ref: c.checkout_ref, created_at: c.created_at,
        };
    }

    return { start, cancel, byId, present };
}

module.exports = { createCheckout, billingProblem, paymentsFrom };
