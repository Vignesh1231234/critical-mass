// @ts-check
const { randomUUID } = require('crypto');
const { getAdapter } = require('./adapters');
const { createContextLogger } = require('./logger');
const { getFibonacciSellPrice, getFibonacciSellQuantity } = require('./fibonacci-utils');
const { PLACEMENT_RETRY_DELAY_MS } = require('./timing-constants');
const { getBaseCurrency } = require('./config-utils');
const { isFilledStatus, isCancelledStatus, isPostOnlyRejection, sleep } = require('./shared-utils');
const { getBlockingPlacementIntents } = require('./placement-intent-storage');
const { placeWithUnknownReconcile } = require('./placement-reconcile');

/**
 * @typedef {import('./types').ExchangeConfig} ExchangeConfig
 * @typedef {import('./types').ExchangeAdapter} ExchangeAdapter
 * @typedef {import('./types').BuyResult} BuyResult
 * @typedef {import('./types').SellOrder} SellOrder
 * @typedef {import('./types').FilledSellOrder} FilledSellOrder
 * @typedef {import('./types').TrackedOrder} TrackedOrder
 * @typedef {import('./types').ConsolidationResult} ConsolidationResult
 * @typedef {import('./types').FibonacciFillDetails} FibonacciFillDetails
 * @typedef {import('./types').UnresolvedRestore} UnresolvedRestore
 * @typedef {import('./types').ConsolidatedHandoff} ConsolidatedHandoff
 * @typedef {import('./types').RestoreHandoff} RestoreHandoff
 * @typedef {import('./types').FibonacciSellHandoff} FibonacciSellHandoff
 */

/**
 * Build a context logger for a single order-manager operation.
 *
 * These are module-level functions rather than a factory closure, so the stable
 * trading context (which exchange, which pair) is derived per call from the
 * adapter and product id the caller passed in. Every adapter exposes `name`
 * via createBaseAdapter; `pair` is omitted when the call site only has an
 * adapter (JSON.stringify drops undefined keys, so the context stays clean).
 * @param {ExchangeAdapter|null} [adapter] - Exchange adapter (supplies the exchange name)
 * @param {string} [productId] - Trading pair being operated on
 * @returns {{info: (message: string, data?: Object) => void, warn: (message: string, data?: Object) => void, error: (message: string, data?: Object) => void}} Context logger
 */
const orderLogger = (adapter, productId) => createContextLogger({
  module: 'order-manager',
  exchange: adapter?.name,
  pair: productId,
});

/**
 * Typed marker for "fee detail could not be established yet" (issue #1892).
 * An order whose fills are known to have happened but whose fees are not must
 * stay owned by its pending path and be retried; it must never be finalized
 * with an invented zero fee.
 */
const FEE_DETAIL_UNAVAILABLE = 'feeDetailUnavailable';

/**
 * Whether an error is the unavailable-fee marker.
 * @param {any} err - Caught value
 * @returns {boolean} True for a fee-detail-unavailable error
 */
const isFeeDetailUnavailable = (err) => err?.[FEE_DETAIL_UNAVAILABLE] === true;

/**
 * Build a fee summary from a signed order-level fee total (positive = fee,
 * negative = rebate). Used only when the detailed fill history is unavailable.
 * @param {number} signedFee - Signed total fee
 * @returns {{totalFees: number, totalRebates: number, netFees: number, fills: Array<Object>, source: string}} Summary
 */
const summaryFromOrderFee = (signedFee) => ({
  totalFees: signedFee > 0 ? signedFee : 0,
  totalRebates: signedFee < 0 ? -signedFee : 0,
  netFees: signedFee,
  fills: [],
  source: 'order-status',
});

/**
 * An authoritative order-level fee read from a normalized getOrder result, or
 * null. Zero never qualifies: adapters default a missing fee to 0, and Gemini
 * reports a hard-coded placeholder 0 (its real fees live only in the trade
 * history), so a zero status cannot prove the actual fee is zero.
 * @param {ExchangeAdapter} adapter - Exchange adapter
 * @param {{totalFees?: number}|null} [orderStatus] - Normalized getOrder result
 * @returns {number|null} Signed non-zero fee, or null when not authoritative
 */
const authoritativeOrderFee = (adapter, orderStatus) => {
  if (adapter?.name === 'gemini') return null;
  const fee = Number(orderStatus?.totalFees);
  return Number.isFinite(fee) && fee !== 0 ? fee : null;
};

/**
 * Fetch fee/fill detail for an already-filled order. A short bounded retry runs
 * first: the most common cause of a rejection right after a fill is the
 * exchange's trade-history eventual consistency, which normally clears within
 * a couple of seconds. If the detailed read still fails, a non-zero order-level
 * fee from `orderStatus` (when the adapter reports one authoritatively) is
 * used. Otherwise the fee is UNKNOWN: this THROWS a `feeDetailUnavailable`
 * error rather than inventing a zero fee that no later sync would repair
 * (issue #1892). Callers keep the order owned (pending) and retry it.
 * @param {ExchangeAdapter} adapter - Exchange adapter
 * @param {string} orderId - Order ID whose fee/fill detail to fetch
 * @param {{retries?: number, retryDelayMs?: number, orderStatus?: Object|null}} [opts] - Retry tuning (tests only; defaults 2 retries / 500ms) and the order's status
 * @returns {Promise<{totalFees: number, totalRebates: number, netFees: number, fills: Array<Object>}>}
 */
const safeGetOrderFillSummary = async (adapter, orderId, { retries = 2, retryDelayMs = 500, orderStatus = null } = {}) => {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await adapter.getOrderFillSummary(orderId);
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await sleep(retryDelayMs);
      }
    }
  }
  const orderFee = authoritativeOrderFee(adapter, orderStatus);
  if (orderFee !== null) {
    orderLogger(adapter).warn(
      `⚠️ Fill detail for ${orderId} unavailable after ${retries + 1} attempt(s): ${lastErr.message} — using the order-level fee ${orderFee}`,
      { orderId, error: lastErr.message, orderFee }
    );
    return summaryFromOrderFee(orderFee);
  }
  orderLogger(adapter).warn(
    `⚠️ Could not fetch fee/fill detail for ${orderId} after ${retries + 1} attempt(s): ${lastErr.message} — fee unknown, leaving the order pending for retry`,
    { orderId, error: lastErr.message, incompleteFills: lastErr.incompleteFills === true, attempts: retries + 1 }
  );
  const err = /** @type {any} */ (new Error(`Fee detail for order ${orderId} unavailable: ${lastErr.message}`));
  err[FEE_DETAIL_UNAVAILABLE] = true;
  err.orderId = orderId;
  throw err;
};

/**
 * Fee-inclusive details of what a sell actually executed. A sell that left the
 * book cancelled or expired (`cancelled`) may still have executed part of its
 * size; `filledSize`/`fillValue` are that executed portion, and a zero-fill one
 * skips the fee lookup because no money moved (issue #1887).
 * @param {ExchangeAdapter} adapter - Exchange adapter
 * @param {string} orderId - Sell order ID
 * @param {{filledSize?: number, filledValue?: number, averageFilledPrice?: number}} orderStatus - Normalized getOrder result
 * @param {{cancelled?: boolean}} [options] - Whether the order ended cancelled/expired rather than filled
 * @returns {Promise<FibonacciFillDetails & {cancelled: boolean}>} Executed-portion fill details
 */
const sellFillDetails = async (adapter, orderId, orderStatus, { cancelled = false } = {}) => {
  const filledSize = Number(orderStatus.filledSize) || 0;
  const fillValue = Number(orderStatus.filledValue) || 0;
  const fillSummary = cancelled && filledSize <= 0
    ? { totalFees: 0, totalRebates: 0, netFees: 0 }
    : await safeGetOrderFillSummary(adapter, orderId, { orderStatus });
  return {
    orderId,
    filledSize,
    fillValue,
    averageFilledPrice: orderStatus.averageFilledPrice,
    fees: fillSummary.totalFees,
    rebates: fillSummary.totalRebates,
    netFees: fillSummary.netFees,
    netProceeds: fillValue - fillSummary.netFees,
    cancelled,
  };
};

/**
 * Default fill-poll budget for a freshly accepted market buy, and the shorter
 * budget used when a later cycle resumes a buy left pending (issue #963).
 * Read at call time so tests can shorten the delays.
 */
const BUY_FILL_POLL = { maxAttempts: 10, delayMs: 1000 };
const PENDING_BUY_RESUME_POLL = { maxAttempts: 3, delayMs: 1000 };

/** Statuses meaning a buy left the book without completing. */
const TERMINAL_UNFILLED_BUY_STATUSES = new Set(['CANCELLED', 'CANCELED', 'EXPIRED', 'FAILED', 'REJECTED']);

