// @ts-check
/**
 * Celestial Hierarchy
 *
 * Multi-tier position management for celestial body system.
 * Every buy starts as the smallest tier (satellite). Bodies consolidate
 * within tiers when price-close, and promote to higher tiers as mass grows.
 *
 * Tiers: satellite < asteroid < moon < planet < sun < hypergiant < nebula < galaxy < black_hole
 *
 * Pure logic, no I/O.
 */

const { roundAsset, roundUSDC } = require('./volatility-utils');
const { createContextLogger } = require('./logger');

const celestialHierarchyLogger = createContextLogger({ module: 'celestial-hierarchy' });

/**
 * @typedef {Object} CelestialTier
 * @property {string} name - Tier name
 * @property {string} emoji - Display emoji
 * @property {number} minPct - Minimum % of maxUsdcDeployed
 * @property {number} maxPct - Maximum % of maxUsdcDeployed (Infinity for top tier)
 * @property {number} tpMult - TP percentage multiplier
 * @property {number} tpMaxScale - Multiplied against tpMaxPercent for wider ceiling
 * @property {number} proximity - TP price proximity % for within-tier consolidation
 * @property {number} holdbackScale - Multiplied against holdbackRatio
 */

/**
 * @typedef {Object} CelestialBody
 * @property {string} id - Unique ID (persists through promotions)
 * @property {string} tier - Tier name
 * @property {number} assetQty - Total BTC
 * @property {number} costBasis - Total cost basis including fees ($)
 * @property {number} avgPrice - costBasis / assetQty
 * @property {string|null} tpOrderId - Exchange sell order ID
 * @property {number} tpPrice - Current TP price
 * @property {number} assetOnOrder - BTC in sell order (after holdback)
 * @property {number} createdAt - First creation timestamp
 * @property {number} lastMergedAt - Last merge/promotion timestamp
 * @property {string[]} sourceOrderIds - All constituent buy order IDs
 * @property {Array<{orderId?: string, price?: number, assetQty?: number, sizeUsdc?: number, filledAt?: number, consumedQty?: number}>} [buyOrders] - Tranches attributed to this body, with optional fields for legacy records
 * @property {number} mergeCount - Number of merges undergone
 */

/**
 * @typedef {Object} CelestialState
 * @property {number} bodiesCompleted - Total body TP fills (all time)
 * @property {number} bodiesRealizedPnL - Cumulative USD P&L
 * @property {number} bodiesRealizedAssetPnL - Cumulative BTC holdback reserves
 * @property {number} stateVersion - Schema version
 */

// Tier table lives in shared/celestial-tiers.mjs (shared with the admin client, issue #869).
const { TIERS, TIER_COLORS } = require('../shared/celestial-tiers.mjs');

/**
 * Get tier config by name
 * @param {string} tierName
 * @returns {CelestialTier}
 */
const getTierConfig = (tierName) => {
  return TIERS.find(t => t.name === tierName) || TIERS[0];
};

/**
 * Classify which tier a body belongs to based on % of max capital
 * @param {number} costBasis - Total cost basis in USD
 * @param {number} maxUsdcDeployed - Maximum capital deployed
 * @returns {CelestialTier}
 */
const classifyTier = (costBasis, maxUsdcDeployed) => {
  const pct = maxUsdcDeployed > 0 ? (costBasis / maxUsdcDeployed) * 100 : 0;
  for (let i = TIERS.length - 1; i >= 0; i--) {
    if (pct >= TIERS[i].minPct) return TIERS[i];
  }
  return TIERS[0];
};

/**
 * Generate a short unique body ID from a buy order ID
 * @param {string} orderId - Buy order ID
 * @returns {string}
 */
const generateBodyId = (orderId) => {
  const suffix = orderId ? orderId.slice(-8) : Math.random().toString(36).slice(2, 10);
  return `body-${suffix}-${Date.now().toString(36)}`;
};

