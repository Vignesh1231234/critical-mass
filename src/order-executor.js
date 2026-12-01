// @ts-check
/**
 * Order Executor
 *
 * Handles order placement with maker-preference:
 * - Places post-only limit orders below current bid
 * - Manages order lifecycle (timeout, refresh, cancel)
 * - Implements atomic order replacement
 * - Anti-churn logic for TP updates
 */

const { roundAsset, roundPrice } = require('./volatility-utils');
const { createMutex } = require('./async-mutex');
const { getBaseCurrency } = require('./config-utils');
const { fmtCurrency: fmtPrice, BASIS_POINTS_DIVISOR, ENTRY_NOT_ADMITTED, isFilledStatus, isCancelledStatus, isPostOnlyRejection, sleep } = require('./shared-utils');
const { placeWithUnknownReconcile } = require('./placement-reconcile');
const { createContextLogger } = require('./logger');
const { createExecutorOrderState } = require('./executor-order-state');
const { createEngineClientOrderId } = require('./engine-client-order-id');

/**
 * @typedef {import('./types').RegimeStrategyConfig} RegimeStrategyConfig
 * @typedef {import('./types').PendingOrder} PendingOrder
 * @typedef {import('./types').ExchangeAdapter} ExchangeAdapter
 */

/**
 * Create order executor instance
 * @param {string} exchange - Exchange name
 * @param {RegimeStrategyConfig} config - Configuration
 * @param {ExchangeAdapter} adapter - Exchange adapter
 * @param {string} productId - Product to trade
 * @param {Object} [callbacks] - Event callbacks
 * @param {Function} [callbacks.onFillDetected] - Called when fill is detected via polling: (orderId, orderStatus). Returning/resolving false leaves an unchanged partial retryable.
 * @param {(orderId: string) => number} [callbacks.getRecordedSizeForOrder] - Durable fill-ledger size, used to distinguish detected partials from booked partials during a cancel sweep
 * @param {Function} [callbacks.onEntryCancelled] - Called when an entry order is cancelled (stale timeout, refresh, etc.): (orderId, {filledSize})
 * @param {(run: () => Promise<void>) => Promise<void>} [callbacks.withStaleCheckFence] - Runs each fired stale-order check, so the consumer can hold it behind a backup fence (#1959); defaults to running it directly
 * @param {string} [pair] - Fund pair name (the `data/<exchange>/<pair>/` directory), used to scope durable placement intents; defaults to productId
 * @returns {Object} Order executor instance
 */