/**
 * Build the BuyResult for an order whose executed quantity is known.
 * @param {string} orderId - Buy order id
 * @param {Object} order - Exchange order status
 * @param {{totalFees: number, totalRebates: number, netFees: number, fills: Array<Object>}} fillSummary - Fee detail
 * @param {string} status - Status to report
 * @returns {BuyResult} Fill details
 */
const toBuyResult = (orderId, order, fillSummary, status) => ({
  orderId,
  price: order.averageFilledPrice,
  assetAmount: order.filledSize,
  usdcAmount: order.filledValue,
  // Fee details
  fees: fillSummary.totalFees,
  rebates: fillSummary.totalRebates,
  netFees: fillSummary.netFees,
  // Actual cost = amount spent + net fees
  actualCost: order.filledValue + fillSummary.netFees,
  status,
  fills: fillSummary.fills,
});

/**
 * Fee summary for a buy, or null when its fees are not yet known.
 * @param {ExchangeAdapter} adapter - Exchange adapter
 * @param {string} orderId - Buy order id
 * @param {Object} order - Exchange order status
 * @returns {Promise<Object|null>} Fee summary, or null if unavailable
 */
const buyFeeSummary = async (adapter, orderId, order) => {
  try {
    return await safeGetOrderFillSummary(adapter, orderId, { orderStatus: order });
  } catch (err) {
    if (isFeeDetailUnavailable(err)) return null;
    throw err;
  }
};

/**
 * The unresolved outcome for a buy that executed but whose fees are unknown:
 * the caller keeps owning the accepted order and re-polls it (issue #1892).
 * @param {string} orderId - Buy order id
 * @param {Object} order - Exchange order status
 * @returns {{outcome: 'unresolved', reason: string, lastStatus: string|null, statusReadFailures: number}} Outcome
 */
const unresolvedFees = (orderId, order) => ({
  outcome: 'unresolved',
  reason: `fee detail unavailable for filled order ${orderId}`,
  lastStatus: order?.status ?? null,
  statusReadFailures: 0,
});

/**
 * Poll an accepted market buy until its outcome is KNOWN, without ever
 * throwing on a status-read failure.
 *
 * - `filled`: real execution (including a cancelled IOC that partially filled)
 *   with fill quantities and fees.
 * - `unfilled`: the exchange confirmed a terminal status with zero executed
 *   quantity — no money moved, so the buy may be released.
 * - `unresolved`: status reads kept failing, or the order never reached a
 *   terminal state within the budget. The order was accepted and may have
 *   executed, so the caller must keep owning it and must not buy again.
 *   A not-found answer is NOT treated as unfilled: a just-accepted order can be
 *   briefly invisible on an eventually-consistent history endpoint.
 * @param {string} orderId - Accepted buy order id
 * @param {ExchangeAdapter} adapter - Exchange adapter
 * @param {{maxAttempts?: number, delayMs?: number}} [options] - Poll budget
 * @returns {Promise<{outcome: 'filled', fill: BuyResult} | {outcome: 'unfilled', status: string} | {outcome: 'unresolved', reason: string, lastStatus: string|null, statusReadFailures: number}>} Outcome
 */
const awaitBuyOutcome = async (orderId, adapter, { maxAttempts = BUY_FILL_POLL.maxAttempts, delayMs = BUY_FILL_POLL.delayMs } = {}) => {
  let lastStatus = null;
  let lastError = null;
  let statusReadFailures = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) await sleep(delayMs);

    let order;
    try {
      order = await adapter.getOrder(orderId);
    } catch (err) {
      statusReadFailures += 1;
      lastError = err;
      continue;
    }
    lastError = null;
    lastStatus = order?.status ?? null;

    if (isFilledStatus(order)) {
      // Get detailed fill info with fees/rebates
      const fillSummary = await buyFeeSummary(adapter, orderId, order);
      if (!fillSummary) return unresolvedFees(orderId, order);
      return { outcome: 'filled', fill: toBuyResult(orderId, order, fillSummary, 'FILLED') };
    }

    if (TERMINAL_UNFILLED_BUY_STATUSES.has(String(order?.status || '').toUpperCase())) {
      // A cancelled/expired order can still carry a real partial fill — e.g.
      // Gemini's IOC market buy reports CANCELLED once the unfilled remainder
      // is cancelled, but order.filledSize/filledValue reflect what actually
      // executed. Funds moved, so record the fill instead of throwing it away
      // as a "money moved, engine recorded nothing" leak (issue #208A follow-up).
      if (order.filledSize > 0) {
        const fillSummary = await buyFeeSummary(adapter, orderId, order);
        if (!fillSummary) return unresolvedFees(orderId, order);
        return { outcome: 'filled', fill: toBuyResult(orderId, order, fillSummary, order.status) };
      }
      return { outcome: 'unfilled', status: order.status };
    }
  }

  const reason = lastError
    ? `order status unavailable (${lastError.message})`
    : `no terminal status after ${maxAttempts} attempt(s)${lastStatus ? ` (last status ${lastStatus})` : ''}`;
  return { outcome: 'unresolved', reason, lastStatus, statusReadFailures };
};

/**
 * Wait for a market buy order to fill and get fill details with fees.
 *
 * Throws when the fill cannot be returned, tagging WHY so callers can keep
 * ownership of an accepted order (issue #963):
 * - `buyUnfilled` — the exchange confirmed a terminal zero-fill outcome.
 * - `buyFillPending` — status unavailable or poll budget exhausted; the order
 *   may still execute or have executed, so it must not be treated as rejected.
 * @param {string} orderId - Order ID to check
 * @param {ExchangeAdapter} adapter - Exchange adapter
 * @param {number} [maxAttempts] - Maximum polling attempts
 * @param {number} [delayMs] - Delay between polls
 * @returns {Promise<BuyResult>} Fill details including fees and rebates
 */
const waitForBuyFill = async (orderId, adapter, maxAttempts = BUY_FILL_POLL.maxAttempts, delayMs = BUY_FILL_POLL.delayMs) => {
  const result = await awaitBuyOutcome(orderId, adapter, { maxAttempts, delayMs });
  if (result.outcome === 'filled') return result.fill;

  const err = /** @type {any} */ (result.outcome === 'unfilled'
    ? new Error(`Buy order ${orderId} was ${result.status}`)
    : new Error(`Buy order ${orderId} fill not confirmed: ${result.reason}`));
  err.orderId = orderId;
  if (result.outcome === 'unfilled') {
    err.buyUnfilled = true;
    err.terminalStatus = result.status;
  } else {
    err.buyFillPending = true;
    err.reason = result.reason;
  }
  throw err;
};

/**
 * Turn an unsuccessful placement result into the Error that the
 * throw-on-failure order-manager entry points raise, preserving the pending
 * marker so a caller can tell "the exchange refused" from "we do not know".
 * @param {string} label - Human label for the placement
 * @param {{errorMessage?: string, pending?: boolean, intentId?: string|null}} result - Placement result
 * @returns {Error & {placementPending?: boolean, intentId?: string|null, clientOrderId?: string|null}} Error to throw
 */
const placementFailure = (label, result) => {
  const err = /** @type {any} */ (new Error(`${label} failed: ${result?.errorMessage}`));
  if (result?.pending) {
    err.placementPending = true;
    err.intentId = result.intentId ?? null;
    err.clientOrderId = result.clientOrderId ?? null;
    err.message = `${label} outcome unknown and unresolved: ${result.errorMessage}`;
  }
  if (result?.handoffFailed) {
    err.handoffFailed = true;
    err.orderId = result.orderId ?? null;
    err.message = `${label} accepted but not handed off: ${result.errorMessage}`;
  }
  return err;
};


/**
 * Build the durable-intent descriptor for a fund-scoped placement.
 * Returns null when the caller supplied no fund scope, which leaves intent
 * tracking off (the order-manager entry points are also reachable from unit
 * tests and one-off scripts that own no fund directory).
 * @param {{exchange: string, pair?: string}|null|undefined} scope - Fund scope
 * @param {string} action - What is being placed, e.g. 'dca_buy'
 * @param {'buy'|'sell'} side - Order side
 * @param {{price?: number, size?: number, sizeUsdc?: number, clientOrderId?: string, dcaSellCoverage?: import('./types').DcaSellCoverage}} [details] - Requested order parameters
 * @returns {Object|null} Intent descriptor, or null when unscoped
 */
const fundIntent = (scope, action, side, details = {}) =>
  scope?.exchange ? { exchange: scope.exchange, pair: scope.pair, action, side, ...details } : null;

/**
 * Generate a client id in the exchange's native format for a durable fund intent.
 * @param {{exchange: string}|null} scope
 */
const createDcaClientOrderId = (scope) => {
  if (!scope?.exchange) return undefined;
  const uuid = randomUUID();
  return scope.exchange === 'coinbase' ? uuid : uuid.replace(/-/g, '');
};