/**
 * @typedef {{avgPrice: number, buyOrderId?: string, totalFees?: number} & (
 *   {assetQty: number, costBasis: number, totalSize?: number, totalValue?: number} |
 *   {totalSize: number, totalValue: number, assetQty?: number, costBasis?: number}
 * )} BodyBuy
 */

/**
 * Create a new celestial body from a buy fill (starts at satellite tier)
 * @param {BodyBuy} newBuy - Buy fill summary or a sized tranche with its cost basis
 * @param {string} buyOrderId - Order ID from the buy
 * @returns {CelestialBody}
 */
const createNewBody = (newBuy, buyOrderId) => {
  // Nullish coalescing, NOT ||, for the same reason as mergeIntoBody (#191): a
  // sub-cent buy legitimately has costBasis 0, and `0 || fallback` falls through
  // to newBuy.totalValue — undefined on a {costBasis}-shaped arg — yielding
  // `undefined + 0 = NaN` that would poison the new body's costBasis/avgPrice.
  const assetQty = newBuy.assetQty ?? newBuy.totalSize;
  const costBasis = newBuy.costBasis ?? (newBuy.totalValue + (newBuy.totalFees || 0));
  return {
    id: generateBodyId(buyOrderId),
    tier: 'satellite',
    assetQty,
    costBasis,
    avgPrice: newBuy.avgPrice,
    tpOrderId: null,
    tpPrice: 0,
    assetOnOrder: 0,
    createdAt: Date.now(),
    lastMergedAt: Date.now(),
    sourceOrderIds: [buyOrderId],
    buyOrders: [{
      orderId: buyOrderId,
      price: newBuy.avgPrice,
      assetQty,
      sizeUsdc: costBasis,
      filledAt: Date.now(),
      // Quantity of THIS tranche already consumed by the body's sells
      // (sold + booked holdback). Starts at 0 so a later fold-in never
      // inherits consumption from sales it was not part of (issue #704).
      consumedQty: 0,
    }],
    mergeCount: 0,
  };
};

/**
 * Find a body to merge a new buy into, or null to create a new body
 * @param {CelestialBody[]} bodies - Existing bodies
 * @param {BodyBuy} newBuy - Buy fill summary or a sized tranche with its cost basis
 * @param {Object} opts - Options (named to avoid positional-number mixups)
 * @param {number} [opts.maxUsdcDeployed] - Maximum capital deployed (unused, accepted for call-site consistency)
 * @param {number} opts.candidateTpPrice - What TP price the new buy would get
 * @param {number} opts.maxBodies - Maximum allowed bodies
 * @param {number} [opts.bodyCount] - Bodies counted against maxBodies when `bodies` is a filtered subset (defaults to bodies.length)
 * @param {number} [opts.pendingOrderCount] - Current pending order count
 * @param {number} [opts.maxOpenOrders] - Maximum open orders allowed
 * @param {number} [opts.proximityScale=1.0] - Scale factor for tier proximity thresholds (0.25=conservative..3.0=aggressive)
 * @returns {CelestialBody|null}
 */
const findMergeTarget = (bodies, newBuy, { candidateTpPrice, maxBodies, bodyCount = bodies.length, pendingOrderCount, maxOpenOrders, proximityScale = 1.0 }) => {
  if (bodies.length === 0) return null;

  // Forced merge when at body capacity or order slot budget is full
  const orderBudgetFull = pendingOrderCount !== undefined && maxOpenOrders !== undefined
    && (pendingOrderCount + 1 >= maxOpenOrders);
  if (bodyCount >= maxBodies || orderBudgetFull) {
    let closest = null;
    let closestDist = Infinity;
    for (const body of bodies) {
      if (body.tpPrice <= 0) continue;
      const dist = Math.abs(body.tpPrice - candidateTpPrice);
      if (dist < closestDist) {
        closestDist = dist;
        closest = body;
      }
    }
    // No body has a TP — pick the one with highest cost basis as merge target
    return closest || bodies.reduce((best, b) => b.costBasis > best.costBasis ? b : best, bodies[0]);
  }

  // Check each body: is new buy's candidate TP within body's tier proximity?
  // proximityScale widens (>1) or narrows (<1) the proximity window
  let bestTarget = null;
  let bestDistance = Infinity;

  for (const body of bodies) {
    if (body.tpPrice <= 0) continue;
    const tier = getTierConfig(body.tier);
    const scaledProximity = tier.proximity * proximityScale;
    const priceDiff = Math.abs(body.tpPrice - candidateTpPrice) / candidateTpPrice * 100;

    if (priceDiff < scaledProximity && priceDiff < bestDistance) {
      bestDistance = priceDiff;
      bestTarget = body;
    }
  }

  return bestTarget;
};