const createOrderExecutor = (exchange, config, adapter, productId, callbacks = {}, pair = productId) => {
  const logger = createContextLogger({ exchange, pair: productId });

  /**
   * Describe a placement so order-manager can persist a durable intent for it
   * BEFORE the POST is dispatched, and refuse a second placement on this fund
   * while an earlier one is unresolved — across restarts (#472).
   * @param {string} action - What is being placed, e.g. 'entry_bid'
   * @param {'buy'|'sell'} side - Order side
   * @param {{price?: number, size?: number, sizeUsdc?: number, bodyId?: string, ladderIndex?: number, clientOrderId?: string}} [details] - Requested order parameters
   * @returns {{intent: Object}} Options bag for placeWithUnknownReconcile
   */
  const intentFor = (action, side, details = {}) => ({
    intent: { exchange, pair, action, side, ...details },
  });

  /**
   * A fresh fund-scoped client order id for one logical order. It is written
   * to the placement intent BEFORE dispatch and sent with the order, so a
   * crash or an ambiguous outcome is reconciled by the exact id the exchange
   * holds, and startup recovery can prove the order is this fund's own. Each
   * placeWithUnknownReconcile call is one logical order: a re-placement after
   * a definite reject or an immediate cancel gets a new id (Coinbase answers
   * a reused client_order_id with the original order instead of a new one).
   * @returns {string}
   */
  const newClientOrderId = () => createEngineClientOrderId(exchange, pair);
  const orderState = createExecutorOrderState({
    mode: 'live',
    onUntrackedFill: (orderId) => {
      logger.error(`🚨 [${exchange}] WS fill for untracked order ${orderId} — likely orphan (check audit-fills.js)`, { orderId, orphan: true });
    },
  });
  const { pendingOrders, bodyTpOrders, coreTp, orderLookups, getPendingCounts, getPendingEntries,
    getPendingLadderOrders, getActiveTpOrderId, isTrackedTpOrder, isBodyTpOrder,
    getBodyByTpOrderId, removeBodyTracking, markSettled, handleOrderFill, handleOrderCancel } = orderState;
  const baseCurrency = getBaseCurrency(productId);
  const withStaleCheckFence = callbacks.withStaleCheckFence || ((run) => run());

  let staleTimeoutMultiplier = 1.0; // Can be adjusted by regime
  let priceIncrement = 0.01; // Updated via setPriceIncrement from product details

  /** @type {Map<string, ReturnType<typeof createMutex>>} bodyId -> per-body TP mutex */
  const bodyTpMutexes = new Map();

  /**
   * Acquire the per-body TP mutex, serializing concurrent placeBodyTpOrder/
   * cancelBodyTpOrder calls for the SAME bodyId (a price-driven resize racing
   * a merge/rollup could otherwise place two live TP sells for one body,
   * silently orphaning the older one — the legacy tpMutex above only guards
   * the single-TP-per-executor path, never the per-body path).
   * @param {string} bodyId
   * @returns {Promise<() => void>} Release function
   */
  const acquireBodyTpMutex = async (bodyId) => {
    let mutex = bodyTpMutexes.get(bodyId);
    if (!mutex) {
      mutex = createMutex(TP_MUTEX_DEADLOCK_GUARD_MS);
      bodyTpMutexes.set(bodyId, mutex);
    }
    const release = await mutex.acquire();
    return () => {
      release();
      // Evict once nobody is queued behind us, so the map doesn't grow
      // unboundedly across the celestial hierarchy's full body lifetime.
      if (!mutex.isLocked()) bodyTpMutexes.delete(bodyId);
    };
  };

  /** @type {Map<string, number>} orderId -> last known partial filled size (high-water mark) */
  const partialFillTracker = new Map();
  // Retry ownership follows the pending-order object; cancellation still needs
  // the high-water mark above, even when booking failed or history lagged.
  const retryablePartials = new WeakSet();

  // A post-only placement can leave the book with a real execution. Remember
  // that quantity until polling books it, even if the next status omits it.
  const isEmptyPlacementCancel = (orderId, status) => {
    if (!isCancelledStatus(status) || isFilledStatus(status)) return false;
    const knownFilledSize = Math.max(partialFillTracker.get(orderId) || 0, Number(status.filledSize) || 0);
    if (knownFilledSize > 0) partialFillTracker.set(orderId, knownFilledSize);
    return knownFilledSize === 0 && status.filledSize === 0;
  };

  // Track stale order timeouts for cleanup on shutdown
  const staleTimers = new Set();
  /** @type {Map<string, any>} orderId -> its live stale timer, so a re-restored entry is never double-armed */
  const staleTimerByOrder = new Map();

  // A restored entry whose stale window already elapsed during downtime is
  // cancelled this soon after restore, not instantly — startup is still
  // booking offline partials for it.
  const RESTORED_STALE_MIN_MS = 5_000;

  const LOOKUP_FAILURE_LOG_INTERVAL_MS = 60_000;
  /** @type {Map<string, number>} lookup context -> last time its failure was logged */
  const lookupFailureLoggedAt = new Map();

  /**
   * adapter.getOrder() that resolves null on failure — callers treat null as
   * "unknown, keep tracking" — but leaves a rate-limited warning so a
   * persistent auth/rate-limit/transport failure is not silent.
   * @param {string} orderId
   * @param {string} context - Short label for the call site (also the rate-limit key)
   * @returns {Promise<any|null>}
   */
  const lookupOrderOrNull = (orderId, context) => adapter.getOrder(orderId).catch(err => {
    const now = Date.now();
    if (now - (lookupFailureLoggedAt.get(context) || 0) >= LOOKUP_FAILURE_LOG_INTERVAL_MS) {
      lookupFailureLoggedAt.set(context, now);
      logger.warn(`⚠️ [${exchange}] getOrder failed during ${context} for ${orderId} (${productId}): ${err?.message || err} — treating as unknown`, {
        orderId,
        context,
        error: err?.message || String(err),
      });
    }
    return null;
  });

  // Mutex to serialize concurrent TP updates (prevents duplicate TP sells).
  //
  // The TP critical section in placeTakeProfitOrder can legitimately run for a
  // long time: cancelTpOrder → safeCancelOrder polls up to ~5.5s, and each
  // placeLimitSell has a 30s per-attempt timeout with up to 3 retries + backoff
  // (~127s worst case under a degraded network). The mutex's auto-release is
  // ONLY a last-resort deadlock guard and MUST sit well above that ceiling —
  // at the default 30s it would auto-release mid-section and admit a second
  // concurrent placeTakeProfitOrder, producing two live TP sells for one
  // position (issue #209 B). placeTakeProfitOrder already guarantees release
  // via try/finally, so this timer should essentially never fire.
  const TP_MUTEX_DEADLOCK_GUARD_MS = 5 * 60 * 1000; // 300s, > 2× the ~127s ceiling
  const tpMutex = createMutex(TP_MUTEX_DEADLOCK_GUARD_MS);

  /**
   * Safe cancel: cancel order, then check status on failure to detect fills
   *
   * Once the exchange ack's the cancel (success=true), we POLL the order
   * status — we do NOT re-issue the cancel. Re-issuing causes false-negatives
   * on exchanges with eventually-consistent status reads (notably Gemini):
   * the first cancel succeeds server-side, but `getOrder` lags showing OPEN,
   * and a second cancel returns is_cancelled=false because the order is
   * already cancelling — which we'd then misclassify as failure.
   *
   * Total wait budget when ack'd: ~5.5s (verifyDelayMs + 5 × pollDelayMs).
   *
   * `filledSize` is additive (issue #227): callers that need the exact sold
   * quantity of a cancelled-with-partials or filled-during-cancel order can read
   * it directly instead of re-deriving it via a separate `getOrder`. It is 0 on
   * a clean cancel / failure and resolved from the terminal status, falling back
   * to `partialFillTracker`'s high-water mark when the cancel-status response
   * omits the cumulative filled size (e.g. Gemini PARTIALLY_FILLED → CANCELLED).
   *
   * @param {string} orderId - Order ID to cancel
   * @returns {Promise<{cancelled: boolean, filled: boolean, filledSize: number, filledValue?: number, averageFilledPrice?: number, totalFees?: number}>}
   */
  const safeCancelOrder = async (orderId) => {
    const maxAckRetries = 2;
    const verifyDelayMs = 500;
    const pollDelayMs = 1000;
    const maxPollAttempts = 6;

    // Resolve the terminal filled quantity: prefer the status' own filledSize,
    // fall back to the last-known partial high-water mark for this order.
    const resolveFilledSize = (status) => {
      const fromStatus = parseFloat(status?.filledSize);
      if (Number.isFinite(fromStatus) && fromStatus > 0) return fromStatus;
      return partialFillTracker.get(orderId) || 0;
    };

    // Fill details from the status this function already fetched to discover
    // the fill — callers that route a filled-during-cancel order to the fill
    // handler can use these directly instead of re-fetching via a second,
    // redundant adapter.getOrder() call whose own failure would otherwise
    // silently drop the fill (no P&L booked) despite this function already
    // having the data in hand.
    const fillDetails = (status, filledSize) => ({
      filledSize,
      filledValue: parseFloat(status?.filledValue) || 0,
      averageFilledPrice: parseFloat(status?.averageFilledPrice) || 0,
      totalFees: parseFloat(status?.totalFees) || 0,
    });

    for (let attempt = 0; attempt <= maxAckRetries; attempt++) {
      const result = await adapter.cancelOrder(orderId);

      if (!result.success) {
        // Cancel call rejected — check terminal state before deciding to retry
        const status = await lookupOrderOrNull(orderId, 'cancel-rejected check');
        if (isFilledStatus(status)) {
          logger.info(`📋 [${exchange}] Order ${orderId.slice(0, 8)} already filled (discovered during cancel)`, {
            orderId,
            status: status?.status || 'unknown',
          });
          return { cancelled: false, filled: true, ...fillDetails(status, resolveFilledSize(status)) };
        }
        if (isCancelledStatus(status)) {
          return { cancelled: true, filled: false, ...fillDetails(status, resolveFilledSize(status)) };
        }
        if (attempt < maxAckRetries) {
          logger.warn(`⚠️ [${exchange}] Cancel rejected for ${orderId.slice(0, 8)} (status=${status?.status || 'unknown'}) — retrying (${attempt + 1}/${maxAckRetries})`, {
            orderId,
            status: status?.status || 'unknown',
            attempt: attempt + 1,
            maxAttempts: maxAckRetries,
          });
          await sleep(pollDelayMs);
          continue;
        }
        logger.error(`🚨 [${exchange}] Cancel rejected for ${orderId.slice(0, 8)} after ${maxAckRetries} retries, status=${status?.status || 'unknown'}`, {
          orderId,
          status: status?.status || 'unknown',
          attempts: maxAckRetries,
        });
        return { cancelled: false, filled: false, filledSize: 0 };
      }

      // Cancel ack'd — poll for the status to actually settle. Do NOT re-cancel.
      for (let poll = 0; poll < maxPollAttempts; poll++) {
        await sleep(poll === 0 ? verifyDelayMs : pollDelayMs);
        const verified = await lookupOrderOrNull(orderId, 'cancel verify poll');

        if (isFilledStatus(verified)) {
          logger.info(`📋 [${exchange}] Order ${orderId.slice(0, 8)} filled between cancel and verify`, {
            orderId,
            status: verified?.status || 'unknown',
          });
          return { cancelled: false, filled: true, ...fillDetails(verified, resolveFilledSize(verified)) };
        }
        if (isCancelledStatus(verified)) {
          const filledSize = resolveFilledSize(verified);
          if (filledSize > 0) {
            logger.info(`📋 [${exchange}] Order ${orderId.slice(0, 8)} cancelled with ${filledSize} partial fill`, {
              orderId,
              filledSize,
            });
          }
          return { cancelled: true, filled: false, ...fillDetails(verified, filledSize) };
        }
        // status OPEN, PENDING_CANCEL, null (fetch error), or unknown — keep polling
      }

      logger.error(`🚨 [${exchange}] Cancel ack'd but order ${orderId.slice(0, 8)} never reported CANCELLED after ${maxPollAttempts} polls`, {
        orderId,
        pollAttempts: maxPollAttempts,
      });
      return { cancelled: false, filled: false, filledSize: 0 };
    }

    return { cancelled: false, filled: false, filledSize: 0 };
  };

  /**
   * Place entry bid (maker-prefer post-only)
   * @param {number} sizeUsdc - Order size in USDC
   * @param {number} currentBid - Current best bid
   * @param {number} currentAsk - Current best ask
   * @param {number} [retryCount=0] - Current retry attempt
   * @param {number} [effectiveOffsetBps] - Optional dynamic offset (defaults to config.entryOffsetBps)
   * @param {number} [staleMs] - Optional per-order stale timeout (ATR/offset-adaptive, computed by the engine); defaults to the regime-adjusted global timeout
   * @param {Object} [options]
   * @param {() => boolean} [options.isAdmitted] - Entry admission (#1009), checked before the first dispatch and every post-only retry
   * @returns {Promise<{success: boolean, notAdmitted?: boolean, orderId?: string, price?: number, assetQty?: number, errorMessage?: string}>}
   */
  const placeEntryBid = async (sizeUsdc, currentBid, currentAsk, retryCount = 0, effectiveOffsetBps = null, staleMs = null, options = {}) => {
    // The engine stopped or the fund started draining while this entry was
    // being prepared (or between retries): submit nothing new (#1009).
    if (options.isAdmitted && !options.isAdmitted()) {
      return { success: false, notAdmitted: true, errorMessage: ENTRY_NOT_ADMITTED };
    }

    // A zero/missing/crossed book would make sizeUsdc / bidPrice Infinity.
    // Reject before any placement intent is recorded (#1336).
    if (!(currentBid > 0 && currentAsk > 0) || currentBid > currentAsk) {
      return { success: false, errorMessage: 'invalid bid/ask' };
    }

    // Calculate bid price with offset below current bid (use dynamic offset if provided)
    const offsetBps = effectiveOffsetBps ?? config.entryOffsetBps;
    const offsetMultiplier = 1 - (offsetBps / BASIS_POINTS_DIVISOR);
    let bidPrice = currentBid * offsetMultiplier;

    // Ensure post-only by checking against ask
    if (bidPrice >= currentAsk) {
      bidPrice = currentAsk * 0.999; // Back off to ensure maker
    }

    bidPrice = roundPrice(bidPrice, priceIncrement);
    const assetQty = roundAsset(sizeUsdc / bidPrice);
    const staleSeconds = Math.round((staleMs ?? getEffectiveStaleMs()) / 1000);

    logger.info(`📝 [${exchange}] Placing entry bid: ${assetQty} ${baseCurrency} @ ${fmtPrice(bidPrice)} (size $${sizeUsdc}, offset=${offsetBps}bps, stale=${staleSeconds}s)${retryCount > 0 ? ` [retry ${retryCount}]` : ''}`, {
      orderType: 'entry',
      assetQty,
      baseCurrency,
      bidPrice,
      sizeUsdc,
      offsetBps,
      staleSeconds,
      retryCount,
    });

    // Reconcile an ambiguous 'unknown' outcome by client_order_id (issue #226
    // follow-up) instead of treating a network error as a clean failure — a
    // real entry bid may have reached the exchange despite it.
    const clientOrderId = newClientOrderId();
    const result = await placeWithUnknownReconcile(
      adapter,
      productId,
      () => adapter.placeLimitBuy(productId, assetQty, bidPrice, { postOnly: true, clientOrderId }),
      intentFor('entry_bid', 'buy', { price: bidPrice, size: assetQty, sizeUsdc, clientOrderId, ...(staleMs > 0 ? { staleMs } : {}) }),
    );

    // An unresolved outcome is NOT a clean failure: a real bid may be resting
    // live on the exchange. Surface it as pending so the engine reports it and
    // stops entering, instead of retrying into a double position.
    if (result.pending) {
      logger.error(`⏸️ [${exchange}] Entry bid outcome unresolved — placements are blocked for this fund until an operator reconciles: ${result.errorMessage}`, {
        orderType: 'entry',
        pending: true,
        intentId: result.intentId ?? result.blockedByIntentId ?? null,
        error: result.errorMessage,
      });
      return { success: false, pending: true, intentId: result.intentId ?? result.blockedByIntentId ?? null, errorMessage: result.errorMessage };
    }

    if (result.success) {
      logger.info(`✅ [${exchange}] Entry bid placed: orderId=${result.orderId} ${assetQty} ${baseCurrency} @ ${fmtPrice(bidPrice)}`, {
        orderId: result.orderId,
        orderType: 'entry',
        assetQty,
        baseCurrency,
        bidPrice,
      });

      // Track first so WS fills/cancels can match even if the verify check below races
      // exchange propagation. Without this, getOrder returning 404 (eventual consistency)
      // or a stale CANCELLED would drop tracking and orphan any later fill.
      pendingOrders.set(result.orderId, {
        type: 'entry',
        price: bidPrice,
        size: assetQty,
        sizeUsdc,
        placedAt: Date.now(),
        staleMs: staleMs ?? null,
      });
      scheduleStaleOrderTimeout(result.orderId, staleMs);

      // Verify order is actually open on exchange (post-only orders can be immediately cancelled).
      // Retry only a confirmed empty cancellation. An unavailable status or a fill needs tracking.
      await sleep(750);
      const orderStatus = await lookupOrderOrNull(result.orderId, 'entry bid verify');

      if (isEmptyPlacementCancel(result.orderId, orderStatus)) {
        logger.warn(`⚠️ [${exchange}] Order ${result.orderId} was immediately cancelled by exchange`, { orderId: result.orderId });
        pendingOrders.delete(result.orderId);
        const timer = staleTimerByOrder.get(result.orderId);
        clearTimeout(timer);
        staleTimerByOrder.delete(result.orderId);
        staleTimers.delete(timer);

        const maxRetries = config.entryMaxRetries ?? 3;
        if (retryCount < maxRetries) {
          logger.info(`🔄 [${exchange}] Retrying with fresh prices (retry ${retryCount + 1}/${maxRetries})`, {
            orderId: result.orderId,
            retryCount: retryCount + 1,
            maxRetries,
          });
          const freshPrices = await adapter.getBidAsk(productId);
          // Preserve the dynamic (momentum-adjusted) offset and adaptive stale
          // timeout across retries — dropping the args silently reverts to
          // config.entryOffsetBps / the global stale timeout.
          return placeEntryBid(sizeUsdc, freshPrices.bid, freshPrices.ask, retryCount + 1, effectiveOffsetBps, staleMs, options);
        }

        return {
          success: false,
          errorMessage: 'Order immediately cancelled by exchange (post-only)',
        };
      }

      return {
        success: true,
        orderId: result.orderId,
        price: bidPrice,
        assetQty,
      };
    }

    // Retry on post-only rejection if we have retries remaining
    const maxRetries = config.entryMaxRetries ?? 3;
    if (retryCount < maxRetries && isPostOnlyRejection(result.errorMessage)) {
      logger.info(`🔄 [${exchange}] Post-only rejected (market moved), fetching fresh prices (retry ${retryCount + 1}/${maxRetries})`, {
        orderType: 'entry',
        error: result.errorMessage,
        retryCount: retryCount + 1,
        maxRetries,
      });

      const freshPrices = await adapter.getBidAsk(productId);
      // Preserve the dynamic offset and stale timeout across retries (see note above).
      return placeEntryBid(sizeUsdc, freshPrices.bid, freshPrices.ask, retryCount + 1, effectiveOffsetBps, staleMs, options);
    }

    logger.error(`❌ [${exchange}] Entry bid failed: ${result.errorMessage || 'unknown error'} (${assetQty} ${baseCurrency} @ ${fmtPrice(bidPrice)})`, {
      orderId: result.orderId,
      error: result.errorMessage || 'unknown error',
      assetQty,
      baseCurrency,
      bidPrice,
    });

    return {
      success: false,
      errorMessage: result.errorMessage || 'Order placement failed',
    };
  };

  /**
   * Place or update take-profit sell order (mutex-serialized)
   * @param {number} assetQty - BTC quantity to sell
   * @param {number} tpPrice - Take-profit price
   * @param {Object} [options] - Options
   * @param {boolean} [options.forceUpdate] - Bypass anti-churn (use after buy fills)
   * @returns {Promise<{success: boolean, orderId?: string, updated?: boolean, filledDuringCancel?: boolean, filledOrderId?: string, filledSize?: number, filledValue?: number, averageFilledPrice?: number, totalFees?: number, errorMessage?: string}>}
   */
  const placeTakeProfitOrder = async (assetQty, tpPrice, options = {}) => {
    // Serialize concurrent TP updates to prevent duplicate sells.
    // try/finally guarantees release even if cancelTpOrder() or the
    // non-POST_ONLY_REJ rethrow below throws — otherwise the lock leaks and
    // (until the mutex auto-release) every later TP placement stalls.
    const release = await tpMutex.acquire();
    try {
      // Snapshot the TP id we entered the critical section with. If the mutex's
      // deadlock-guard timer ever fired mid-section and admitted a concurrent
      // placeTakeProfitOrder, that section would mutate activeTpOrderId out from
      // under us; we re-read it before placing (below) and abort rather than
      // create a second live TP sell (issue #209 B).
      const entryTpId = coreTp.activeTpOrderId;

      // Anti-churn: check if price OR size change is significant (skip if forceUpdate)
      if (!options.forceUpdate && entryTpId && coreTp.lastTpPrice > 0 && coreTp.lastTpSize > 0) {
        const priceChange = Math.abs(tpPrice - coreTp.lastTpPrice) / coreTp.lastTpPrice * 100;
        const sizeChange = Math.abs(assetQty - coreTp.lastTpSize) / coreTp.lastTpSize * 100;
        // Update if neither price nor size changed significantly
        if (priceChange < config.tpUpdateThresholdPct && sizeChange < 1) {
          return {
            success: true,
            orderId: entryTpId,
            updated: false, // No update needed
          };
        }
      }

      // Cancel existing TP order if present
      if (entryTpId) {
        const oldTpId = entryTpId;
        const cancelResult = await cancelTpOrder();

        if (cancelResult.filled) {
          // Old TP filled in-flight — abort new TP placement, signal caller.
          // Fill details are already known from the cancel attempt above —
          // pass them through so the caller doesn't need a second,
          // redundant getOrder() call whose own failure would otherwise
          // silently drop this fill (issue #227 follow-up).
          return {
            success: false,
            filledDuringCancel: true,
            filledOrderId: cancelResult.filledOrderId,
            filledSize: cancelResult.filledSize || 0,
            filledValue: cancelResult.filledValue || 0,
            averageFilledPrice: cancelResult.averageFilledPrice || 0,
            totalFees: cancelResult.totalFees || 0,
            errorMessage: `TP ${oldTpId} filled during cancel`,
          };
        }

        if (!cancelResult.cancelled) {
          logger.warn(`⚠️ [${exchange}] Failed to cancel old TP order ${oldTpId}, keeping it tracked to avoid duplicate sells`, { orderId: oldTpId });
          return {
            success: false,
            errorMessage: `Cannot place new TP: failed to cancel existing TP order ${oldTpId}`,
          };
        }
      }

      // Re-read activeTpOrderId under the lock before placing. After our own
      // cancel above nulls it (or it was null on entry), any non-null value
      // that differs from what we entered with means a concurrent section
      // already placed a TP — abort rather than stack a second live sell.
      if (coreTp.activeTpOrderId && coreTp.activeTpOrderId !== entryTpId) {
        logger.warn(`⚠️ [${exchange}] activeTpOrderId changed (${entryTpId || 'none'} → ${coreTp.activeTpOrderId}) during TP placement — aborting to avoid duplicate TP sell`, {
          previousOrderId: entryTpId,
          activeOrderId: coreTp.activeTpOrderId,
        });
        return {
          success: false,
          errorMessage: `Concurrent TP placement detected (activeTpOrderId=${coreTp.activeTpOrderId})`,
        };
      }

      const roundedPrice = roundPrice(tpPrice, priceIncrement);
      const roundedQty = roundAsset(assetQty);

      logger.info(`📝 [${exchange}] Placing TP sell: ${roundedQty} ${baseCurrency} @ ${fmtPrice(roundedPrice)}`, {
        orderType: 'take_profit',
        assetQty: roundedQty,
        baseCurrency,
        price: roundedPrice,
      });

      let result;
      try {
        // Reconcile an ambiguous 'unknown' outcome by client_order_id (issue
        // #226 follow-up) instead of treating a network error as a clean
        // failure — a real TP sell may have reached the exchange despite it.
        const clientOrderId = newClientOrderId();
        result = await placeWithUnknownReconcile(
          adapter,
          productId,
          () => adapter.placeLimitSell(productId, roundedQty, roundedPrice, { clientOrderId }),
          intentFor('take_profit', 'sell', { price: roundedPrice, size: roundedQty, clientOrderId }),
        );
      } catch (err) {
        // POST_ONLY_REJ means TP price is below current bid — price already passed TP level.
        // Retry without POST_ONLY so the order fills immediately as a taker.
        if (isPostOnlyRejection(err)) {
          logger.info(`⚡ [${exchange}] TP price ${fmtPrice(roundedPrice)} below bid — retrying as taker order`, {
            orderType: 'take_profit',
            price: roundedPrice,
            retryMode: 'taker',
          });
          // The post-only order was definitively rejected; this is a new order.
          const takerClientOrderId = newClientOrderId();
          result = await placeWithUnknownReconcile(
            adapter,
            productId,
            () => adapter.placeLimitSell(productId, roundedQty, roundedPrice, { postOnly: false, clientOrderId: takerClientOrderId }),
            intentFor('take_profit_taker', 'sell', { price: roundedPrice, size: roundedQty, clientOrderId: takerClientOrderId }),
          );
        } else {
          throw err;
        }
      }

      if (result.success) {
        logger.info(`✅ [${exchange}] TP sell placed: orderId=${result.orderId} ${roundedQty} ${baseCurrency} @ ${fmtPrice(roundedPrice)}`, {
          orderId: result.orderId,
          orderType: 'take_profit',
          assetQty: roundedQty,
          baseCurrency,
          price: roundedPrice,
        });
        coreTp.activeTpOrderId = result.orderId;
        coreTp.lastTpPrice = roundedPrice;
        coreTp.lastTpSize = roundedQty;

        pendingOrders.set(result.orderId, {
          type: 'take_profit',
          price: roundedPrice,
          size: roundedQty,
          sizeUsdc: roundedQty * roundedPrice,
          placedAt: Date.now(),
        });

        return {
          success: true,
          orderId: result.orderId,
          updated: true,
        };
      }

      return {
        success: false,
        errorMessage: result.errorMessage || 'TP order placement failed',
      };
    } finally {
      release();
    }
  };

  /**
   * Cancel take-profit order using safeCancelOrder to detect in-flight fills
   * @returns {Promise<{cancelled: boolean, filled: boolean, filledSize: number, filledOrderId?: string, filledValue?: number, averageFilledPrice?: number, totalFees?: number}>}
   */
  const cancelTpOrder = async () => {
    if (!coreTp.activeTpOrderId) return { cancelled: true, filled: false, filledSize: 0 };

    const orderToCancel = coreTp.activeTpOrderId;
    const result = await safeCancelOrder(orderToCancel);

    if (result.cancelled) {
      logger.info(`🗑️ [${exchange}] Cancelled TP order: ${orderToCancel}`, {
        orderId: orderToCancel,
        orderType: 'take_profit',
        filledSize: result.filledSize || 0,
      });
      pendingOrders.delete(orderToCancel);
      coreTp.activeTpOrderId = null;
      coreTp.lastTpSize = 0;
      return { cancelled: true, filled: false, filledSize: result.filledSize || 0 };
    }

    if (result.filled) {
      logger.info(`📋 [${exchange}] TP order ${orderToCancel.slice(0, 8)} filled during cancel attempt`, {
        orderId: orderToCancel,
        orderType: 'take_profit',
        filledSize: result.filledSize || 0,
      });
      pendingOrders.delete(orderToCancel);
      markSettled(orderToCancel, 'take_profit');
      coreTp.activeTpOrderId = null;
      coreTp.lastTpSize = 0;
      return {
        cancelled: false,
        filled: true,
        filledSize: result.filledSize || 0,
        filledOrderId: orderToCancel,
        filledValue: result.filledValue || 0,
        averageFilledPrice: result.averageFilledPrice || 0,
        totalFees: result.totalFees || 0,
      };
    }

    logger.warn(`⚠️ [${exchange}] Cancel TP failed for ${orderToCancel}: unknown state`, { orderId: orderToCancel, status: 'unknown' });
    return { cancelled: false, filled: false, filledSize: 0 };
  };

  /**
   * Set stale timeout multiplier (for regime-based adjustment)
   * @param {number} multiplier - Multiplier to apply to orderStaleMs (e.g., 0.7 for faster timeout)
   */
  const setStaleTimeoutMultiplier = (multiplier) => {
    staleTimeoutMultiplier = Math.max(0.3, Math.min(2.0, multiplier)); // Clamp between 0.3x and 2x
  };

  /**
   * Get current effective stale timeout
   * @returns {number} Effective timeout in ms
   */
  const getEffectiveStaleMs = () => {
    return Math.round(config.orderStaleMs * staleTimeoutMultiplier);
  };

  /** Finish tracking before awaiting booking so a concurrent poll cannot claim the same fill. */
  const settleFilledOrder = async (orderId, order, status, context) => {
    pendingOrders.delete(orderId);
    partialFillTracker.delete(orderId);
    markSettled(orderId, order.type);
    try {
      await callbacks.onFillDetected?.(orderId, { ...status, placedAt: order.placedAt });
    } catch (err) {
      logger.error(`❌ [${exchange}] ${context} fill handling failed for ${orderId}: ${err?.message || err}`, {
        orderId, orderType: order.type, context, error: err?.message || String(err),
      });
    }
  };

  /**
   * Settle a cancelled order detected via polling. If it had any partial
   * fills, route them through onFillDetected so the regime engine ingests
   * them before we drop the order from tracking (Gemini has no order-events
   * WS backstop). Uses partialFillTracker's high-water mark when the
   * cancel-status response doesn't carry cumulative filledSize.
   * @param {string} orderId
   * @param {Object} order Pending order entry (provides type, placedAt)
   * @param {Object} status Adapter getOrder result
   * @param {string} context Log prefix label ('Stale check', 'Refresh', 'Fill check')
   */
  const handleCancelledOrder = async (orderId, order, status, context) => {
    const trackedPartial = partialFillTracker.get(orderId) || 0;
    const filledSize = Math.max(Number(status.filledSize) || 0, trackedPartial);
    logger.info(`⏰ [${exchange}] ${context} found cancelled ${order.type} order ${orderId}${filledSize > 0 ? ` (with ${filledSize} partial fill)` : ''}`, {
      orderId,
      orderType: order.type,
      status: status.status || 'CANCELLED',
      reconciliationContext: context,
      filledSize,
    });
    // Drop tracking BEFORE awaiting the fill callback below — not after. A
    // concurrent sweep (another checkPendingOrderFills pass, or a second
    // stale timer) reads `pendingOrders` synchronously; if
    // this order were still in it while we `await` a slow fill/TP-placement
    // callback, that concurrent pass could re-discover the same "cancelled"
    // order and re-run this same booking a second time. Clearing state here
    // matches this function's original (pre-#674) synchronous timing, which
    // never awaited the callback and so always cleared immediately.
    pendingOrders.delete(orderId);
    partialFillTracker.delete(orderId);
    // Pass filledSize along so a consumer (regime-engine.js) can tell a
    // genuinely empty cancel (safe to retire immediately) apart from one that
    // is about to be routed through onFillDetected below — issue #673: the
    // regime engine's own retry for that fill can still fail, and a consumer
    // that purges its saved-order bookkeeping unconditionally here would
    // orphan a real fill before its outcome is even known, with nothing left
    // to rediscover it.
    if (order.type === 'entry' || order.type === 'ladder_entry') callbacks.onEntryCancelled?.(orderId, { filledSize });
    if (filledSize > 0 && callbacks.onFillDetected) {
      markSettled(orderId, order.type);
      // Await the fill callback (async in live mode) before returning. Most
      // callers fire-and-forget this (they have no synchronous continuation
      // that depends on ledger state), but cancelAllLadderOrders is awaited
      // directly by resetCycle/rebuildLadder/cancelLadder, which immediately
      // reset cycle state and call fillLedger.startNewCycle() afterward — if
      // the fill's ledger ingestion (which stamps the CURRENT cycleId at
      // ingest time) hasn't completed yet, it would be silently attributed to
      // the new cycle instead of the one it actually belongs to (issue #674
      // review finding). Making this awaitable, while every existing
      // fire-and-forget caller keeps working unchanged, closes that race.
      await callbacks.onFillDetected(orderId, { ...status, filledSize, placedAt: order.placedAt, isPartialFill: true });
    }
  };

  // Fire-and-forget wrapper for call sites that must not await (inside polling
  // loops / .then chains). handleCancelledOrder is async, so any rejection
  // (throwing callback, null status) would otherwise surface as an unhandled
  // rejection and take down the whole exchange engine.
  const settleCancelled = (orderId, order, status, context) =>
    handleCancelledOrder(orderId, order, status, context).catch(err => {
      logger.error(`❌ [${exchange}] ${context} cancelled-order handling failed for ${orderId}: ${err?.message || err}`, {
        orderId,
        orderType: order?.type,
        context,
        error: err?.message || String(err),
      });
    });

  /**
   * Schedule stale order timeout for entry order
   * Uses the per-order adaptive timeout when provided (already ATR-scaled, so
   * the regime multiplier is deliberately NOT applied on top of it), otherwise
   * orderStaleMs * staleTimeoutMultiplier for regime-aware timeout
   * @param {string} orderId - Order ID to check
   * @param {number} [staleMsOverride] - Per-order adaptive timeout in ms
   */
  const scheduleStaleOrderTimeout = (orderId, staleMsOverride = null) => {
    const staleMs = staleMsOverride ?? getEffectiveStaleMs();
    const timer = setTimeout(() => {
      staleTimers.delete(timer);
      if (staleTimerByOrder.get(orderId) === timer) staleTimerByOrder.delete(orderId);
      // Backup fence (#1959): a timer that fires during a hold waits for the
      // release, then re-checks the order, instead of cancelling while the
      // durability save it triggers is deferred.
      Promise.resolve()
        .then(() => withStaleCheckFence(() => runStaleCheck(orderId, staleMs)))
        .catch(err => logger.error(`❌ [${exchange}] Stale order check failed for ${orderId}: ${err?.message || err}`, { orderId, error: err?.message || String(err) }));
    }, staleMs);
    // Pending stale checks must not keep the process alive on their own
    timer.unref?.();
    staleTimers.add(timer);
    staleTimerByOrder.set(orderId, timer);
  };

  /**
   * The stale-timeout check itself: re-read the order and settle it. Returns
   * once every callback it fires has settled, so a fenced caller counts the
   * whole check (cancel, fill routing, cancel bookkeeping) as one writer.
   * @param {string} orderId
   * @param {number} staleMs
   * @returns {Promise<void>}
   */
  const runStaleCheck = async (orderId, staleMs) => {
    const order = pendingOrders.get(orderId);
    if (!order || order.type !== 'entry') return;

    await adapter.getOrder(orderId)
      .then(status => {
        if (pendingOrders.get(orderId) !== order) return;
        // Normalize status to uppercase for comparison
        const normalizedStatus = (status.status || '').toUpperCase();

        if (isFilledStatus(status)) {
          // Order filled but WebSocket missed it - notify regime engine
          logger.info(`✅ [${exchange}] Stale check detected filled order ${orderId} (WebSocket missed)`, {
            orderId,
            orderType: order.type,
            status: status.status || 'FILLED',
            reconciliationContext: 'Stale check',
          });
          return settleFilledOrder(orderId, order, status, 'Stale check');
        } else if (isCancelledStatus(status)) {
          return settleCancelled(orderId, order, status, 'Stale check');
        } else if (normalizedStatus === 'OPEN' || normalizedStatus === 'PARTIALLY_FILLED') {
          // Still resting past its stale window — cancel, including a bid that
          // has partially filled (Coinbase reports that as OPEN with
          // completionPercentage > 0): the timer is one-shot, so leaving it
          // would keep it resting and block every new reactive entry until
          // price returns. The cancel result routes any filled portion
          // through onFillDetected below. Use safeCancelOrder
          // instead of a raw adapter.cancelOrder: the exchange refuses a cancel
          // when the order already filled, and a fill (full or partial) can also
          // land while the cancel is in flight. Either race must be routed
          // through the fill handlers instead of silently dropping the order
          // from tracking (issue #674, mirrors handleCancelledOrder's other
          // callers). Entry orders are always buy-side.
          logger.info(`⏰ [${exchange}] Stale order timeout, cancelling unfilled order ${orderId}`, {
            orderId,
            orderType: order.type,
            status: normalizedStatus,
            staleMs,
          });
          return safeCancelOrder(orderId).then(result => {
            if (pendingOrders.get(orderId) !== order) return;
            const details = {
              filledSize: result.filledSize || 0,
              filledValue: result.filledValue || 0,
              averageFilledPrice: result.averageFilledPrice || 0,
              totalFees: result.totalFees || 0,
            };
            if (result.filled) {
              logger.info(`📋 [${exchange}] Order ${orderId.slice(0, 8)} filled during stale-timeout cancel`, {
                orderId,
                orderType: order.type,
                filledSize: details.filledSize,
              });
              return settleFilledOrder(orderId, order, { status: 'FILLED', side: 'buy', ...details }, 'Stale check');
            }
            if (result.cancelled) {
              return settleCancelled(orderId, order, { status: 'CANCELLED', side: 'buy', ...details }, 'Stale check');
            }
            // Neither filled nor cancelled (ack'd but never settled, or the
            // cancel call itself errored) — keep it tracked so the polling
            // backstop (checkPendingOrderFills) can still catch it.
            logger.warn(`⚠️ [${exchange}] Stale order cancel for ${orderId} left in unknown state — keeping tracked for polling backstop`, { orderId });
          }).catch(err => logger.error(`❌ [${exchange}] Stale order cancel failed for ${orderId}: ${err.message}`, { orderId, error: err.message }));
        }
      })
      .catch(err => {
        logger.error(`❌ [${exchange}] Stale order check failed for ${orderId}: ${err.message}`, { orderId, error: err.message });
      });
  };

  /**
   * Check all pending orders for fills (backup fill detection)
   * Call this periodically to catch fills that WebSocket missed
   * Checks entries, take_profit, and body_tp orders
   * @returns {Promise<{filled: number, cancelled: number}>}
   */
  const checkPendingOrderFills = async () => {
    let filled = 0;
    let cancelled = 0;
    let polled = 0; // count of order-status round-trips that actually succeeded

    for (const [orderId, order] of [...pendingOrders]) {
      const status = await lookupOrderOrNull(orderId, 'pending-order fill poll');
      if (!status) continue;
      polled++; // a non-null status proves the order-status REST path is alive
      if (pendingOrders.get(orderId) !== order) continue;

      const normalizedStatus = (status.status || '').toUpperCase();

      if (isFilledStatus(status)) {
        logger.info(`✅ [${exchange}] Fill check detected filled ${order.type} order ${orderId}`, {
          orderId,
          orderType: order.type,
          status: status.status || 'FILLED',
          reconciliationContext: 'Fill check',
        });
        await settleFilledOrder(orderId, order, status, 'Fill check');
        filled++;
      } else if (normalizedStatus === 'PARTIALLY_FILLED' && status.filledSize > 0) {
        // Partial fill detected — notify handler with partial flag so body state can be updated
        // Keep order in pendingOrders since it's still open on the exchange
        const lastPartialSize = partialFillTracker.get(orderId) || 0;
        if (status.filledSize > lastPartialSize
          || status.filledSize === lastPartialSize && retryablePartials.has(order)) {
          const placedAt = order.placedAt;
          logger.info(`📦 [${exchange}] Fill check detected partial fill on ${order.type} order ${orderId}: ${status.filledSize} filled (was ${lastPartialSize})`, {
            orderId,
            orderType: order.type,
            status: normalizedStatus,
            filledSize: status.filledSize,
            previousFilledSize: lastPartialSize,
            reconciliationContext: 'Fill check',
          });
          partialFillTracker.set(orderId, status.filledSize);
          retryablePartials.delete(order);
          if (callbacks.onFillDetected) {
            // This watermark means detection, not completed booking. Keep the
            // callback asynchronous (cancel sweeps can run while it books),
            // but own its outcome so a failed/incomplete booking is offered
            // again even if the exchange's cumulative size never advances.
            const retryPartial = (err) => {
              // A slower, older callback must not erase a newer detection.
              if (pendingOrders.get(orderId) === order && partialFillTracker.get(orderId) === status.filledSize) retryablePartials.add(order);
              if (err) logger.error(`❌ [${exchange}] Partial fill processing failed for ${orderId}: ${err.message}`, { orderId, error: err.message });
            };
            try {
              Promise.resolve(callbacks.onFillDetected(orderId, { ...status, placedAt, isPartialFill: true }))
                .then(result => { if (result === false) retryPartial(); }, retryPartial);
            } catch (err) {
              retryPartial(err);
            }
          }
        }
      } else if (isCancelledStatus(status)) {
        // Match isCancelledStatus's full CANCELLED/CANCELED/EXPIRED/FAILED
        // set, not a literal 'CANCELLED' string — Gemini normalizes any
        // off-book, not-explicitly-cancelled order to EXPIRED (see
        // shared-utils.js). A narrower check here left an order the reconcile
        // sweep re-armed via restorePendingOrder() after a failed catch-up
        // (issue #673) permanently unpolled once its status came back
        // EXPIRED/FAILED: tracked (so the sweep no longer saw it as an
        // orphan) but never revisited by this loop either.
        settleCancelled(orderId, order, status, 'Fill check');
        cancelled++;
      }
    }

    return { filled, cancelled, polled };
  };

  /**
   * Cancel all entry orders (for SAFE mode)
   *
   * All three adapters resolve `{success:false}` (they do NOT reject) when the
   * exchange refuses a cancel — the canonical reason being that the order
   * already filled. A refused cancel therefore must NOT be treated as a
   * successful cancel: before dropping tracking we query the order and route
   * any fill through `onFillDetected` (mirroring safeCancelOrder /
   * handleCancelledOrder), otherwise the polling backstop never sees the fill
   * and on Gemini (no order-events WS) the bought asset stays invisible until
   * the next restart's catch-up (issue #209 A).
   *
   * Continues on individual failures so every order is attempted.
   * @returns {Promise<number>} Number of orders actually cancelled
   */
  const cancelAllEntries = async () => {
    let cancelled = 0;
    let filled = 0;
    let failed = 0;

    const entryOrders = Array.from(pendingOrders.entries())
      .filter(([, order]) => order.type === 'entry');

    const results = await Promise.allSettled(
      entryOrders.map(([orderId]) => adapter.cancelOrder(orderId))
    );

    for (let index = 0; index < results.length; index++) {
      const result = results[index];
      const [orderId, order] = entryOrders[index];

      if (result.status === 'rejected') {
        logger.warn(`⚠️ [${exchange}] Cancel threw for entry order ${orderId}: ${result.reason?.message || 'unknown'}`, {
          orderId,
          error: result.reason?.message || 'unknown',
        });
      }

      // Both acknowledged and refused cancels can race a fill. Only a
      // terminal status proves that this order can leave tracking.
      const status = typeof adapter.getOrder === 'function'
        ? await lookupOrderOrNull(orderId, 'SAFE-mode cancel verify')
        : null;
      if (pendingOrders.get(orderId) !== order) continue;

      if (isFilledStatus(status)) {
        logger.info(`📋 [${exchange}] Entry order ${orderId.slice(0, 8)} already filled (discovered during SAFE-mode cancel) — routing fill`, {
          orderId,
          orderType: order.type,
          status: status.status || 'FILLED',
          reconciliationContext: 'SAFE-mode cancel',
        });
        await settleFilledOrder(orderId, order, status, 'SAFE-mode cancel');
        filled++;
        continue;
      }

      const normalizedStatus = (status?.status || '').toUpperCase();
      if (isCancelledStatus(status)) {
        // Cleanly cancelled (possibly with partial fills) — the shared handler
        // routes any partial through onFillDetected before dropping tracking.
        await settleCancelled(orderId, order, status, 'SAFE-mode cancel');
        cancelled++;
        continue;
      }

      // The cancel may still be settling. Keep tracking for the polling backstop.
      failed++;
      logger.warn(`⚠️ [${exchange}] Entry order ${orderId} not cancelled (status=${normalizedStatus || 'unknown'}) — keeping tracked for polling backstop`, {
        orderId,
        status: normalizedStatus || 'unknown',
      });
    }

    logger.info(`🚫 [${exchange}] Cancelled ${cancelled} entry orders${filled > 0 ? ` (${filled} filled during cancel)` : ''}${failed > 0 ? ` (${failed} failed, still tracked)` : ''}`, {
      orderType: 'entry',
      cancelled,
      filled,
      failed,
    });
    return cancelled;
  };

  /**
   * Get all pending orders as array for UI display
   * @returns {Array<{orderId: string, type: string, price: number, size: number, sizeUsdc: number, placedAt: number, status: string}>}
   */
  const getPendingOrdersList = () => {
    return Array.from(pendingOrders.entries()).map(([orderId, order]) => ({
      orderId,
      type: order.type,
      side: (order.type === 'entry' || order.type === 'ladder_entry') ? 'buy' : 'sell',
      price: order.price,
      size: order.size,
      sizeUsdc: order.sizeUsdc,
      placedAt: order.placedAt,
      staleMs: order.staleMs ?? null,
      status: 'open',
      filledSize: partialFillTracker.get(orderId) || 0,
    }));
  };

  /**
   * Restore pending order (for recovery from exchange)
   * @param {string} orderId - Order ID
   * @param {PendingOrder} order - Order details
   */
  const restorePendingOrder = (orderId, order) => {
    pendingOrders.set(orderId, order);

    // A restored resting entry needs its own stale timer — the one placeEntryBid
    // armed died with the previous process. Arm only the REMAINDER of its window
    // (placedAt is the exchange creation time when known), and skip when a timer
    // is already live so repeated re-arms (reconcile sweeps) cannot postpone it.
    if (order.type === 'entry' && !staleTimerByOrder.has(orderId)) {
      const windowMs = order.staleMs ?? getEffectiveStaleMs();
      if (Number.isFinite(windowMs)) {
        const elapsedMs = Math.max(0, Date.now() - (order.placedAt || Date.now()));
        scheduleStaleOrderTimeout(orderId, Math.max(RESTORED_STALE_MIN_MS, windowMs - elapsedMs));
      }
    }

    if (order.type === 'take_profit') {
      coreTp.activeTpOrderId = orderId;
      coreTp.lastTpPrice = order.price;
      coreTp.lastTpSize = order.size;
    }
    // body_tp orders are restored via restoreBodyTpOrder
  };

  // ============================================================================
  // Body TP Functions (celestial hierarchy)
  // ============================================================================

  /**
   * Place a body TP sell order (celestial hierarchy)
   * @param {number} assetQty - BTC quantity to sell
   * @param {number} tpPrice - Take-profit price
   * @param {string} bodyId - Celestial body ID
   * @param {number} [_avgBuyPrice] - Dry-run executor only; positional parity
   * @param {{onAccepted?: ((placement: {orderId: string, clientOrderId?: string|null}) => void|Promise<void>)|null}} [options] - `onAccepted` durably records the body's ownership of the accepted order before its dispatch intent is released
   * @returns {Promise<{success: boolean, orderId?: string, errorMessage?: string}>}
   */
  const placeBodyTpOrder = async (assetQty, tpPrice, bodyId, _avgBuyPrice, { onAccepted = null } = {}) => {
    const release = await acquireBodyTpMutex(bodyId);
    try {
      const roundedPrice = roundPrice(tpPrice, priceIncrement);
      const roundedQty = roundAsset(assetQty);

      logger.info(`📝 [${exchange}] Placing body TP: ${roundedQty} ${baseCurrency} @ ${fmtPrice(roundedPrice)} (body=${bodyId.slice(-8)})`, {
        bodyId,
        orderType: 'body_tp',
        assetQty: roundedQty,
        baseCurrency,
        price: roundedPrice,
      });

      // Body TPs should not use post_only — when market reaches TP price, the order must fill.
      // Reconcile an ambiguous 'unknown' outcome by client_order_id (issue #226
      // follow-up) instead of treating a network error as a clean failure.
      const clientOrderId = newClientOrderId();
      const result = await placeWithUnknownReconcile(
        adapter,
        productId,
        () => adapter.placeLimitSell(productId, roundedQty, roundedPrice, { postOnly: false, clientOrderId }),
        { ...intentFor('body_tp', 'sell', { price: roundedPrice, size: roundedQty, bodyId, clientOrderId }), onAccepted },
      );

      if (result.success) {
        logger.info(`✅ [${exchange}] Body TP placed: orderId=${result.orderId} ${roundedQty} ${baseCurrency} @ ${fmtPrice(roundedPrice)} (body=${bodyId.slice(-8)})`, {
          bodyId,
          orderId: result.orderId,
          orderType: 'body_tp',
          assetQty: roundedQty,
          baseCurrency,
          price: roundedPrice,
        });
        orderState.trackBodyTp(bodyId, {
          tpOrderId: result.orderId,
          assetQty: roundedQty,
          tpPrice: roundedPrice,
        });

        pendingOrders.set(result.orderId, {
          type: 'body_tp',
          price: roundedPrice,
          size: roundedQty,
          sizeUsdc: roundedQty * roundedPrice,
          placedAt: Date.now(),
        });

        return { success: true, orderId: result.orderId };
      }

      return { success: false, errorMessage: result.errorMessage || 'Body TP order failed' };
    } finally {
      release();
    }
  };

  /**
   * Cancel a specific body TP order.
   *
   * `cancelled` confirms cancellation; `filled` denotes the fully-filled outcome,
   * not whether any asset sold. `filledSize` is known cumulative execution,
   * including a prior polling high-water mark when terminal size is omitted.
   * Value, average price, and fees accompany cancelled execution for immediate
   * booking; optional fields remain absent on other outcomes.
   *
   * Body-TP postconditions (not the legacy cancelTpOrder wrapper): cancellation
   * removes pendingOrders, tpOrderToKey, and bodyTpOrders tracking, so callers
   * must handle any executed tranche immediately instead of waiting for polling.
   * A fully-filled outcome removes the body mappings but retains pendingOrders
   * for polling to process the fill. An unresolved outcome retains all tracking.
   * @param {string} bodyId - Celestial body ID
   * @param {string} [fallbackOrderId] - Order ID to cancel if body isn't in executor tracking
   * @returns {Promise<{cancelled: boolean, filled: boolean, filledSize: number, filledValue?: number, averageFilledPrice?: number, totalFees?: number}>}
   */
  const cancelBodyTpOrder = async (bodyId, fallbackOrderId) => {
    const release = await acquireBodyTpMutex(bodyId);
    try {
      const body = bodyTpOrders.get(bodyId);
      const orderToCancel = body?.tpOrderId || fallbackOrderId;

      if (!orderToCancel) {
        // No tracking AND no fallback — nothing to cancel
        return { cancelled: true, filled: false, filledSize: 0 };
      }

      if (!body && fallbackOrderId) {
        logger.warn(`⚠️ [${exchange}] Body ${bodyId.slice(-8)} not in executor tracking, using fallback orderId ${fallbackOrderId.slice(0, 8)} for cancel`, {
          bodyId,
          orderId: fallbackOrderId,
        });
      }

      const result = await safeCancelOrder(orderToCancel);
      if (result.cancelled) {
        pendingOrders.delete(orderToCancel);
        orderState.deleteBodyTp(bodyId, orderToCancel);
        // filledSize > 0 here means the TP partially filled during the cancel —
        // surfaced (issue #227) so the merge path can react to the sold tranche.
        // filledValue/averageFilledPrice/totalFees ride along too (issue #227
        // follow-up) so a caller that needs to book this fill immediately
        // (rather than hoping a future WS/poll event finds it, when tracking
        // for this order has just been fully removed above) has everything
        // needed without a redundant re-fetch.
        return {
          cancelled: true,
          filled: false,
          filledSize: result.filledSize || 0,
          filledValue: result.filledValue || 0,
          averageFilledPrice: result.averageFilledPrice || 0,
          totalFees: result.totalFees || 0,
        };
      }
      if (result.filled) {
        orderState.deleteBodyTp(bodyId, orderToCancel);
        // Leave in pendingOrders for polling to process the fill
        return { cancelled: false, filled: true, filledSize: result.filledSize || 0 };
      }
      return { cancelled: false, filled: false, filledSize: 0 };
    } finally {
      release();
    }
  };

  /**
   * Restore body TP order tracking (for recovery)
   * @param {string} bodyId - Body ID
   * @param {string} tpOrderId - Exchange sell order ID
   * @param {number} assetQty - BTC quantity
   * @param {number} tpPrice - TP price
   * @param {number} [placedAt] - Original placement timestamp (ms), defaults to now
   */
  const restoreBodyTpOrder = (bodyId, tpOrderId, assetQty, tpPrice, placedAt) => {
    orderState.trackBodyTp(bodyId, { tpOrderId, assetQty, tpPrice });

    pendingOrders.set(tpOrderId, {
      type: 'body_tp',
      price: tpPrice,
      size: assetQty,
      sizeUsdc: assetQty * tpPrice,
      placedAt: placedAt || Date.now(),
    });
  };

  /**
   * Map a durable placement intent's action onto the pendingOrders `type` the
   * rest of the executor (fill routing, stale refresh, cancel-all) keys off.
   */
  const INTENT_ORDER_TYPES = Object.freeze({
    entry_bid: 'entry',
    entry_replacement: 'entry',
    ladder_entry: 'ladder_entry',
    take_profit: 'take_profit',
    take_profit_taker: 'take_profit',
    take_profit_replacement: 'take_profit',
    body_tp: 'body_tp',
  });

  const adoptedEntryStaleMs = (intent) => {
    if (Number.isFinite(intent?.staleMs) && intent.staleMs > 0) return intent.staleMs;
    const longest = Math.max(config.orderStaleMs || 0, config.maxIntervalMs || 0);
    return longest > 0 ? longest : undefined;
  };

  /**
   * Adopt an exchange order that an operator matched back to an unresolved
   * placement intent, putting it under normal tracking and fill processing as
   * if the original placement had acknowledged.
   *
   * Adoption is idempotent: an order id already tracked is reported as such and
   * never registered twice (the intent row is what makes it exactly-once, but a
   * duplicate here would double-count a fill, so it is refused outright).
   * @param {{orderId: string, price?: number, size?: number}} order - Order found on the exchange
   * @param {{action?: string, price?: number, size?: number, sizeUsdc?: number, staleMs?: number, bodyId?: string, ladderIndex?: number, createdAt?: number}} intent - The intent it satisfies
   * @returns {{tracked: boolean, message: string}} What was done
   */
  const adoptPlacement = (order, intent) => {
    const orderId = order?.orderId;
    if (!orderId) return { tracked: false, message: 'Exchange order carried no order id — nothing to adopt' };
    if (pendingOrders.has(orderId)) {
      return { tracked: false, message: `Order ${orderId} is already tracked — intent cleared, nothing further to adopt` };
    }

    const type = INTENT_ORDER_TYPES[intent?.action];
    if (!type) {
      return { tracked: false, message: `Intent action '${intent?.action ?? 'unknown'}' has no tracked order type — intent cleared; verify the order on the exchange` };
    }

    const price = intent?.price ?? order?.price ?? 0;
    const size = intent?.size ?? order?.size ?? 0;
    const placedAt = intent?.createdAt ?? Date.now();

    if (type === 'body_tp') {
      if (!intent?.bodyId) {
        return { tracked: false, message: `Body TP intent carried no bodyId — intent cleared; cancel ${orderId} on the exchange if it is a duplicate` };
      }
      restoreBodyTpOrder(intent.bodyId, orderId, size, price, placedAt);
      return { tracked: true, message: `Adopted body TP ${orderId} for body ${intent.bodyId}` };
    }

    // An adopted entry keeps the adaptive stale window it was placed with (carried
    // on the intent); an intent without one falls back to the longest window the
    // adaptive timeout can produce, never the floor, so a deep bid is not
    // cancelled seconds after adoption.
    const staleMs = type === 'entry' ? adoptedEntryStaleMs(intent) : undefined;

    restorePendingOrder(orderId, {
      type,
      price,
      size,
      sizeUsdc: intent?.sizeUsdc ?? size * price,
      placedAt,
      ...(staleMs === undefined ? {} : { staleMs }),
      ...(intent?.ladderIndex === undefined ? {} : { ladderIndex: intent.ladderIndex }),
    });
    return { tracked: true, message: `Adopted ${type} order ${orderId} into tracking` };
  };

  // ============================================================================
  // Ladder Mode Functions
  // ============================================================================

  /**
   * Place multiple ladder entry orders
   * @param {Array<{index: number, price: number, sizeUsdc: number, assetQty: number}>} levels - Ladder levels
   * @param {Object} [options]
   * @param {() => boolean} [options.isAdmitted] - Entry admission (#1009), checked before every rung; once it closes, no further rung is dispatched and rungs already placed stay tracked
   * @returns {Promise<{orders: Array<{orderId: string, index: number, price: number, sizeUsdc: number, assetQty: number}>, failedCount: number, notAdmitted?: boolean}>}
   */
  const placeLadderOrders = async (levels, options = {}) => {
    const results = [];
    let failedCount = 0;

    for (const level of levels) {
      if (options.isAdmitted && !options.isAdmitted()) {
        logger.info(`🚦 [${exchange}] Ladder halted before level ${level.index} — ${ENTRY_NOT_ADMITTED}`, {
          ladderIndex: level.index,
          placed: results.length,
        });
        return { orders: results, failedCount, notAdmitted: true };
      }

      // Reconcile an ambiguous 'unknown' outcome by client_order_id (issue
      // #226 follow-up) instead of treating a network error as a clean
      // failure — a real ladder entry may have reached the exchange despite it.
      const clientOrderId = newClientOrderId();
      const result = await placeWithUnknownReconcile(
        adapter,
        productId,
        () => adapter.placeLimitBuy(productId, level.assetQty, level.price, { postOnly: true, clientOrderId }),
        intentFor('ladder_entry', 'buy', { price: level.price, size: level.assetQty, sizeUsdc: level.sizeUsdc, ladderIndex: level.index, clientOrderId }),
      ).catch(err => {
        // A thrown reconcile is NOT a clean failure — folding it into
        // {success:false} here is what let the next rung (and the next tick)
        // place against an order that may already be live (#472). The durable
        // intent is already on disk; mark the result pending and stop the loop.
        const unresolved = err?.status === 'unknown' || err?.unknownOutcome === true || err?.placementPending === true;
        logger[unresolved ? 'error' : 'warn'](`${unresolved ? '⏸️' : '⚠️'} [${exchange}] ${unresolved ? 'Unresolved' : 'Error'} placing ladder order at $${level.price}: ${err.message}`, {
          price: level.price,
          pending: unresolved,
          error: err.message,
        });
        return { success: false, pending: unresolved, errorMessage: err.message };
      });

      // Stop the ladder immediately on an unresolved placement: every later
      // rung would be refused by order-manager anyway, and continuing would
      // report them as ordinary failures the engine is free to retry.
      if (result.pending) {
        logger.error(`⏸️ [${exchange}] Ladder halted at level ${level.index} — placement unresolved, operator reconcile required: ${result.errorMessage}`, {
          ladderIndex: level.index,
          pending: true,
          placed: results.length,
          error: result.errorMessage,
        });
        return { orders: results, failedCount: levels.length - results.length, pending: true, errorMessage: result.errorMessage };
      }

      if (result.success) {
        // Verify order is actually open (post-only can be immediately cancelled)
        const orderStatus = await lookupOrderOrNull(result.orderId, 'ladder order verify');

        // Only treat as immediately cancelled when we positively know it's cancelled.
        // If we failed to fetch status (null), track the order and let later refresh reconcile.
        if (isEmptyPlacementCancel(result.orderId, orderStatus)) {
          logger.warn(`⚠️ [${exchange}] Ladder order at $${level.price} was immediately cancelled`, { orderId: result.orderId, price: level.price });
          failedCount++;
          continue;
        }

        if (!orderStatus) {
          logger.warn(`⚠️ [${exchange}] Could not verify ladder order at $${level.price}, tracking it for reconciliation`, { orderId: result.orderId, price: level.price });
        }

        pendingOrders.set(result.orderId, {
          type: 'ladder_entry',
          price: level.price,
          size: level.assetQty,
          sizeUsdc: level.sizeUsdc,
          ladderIndex: level.index,
          placedAt: Date.now(),
        });

        results.push({
          orderId: result.orderId,
          ladderIndex: level.index,
          price: level.price,
          sizeUsdc: level.sizeUsdc,
          assetQty: level.assetQty,
        });
      } else {
        logger.warn(`⚠️ [${exchange}] Failed to place ladder order at $${level.price}: ${result.errorMessage}`, { price: level.price, error: result.errorMessage });
        failedCount++;
      }

      // Rate limit between orders
      await sleep(100);
    }

    return { orders: results, failedCount };
  };

  /**
   * Cancel all unfilled ladder orders
   *
   * A cancel that the exchange honors (`result.cancelled`) can still carry a
   * partial fill that landed in the race window before the cancel took
   * (`result.filledSize > 0`) — a bare `pendingOrders.delete` would drop that
   * bought asset with no body and no TP (issue #674). Route it through the
   * same `handleCancelledOrder` path the other cancel call sites use, which
   * books the fill via `onFillDetected` before dropping tracking. Ladder
   * entries are always buy-side.
   *
   * `partialFillOrderIds` / `partialFillsCost` report what those mid-cancel
   * bookings bought (issue #711): the quote spent (filledValue + fees, the
   * same cost the body's costBasis carries) lets rebuildLadder keep its
   * exchange-balance clamp honest without re-fetching, and the order IDs let
   * callers reason about which buys landed inside their own sweep.
   * `unbookedFills` lists the rungs that filled COMPLETELY before their
   * cancel took: those stay tracked for polling to book later, so no body
   * carries their cost yet — the caller must reserve it itself. Each entry
   * carries the cumulative `filledSize` and a per-unit `unitCost` bound, so
   * the caller can reserve exactly what its persisted fill ledger does not
   * hold yet (this executor's tracker is empty after a restart).
   * `partialFillsCost` and each entry's `cost` cover only what was not
   * already recorded in the fill ledger. The polling tracker's high-water
   * mark means only that a callback was started; it must not make an in-flight
   * booking disappear from the caller's budget. `partialFillReservations`
   * carries the partial rungs' cumulative sizes so the caller can re-check the
   * ledger after the sweep and reserve any tranche still waiting to be booked.
   * @returns {Promise<{cancelled: number, remainingTracked: number, partialFills: number, partialFillOrderIds: string[], partialFillsCost: number, partialFillReservations: Array<{orderId: string, filledSize: number, unitCost: number}>, unbookedFills: Array<{orderId: string, filledSize: number, unitCost: number, cost: number}>}>} Cancel results
   */
  const cancelAllLadderOrders = async () => {
    let cancelled = 0;
    let partialFills = 0;
    const partialFillOrderIds = [];
    let partialFillsCost = 0;
    const partialFillReservations = [];
    const unbookedFills = [];

    // The poller's tracker is advanced before its fire-and-forget booking
    // callback resolves. Use persisted fill rows as the booked watermark when
    // the engine provides it; retain the tracker fallback for standalone
    // executor users that do not own a ledger.
    const alreadyRecordedSize = (orderId, filledSize) => {
      let recordedSize = partialFillTracker.get(orderId) || 0;
      if (typeof callbacks.getRecordedSizeForOrder === 'function') {
        try {
          const value = Number(callbacks.getRecordedSizeForOrder(orderId));
          recordedSize = Number.isFinite(value) && value > 0 ? value : 0;
        } catch {
          // An unavailable ledger read must fail closed for budget accounting:
          // treat the fill as unrecorded and reserve it.
          recordedSize = 0;
        }
      }
      return Math.min(Math.max(0, recordedSize), filledSize);
    };

    const fillUnitCost = (order, result) => {
      const filledSize = Number(result.filledSize) || 0;
      const averagePrice = Math.max(
        Number(result.averageFilledPrice) || 0,
        filledSize > 0 ? (Number(result.filledValue) || 0) / filledSize : 0,
        Number(order.price) || 0,
      );
      return averagePrice + (filledSize > 0 ? (Number(result.totalFees) || 0) / filledSize : 0);
    };

    // Quote spent by the part of a cancel-time fill not already booked as a
    // partial. The tracker is only a poll high-water mark, not proof the fill
    // callback completed; use the ledger-backed watermark when available.
    // Prorating the cumulative value by size assumes every tranche filled at
    // the same price; a rung is a buy LIMIT, so no tranche can fill above
    // `order.price` — never report less than the new size at that price.
    const newFillCost = (orderId, order, result) => {
      const filledSize = Number(result.filledSize) || 0;
      const alreadyBooked = alreadyRecordedSize(orderId, filledSize);
      const newSize = filledSize - alreadyBooked;
      const newShare = filledSize > 0 ? newSize / filledSize : 1;
      const fees = (Number(result.totalFees) || 0) * newShare;
      const prorated = (Number(result.filledValue) || 0) * newShare + fees;
      const limitBound = newSize * (Number(order.price) || 0) + fees;
      return Math.max(prorated, limitBound);
    };

    const ladderOrders = Array.from(pendingOrders.entries())
      .filter(([, order]) => order.type === 'ladder_entry');

    for (const [orderId, order] of ladderOrders) {
      const result = await safeCancelOrder(orderId).catch(() => ({ cancelled: false, filled: false }));
      if (result.cancelled) {
        if (result.filledSize > 0) {
          const cost = newFillCost(orderId, order, result);
          const filledSize = Number(result.filledSize) || 0;
          partialFillReservations.push({ orderId, filledSize, unitCost: fillUnitCost(order, result) });
          // Await the booking. resetCycle/rebuildLadder/cancelLadder all
          // await this whole function then immediately reset cycle state and
          // call fillLedger.startNewCycle() — an un-awaited fire-and-forget
          // here could let that cycle turnover race the fill's ledger
          // ingestion (which stamps the CURRENT cycleId), silently
          // attributing this buy to the new cycle instead of the one it
          // actually belongs to (issue #674 review finding).
          // NOTE: this serializes fill-booking (which can place a TP order,
          // with retries) behind each partially-filled rung, one at a time —
          // correctness over speed is the right tradeoff here (a lost fill is
          // much worse than a slower cancel sweep), but multiple partial
          // fills in one sweep will extend however long the caller's own
          // critical section (e.g. resetCycle's fill-gate) stays held.
          await handleCancelledOrder(orderId, order, {
            status: 'CANCELLED',
            side: 'buy',
            filledSize: result.filledSize,
            filledValue: result.filledValue || 0,
            averageFilledPrice: result.averageFilledPrice || 0,
            totalFees: result.totalFees || 0,
          }, 'Ladder cancel');
          partialFills++;
          partialFillOrderIds.push(orderId);
          partialFillsCost += cost;
        } else {
          pendingOrders.delete(orderId);
          partialFillTracker.delete(orderId);
        }
        cancelled++;
      } else if (result.filled) {
        const filledSize = Number(result.filledSize) || 0;
        // Upper-bound quote per unit: a buy limit never fills above
        // order.price, plus the order's average fee per unit.
        const unitCost = fillUnitCost(order, result);
        unbookedFills.push({ orderId, filledSize, unitCost, cost: newFillCost(orderId, order, result) });
        logger.info(`📋 [${exchange}] Ladder order ${orderId.slice(0, 8)} filled during cancel — polling will process`, {
          orderId,
          orderType: 'ladder_entry',
          filledSize: result.filledSize || 0,
        });
      } else {
        logger.warn(`⚠️ [${exchange}] Failed to cancel ladder order ${orderId.slice(0, 8)}`, { orderId });
      }
    }

    const remainingTracked = Array.from(pendingOrders.values())
      .filter(o => o.type === 'ladder_entry').length;

    return { cancelled, remainingTracked, partialFills, partialFillOrderIds, partialFillsCost, partialFillReservations, unbookedFills };
  };

  return {
    capabilities: {
      liveReconciliation: true,
    },
    placeEntryBid,
    placeTakeProfitOrder,
    cancelTpOrder,
    cancelAllEntries,
    // Bounded cancel-and-confirm for an order this executor does not track
    // (startup's orphaned-order rectification).
    safeCancelOrder,
    handleOrderFill,
    handleOrderCancel,
    /** Mark an orderId as intentionally settled so a subsequent
     * `handleOrderFill(orderId)` no-op cleanup doesn't fire the
     * "untracked order — likely orphan" warning. Use from offline-recovery
     * paths in regime-engine.js where pendingOrders never had the order
     * (engine restart cleared it; the saved order filled while offline). */
    markSettled,
    getPendingCounts,
    getPendingEntries,
    getPendingOrdersList,
    isTrackedTpOrder,
    restorePendingOrder,
    checkPendingOrderFills,
    // Fill time tracking
    ...orderLookups,
    // Regime-based stale timeout
    setStaleTimeoutMultiplier,
    getEffectiveStaleMs,
    // Body TP functions (celestial hierarchy)
    placeBodyTpOrder,
    cancelBodyTpOrder,
    isBodyTpOrder,
    restoreBodyTpOrder,
    removeBodyTracking,
    adoptPlacement,
    // Test-only observability (issue #1611): no production caller
    _test: { getActiveTpOrderId, getBodyByTpOrderId },
    // Ladder mode functions
    placeLadderOrders,
    cancelAllLadderOrders,
    getPendingLadderOrders,
    // Timer cleanup
    clearTimers: () => { for (const t of staleTimers) clearTimeout(t); staleTimers.clear(); staleTimerByOrder.clear(); },
    // Price precision
    setPriceIncrement: (inc) => { priceIncrement = inc; },
  };
};

module.exports = {
  createOrderExecutor,
};