/**
 * Place a limit sell with the same client id saved in its placement intent.
 * @param {ExchangeAdapter} adapter
 * @param {string} productId
 * @param {number} size
 * @param {number} price
 * @param {{exchange: string, pair?: string}|null} scope
 * @param {string} action
 * @param {import('./types').DcaSellCoverage} dcaSellCoverage
 * @param {((placement: {orderId: string, clientOrderId?: string|null}) => void|Promise<void>)|null} [onAccepted]
 */
const placeDcaLimitSell = (adapter, productId, size, price, scope, action, dcaSellCoverage, onAccepted = null) => {
  const clientOrderId = createDcaClientOrderId(scope);
  return placeWithUnknownReconcile(
    adapter,
    productId,
    () => clientOrderId
      ? adapter.placeLimitSell(productId, size, price, { clientOrderId })
      : adapter.placeLimitSell(productId, size, price),
    { intent: fundIntent(scope, action, 'sell', { price, size, clientOrderId, dcaSellCoverage }), onAccepted },
  );
};

/**
 * Execute a daily buy order
 * @param {ExchangeConfig} config - Configuration
 * @param {number} usdcAmount - Amount to spend in quote currency
 * @param {ExchangeAdapter|null} [adapter] - Exchange adapter (optional, uses coinbase by default)
 * @param {{exchange: string, pair?: string}|null} [scope] - Fund the placement belongs to, enabling durable placement intents (#472)
 * @param {{onAccepted?: ((placement: {orderId: string, clientOrderId?: string|null}) => void|Promise<void>)|null, fillPoll?: {maxAttempts?: number, delayMs?: number}}} [options] - `onAccepted` durably takes ownership of the accepted order before its dispatch intent is released and before the fill is polled (issue #963)
 * @returns {Promise<BuyResult>} Buy result with fill details. Throws with `buyFillPending` (accepted, fill not yet confirmed) or `buyUnfilled` (confirmed zero fill) when no fill can be returned.
 */
const executeDailyBuy = async (config, usdcAmount, adapter = null, scope = null, { onAccepted = null, fillPoll = BUY_FILL_POLL } = {}) => {
  adapter = adapter || getAdapter('coinbase');
  const logger = orderLogger(adapter, config.productId);

  logger.info(`ℹ️ Placing market buy for ${usdcAmount} of ${config.productId}`, { usdcAmount });

  // Place the market buy. An ambiguous 'unknown' outcome (network error after
  // the POST may have executed) is reconciled by client_order_id rather than
  // re-placed — re-placing an order that actually filled is the double-spend
  // this guards against (issue #226).
  const clientOrderId = createDcaClientOrderId(scope);
  const buyResult = await placeWithUnknownReconcile(
    adapter,
    config.productId,
    () => clientOrderId
      ? adapter.placeMarketBuy(config.productId, usdcAmount, { clientOrderId })
      : adapter.placeMarketBuy(config.productId, usdcAmount),
    { intent: fundIntent(scope, 'dca_buy', 'buy', { sizeUsdc: usdcAmount, clientOrderId }), onAccepted }
  );

  if (!buyResult.success) {
    throw placementFailure('Market buy', buyResult);
  }

  logger.info(`ℹ️ Buy order placed: ${buyResult.orderId}`, { orderId: buyResult.orderId, usdcAmount });

  // Wait for fill
  const fillDetails = await waitForBuyFill(buyResult.orderId, adapter, fillPoll?.maxAttempts, fillPoll?.delayMs);

  // Extract base currency from product ID (e.g., CRO_USD -> CRO, BTC-USDC -> BTC)
  const baseCurrency = getBaseCurrency(config.productId);
  logger.info(`ℹ️ Buy filled: ${fillDetails.assetAmount.toFixed(8)} ${baseCurrency} at ${fillDetails.price.toFixed(2)}`, {
    orderId: buyResult.orderId,
    assetAmount: fillDetails.assetAmount,
    price: fillDetails.price,
  });
  logger.info(`ℹ️ Fees: ${fillDetails.fees.toFixed(4)}, Rebates: ${fillDetails.rebates.toFixed(4)}, Net: ${fillDetails.netFees.toFixed(4)}`, {
    orderId: buyResult.orderId,
    fees: fillDetails.fees,
    rebates: fillDetails.rebates,
    netFees: fillDetails.netFees,
  });

  return fillDetails;
};

/**
 * Give a reconciled sell placement the shape of a normal placement success.
 * A reconciled placement only carries orderId/clientOrderId (the exchange
 * lookup that adopted it doesn't echo back the limit price/size we requested),
 * so the locally-known request parameters are filled in. Callers such as
 * dca-state's attachSellOrder read sellOrder.limitPrice for accounting, and
 * an accepted-sell handoff sees the placement before it is returned, so this
 * runs before either (issue #1886). Mutates and returns the placement.
 * @param {Object} placement - Accepted sell placement
 * @param {number} sellQuantity - Requested base size
 * @param {number} sellPrice - Requested limit price
 * @returns {Object} The same placement
 */
const withRequestedSellShape = (placement, sellQuantity, sellPrice) => {
  if (placement?.reconciled) {
    placement.baseSize = sellQuantity;
    placement.limitPrice = sellPrice;
  }
  return placement;
};

/**
 * Place a post-only sell order
 * @param {ExchangeConfig} config - Configuration
 * @param {BuyResult} buyDetails - Buy order fill details
 * @param {ExchangeAdapter|null} [adapter] - Exchange adapter (optional)
 * @returns {Promise<SellOrder>} Sell order result
 */
const placeSellOrder = async (config, buyDetails, adapter = null, scope = null) => {
  adapter = adapter || getAdapter('coinbase');

  // Calculate sell quantity (minus holdback)
  const sellQuantity = buyDetails.assetAmount * (1 - config.holdbackPercent / 100);

  // Calculate sell price (plus markup)
  const sellPrice = buyDetails.price * (1 + config.sellMarkupPercent / 100);

  const baseCurrency = getBaseCurrency(config.productId);
  const logger = orderLogger(adapter, config.productId);
  logger.info(`ℹ️ Placing post-only sell for ${sellQuantity} ${baseCurrency} at ${sellPrice}`, { sellQuantity, sellPrice });

  // An ambiguous 'unknown' outcome here (network error after the POST may
  // have reached the exchange) is reconciled by client_order_id, mirroring
  // the buy-side fix (issue #226) — otherwise this sell would be treated as
  // a clean failure while a real order may be resting live and untracked.
  const sellResult = await placeDcaLimitSell(
    adapter, config.productId, sellQuantity, sellPrice, scope, 'dca_sell', { buyOrderIds: [buyDetails.orderId] },
  );

  if (!sellResult.success) {
    throw placementFailure('Limit sell', sellResult);
  }

  withRequestedSellShape(sellResult, sellQuantity, sellPrice);

  logger.info(`ℹ️ Sell order placed: ${sellResult.orderId}`, {
    orderId: sellResult.orderId,
    sellQuantity,
    sellPrice,
  });

  return sellResult;
};

/**
 * Check status of pending sell orders (includes fee details).
 *
 * Reports every pending sell that has left the book: FILLED ones, and ones
 * that ended CANCELLED/EXPIRED/FAILED (`cancelled: true`), whose `filledSize`
 * is whatever they executed before leaving — possibly zero. Exchanges keep the
 * executed quantity on a cancelled order (Gemini normalizes it with its
 * executed amount), so a terminal partial is money that moved and must be
 * booked, not a status to wait out (issue #1887). Live and UNKNOWN orders are
 * not reported.
 * @param {TrackedOrder[]} pendingOrders - List of pending orders from state
 * @param {ExchangeAdapter|null} [adapter] - Exchange adapter (optional)
 * @returns {Promise<FilledSellOrder[]>} Orders that left the book, with fee info
 */