/**
 * How much of a buy order's FULL fill totals a body has not yet absorbed
 * (issues #726, #752). Compares `totals` against what the body's own
 * `buyOrders` bookkeeping records for `buyOrderId`, so repeated calls for the
 * same order converge on exactly `totals` — never more — however many times a
 * caller retries or more fills arrive in between. Pure.
 * @param {CelestialBody} body
 * @param {{assetQty: number, costBasis: number, avgPrice: number}} totals - The order's FULL current totals (not a delta)
 * @param {string} buyOrderId
 * @returns {{recordedQty: number, shortfall: {assetQty: number, costBasis: number, avgPrice: number}|null}} shortfall is null when already covered
 */
const computeBuyOrderShortfall = (body, totals, buyOrderId) => {
  const recorded = (body.buyOrders || [])
    .filter((bo) => bo.orderId === buyOrderId)
    .reduce((acc, bo) => ({ qty: acc.qty + (bo.assetQty || 0), cost: acc.cost + (bo.sizeUsdc || 0) }), { qty: 0, cost: 0 });
  const shortfallQty = roundAsset(totals.assetQty - recorded.qty);
  if (shortfallQty <= 0.00000001) return { recordedQty: recorded.qty, shortfall: null };
  return {
    recordedQty: recorded.qty,
    shortfall: {
      assetQty: shortfallQty,
      costBasis: roundUSDC(totals.costBasis - recorded.cost),
      avgPrice: totals.avgPrice,
    },
  };
};

/**
 * Merge a new buy into an existing body, potentially promoting it
 * @param {CelestialBody} target - Body to merge into
 * @param {BodyBuy} newBuy - Buy fill summary or a sized tranche with its cost basis
 * @param {number} maxUsdcDeployed - Maximum capital deployed
 * @param {string} buyOrderId - Order ID from the buy
 * @param {Object} [logger] - Context logger
 * @returns {CelestialBody} Updated body (mutated in place)
 */
