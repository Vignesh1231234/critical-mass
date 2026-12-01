// @ts-check
/**
 * Decide what startup recovery does with each open SELL on the fund's product
 * that no celestial body and no legacy TP tracks (an "untracked" sell).
 *
 * Ownership is proven only by the fund-scoped client order id every regime
 * placement carries (src/engine-client-order-id.js). The cases, first match
 * wins:
 *
 *   1. Engine tag, unfilled, and exactly one body without a TP would be given
 *      this TP: its size equals the quantity the engine would submit for that
 *      body's TP at the order's price (float noise only) → ADOPT into it.
 *      When several bodies fit, only the one whose planned TP price matches
 *      the order's price is taken; otherwise the order is not adopted. A body
 *      adopts at most one order — the closest — and the rest are cancelled.
 *   2. Engine tag, no adopting body → CANCEL. Startup then places the right
 *      TP for any body still without one. Each cancel carries the bodies the
 *      order's size matched (ambiguity, or a second orphan for one body), so
 *      the caller can name them if the cancel leaves the orphan gate closed.
 *   3. Engine tag but already partially filled: matched by its ORIGINAL size
 *      exactly like case 1, AND its price must equal the owner's planned TP
 *      price (within half a price tick, i.e. the same after rounding) → ADOPT.
 *      A sale already executed is booked onto that body, so size alone is not
 *      enough evidence. Otherwise → CANCEL, flagged `priceMismatch` so the
 *      caller gates the size candidates its sale may have reduced. The normal
 *      partial-sell path then books
 *      the tranche that executed before adoption (it freezes the order, books
 *      its trade-level fills once at the prorated cost and re-places a TP for
 *      the remainder — proven against the real executor poll in
 *      startup-orphan-partial-adoption.test.js). When a partial and an
 *      unfilled orphan claim one body, the partial wins so its sale is booked.
 *      With no matching body → CANCEL the remainder (the executed part was
 *      never booked and stays unbooked).
 *   4. No engine tag (another fund, DCA, manual trades, the user, or an engine
 *      order placed before tagging existed) → LEAVE (info). Never touched.
 *
 * Before any of that, a tagged order that belongs to a persisted placement
 * intent (a dispatch whose outcome was never recorded) is PENDING: the
 * placement reconciler owns it, and knows the exact body it was placed for.
 *
 * Pure: the caller supplies the sizing and pricing callbacks and performs the
 * exchange calls and state changes.
 */

const { isEngineClientOrderId } = require('./engine-client-order-id');

/**
 * @typedef {import('./types').OpenOrder} OpenOrder
 * @typedef {{order: OpenOrder, body: Object}} OrphanAdoption
 * @typedef {{order: OpenOrder, matchedBodies: Object[], partial: boolean, priceMismatch?: boolean}} OrphanCancel
 * @typedef {{adopt: OrphanAdoption[], cancel: OrphanCancel[], foreign: OpenOrder[], pending: OpenOrder[]}} OrphanSellPlan
 */

/**
 * The quantity an open order was placed for (its own size while unfilled).
 * @param {OpenOrder} order
 * @returns {number}
 */
const placedSizeOf = (order) => (order.originalSize > 0 ? order.originalSize : order.size);

/**
 * Equal quantities up to floating-point noise only (1e-9 relative). Any real
 * difference — even one base increment, or one unit on a whole-unit market —
 * means the order was sized for a different body.
 * @param {number} a
 * @param {number} b
 * @returns {boolean}
 */
const sameQuantity = (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b));

/**
 * @param {Object} args
 * @param {OpenOrder[]} args.orders - Open orders on the fund's product
 * @param {Set<string>} args.trackedOrderIds - Sell order ids the fund already owns
 * @param {Object[]} args.bodies - Celestial bodies
 * @param {string} args.exchange
 * @param {string} args.pair - Fund pair name the client order ids are scoped to
 * @param {number} args.priceIncrement - Product price increment (price tolerance)
 * @param {(body: Object, price: number) => number|null} args.sellQtyAt - Quantity the engine would submit for the body's TP at `price` (after the executor's and adapter's rounding), or null when the body would not be given a TP there
 * @param {(body: Object) => number|null} args.plannedTpPrice - Price the body's TP would be placed at now, or null
 * @param {(order: OpenOrder) => boolean} [args.isPendingPlacement] - Whether the order belongs to an unresolved placement intent
 * @param {(body: Object, order: OpenOrder) => boolean} [args.isAdoptionBlocked] - Whether `order` may not be adopted onto `body` (reserved by an unresolved placement intent, or a candidate of another gated orphan)
 * @returns {OrphanSellPlan}
 */