const checkFilledOrders = async (pendingOrders, adapter = null) => {
  adapter = adapter || getAdapter('coinbase');
  // No product id is available here — TrackedOrder carries only order ids.
  const logger = orderLogger(adapter);
  const filledOrders = [];

  // Filter out dry-run orders - they don't exist on the exchange
  const realOrders = pendingOrders.filter(o => !o.orderId.startsWith('dry-run-'));

  for (const pendingOrder of realOrders) {
    const orderStatus = await adapter.getOrder(pendingOrder.orderId);

    // Unknown fees leave the sell pending so the next sync retries the same
    // order; a fill is never finalized with an invented zero fee (issue #1892).
    let executed = null;
    let fillSummary = null;
    try {
      if (isCancelledStatus(orderStatus)) {
        executed = await sellFillDetails(adapter, pendingOrder.orderId, orderStatus, { cancelled: true });
      } else if (orderStatus.status === 'FILLED') {
        fillSummary = await safeGetOrderFillSummary(adapter, pendingOrder.orderId, { orderStatus });
      }
    } catch (err) {
      if (!isFeeDetailUnavailable(err)) throw err;
      logger.warn(`⏸️ Sell order ${pendingOrder.orderId} left the book but its fees are unavailable — leaving it pending for the next sync`, {
        orderId: pendingOrder.orderId,
        status: orderStatus.status,
      });
      continue;
    }

    if (executed) {
      filledOrders.push({ ...executed, status: orderStatus.status, originalOrder: pendingOrder });
      logger.warn(`⚠️ Sell order ${pendingOrder.orderId} ended ${orderStatus.status} after executing ${executed.filledSize} of ${pendingOrder.sellQuantity}`, {
        orderId: pendingOrder.orderId,
        status: orderStatus.status,
        filledSize: executed.filledSize,
        sellQuantity: pendingOrder.sellQuantity,
      });
      continue;
    }

    if (fillSummary) {
      filledOrders.push({
        orderId: pendingOrder.orderId,
        filledSize: orderStatus.filledSize,
        fillValue: orderStatus.filledValue,
        averageFilledPrice: orderStatus.averageFilledPrice,
        // Fee details
        fees: fillSummary.totalFees,
        rebates: fillSummary.totalRebates,
        netFees: fillSummary.netFees,
        // Net proceeds = fill value - net fees
        netProceeds: orderStatus.filledValue - fillSummary.netFees,
        originalOrder: pendingOrder,
      });

      logger.info(`ℹ️ Sell order ${pendingOrder.orderId} filled at ${orderStatus.averageFilledPrice}`, {
        orderId: pendingOrder.orderId,
        averageFilledPrice: orderStatus.averageFilledPrice,
        filledSize: orderStatus.filledSize,
      });
      logger.info(`ℹ️ Sell fees: ${fillSummary.totalFees.toFixed(4)}, rebates: ${fillSummary.totalRebates.toFixed(4)}, net: ${fillSummary.netFees.toFixed(4)}`, {
        orderId: pendingOrder.orderId,
        fees: fillSummary.totalFees,
        rebates: fillSummary.totalRebates,
        netFees: fillSummary.netFees,
      });
    }
  }

  return filledOrders;
};

/**
 * Retry placing a sell order if post-only was rejected.
 *
 * A fresh buy sizes its sell from the configured holdback. A buy row being
 * re-covered passes its persisted `sellQuantity` instead: its holdback was
 * already credited to reserves at booking, so a later holdbackPercent change
 * must not move the sell size away from that accounting (issue #1035).
 *
 * `onAccepted` hands an accepted sell (ordinary or reconciled, already carrying
 * its requested size/price) to its owner BEFORE the dispatch intent is released
 * (issue #1886), exactly as executeDailyBuy does for buys. A handoff failure
 * keeps the intent blocking and throws a pending `handoffFailed` error — it is
 * never retried as a rejection, so no second sell is placed.
 * @param {ExchangeConfig} config - Configuration
 * @param {BuyResult & {sellQuantity?: number}} buyDetails - Buy order fill details
 * @param {ExchangeAdapter|null} [adapter] - Exchange adapter (optional)
 * @param {number} [maxRetries] - Maximum retry attempts
 * @param {{exchange: string, pair?: string}|null} [scope] - Fund the placement belongs to, enabling durable placement intents (#472)
 * @param {{onAccepted?: ((sellOrder: SellOrder) => void|Promise<void>)|null}} [options] - Accepted-sell handoff
 * @returns {Promise<SellOrder>} Sell order result
 */
const placeSellOrderWithRetry = async (config, buyDetails, adapter = null, maxRetries = 3, scope = null, { onAccepted = null } = {}) => {
  adapter = adapter || getAdapter('coinbase');
  const logger = orderLogger(adapter, config.productId);
  let lastError;
  let priceMultiplier = 1 + config.sellMarkupPercent / 100;

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    // Get fresh price for each attempt
    const currentPrice = await adapter.getCurrentPrice(config.productId);
    // Fail closed: a NaN/0 price makes `sellPrice <= currentPrice` false and
    // would skip the post-only market check below.
    if (!Number.isFinite(currentPrice) || !(currentPrice > 0)) {
      lastError = `Invalid current price ${currentPrice} for ${config.productId}`;
      logger.warn(`⚠️ ${lastError}, skipping sell attempt ${attempt + 1}`, { attempt: attempt + 1, currentPrice });
      await new Promise(resolve => setTimeout(resolve, 1000));
      continue;
    }
    const sellQuantity = buyDetails.sellQuantity ?? buyDetails.assetAmount * (1 - config.holdbackPercent / 100);
    const sellPrice = buyDetails.price * priceMultiplier;

    // Ensure sell price is above current market (for post-only)
    if (sellPrice <= currentPrice) {
      priceMultiplier += 0.01; // Add 1% more
      logger.warn(`⚠️ Sell price ${sellPrice} below market ${currentPrice}, adjusting to ${buyDetails.price * priceMultiplier}`, {
        attempt: attempt + 1,
        sellPrice,
        currentPrice,
        adjustedPrice: buyDetails.price * priceMultiplier,
      });
      continue;
    }

    // Reconcile an ambiguous 'unknown' outcome by client_order_id (issue #226
    // sell-side follow-up) instead of letting it fall through to the
    // clean-failure retry below, which could re-place against an order that
    // actually reached the exchange.
    const sellResult = await placeDcaLimitSell(
      adapter, config.productId, sellQuantity, sellPrice, scope, 'dca_sell_retry', { buyOrderIds: [buyDetails.orderId] },
      onAccepted ? (accepted) => onAccepted(withRequestedSellShape(accepted, sellQuantity, sellPrice)) : null,
    );

    // A pending (unresolved) outcome — including an accepted sell whose
    // handoff failed — must never fall through to the retry loop below — that
    // loop is exactly the "place a second order" behaviour the durable intent
    // exists to stop.
    if (sellResult.pending) {
      throw placementFailure('Limit sell', sellResult);
    }

    if (sellResult.success) {
      return withRequestedSellShape(sellResult, sellQuantity, sellPrice);
    }

    lastError = sellResult.errorMessage;
    logger.warn(`⚠️ Sell attempt ${attempt + 1} failed: ${lastError}`, {
      attempt: attempt + 1,
      maxRetries,
      sellQuantity,
      sellPrice,
      error: lastError,
    });

    // If post-only rejection, increase price
    if (isPostOnlyRejection(lastError)) {
      priceMultiplier += 0.01;
    }

    await sleep(PLACEMENT_RETRY_DELAY_MS);
  }

  throw new Error(`Failed to place sell order after ${maxRetries} attempts: ${lastError}`);
};

/** Message of any caught value; an adapter may reject with null/undefined or a non-Error. */
const caughtMessage = (err) => err?.message ?? String(err);

/**
 * Status re-reads allowed for an acknowledged consolidation cancel to settle
 * (issue #2097). Read at call time so tests can shorten the delays.
 */
const CONSOLIDATE_CANCEL_POLL = { maxAttempts: 10, delayMs: 500 };

/** Statuses of a resting sell that consolidation may cancel and re-sell. */
const CONSOLIDATABLE_STATUSES = new Set(['OPEN', 'PENDING']);

/**
 * Whether any quantity of an order has executed. Both measures are checked:
 * completionPercentage is 0 or absent when the original quantity is unknown.
 * @param {{status?: string, completionPercentage?: number, filledSize?: number}} order - Normalized getOrder result
 * @returns {boolean} True for a full or partial execution
 */
const hasExecution = (order) =>
  isFilledStatus(order) || order.completionPercentage > 0 || Number(order.filledSize) > 0;

/**
 * Whether an order is confirmed off the book without completing.
 * @param {{status?: string}|null|undefined} order - Normalized getOrder result
 * @returns {boolean} True for a terminal cancelled/expired/failed/rejected status
 */
const isDeadOrder = (order) => isCancelledStatus(order) || order?.status === 'REJECTED';

/**
 * Re-read an order after an acknowledged cancel until its outcome is known or
 * the budget is spent. Cancellation can be asynchronous (Crypto.com) and status
 * reads can lag (Gemini/Coinbase), so a live or unknown status is re-read
 * without re-sending the cancel. A failed read propagates.
 * @param {ExchangeAdapter} adapter - Exchange adapter
 * @param {string} orderId - Order whose cancel was acknowledged
 * @param {{maxAttempts: number, delayMs: number}} poll - Re-read budget
 * @returns {Promise<Awaited<ReturnType<ExchangeAdapter['getOrder']>>>} Last status read
 */
const readCancelOutcome = async (adapter, orderId, { maxAttempts, delayMs }) => {
  let status = await adapter.getOrder(orderId);
  for (let attempt = 0; attempt < maxAttempts && status && !hasExecution(status) && !isDeadOrder(status); attempt++) {
    await sleep(delayMs);
    status = await adapter.getOrder(orderId);
  }
  return status;
};