const mergeIntoBody = (target, newBuy, maxUsdcDeployed, buyOrderId, logger = celestialHierarchyLogger) => {
  // Nullish coalescing, NOT ||: a sub-cent buy legitimately has costBasis 0
  // (aggregateFills rounds totalValue to USDC cents), and `0 || fallback` would
  // fall through to newBuy.totalValue — undefined on a {costBasis}-shaped arg —
  // yielding `undefined + 0 = NaN` that poisons the body's costBasis/avgPrice
  // (issue #191). assetQty gets the same treatment for symmetry.
  const newBtcQty = newBuy.assetQty ?? newBuy.totalSize;
  const newCost = newBuy.costBasis ?? (newBuy.totalValue + (newBuy.totalFees || 0));
  const orderId = buyOrderId || newBuy.buyOrderId;

  target.assetQty = roundAsset(target.assetQty + newBtcQty);
  target.costBasis = roundUSDC(target.costBasis + newCost);
  target.avgPrice = target.assetQty > 0 ? target.costBasis / target.assetQty : 0;
  target.lastMergedAt = Date.now();
  if (!target.sourceOrderIds) target.sourceOrderIds = [];
  if (orderId) target.sourceOrderIds.push(orderId);
  if (!target.buyOrders) target.buyOrders = [];
  if (orderId) {
    target.buyOrders.push({
      orderId,
      price: newBuy.avgPrice,
      assetQty: newBtcQty,
      sizeUsdc: newCost,
      filledAt: Date.now(),
      consumedQty: 0,
    });
  }
  target.mergeCount += 1;

  // Check promotion
  const newTier = classifyTier(target.costBasis, maxUsdcDeployed);
  if (newTier.name !== target.tier) {
    const oldTier = target.tier;
    target.tier = newTier.name;
    const capitalPercent = maxUsdcDeployed > 0 ? (target.costBasis / maxUsdcDeployed) * 100 : null;
    const pct = capitalPercent === null ? '0' : capitalPercent.toFixed(1);
    logger.info(
      `⬆️ Body ${target.id.slice(-8)} promoted: ${getTierConfig(oldTier).emoji} ${oldTier} → ${newTier.emoji} ${newTier.name} (${pct}% of capital, $${target.costBasis.toFixed(0)})`,
      { bodyId: target.id, orderId, oldTier, newTier: newTier.name, capitalPercent, costBasis: target.costBasis }
    );
  }

  return target;
};

/**
 * Merge two existing bodies (manual roll-up). Pure data, no I/O.
 * Combines quantities, costs, orders; clears TP fields (caller re-places).
 * Preserves target's id and createdAt.
 * @param {CelestialBody} target - Body to merge INTO (higher TP)
 * @param {CelestialBody} source - Body being absorbed (lower TP)
 * @param {number} maxUsdcDeployed - For tier reclassification
 * @param {Object} [logger] - Context logger
 * @returns {CelestialBody} Mutated target
 */
const mergeBodies = (target, source, maxUsdcDeployed, logger = celestialHierarchyLogger) => {
  target.assetQty = roundAsset(target.assetQty + source.assetQty);
  target.costBasis = roundUSDC(target.costBasis + source.costBasis);
  target.avgPrice = target.assetQty > 0 ? target.costBasis / target.assetQty : 0;
  target.lastMergedAt = Date.now();
  target.sourceOrderIds = [...(target.sourceOrderIds || []), ...(source.sourceOrderIds || [])];
  target.buyOrders = [...(target.buyOrders || []), ...(source.buyOrders || [])];
  target.mergeCount += 1 + (source.mergeCount || 0);

  // Clear TP fields — caller cancels both TPs and re-places via placeBodyTp
  target.tpOrderId = null;
  target.tpPrice = 0;
  target.assetOnOrder = 0;

  // Check tier promotion
  const newTier = classifyTier(target.costBasis, maxUsdcDeployed);
  if (newTier.name !== target.tier) {
    const oldTier = target.tier;
    target.tier = newTier.name;
    const capitalPercent = maxUsdcDeployed > 0 ? (target.costBasis / maxUsdcDeployed) * 100 : null;
    const pct = capitalPercent === null ? '0' : capitalPercent.toFixed(1);
    logger.info(
      `⬆️ Body ${target.id.slice(-8)} promoted: ${getTierConfig(oldTier).emoji} ${oldTier} → ${newTier.emoji} ${newTier.name} (${pct}% of capital, $${target.costBasis.toFixed(0)})`,
      { bodyId: target.id, sourceBodyId: source.id, oldTier, newTier: newTier.name, capitalPercent, costBasis: target.costBasis }
    );
  }

  return target;
};

