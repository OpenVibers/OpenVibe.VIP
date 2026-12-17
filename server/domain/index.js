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
    return { db, config, now, tx, outbox, billing, creators, perks, plans, memberships, periods, entitlements, policies, checkout, cards, prices, posts, media };
}

module.exports = { createDomain };