/**
 * Cancel sequentially and partition orders by their post-cancel fill state.
 * @param {TrackedOrder[]} eligibleOrders
 * @param {string[]} skippedOrderIds
 * @param {ExchangeAdapter} adapter
 * @param {ReturnType<typeof orderLogger>} logger
 * @param {{maxAttempts: number, delayMs: number}} cancelPoll - Re-read budget for each cancel
 * @returns {Promise<{cancelledOrders: TrackedOrder[], cancelledOrderIds: string[], filledDuringCancelOrderIds: string[], abortError?: string}>} `abortError` is set when a cancel was rejected/threw, a post-cancel status read failed, or the cancellation was never confirmed terminal; the lists then hold only the work completed before it. The aborting order is deliberately in none of them: its outcome is unknown, so it is neither restored nor counted as filled (issue #1891).
 */
const cancelOrdersForConsolidation = async (eligibleOrders, skippedOrderIds, adapter, logger, cancelPoll) => {
  const cancelledOrders = [];
  const cancelledOrderIds = [];
  const filledDuringCancelOrderIds = [];

  // Cancel all eligible orders, then re-fetch each to confirm it was
  // actually cancelled and not filled in the gap between the up-front eligibility
  // check and the cancel (issue #150). cancelOrder returns success on an
  // already-terminal (filled) order, so a fill landing in that window would
  // otherwise be counted into totalAsset and re-sold by the consolidated order —
  // a double-sell. Success can also mean only "submitted" (issue #2097).
  // Partition into confirmed-cancelled (terminal, nothing executed) vs
  // filled-during-cancel; only the confirmed set feeds the consolidated quantity.
  logger.info(`ℹ️ Cancelling ${eligibleOrders.length} orders...`, { orderCount: eligibleOrders.length });
  // The cancel or the status read can reject or throw part-way through. Earlier
  // orders are then already cancelled on the exchange, so the loop never
  // returns early: it reports the completed prefix with `abortError` and the
  // caller restores that prefix (issue #1891). The aborting order itself may
  // still be live (or cancelled, or filled), so it joins no list.
  for (const order of eligibleOrders) {
    let postCancel;
    try {
      const cancelResult = await adapter.cancelOrder(order.orderId);
      if (!cancelResult?.success) {
        return { cancelledOrders, cancelledOrderIds, filledDuringCancelOrderIds, abortError: `Failed to cancel order ${order.orderId}` };
      }
    } catch (err) {
      const message = caughtMessage(err);
      logger.error(`❌ Cancel of order ${order.orderId} threw — outcome unknown: ${message}`, { orderId: order.orderId, error: message });
      return { cancelledOrders, cancelledOrderIds, filledDuringCancelOrderIds, abortError: `Failed to cancel order ${order.orderId}: ${message}` };
    }

    // Re-fetch may return null/undefined for a just-cancelled or not-found order.
    // Treat an indeterminate result as "do not consolidate" (exclude), the
    // conservative choice: re-selling an order that may have filled is the
    // double-sell we're guarding against, whereas excluding a cleanly-cancelled
    // order only frees its asset for the engine's normal reconciliation to re-cover.
    try {
      postCancel = await readCancelOutcome(adapter, order.orderId, cancelPoll);
    } catch (err) {
      const message = caughtMessage(err);
      logger.error(`❌ Status read for order ${order.orderId} failed after cancel — outcome unknown: ${message}`, { orderId: order.orderId, error: message });
      return { cancelledOrders, cancelledOrderIds, filledDuringCancelOrderIds, abortError: `Failed to confirm cancellation of order ${order.orderId}: ${message}` };
    }
    if (!postCancel || hasExecution(postCancel)) {
      // Filled (fully or partially) during the cancel window, or indeterminate —
      // any filled quantity is already sold on the exchange. Exclude the WHOLE
      // order from the consolidated total and from cancelledOrderIds so the caller
      // doesn't treat it as consolidated; report it in filledDuringCancelOrderIds
      // for reconciliation. We deliberately do NOT fold a partial fill's unfilled
      // remainder into the consolidated order: updateAfterConsolidation would
      // attribute the order's full cost basis to the new order while only the
      // remainder is in it, corrupting P&L. The freed remainder asset is re-covered
      // by the engine's normal cycle reconciliation, same as any cancelled order.
      logger.warn(`⚠️ Order ${order.orderId} filled (${postCancel?.completionPercentage ?? 'unknown'}%) during cancel — excluding from consolidated total`, {
        orderId: order.orderId,
        completionPercentage: postCancel?.completionPercentage ?? null,
        filledSize: postCancel?.filledSize ?? null,
        status: postCancel?.status ?? 'indeterminate',
      });
      filledDuringCancelOrderIds.push(order.orderId);
      continue;
    }

    // Still live or unknown: re-selling its asset could double-sell, and
    // restoring it could rest a duplicate.
    if (!isDeadOrder(postCancel)) {
      return { cancelledOrders, cancelledOrderIds, filledDuringCancelOrderIds, abortError: `Failed to confirm cancellation of order ${order.orderId}: status is still ${postCancel.status ?? 'missing'}` };
    }

    cancelledOrders.push(order);
    cancelledOrderIds.push(order.orderId);
  }

  return { cancelledOrders, cancelledOrderIds, filledDuringCancelOrderIds };
};

/**
 * What one cancelled order's row must remember about a pending placement. A
 * dispatched sell (ambiguous, or accepted but not handed off) carries its own
 * intent identity; a placement refused because another intent was blocking the
 * fund names only that blocker — nothing was dispatched for this order.
 * @param {string} orderId - Cancelled order the placement was covering
 * @param {{intentId?: string|null, clientOrderId?: string|null, orderId?: string|null, handoffFailed?: boolean, blockedByIntentId?: string}} result - Pending placement result
 * @returns {UnresolvedRestore}
 */
const unresolvedRestore = (orderId, result) => (result.blockedByIntentId
  ? { orderId, blockedByIntentId: result.blockedByIntentId }
  : {
    orderId,
    intentId: result.intentId ?? null,
    clientOrderId: result.clientOrderId ?? null,
    ...(result.handoffFailed ? { acceptedOrderId: result.orderId } : {}),
  });

/**
 * Restore confirmed-cancelled sells and report replacement IDs and failures.
 * Each restore placement goes through `placeWithUnknownReconcile` (#676) so an
 * ambiguous outcome is reconciled by client_order_id instead of assumed
 * failed, and a definitive per-order error is caught here rather than
 * aborting the loop — every remaining cancelled order still gets a restore
 * attempt, and the caller always gets the full picture back.
 *
 * `onRestoreAccepted` durably re-points the tracked order at its replacement
 * BEFORE that placement's intent is released (issue #2098). A throw keeps the
 * intent blocking and reports the order as unresolved.
 * @param {string} productId
 * @param {TrackedOrder[]} cancelledOrders
 * @param {ExchangeAdapter} adapter
 * @param {ReturnType<typeof orderLogger>} logger
 * @param {{exchange: string, pair?: string}|null} [scope] - Fund scope for durable placement intents (#472)
 * @param {RestoreHandoff|null} [onRestoreAccepted] - Accepted-restore handoff
 * @returns {Promise<{restoredOrders: {oldOrderId: string, newOrderId: string}[], failedRestoreOrderIds: string[], unresolvedRestoreOrderIds: string[], unresolvedRestores: UnresolvedRestore[]}>}
 */
const restoreCancelledSellOrders = async (productId, cancelledOrders, adapter, logger, scope = null, onRestoreAccepted = null) => {
  const restoredOrders = [];
  const failedRestoreOrderIds = [];
  // A restore whose outcome is ambiguous and could not be reconciled (ideally
  // no client_order_id, or the reconcile lookup itself failed) is NOT a
  // definitive failure — the order may already be resting live on the
  // exchange, so collapsing it into failedRestoreOrderIds would flag it with
  // the same "could not be re-placed" reason as a genuine rejection and could
  // invite an operator to manually re-place it, risking a double-sell
  // (#676). Once one restore in this loop lands here, the fund's
  // durable placement intent blocks every later restore attempt too — those
  // land here as well, never having reached the exchange.
  const unresolvedRestoreOrderIds = [];
  const unresolvedRestores = [];
  for (const order of cancelledOrders) {
    // Read before dispatch: the handoff re-points this same order object.
    const oldOrderId = order.orderId;
    let restoreResult;
    try {
      restoreResult = await placeDcaLimitSell(
        adapter, productId, order.sellQuantity, order.sellPrice, scope, 'dca_consolidate', { buyOrderIds: [order.buyOrderId] },
        onRestoreAccepted ? (accepted) => onRestoreAccepted({ oldOrderId, newOrderId: accepted.orderId }) : null,
      );
    } catch (err) {
      // A definitive (non-ambiguous) restore failure — do not let it abort the
      // loop and strand the remaining cancelled orders unrestored.
      failedRestoreOrderIds.push(order.orderId);
      logger.error(`❌ Failed to restore sell for cancelled order ${order.orderId}: ${err.message}`, {
        orderId: order.orderId,
        sellQuantity: order.sellQuantity,
        sellPrice: order.sellPrice,
        error: err.message,
      });
      continue;
    }
    if (restoreResult.success) {
      // Capture the old→new mapping so the caller can re-point tracked state
      // at the new exchange order IDs (the cancelled IDs no longer exist).
      restoredOrders.push({ oldOrderId, newOrderId: restoreResult.orderId });
    } else if (restoreResult.pending) {
      unresolvedRestoreOrderIds.push(oldOrderId);
      unresolvedRestores.push(unresolvedRestore(oldOrderId, restoreResult));
      logger.error(`❌ Restore for cancelled order ${oldOrderId} has an unknown/unresolved outcome (${restoreResult.errorMessage}) — NOT a definitive failure; it may already be resting live on the exchange`, {
        orderId: oldOrderId,
        sellQuantity: order.sellQuantity,
        sellPrice: order.sellPrice,
        error: restoreResult.errorMessage,
        pending: true,
        intentId: restoreResult.intentId ?? null,
      });
    } else {
      failedRestoreOrderIds.push(order.orderId);
      logger.error(`❌ Failed to restore sell for cancelled order ${order.orderId}: ${restoreResult.errorMessage}`, {
        orderId: order.orderId,
        sellQuantity: order.sellQuantity,
        sellPrice: order.sellPrice,
        error: restoreResult.errorMessage,
      });
    }
  }
  return { restoredOrders, failedRestoreOrderIds, unresolvedRestoreOrderIds, unresolvedRestores };
};