/**
 * Plan how a body sale consumes the body's buy tranches (issue #607). Pure:
 * returns what to write, mutates nothing.
 *
 * Each `body.buyOrders` entry is one tranche the body attributed from a buy
 * order, with `consumedQty` recording how much of it earlier sales took. A
 * sale consuming `qty` (sold + booked holdback) is spread across the tranches
 * in proportion to their open quantity — the same proration the body applies
 * to its own `costBasis` (`costBasis × qty / assetQty`), so the tranches keep
 * reconciling with the body, and a tranche folded in after an earlier sale
 * never inherits that sale's consumption (issue #704).
 *
 * The share is taken over `max(bodyQty, Σ open)`: when the body holds more
 * than its tranches (an adopted body merged in, tranches that predate
 * quantity tracking), the untracked part keeps its own pro-rata share of the
 * sale unrecorded instead of loading it onto the tranches. A sale that closes
 * the body (`closesBody`) consumes every tranche in full, so rounding or an
 * approximate legacy seed can never strand a sliver of a closed body open.
 *
 * Tranches recorded before `consumedQty` existed are seeded from
 * `legacyConsumedFraction(entry)` (the order's consumedCostFraction).
 *
 * @param {Array<{orderId?: string, assetQty?: number, consumedQty?: number}>} entries - body.buyOrders
 * @param {number} bodyQty - body.assetQty BEFORE the sale
 * @param {number} qty - Base quantity the sale consumed
 * @param {(entry: Object) => number} [legacyConsumedFraction]
 * @param {{closesBody?: boolean}} [opts]
 * @returns {{entries: Array<{entry: Object, next: number}>, orders: Map<string, {delta: number, prior: number}>, coverage: number}|null}
 *   `coverage` is the fraction of the body its open tranches account for
 *   (capped at 1). null when no tranche has open quantity or nothing was
 *   consumed — the caller then leaves the buys on legacy closure.
 */
const planBodyConsumption = (entries, bodyQty, qty, legacyConsumedFraction = () => 0, { closesBody = false } = {}) => {
  if (!(qty > 0) && !closesBody) return null;
  const rows = [];
  let open = 0;
  for (const entry of entries || []) {
    if (!entry || !entry.orderId || entry.orderId === 'core-migration') continue;
    const size = Number(entry.assetQty) || 0;
    if (!(size > 0)) continue;
    // The legacy lookup is only consulted for untracked tranches — the engine
    // backs it with a ledger scan.
    const prior = Number.isFinite(entry.consumedQty)
      ? Math.min(Math.max(entry.consumedQty, 0), size)
      : size * Math.min(Math.max(Number(legacyConsumedFraction(entry)) || 0, 0), 1);
    const rowOpen = Math.max(0, size - prior);
    rows.push({ entry, size, prior, open: rowOpen });
    open += rowOpen;
  }
  if (!(open > 0)) return null;
  const pool = Math.max(Number(bodyQty) || 0, open);

  const plannedEntries = [];
  const orders = new Map();
  for (const row of rows) {
    const next = closesBody ? row.size : Math.min(row.size, row.prior + qty * (row.open / pool));
    plannedEntries.push({ entry: row.entry, next });
    const order = orders.get(row.entry.orderId) || { delta: 0, prior: 0 };
    order.delta += next - row.prior;
    order.prior += row.prior;
    orders.set(row.entry.orderId, order);
  }
  return { entries: plannedEntries, orders, coverage: open / pool };
};

/**
 * Calculate body TP percentage with tier multipliers applied
 * @param {number} baseTpPct - Base dynamic TP percentage
 * @param {string} tierName - Tier name
 * @param {number} tpMaxPercent - Config tpMaxPercent
 * @returns {{tpPercent: number, effectiveMax: number}}
 */
const calculateBodyTpPercent = (baseTpPct, tierName, tpMaxPercent) => {
  const tier = getTierConfig(tierName);
  const tpPercent = baseTpPct * tier.tpMult;
  const effectiveMax = tpMaxPercent * tier.tpMaxScale;
  return {
    tpPercent: Math.min(tpPercent, effectiveMax),
    effectiveMax,
  };
};

/**
 * Reclassify all bodies that may have crossed tier boundaries
 * @param {CelestialBody[]} bodies - All bodies
 * @param {number} maxUsdcDeployed - Maximum capital deployed
 * @param {Object} [logger] - Context logger
 * @returns {CelestialBody[]} Bodies with updated tiers
 */