const planUntrackedSellRectification = ({
  orders, trackedOrderIds, bodies, exchange, pair,
  priceIncrement, sellQtyAt, plannedTpPrice, isPendingPlacement = () => false, isAdoptionBlocked = () => false,
}) => {
  /** @type {OrphanSellPlan} */
  const plan = { adopt: [], cancel: [], foreign: [], pending: [] };
  const untracked = orders.filter(o => String(o.side || '').toUpperCase() === 'SELL'
    && !trackedOrderIds.has(o.orderId) && o.size > 0);

  const priceTolerance = (priceIncrement > 0 ? priceIncrement : 0.01) / 2;
  const openBodies = (bodies || []).filter(b => !b.tpOrderId && b.assetQty > 0);
  /** @type {Map<Object, number|null>} */
  const plannedPrices = new Map();
  const plannedPriceOf = (body) => {
    if (!plannedPrices.has(body)) plannedPrices.set(body, plannedTpPrice(body));
    return plannedPrices.get(body) ?? null;
  };
  const priceDiff = (body, order) => {
    const planned = plannedPriceOf(body);
    return planned == null ? Infinity : Math.abs(planned - order.price);
  };

  /** @type {Map<Object, Array<{order: OpenOrder, sizeDiff: number}>>} */
  const claims = new Map();
  for (const order of untracked) {
    if (!isEngineClientOrderId(order.clientOrderId, exchange, pair)) {
      plan.foreign.push(order);
      continue;
    }
    if (isPendingPlacement(order)) {
      plan.pending.push(order);
      continue;
    }
    const size = placedSizeOf(order);
    const sized = [];
    for (const body of openBodies) {
      const sellQty = sellQtyAt(body, order.price);
      if (sellQty == null) continue;
      const sizeDiff = Math.abs(sellQty - size);
      if (sameQuantity(sellQty, size)) sized.push({ body, sizeDiff });
    }
    const matchedBodies = sized.map(m => m.body);
    const partial = order.filledSize > 0;
    // Decide the owner across ALL size matches first (price breaks ties);
    // only then ask whether that owner may take it. An ineligible owner never
    // re-routes the order to another body: it is cancelled.
    let owner = sized.length === 1 ? sized[0] : null;
    if (sized.length > 1) {
      const priced = sized.filter(m => priceDiff(m.body, order) <= priceTolerance);
      owner = priced.length === 1 ? priced[0] : null;
    }
    if (owner && partial && !(priceDiff(owner.body, order) <= priceTolerance)) {
      plan.cancel.push({ order, matchedBodies, partial, priceMismatch: true });
      continue;
    }
    if (!owner || isAdoptionBlocked(owner.body, order)) {
      plan.cancel.push({ order, matchedBodies, partial });
      continue;
    }
    const { body, sizeDiff } = owner;
    if (!claims.has(body)) claims.set(body, []);
    claims.get(body).push({ order, sizeDiff });
  }

  for (const [body, claimed] of claims) {
    const ranked = [...claimed].sort((a, b) => ((Number(b.order.filledSize) || 0) - (Number(a.order.filledSize) || 0))
      || (a.sizeDiff - b.sizeDiff)
      || (priceDiff(body, a.order) - priceDiff(body, b.order))
      || String(a.order.createdTime || '').localeCompare(String(b.order.createdTime || ''))
      || String(a.order.orderId).localeCompare(String(b.order.orderId)));
    plan.adopt.push({ order: ranked[0].order, body });
    for (const { order } of ranked.slice(1)) plan.cancel.push({ order, matchedBodies: [body], partial: order.filledSize > 0 });
  }
  return plan;
};

module.exports = { planUntrackedSellRectification, placedSizeOf, sameQuantity };