/**
 * Consolidate multiple pending orders into a single order at weighted average price
 * @param {ExchangeConfig} config - Configuration
 * @param {TrackedOrder[]} pendingOrders - List of pending orders to consolidate
 * @param {ExchangeAdapter} adapter - Exchange adapter
 * @param {{exchange: string, pair?: string}|null} [scope] - Fund the consolidation belongs to, enabling durable placement intents (#472) for the consolidated sell and its restores (#676)
 * @param {{cancelPoll?: {maxAttempts: number, delayMs: number}, onConsolidatedAccepted?: ConsolidatedHandoff|null, onRestoreAccepted?: RestoreHandoff|null}} [options] - `cancelPoll` is the budget for confirming each cancel (issue #2097). The two handoffs durably take ownership of an accepted consolidated or restored sell before its placement intent is released (issue #2098)
 * @returns {Promise<ConsolidationResult>} Consolidation result
 */
const consolidatePendingOrders = async (config, pendingOrders, adapter, scope = null, { cancelPoll = CONSOLIDATE_CANCEL_POLL, onConsolidatedAccepted = null, onRestoreAccepted = null } = {}) => {
  if (pendingOrders.length < 2) {
    return {
      success: false,
      error: 'At least 2 pending orders required for consolidation',
    };
  }

  // Filter out dry-run orders - they don't exist on the exchange
  const realOrders = pendingOrders.filter(o => !o.orderId?.startsWith('dry-run-'));
  if (realOrders.length < 2) {
    return {
      success: false,
      error: `Only ${realOrders.length} real orders after filtering dry-run orders`,
    };
  }

  const eligibleOrders = [];
  const skippedOrderIds = [];
  const logger = orderLogger(adapter, config.productId);

  // Step 1: Check each order for partial fills
  logger.info(`ℹ️ Checking ${realOrders.length} orders for partial fills...`, { orderCount: realOrders.length });
  for (const order of realOrders) {
    const orderDetails = await adapter.getOrder(order.orderId);

    // Only a confirmed-live sell with nothing executed can be cancelled and
    // re-sold at its full size (issue #2097).
    if (!orderDetails || hasExecution(orderDetails) || !CONSOLIDATABLE_STATUSES.has(orderDetails.status)) {
      logger.warn(`⚠️ Order ${order.orderId} is not an unfilled live sell (status ${orderDetails?.status ?? 'unknown'}, ${orderDetails?.completionPercentage ?? 'unknown'}% filled), skipping`, {
        orderId: order.orderId,
        status: orderDetails?.status ?? null,
        completionPercentage: orderDetails?.completionPercentage ?? null,
        filledSize: orderDetails?.filledSize ?? null,
      });
      skippedOrderIds.push(order.orderId);
      continue;
    }

    eligibleOrders.push(order);
  }

  if (eligibleOrders.length < 2) {
    return {
      success: false,
      error: `Only ${eligibleOrders.length} eligible orders after filtering partial fills`,
      skippedOrderIds,
    };
  }

  const baseCurrency = getBaseCurrency(config.productId);

  // Refuse to cancel anything while this fund already has an unresolved
  // placement intent from an earlier ambiguous placement (#676 review
  // follow-up). Without this check, cancelOrdersForConsolidation below would
  // still cancel every one of these healthy sells, only for
  // placeWithUnknownReconcile's own guard to immediately refuse the
  // consolidated placement for a reason unrelated to it — leaving those
  // just-cancelled, perfectly healthy orders marked failed-to-restore. Checked
  // here, before anything is cancelled, so a blocked fund's resting sells are
  // left exactly as they are until an operator reconciles the earlier intent.
  if (scope?.exchange) {
    const blocking = getBlockingPlacementIntents(scope.exchange, scope.pair);
    if (blocking.length > 0) {
      const [oldest] = blocking;
      logger.error(`🚫 Consolidation refused — ${blocking.length} unresolved placement intent(s) on this fund; oldest is ${oldest.action ?? 'order'} ${oldest.id}`, {
        blockedByIntentId: oldest.id,
        blockedByAction: oldest.action ?? null,
        pendingIntents: blocking.length,
      });
      return {
        success: false,
        pending: true,
        error: `Consolidation refused: unresolved placement intent ${oldest.id} (${oldest.action ?? 'order'}) must be reconciled by an operator before this fund places another order`,
        skippedOrderIds,
      };
    }
  }

  const cancellation = await cancelOrdersForConsolidation(eligibleOrders, skippedOrderIds, adapter, logger, cancelPoll);
  const { cancelledOrders, cancelledOrderIds, filledDuringCancelOrderIds, abortError } = cancellation;

  if (abortError) {
    // Cancelling stopped part-way, so the already-confirmed-cancelled sells
    // are no longer resting. Restore them through the same path a failed
    // consolidated placement uses and report its recovery fields, so the
    // caller re-points or flags every one of them (issue #1891). Orders after
    // the aborting one were never touched; the aborting one is not restored
    // because it may still be live.
    logger.error(`❌ ${abortError} — restoring ${cancelledOrders.length} already-cancelled sell(s)`, {
      error: abortError,
      cancelledOrderIds,
    });
    const recovery = await restoreCancelledSellOrders(config.productId, cancelledOrders, adapter, logger, scope, onRestoreAccepted);
    return {
      success: false,
      error: abortError,
      cancelledOrderIds,
      skippedOrderIds,
      filledDuringCancelOrderIds,
      ...recovery,
    };
  }

  if (cancelledOrders.length === 0) {
    // Every eligible order filled during its cancel window — nothing left to
    // consolidate. The fills are real and tracked elsewhere; report them so the
    // caller can reconcile, but place no order (no asset is held).
    logger.warn('⚠️ All eligible orders filled during cancel — no consolidated order placed', {
      filledDuringCancelCount: filledDuringCancelOrderIds.length,
    });
    return {
      success: true,
      newOrderId: null,
      consolidatedPrice: 0,
      consolidatedAsset: 0,
      consolidatedCount: 0,
      skippedOrderIds,
      cancelledOrderIds,
      filledDuringCancelOrderIds,
    };
  }

  // Step 3: Calculate weighted average sell price from confirmed-cancelled orders
  const totalAsset = cancelledOrders.reduce((sum, o) => sum + o.sellQuantity, 0);
  const weightedPriceSum = cancelledOrders.reduce((sum, o) => sum + (o.sellQuantity * o.sellPrice), 0);
  const consolidatedPrice = weightedPriceSum / totalAsset;

  logger.info(`ℹ️ Consolidating ${cancelledOrders.length} orders: ${totalAsset.toFixed(8)} ${baseCurrency} @ ${consolidatedPrice.toFixed(2)}`, {
    orderCount: cancelledOrders.length,
    totalAsset,
    consolidatedPrice,
  });

  // Step 4: Place new consolidated order. Routed through
  // placeWithUnknownReconcile (#676) so an ambiguous ('unknown') outcome is
  // reconciled by client_order_id instead of assumed failed — the confirmed-
  // cancelled originals are already cancelled by this point, so treating an
  // ambiguous outcome as a clean failure risks re-placing the originals over a
  // consolidated order that actually landed (a double-sell), and a bare throw
  // used to escape uncaught, skipping the restore path entirely and leaving
  // state to track the cancelled IDs as pending forever.
  logger.info(`ℹ️ Placing consolidated sell order: ${totalAsset.toFixed(8)} ${baseCurrency} @ ${consolidatedPrice.toFixed(2)}`, {
    totalAsset,
    consolidatedPrice,
  });

  let sellResult;
  let placeError = null;
  try {
    sellResult = await placeDcaLimitSell(
      adapter, config.productId, totalAsset, consolidatedPrice, scope, 'dca_consolidate',
      { buyOrderIds: cancelledOrders.map(order => order.buyOrderId) },
      onConsolidatedAccepted ? (accepted) => onConsolidatedAccepted({
        newOrderId: accepted.orderId,
        consolidatedPrice,
        consolidatedAsset: totalAsset,
        cancelledOrderIds,
      }) : null,
    );
  } catch (err) {
    // A definitive (non-ambiguous) placement failure, e.g. a hard HTTP error.
    // Caught here (rather than left to escape) so the naked-position recovery
    // below still runs instead of losing the already-cancelled originals.
    placeError = err;
    sellResult = { success: false, errorMessage: err.message };
  }

  if (sellResult.pending && !sellResult.blockedByIntentId) {
    // Outcome is genuinely unknown and could not be reconciled (no
    // client_order_id, or the reconcile lookup itself failed), or the exchange
    // accepted the sell and its ownership could not be saved. The
    // consolidated order MAY be live on the exchange — restoring the
    // originals now risks resting a duplicate sell on top of it, so do NOT
    // restore. Mark every confirmed-cancelled order as unresolved (NOT a
    // definitive failure — same channel `restoreCancelledSellOrders` uses for
    // an unresolvable restore, #676) so `applyConsolidationRecovery`
    // stops tracking them as pending and flags them for operator reconciliation
    // with a reason that does not imply a normal restore was attempted and
    // failed; the durable placement intent already recorded above blocks
    // further consolidate placements on this fund until it's resolved.
    logger.error(`❌ Consolidated placement outcome unknown and unresolved (${sellResult.errorMessage}) — NOT re-placing originals (the consolidated order may be live); operator must reconcile`, {
      cancelledOrderIds,
      pending: true,
      intentId: sellResult.intentId ?? null,
      acceptedOrderId: sellResult.orderId ?? null,
    });
    return {
      success: false,
      error: `Consolidated ${sellResult.handoffFailed ? 'sell accepted but not handed off' : 'placement outcome unknown'}: ${sellResult.errorMessage}`,
      pending: true,
      cancelledOrderIds,
      skippedOrderIds,
      filledDuringCancelOrderIds,
      restoredOrders: [],
      failedRestoreOrderIds: [],
      unresolvedRestoreOrderIds: [...cancelledOrderIds],
      // One sell covers them all, so each row carries its identity.
      unresolvedRestores: cancelledOrderIds.map(orderId => unresolvedRestore(orderId, sellResult)),
    };
  }

  if (!sellResult.success) {
    const error = `Failed to place consolidated order: ${placeError ? placeError.message : sellResult.errorMessage}`;
    // The confirmed-cancelled sells are already cancelled, so the held asset is
    // now naked (no resting take-profit). Re-place those orders so the position is
    // never left unprotected on a consolidated-place failure. Orders that filled
    // during their cancel window are NOT re-placed — that quantity is already sold.
    // Note: we can't place the consolidated order before cancelling — the asset is
    // still locked in the open sells, so the exchange would reject it for
    // insufficient balance.
    logger.error(`❌ ${error} — re-placing ${cancelledOrders.length} original sells to avoid a naked position`, {
      error: placeError ? placeError.message : sellResult.errorMessage,
      nakedOrderCount: cancelledOrders.length,
      cancelledOrderIds,
    });
    const recovery = await restoreCancelledSellOrders(
      config.productId, cancelledOrders, adapter, logger, scope, onRestoreAccepted,
    );

    return {
      success: false,
      error,
      cancelledOrderIds,
      skippedOrderIds,
      filledDuringCancelOrderIds,
      ...recovery,
    };
  }

  logger.info(`ℹ️ Consolidation complete: ${cancelledOrders.length} orders -> 1 order (${sellResult.orderId})`, {
    orderId: sellResult.orderId,
    consolidatedCount: cancelledOrders.length,
    consolidatedPrice,
    consolidatedAsset: totalAsset,
  });

  return {
    success: true,
    newOrderId: sellResult.orderId,
    consolidatedPrice,
    consolidatedAsset: totalAsset,
    consolidatedCount: cancelledOrders.length,
    skippedOrderIds,
    cancelledOrderIds,
    filledDuringCancelOrderIds,
  };
};