const checkPromotions = (bodies, maxUsdcDeployed, logger = celestialHierarchyLogger) => {
  for (const body of bodies) {
    const correctTier = classifyTier(body.costBasis, maxUsdcDeployed);
    if (correctTier.name !== body.tier) {
      const oldTier = body.tier;
      const oldEmoji = getTierConfig(oldTier).emoji;
      body.tier = correctTier.name;
      logger.info(
        `⬆️ Body ${body.id.slice(-8)} reclassified: ${oldEmoji} → ${correctTier.emoji} ${correctTier.name}`,
        { bodyId: body.id, oldTier, newTier: correctTier.name, costBasis: body.costBasis }
      );
    }
  }
  return bodies;
};

/**
 * Update legacy aggregate fields from bodies for backward compatibility
 * @param {Object} positionState - Position state to update
 * @param {CelestialBody[]} bodies - All celestial bodies
 */
const syncPositionState = (positionState, bodies) => {
  let totalAsset = 0;
  let totalCostBasis = 0;
  let assetOnOrder = 0;

  for (const body of bodies) {
    totalAsset += body.assetQty;
    totalCostBasis += body.costBasis;
    assetOnOrder += body.assetOnOrder;
  }

  positionState.totalAsset = roundAsset(totalAsset);
  positionState.totalCostBasis = roundUSDC(totalCostBasis);
  positionState.avgCostBasis = totalAsset > 0 ? totalCostBasis / totalAsset : 0;
  positionState.assetOnOrder = roundAsset(assetOnOrder);
};

/**
 * Migrate old core+satellite state to celestial bodies
 * @param {Object} positionState - Old position state
 * @param {number} maxUsdcDeployed - Maximum capital deployed
 * @returns {CelestialBody[]} Migrated bodies
 */
const migrateFromLegacy = (positionState, maxUsdcDeployed) => {
  const bodies = [];

  // Migrate core position if it exists
  if (positionState.totalAsset > 0 && positionState.totalCostBasis > 0) {
    const coreTier = classifyTier(positionState.totalCostBasis, maxUsdcDeployed);
    bodies.push({
      id: generateBodyId('core-migration'),
      tier: coreTier.name,
      assetQty: positionState.totalAsset,
      costBasis: positionState.totalCostBasis,
      avgPrice: positionState.avgCostBasis || (positionState.totalCostBasis / positionState.totalAsset),
      tpOrderId: positionState.activeTpOrderId || null,
      tpPrice: positionState.lastTpPrice || 0,
      assetOnOrder: positionState.assetOnOrder || 0,
      createdAt: positionState.lastEntryTime || Date.now(),
      lastMergedAt: Date.now(),
      sourceOrderIds: ['core-migration'],
      buyOrders: [],
      mergeCount: 0,
    });
  }

  // Migrate satellites
  const satellites = positionState.satelliteTpOrders || [];
  for (const sat of satellites) {
    const satTier = classifyTier(sat.costBasis, maxUsdcDeployed);
    bodies.push({
      id: generateBodyId(sat.orderId || 'sat-migration'),
      tier: satTier.name,
      assetQty: sat.assetQty,
      costBasis: sat.costBasis,
      avgPrice: sat.avgPrice,
      tpOrderId: sat.tpOrderId || null,
      tpPrice: sat.tpPrice || 0,
      assetOnOrder: sat.assetOnOrder || 0,
      createdAt: sat.placedAt || Date.now(),
      lastMergedAt: Date.now(),
      sourceOrderIds: [sat.orderId || 'sat-migration'],
      buyOrders: [{
        orderId: sat.orderId || 'sat-migration',
        price: sat.avgPrice,
        assetQty: sat.assetQty,
        sizeUsdc: sat.costBasis,
        filledAt: sat.placedAt || Date.now(),
      }],
      mergeCount: 0,
    });
  }

  return bodies;
};

