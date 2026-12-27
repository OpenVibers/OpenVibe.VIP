'use strict';

/** The VIP domain: every module shares one database handle, one clock and one outbox. */
const { createCreators } = require('./creators');
const { createPerks } = require('./perks');
const { createPlans } = require('./plans');
const { createMemberships } = require('./memberships');
const { createPeriods } = require('./periods');
const { createEntitlements } = require('./entitlements');
const { createPolicies } = require('./policies');
const { createCheckout } = require('./checkout');
const { createCards } = require('./cards');
const { createPrices } = require('./prices');
const { createPosts } = require('./posts');
const { VipError, fail } = require('../util');

function createDomain({ db, config, outbox, billing, now = () => Date.now(), log = console, indexnow = null, media = null, directory = null }) {
    const creators = createCreators({ db, now, directory, legacyProfileStrict: config.network.legacyProfileStrict });
    const perks = createPerks({ db, now });
    const plans = createPlans({ db, now, outbox, creators, perks, baseUrl: config.baseUrl, indexnow });
    const memberships = createMemberships({ db, now, creators, plans });
    const periods = createPeriods({ db, now, log });
    const entitlements = createEntitlements({ db, now, config, billing, outbox, memberships, plans, log });
    const policies = createPolicies({ db, now, creators, plans, perks, memberships, entitlements });
    const checkout = createCheckout({ db, now, config, billing, creators, plans, entitlements, periods });
    const prices = createPrices({ config, billing, now });
    const cards = createCards({ db, config, creators, plans, perks, billing, prices, now, log });
    // The posts a creator writes for the members of their tiers (readers are decided by the entitlement check).
    const posts = createPosts({ db, now, creators, plans, memberships, entitlements });
    const tx = async (fn) => await db.tx(fn);

    /**
     * A new plan with its tier price, from the dashboard form and POST /api/v1/plans. With a price the plan is saved
     * as a draft, priced on Billing, and published only after Billing took the price, so it never goes live at a
     * price the creator did not set. When the price or the publish fails the plan stays a draft and the error says so
     * (below 500 the API's details.plan_id names it). Without a price, or for a plan not sold through Billing, it is plans.create as before.
     */
    const pricing = new Map();   // creator id → the create-with-price in flight, so two at once take turns (one process)
    async function createPlanWithPrice(creator, input, priceCents, opts = {}) {
        if (priceCents == null) return { plan: await plans.create({ ...input, traceparent: opts.traceparent }), priced: false };
        const cents = prices.checkCents(priceCents);
        const key = input.creatorId;
        const turn = (pricing.get(key) || Promise.resolve()).then(() => draftPriceAndPublish(creator, input, cents, opts));
        const tail = turn.catch(() => {});
        pricing.set(key, tail);
        try { return await turn; } finally { if (pricing.get(key) === tail) pricing.delete(key); }
    }
    async function draftPriceAndPublish(creator, input, cents, { traceparent } = {}) {
        const publish = !!input.publish;
        const draft = await plans.create({ ...input, publish: false, publishLater: publish, traceparent });
        const asDraft = (e, what, then) => {
            if (!(e instanceof VipError)) throw e;
            const why = String(e.detail || e.message).replace(/\.$/, '');
            fail(e.status, e.code, `The plan was saved as a draft and ${what}: ${why}. ${then}`, { plan_id: draft.id, plan_status: 'draft' });
        };
        let priced = false;
        if (draft.billing_kind) {
            try {
                // Checked again right before the price is sent: a plan published meanwhile at this tier keeps its price.
                if (publish && await plans.purchasable(draft.creator_id, draft.billing_kind, draft.billing_tier)) fail(409, 'vip.plan.billing_product_taken', 'another published plan is already sold at this tier');
                await prices.set(creator, draft, cents, { traceparent });
            } catch (e) { asDraft(e, 'its price was not set', 'Set its price, then publish it.'); }
            priced = true;
        }
        if (!publish) return { plan: draft, priced };
        try { return { plan: (await plans.publish(draft.id, { traceparent })).plan, priced }; } catch (e) { return asDraft(e, 'was not published', priced ? 'Its price is set.' : 'Publish it again.'); }
    }

    return { db, config, now, tx, outbox, billing, creators, perks, plans, memberships, periods, entitlements, policies, checkout, cards, prices, posts, media, createPlanWithPrice };
}

module.exports = { createDomain };