/**
 * Read a Fibonacci sell's final state after a cancel was accepted (issue #1889).
 * Cancellation can be asynchronous and an execution can land between the
 * pre-cancel status read and the cancel taking effect, so the pre-cancel
 * snapshot is never trusted for credited proceeds or replacement sizing.
 * Returns `{ filled: true }` when the order completed during the cancel (the
 * caller routes it through the completed-cycle settlement path), or
 * `{ prevFill }` (null when nothing executed) once it is confirmed terminal.
 * Anything else (still live, UNKNOWN) throws so the previous order identity
 * is kept and no replacement is submitted; a failed read propagates likewise.
 */
const confirmFibSellAfterCancel = async (adapter, orderId, logger) => {
  const finalStatus = await adapter.getOrder(orderId);

  if (finalStatus.status === 'FILLED') {
    logger.warn(`⚠️ Fibonacci sell ${orderId} completed while its cancel was in flight - treating as fully filled`, { orderId });
    return { filled: true, prevFill: null };
  }

  if (!isDeadOrder(finalStatus)) {
    throw new Error(`Cancelled Fibonacci sell ${orderId} is not confirmed terminal (status ${finalStatus.status}); keeping it as the cycle's sell until the cancellation resolves`);
  }

  const executed = Number(finalStatus.filledSize) || 0;
  if (executed <= 0) return { filled: false, prevFill: null };
  return { filled: false, prevFill: await sellFillDetails(adapter, orderId, finalStatus, { cancelled: true }) };
};

/**
 * Place or update a Fibonacci cycle consolidated sell order
 * Cancels previous sell order if exists and not filled, then places new order
 * @param {ExchangeConfig} config - Configuration
 * @param {number} cumulativeAsset - Total BTC accumulated in cycle
 * @param {number} avgCostBasis - Weighted average cost basis per BTC
 * @param {string|null} prevOrderId - Previous sell order ID to cancel
 * @param {ExchangeAdapter} adapter - Exchange adapter
 * @param {{exchange: string, pair?: string}|null} [scope] - Fund the placement belongs to (durable placement intents)
 * @param {{soldAsset?: number, creditedSellOrderIds?: string[]}} [cycleSold] - Asset this cycle already sold through earlier partial sells, and the sell ids already credited (issue #1887)
 * @param {{onAccepted?: FibonacciSellHandoff|null}} [options] - `onAccepted` durably takes ownership of the accepted sell before its placement intent is released (issue #2098)
 * @returns {Promise<{sellOrder: SellOrder, sellQuantity: number, holdbackAsset: number}>} Sell order result
 */