/**
 * Create initial celestial state
 * @returns {CelestialState}
 */
const createInitialCelestialState = () => ({
  bodiesCompleted: 0,
  bodiesRealizedPnL: 0,
  bodiesRealizedAssetPnL: 0,
  stateVersion: 1,
});

/**
 * Get a compact tier summary string for logging
 * @param {CelestialBody[]} bodies - All bodies
 * @returns {string} e.g. "S:3 M:1 P:1"
 */
const TIER_ABBREV = { satellite: 'Sat', asteroid: 'Ast', moon: 'M', planet: 'P', sun: 'Sun', hypergiant: 'HG', nebula: 'Neb', galaxy: 'G', black_hole: 'BH' };

const getTierSummary = (bodies) => {
  const counts = {};
  for (const body of bodies) {
    const key = TIER_ABBREV[body.tier] || body.tier[0].toUpperCase();
    counts[key] = (counts[key] || 0) + 1;
  }
  return Object.entries(counts).map(([k, v]) => `${k}:${v}`).join(' ');
};

/**
 * Build a pendingOrder-shaped object for a body's live TP order on the exchange,
 * derived from the body's persisted state.
 */
const buildBodyTpOrder = (body) => {
  const tierCfg = getTierConfig(body.tier);
  return {
    orderId: body.tpOrderId,
    side: 'sell',
    type: 'body_tp',
    status: 'open',
    price: body.tpPrice,
    size: body.assetOnOrder ?? body.assetQty,
    placedAt: body.lastMergedAt || body.createdAt || null,
    bodyId: body.id,
    bodyTier: body.tier,
    tierEmoji: tierCfg?.emoji || '🛰️',
    bodyAvgCost: body.avgPrice,
    bodyBtcQty: body.assetQty,
    bodyCostBasis: body.costBasis,
    tpPercent: body.avgPrice > 0 && body.tpPrice > 0
      ? ((body.tpPrice - body.avgPrice) / body.avgPrice * 100).toFixed(2)
      : null,
  };
};

/**
 * Build a pendingOrder-shaped object for a legacy/core TP from persisted
 * position state (non-celestial funds, where there are no bodies but the
 * position holds a single activeTpOrderId). Falls back to totalAsset when
 * assetOnOrder is missing (e.g. legacy state migrated before the field
 * was tracked) so the dashboard doesn't render the row with size 0.
 */
const buildCoreTpOrder = (position) => ({
  orderId: position.activeTpOrderId,
  side: 'sell',
  type: 'take_profit',
  status: 'open',
  price: position.lastTpPrice || 0,
  size: position.assetOnOrder || position.totalAsset || 0,
  // Position state doesn't track exact TP placement time, but the TP is
  // re-placed after every entry — lastEntryTime is the closest persisted
  // proxy. Fall back to engineStartTime so the dashboard's "age" display
  // doesn't render the row as decades old (placedAt of null = epoch).
  placedAt: position.lastEntryTime || position.engineStartTime || null,
  tpPercent: position.avgCostBasis > 0 && position.lastTpPrice > 0
    ? ((position.lastTpPrice - position.avgCostBasis) / position.avgCostBasis * 100).toFixed(2)
    : null,
});

/**
 * Build the dashboard `celestial` payload from a position + config. Single
 * source of truth for the shape returned by getState (running engine), the
 * stopped-engine IPC handler, the offline route fallback, and the market-
 * data-service socket emit. The original bug this PR fixes came from those
 * payloads drifting apart — keep them sharing this helper.
 */