const placeFibonacciSellOrder = async (config, cumulativeAsset, avgCostBasis, prevOrderId, adapter, scope = null, { soldAsset = 0, creditedSellOrderIds = [] } = {}, { onAccepted = null } = {}) => {
  const baseCurrency = getBaseCurrency(config.productId);
  const logger = orderLogger(adapter, config.productId);

  // Inspect the previous sell before mutating any state. We look at the actual
  // executed amount (filledSize), not just the coarse status string, because
  // exchanges disagree on how they label a live partially-executed order
  // (Gemini → 'PARTIALLY_FILLED'; Coinbase → 'OPEN' with filled_size > 0).
  // Cases: fully filled, partially filled (still live), fully open, and a
  // terminal (cancelled/expired) order that executed part of its size before
  // leaving the book (issue #1887).
  let prevFill = null;

  if (prevOrderId) {
    const prevOrderStatus = await adapter.getOrder(prevOrderId);
    const filledSize = prevOrderStatus.filledSize || 0;
    // A resting limit sell the engine placed is still live while OPEN/PENDING or,
    // on Gemini, PARTIALLY_FILLED. Only a live order should be cancelled; a
    // terminal status (CANCELLED/EXPIRED/FAILED/REJECTED) falls through to
    // place-new without a cancel, handing any executed portion to the caller.
    const isLive = prevOrderStatus.status === 'OPEN'
      || prevOrderStatus.status === 'PENDING'
      || prevOrderStatus.status === 'PARTIALLY_FILLED';
    const isTerminal = isDeadOrder(prevOrderStatus);

    if (prevOrderStatus.status !== 'FILLED' && !isLive && !isTerminal) {
      // UNKNOWN (or unrecognized): the order may still rest or be executing.
      // Replacing it now could sell the same asset twice and lose its fills,
      // so keep it as the cycle's sell until its status is confirmed (#1887).
      throw new Error(`Previous Fibonacci sell ${prevOrderId} has unconfirmed status ${prevOrderStatus.status}; not replacing it until it resolves`);
    }

    if (prevOrderStatus.status === 'FILLED') {
      // Fully filled - this should trigger cycle reset upstream
      logger.info(`ℹ️ Previous Fibonacci sell order ${prevOrderId} already filled`, {
        orderId: prevOrderId,
        status: prevOrderStatus.status,
      });
      return { sellOrder: null, sellQuantity: 0, holdbackAsset: 0, alreadyFilled: true };
    }

    if (isLive && filledSize > 0) {
      // Partially executed and still live (Gemini → 'PARTIALLY_FILLED';
      // Coinbase → 'OPEN' with filled_size > 0). Cancel the remainder, then
      // credit the already-executed portion and shrink the new consolidated
      // sell so the sold quantity is not re-sold from reserves (issue #200,
      // Bug B).
      logger.info(`ℹ️ Previous Fibonacci sell ${prevOrderId} partially filled (${filledSize} ${baseCurrency}); cancelling remainder`, {
        orderId: prevOrderId,
        status: prevOrderStatus.status,
        filledSize,
      });
      const cancelResult = await adapter.cancelOrder(prevOrderId);

      if (!cancelResult || cancelResult.success !== true) {
        // Cancel refused - the order filled between getOrder and cancelOrder.
        // Route through the fill path so the full fill is credited upstream.
        logger.warn(`⚠️ Cancel refused for partially-filled ${prevOrderId} - treating as fully filled`, {
          orderId: prevOrderId,
          filledSize,
          cancelSuccess: cancelResult?.success ?? null,
        });
        return { sellOrder: null, sellQuantity: 0, holdbackAsset: 0, alreadyFilled: true };
      }

      // Book the executed portion from the confirmed post-cancel snapshot, not
      // the pre-cancel read: more may have executed while the cancel landed.
      const confirmed = await confirmFibSellAfterCancel(adapter, prevOrderId, logger);
      if (confirmed.filled) return { sellOrder: null, sellQuantity: 0, holdbackAsset: 0, alreadyFilled: true };
      prevFill = confirmed.prevFill;
    } else if (isTerminal && filledSize > 0) {
      // Already off the book after executing part of its size: nothing to
      // cancel, but the executed portion is sold. Credit it and shrink the
      // replacement exactly as for a live partial; the cycle and its holdback
      // continue (issue #1887).
      logger.info(`ℹ️ Previous Fibonacci sell ${prevOrderId} ended ${prevOrderStatus.status} after executing ${filledSize} ${baseCurrency}`, {
        orderId: prevOrderId,
        status: prevOrderStatus.status,
        filledSize,
      });
      prevFill = await sellFillDetails(adapter, prevOrderId, prevOrderStatus, { cancelled: true });
    } else if (isLive) {
      // Fully open, nothing executed - cancel and replace.
      logger.info(`ℹ️ Cancelling previous Fibonacci sell order ${prevOrderId}`, {
        orderId: prevOrderId,
        status: prevOrderStatus.status,
      });
      const cancelResult = await adapter.cancelOrder(prevOrderId);

      if (!cancelResult || cancelResult.success !== true) {
        // Cancel refused - the order filled between getOrder and cancelOrder.
        logger.warn(`⚠️ Cancel refused for ${prevOrderId} - treating as fully filled`, {
          orderId: prevOrderId,
          cancelSuccess: cancelResult?.success ?? null,
        });
        return { sellOrder: null, sellQuantity: 0, holdbackAsset: 0, alreadyFilled: true };
      }

      // Nothing had executed at the first read, but a fill may have landed
      // before the cancel took effect (issue #1889).
      const confirmed = await confirmFibSellAfterCancel(adapter, prevOrderId, logger);
      if (confirmed.filled) return { sellOrder: null, sellQuantity: 0, holdbackAsset: 0, alreadyFilled: true };
      prevFill = confirmed.prevFill;
    }
  }

  // A sell already credited to this cycle is counted in soldAsset; never
  // subtract (or hand back for crediting) its executed portion a second time.
  if (prevFill && creditedSellOrderIds.includes(prevOrderId)) prevFill = null;
  const alreadySoldQty = soldAsset + (prevFill ? prevFill.filledSize : 0);

  // Calculate sell quantity and price. Holdback stays a fixed fraction of the
  // full cycle cumulative (design intent); the new sell only covers what still
  // needs selling after subtracting every already-executed partial quantity.
  const holdbackAsset = cumulativeAsset * (config.holdbackPercent / 100);
  const targetSellQuantity = getFibonacciSellQuantity(cumulativeAsset, config.holdbackPercent);
  const sellQuantity = Math.max(0, targetSellQuantity - alreadySoldQty);
  const sellPrice = getFibonacciSellPrice(avgCostBasis, config.sellMarkupPercent);

  logger.info(`ℹ️ Placing Fibonacci sell: ${sellQuantity.toFixed(8)} ${baseCurrency} at $${sellPrice.toFixed(2)} (avg cost: $${avgCostBasis.toFixed(2)})`, {
    sellQuantity,
    sellPrice,
    avgCostBasis,
    alreadySoldQty,
  });

  // Ensure sell price is above current market for post-only
  const currentPrice = await adapter.getCurrentPrice(config.productId);
  let adjustedPrice = sellPrice;

  if (sellPrice <= currentPrice) {
    adjustedPrice = currentPrice * 1.01; // 1% above current price minimum
    logger.warn(`⚠️ Fibonacci sell price $${sellPrice.toFixed(2)} below market $${currentPrice.toFixed(2)}, adjusting to $${adjustedPrice.toFixed(2)}`, {
      sellPrice,
      currentPrice,
      adjustedPrice,
    });
  }

  // Reconcile an ambiguous 'unknown' outcome by client_order_id (issue #226
  // sell-side follow-up) instead of treating it as a clean failure — a real
  // consolidated sell may have reached the exchange despite the network error.
  const sellResult = await placeDcaLimitSell(
    adapter, config.productId, sellQuantity, adjustedPrice, scope, 'fibonacci_sell', { fibonacciCycle: true },
    onAccepted ? (accepted) => onAccepted({
      sellOrder: withRequestedSellShape(accepted, sellQuantity, adjustedPrice),
      sellQuantity,
      holdbackAsset,
      prevFill,
    }) : null,
  );

  if (!sellResult.success) {
    throw placementFailure('Fibonacci sell order', sellResult);
  }

  withRequestedSellShape(sellResult, sellQuantity, adjustedPrice);

  logger.info(`ℹ️ Fibonacci sell order placed: ${sellResult.orderId}`, {
    orderId: sellResult.orderId,
    sellQuantity,
    limitPrice: adjustedPrice,
  });

  return {
    sellOrder: sellResult,
    sellQuantity,
    holdbackAsset,
    alreadyFilled: false,
    // Present only when a partially-executed prev sell (cancelled here, or
    // already cancelled/expired) was rolled into this consolidated order; the
    // caller books its proceeds (issues #200, #1887).
    prevFill,
  };
};

/**
 * Check whether a Fibonacci cycle sell order has left the book.
 *
 * A FILLED sell returns its fill details. A sell that ended
 * CANCELLED/EXPIRED/FAILED returns `cancelled: true` with whatever it executed
 * (possibly zero) — that portion is sold and must be credited, but the cycle
 * is not complete, so callers must not settle it as a full fill (issue #1887).
 * A live or UNKNOWN order returns null, as does one whose fees are not yet
 * known (it stays the cycle's active sell and is re-checked; issue #1892).
 * @param {string} orderId - Order ID to check
 * @param {ExchangeAdapter} adapter - Exchange adapter
 * @returns {Promise<(FibonacciFillDetails & {cancelled: boolean})|null>} Fill details once off the book, null otherwise
 */
const checkFibonacciSellFill = async (orderId, adapter) => {
  const orderStatus = await adapter.getOrder(orderId);

  const cancelled = orderStatus.status !== 'FILLED' && isCancelledStatus(orderStatus);
  if (orderStatus.status !== 'FILLED' && !cancelled) return null;
  try {
    return await sellFillDetails(adapter, orderId, orderStatus, { cancelled });
  } catch (err) {
    // Fees unknown: report "not settled yet" so the cycle keeps owning the sell
    // and re-checks it, rather than settling with an invented zero (#1892).
    if (isFeeDetailUnavailable(err)) return null;
    throw err;
  }
};

module.exports = {
  executeDailyBuy,
  placeSellOrder,
  placeSellOrderWithRetry,
  checkFilledOrders,
  waitForBuyFill,
  awaitBuyOutcome,
  BUY_FILL_POLL,
  PENDING_BUY_RESUME_POLL,
  consolidatePendingOrders,
  CONSOLIDATE_CANCEL_POLL,
  // Fibonacci order management
  placeFibonacciSellOrder,
  checkFibonacciSellFill,
  // Exported for direct unit coverage of its retry/degrade behavior
  // (issue #679 follow-up) — not part of the adapter's public surface.
  safeGetOrderFillSummary,
  isFeeDetailUnavailable,
};