const buildCelestialPayload = (position, config) => {
  const bodies = position?.celestialBodies || [];
  return {
    enabled: config?.celestialEnabled !== false,
    bodies: bodies.map(b => {
      const tierCfg = getTierConfig(b.tier);
      return {
        id: b.id,
        tier: b.tier,
        emoji: tierCfg?.emoji,
        assetQty: b.assetQty,
        costBasis: b.costBasis,
        avgPrice: b.avgPrice,
        tpOrderId: b.tpOrderId,
        tpPrice: b.tpPrice,
        tpPercent: b.avgPrice > 0 && b.tpPrice > 0
          ? ((b.tpPrice - b.avgPrice) / b.avgPrice * 100).toFixed(2)
          : null,
        assetOnOrder: b.assetOnOrder,
        createdAt: b.createdAt,
        lastMergedAt: b.lastMergedAt,
        mergeCount: b.mergeCount,
        buyOrders: (b.buyOrders || []).map(bo => ({
          orderId: bo.orderId,
          price: bo.price,
          assetQty: bo.assetQty,
          sizeUsdc: bo.sizeUsdc,
          filledAt: bo.filledAt,
        })),
      };
    }),
    bodiesActive: bodies.length,
    bodiesCompleted: position?.celestialState?.bodiesCompleted || 0,
    bodiesRealizedPnL: position?.celestialState?.bodiesRealizedPnL || 0,
    bodiesRealizedAssetPnL: position?.celestialState?.bodiesRealizedAssetPnL || 0,
    tierSummary: getTierSummary(bodies),
  };
};

/**
 * Build a pendingOrder-shaped object for a persisted entry buy (single
 * order from pendingEntryOrders or pendingLadderOrders).
 */
const buildEntryOrder = (entry, type) => ({
  orderId: entry.orderId,
  side: 'buy',
  type,
  status: 'open',
  price: entry.price,
  size: entry.assetQty,
  sizeUsdc: entry.sizeUsdc,
  placedAt: entry.placedAt || null,
});

/**
 * Synthesize the pendingOrders array from a persisted position: body TPs,
 * the legacy core TP if present, and any persisted buy entry/ladder
 * orders. Dedupes by orderId so migrated state (where the core
 * activeTpOrderId may also be a body's tpOrderId) doesn't emit the same
 * exchange order twice.
 *
 * Optional `getLiveStatus(orderId)`: when supplied, drops any persisted
 * order whose live (WS-confirmed) status is not 'open' — prevents
 * emitting phantom 'open' rows for orders that filled or were cancelled
 * while the engine was stopped. Returning null means "not tracked, can't
 * tell" → keep.
 */
const buildPersistedPendingOrders = (position, getLiveStatus = null) => {
  if (!position) return [];
  const orders = (position.celestialBodies || [])
    .filter(b => b.tpOrderId)
    .map(buildBodyTpOrder);
  if (position.activeTpOrderId && !orders.some(o => o.orderId === position.activeTpOrderId)) {
    orders.push(buildCoreTpOrder(position));
  }
  for (const e of (position.pendingEntryOrders || [])) {
    if (e.orderId && !orders.some(o => o.orderId === e.orderId)) {
      orders.push(buildEntryOrder(e, 'entry'));
    }
  }
  for (const e of (position.pendingLadderOrders || [])) {
    if (e.orderId && !orders.some(o => o.orderId === e.orderId)) {
      orders.push(buildEntryOrder(e, 'ladder_entry'));
    }
  }
  if (typeof getLiveStatus === 'function') {
    return orders.filter(o => {
      const live = getLiveStatus(o.orderId);
      return live === null || live === 'open';
    });
  }
  return orders;
};

module.exports = {
  TIERS,
  TIER_COLORS,
  getTierConfig,
  classifyTier,
  generateBodyId,
  createNewBody,
  findMergeTarget,
  computeBuyOrderShortfall,
  mergeIntoBody,
  mergeBodies,
  planBodyConsumption,
  calculateBodyTpPercent,
  checkPromotions,
  syncPositionState,
  migrateFromLegacy,
  createInitialCelestialState,
  getTierSummary,
  buildBodyTpOrder,
  buildCoreTpOrder,
  buildPersistedPendingOrders,
  buildCelestialPayload,
};
