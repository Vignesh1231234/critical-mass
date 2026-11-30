// @ts-check
const path = require('path');
const { getAdapter } = require('./adapters');
const dcaState = require('./dca-state');
const placementIntents = require('./placement-intent-storage');
const orderManager = require('./order-manager');
const logger = require('./logger');
const { createContextLogger } = logger;
const { consolidatePendingOrders } = require('./order-manager');
const { isAdoptableOrder } = require('./placement-reconcile');
const { getFundConfig, getDefaultPair, getBaseCurrency, getQuoteCurrency } = require('./config-utils');
const { formatInterval, shouldRunConsolidation, getConsolidationRunId, getRunIdentifier } = require('./interval-utils');
const { tradeEvents } = require('./trade-events');
const { getFibonacciBuyAmount } = require('./fibonacci-utils');
const { trackPendingWrite } = require('./pending-writes');
const { fundKey } = require('./shared-utils');
const { hasPendingDcaImport } = require('./dca-conversion-transaction');

/**
 * @typedef {import('./types').ExchangeConfig} ExchangeConfig
 * @typedef {import('./types').BotState} BotState
 * @typedef {import('./types').CycleResult} CycleResult
 * @typedef {import('./types').StatusResult} StatusResult
 * @typedef {import('./types').FilledSellOrder} FilledSellOrder
 * @typedef {import('./types').ConsolidationResult} ConsolidationResult
 * @typedef {import('./types').TrackedOrder} TrackedOrder
 * @typedef {import('./types').UnresolvedDcaSell} UnresolvedDcaSell
 */

// Fee constants for dry-run simulation
const FEE_RATE = 0.00125; // ~0.125% taker fee
const REBATE_RATE = 0.00031; // ~0.031% maker rebate

/**
 * Load configuration for one fund (exchange + pair).
 *
 * `pair` is optional everywhere in this module: omitting it keeps the
 * documented default-fund fallback that single-fund installs and the legacy
 * unprefixed routes rely on.
 * @param {string} [exchange] - Exchange name (default: coinbase)
 * @param {string} [pair] - Fund pair (default: the exchange's default fund)
 * @returns {ExchangeConfig} Fund configuration
 */
const loadConfig = (exchange = 'coinbase', pair) => getFundConfig(exchange, pair);

/**
 * Resolve which fund a call targets, once, at the module boundary.
 *
 * Every config read, state read/write and placement-intent lookup below is
 * keyed off the resolved pair, so a caller that names a fund can no longer
 * have its order land on the exchange's default fund. An omitted pair still
 * resolves to the default fund; `undefined` is preserved when an exchange has
 * no configured fund so downstream path resolution behaves as it always did.
 * Deliberately lenient (unlike config-utils `requireFundPair`, which throws):
 * checkStatus and friends are legitimately called for exchanges with no fund.
 * @param {string} exchange - Exchange name
 * @param {string} [pair] - Requested fund pair
 * @returns {string|undefined} Resolved pair
 */
const resolveFundPairOrUndefined = (exchange, pair) => pair ?? getDefaultPair(exchange) ?? undefined;

/**
 * Build a context logger for one DCA cycle operation.
 *
 * The cycle functions are module-level and keyed by exchange, so the stable
 * trading context is derived per call. `pair` is omitted where the call site
 * has no config in scope (JSON.stringify drops undefined keys).
 * @param {string} exchange - Exchange name
 * @param {string} [productId] - Trading pair being operated on
 * @returns {{info: (message: string, data?: Object) => void, warn: (message: string, data?: Object) => void, error: (message: string, data?: Object) => void}} Context logger
 */
const dcaLogger = (exchange, productId) => createContextLogger({
  module: 'dca-engine',
  exchange,
  pair: productId,
});

/**
 * The unknown-outcome identity of a failed sell placement, or null.
 *
 * Only a sell that was actually dispatched under its own durable intent and
 * whose outcome stayed unresolved qualifies. A refusal because ANOTHER intent
 * was blocking the fund carries no intent of its own — nothing was dispatched,
 * so it is a definitive non-placement.
 *
 * A sell the exchange ACCEPTED but whose ownership could not be persisted
 * (handoff failure, issue #1886) also carries the accepted order id, so a later
 * retry can still rule that live order in or out.
 * @param {Error & {placementPending?: boolean, handoffFailed?: boolean, intentId?: string|null, clientOrderId?: string|null, orderId?: string|null}} err - Sell-placement error
 * @returns {{intentId: string, clientOrderId: string|null, orderId?: string}|null} Identity to record on the row
 */
const unresolvedSellPlacement = (err) => (err?.placementPending && err.intentId
  ? {
    intentId: err.intentId,
    clientOrderId: err.clientOrderId ?? null,
    ...(err.handoffFailed && err.orderId ? { orderId: err.orderId } : {}),
  }
  : null);

/**
 * The buyDetails placeSellOrderWithRetry expects, re-derived from a persisted
 * buy row. The sell is sized from the row's own sellQuantity — the holdback
 * booked into reserves when the buy was recorded — never from the current
 * holdbackPercent; the price is re-derived from the buy price + markup.
 * @param {TrackedOrder} order - Persisted buy row
 * @returns {{orderId: string, assetAmount: number, price: number, sellQuantity: number}} Sell placement input
 */
const sellDetailsForRow = (order) => ({
  orderId: order.buyOrderId,
  assetAmount: order.buyQuantity,
  price: order.buyPrice,
  sellQuantity: order.sellQuantity,
});

/**
 * Apply an accepted sell's ownership to state and save it, all or nothing.
 *
 * Runs inside a placement's accepted-sell handoff. If the save fails, every
 * mutation is undone — in place, because callers hold references to the order
 * rows — and the error propagates, so the placement intent stays blocking with
 * the accepted order id.
 * @param {BotState} state - Fund state (mutated in place)
 * @param {string} exchange - Exchange name
 * @param {string|undefined} pair - Fund pair
 * @param {() => void} apply - Mutations of top-level state fields and order rows
 * @returns {void}
 */
const persistOrRollBack = (state, exchange, pair, apply) => {
  const rows = [...state.orders];
  const snapshots = [state, ...rows].map(target => ({ target, before: { ...target } }));
  try {
    apply();
    dcaState.saveState(state, exchange, pair);
  } catch (err) {
    for (const { target, before } of snapshots) {
      for (const key of Object.keys(target)) {
        if (!(key in before)) delete target[key];
      }
      Object.assign(target, before);
    }
    state.orders.splice(0, state.orders.length, ...rows);
    throw err;
  }
};

/**
 * Accepted-sell handoff for one Fibonacci cycle sell (issue #2098): credit the
 * executed portion of the sell it replaced and re-point the cycle in one save.
 * @param {BotState} state - Fund state (mutated in place)
 * @param {string} exchange - Exchange name
 * @param {string|undefined} pair - Fund pair
 * @returns {{onAccepted: import('./types').FibonacciSellHandoff}} placeFibonacciSellOrder options
 */
const fibSellHandoff = (state, exchange, pair) => ({
  onAccepted: ({ sellOrder, sellQuantity, holdbackAsset, prevFill }) => persistOrRollBack(state, exchange, pair, () => {
    if (prevFill) dcaState.creditFibPartialSell(state, prevFill);
    dcaState.updateAfterFibSellOrder(state, sellOrder, sellQuantity, holdbackAsset);
  }),
});

/**
 * Accepted-sell handoff for one fixed-strategy buy row (issue #1886).
 *
 * placeSellOrderWithRetry runs it while the sell's dispatch intent is still on
 * disk: the accepted sell is attached to its awaiting_sell row and state is
 * saved, and only then is the intent released. At every instant the accepted
 * sell therefore has a durable owner: the intent, which blocks the fund, or
 * the row carrying the sell id. Neither restart recovery nor a retry can sell
 * that buy a second time.
 *
 * If the save fails, the in-memory attach is undone so outstanding exposure is
 * not credited for a sell that state.json does not hold. The error then
 * propagates, so the placement funnel keeps the intent blocking with the
 * accepted order id and reports the sell as pending, never as a rejection.
 * @param {BotState} state - Fund state (mutated in place)
 * @param {string} buyOrderId - Buy the sell covers
 * @param {string} exchange - Exchange name
 * @param {string|undefined} pair - Fund pair
 * @returns {{onAccepted: (sellOrder: Object) => void}} placeSellOrderWithRetry options
 */
const sellOwnerHandoff = (state, buyOrderId, exchange, pair) => ({
  onAccepted: (sellOrder) => {
    const row = dcaState.findAwaitingSellOrder(state, buyOrderId);
    if (!row) {
      throw new Error(`no awaiting_sell row for buy ${buyOrderId} to own sell ${sellOrder.orderId}`);
    }
    persistOrRollBack(state, exchange, pair, () => dcaState.attachSellOrder(state, buyOrderId, sellOrder));
  },
});

/** @type {Map<string, Promise<void>>} */
const fundLocks = new Map();

/**
 * Serialize state-writing DCA operations on one fund.
 *
 * Each operation loads state.json, awaits the exchange, then saves; two of
 * them interleaved on one fund lose one side's update, and an operator sell
 * retry interleaved with a cycle could hand the same buy to the cycle's
 * awaiting-sell recovery and place two sells for it (issue #1035). A rejected
 * operation still releases the next one.
 * @template T
 * @param {string} key - Fund key
 * @param {() => Promise<T>} run - Operation
 * @returns {Promise<T>} The operation's own result
 */
const withFundLock = (key, run) => {
  const previous = fundLocks.get(key) ?? Promise.resolve();
  const current = previous.then(run);
  const tail = current.then(() => {}, () => {});
  fundLocks.set(key, tail);
  tail.then(() => {
    if (fundLocks.get(key) === tail) fundLocks.delete(key);
  });
  return current;
};


/**
 * Sync order statuses and update state for sells that left the book.
 *
 * A filled sell is booked in full. A sell that ended cancelled/expired is
 * settled by what it executed: those proceeds are credited once, its resting
 * exposure is removed, and the unsold remainder becomes a retryable failed
 * sell (issue #1887). Every returned entry changed state, so callers persist
 * whenever the list is non-empty.
 * @param {BotState} state - Current state
 * @param {string} [exchange] - Exchange name
 * @param {string} [pair] - Fund pair (default: the exchange's default fund)
 * @returns {Promise<FilledSellOrder[]>} Newly settled sells (`cancelled` marks a terminal one)
 */
const syncOrderStatuses = async (state, exchange = 'coinbase', pair) => {
  const cycleLogger = dcaLogger(exchange, pair);
  const pendingOrders = dcaState.getPendingOrders(state);

  if (pendingOrders.length === 0) {
    return [];
  }

  cycleLogger.info(`ℹ️ [${exchange}] Checking ${pendingOrders.length} pending orders...`);
  tradeEvents.checkingOrders(exchange, pendingOrders.length);

  const adapter = getAdapter(exchange);
  const filledOrders = await orderManager.checkFilledOrders(pendingOrders, adapter);

  for (const filled of filledOrders) {
    if (filled.cancelled) {
      dcaState.settleCancelledSell(state, filled);
      if (filled.filledSize > 0) logger.logSellFilled(filled, state, exchange, pair);
      cycleLogger.warn(`⚠️ [${exchange}] Sell order ${filled.orderId} ended ${filled.status} after executing ${filled.filledSize}: +${(filled.netProceeds || 0).toFixed(2)} credited; any unsold remainder is a failed sell to retry`, {
        orderId: filled.orderId,
        status: filled.status,
        filledSize: filled.filledSize,
        netProceeds: filled.netProceeds,
      });
      continue;
    }
    dcaState.updateAfterSellFill(state, filled);
    logger.logSellFilled(filled, state, exchange, pair);
    cycleLogger.info(`ℹ️ [${exchange}] Sell order filled: +${filled.fillValue.toFixed(2)}`);
    tradeEvents.orderFilled(exchange, filled.orderId, filled.fillValue);
  }

  return filledOrders;
};

/**
 * Reconcile one fund's durable state under its public entry point's write lock.
 * Internal cycle callers keep using syncOrderStatuses on their owned snapshot.
 * @param {string} exchange - Exchange name
 * @param {string|undefined} pair - Resolved fund pair
 * @returns {Promise<{filledOrders: FilledSellOrder[]}>} Reconciled fills
 */
const syncFundOrders = async (exchange, pair) => {
  const config = loadConfig(exchange, pair);
  const state = dcaState.loadState(config, exchange, pair);
  const filledOrders = await syncOrderStatuses(state, exchange, pair);
  if (filledOrders.length > 0) dcaState.saveState(state, exchange, pair);
  return { filledOrders };
};

/**
 * Execute order consolidation for one fund
 * @param {string} [exchange] - Exchange name (default: coinbase)
 * @param {string} [pair] - Fund pair (default: the exchange's default fund)
 * @param {string[]} [orderIds] - Specific order IDs to consolidate (optional, defaults to every pending order of THIS fund)
 * @returns {Promise<ConsolidationResult>} Result of the consolidation
 */
const executeConsolidation = async (exchange = 'coinbase', pair, orderIds = null) => {
  const config = loadConfig(exchange, pair);
  const cycleLogger = dcaLogger(exchange, config.productId);
  const state = dcaState.loadState(config, exchange, pair);
  const adapter = getAdapter(exchange);

  // Get pending orders to consolidate
  let pendingOrders = dcaState.getPendingOrders(state);

  // Filter to specific order IDs if provided
  if (orderIds && orderIds.length > 0) {
    pendingOrders = pendingOrders.filter(o => orderIds.includes(o.orderId));
  }

  if (pendingOrders.length < 2) {
    return {
      success: false,
      error: `Need at least 2 pending orders, found ${pendingOrders.length}`,
    };
  }

  cycleLogger.info(`ℹ️ [${exchange}] Starting consolidation of ${pendingOrders.length} orders`);

  /** Track consolidation run for interval-based scheduling. */
  const stampConsolidationRun = () => {
    if (config.consolidateInterval && config.consolidateInterval !== 'never') {
      state.lastConsolidationId = getConsolidationRunId(config.consolidateInterval);
      state.lastConsolidationTimestamp = Date.now();
    }
  };

  // Each accepted sell is saved before its placement intent is released (#2098).
  const result = await consolidatePendingOrders(config, pendingOrders, adapter, { exchange, pair }, {
    onConsolidatedAccepted: ({ newOrderId, consolidatedPrice, consolidatedAsset, cancelledOrderIds }) =>
      persistOrRollBack(state, exchange, pair, () => {
        // Only the orders actually consolidated (not skipped)
        const consolidatedOrders = pendingOrders.filter(o => cancelledOrderIds.includes(o.orderId));
        dcaState.updateAfterConsolidation(state, consolidatedOrders, newOrderId, consolidatedPrice, consolidatedAsset);
        stampConsolidationRun();
      }),
    onRestoreAccepted: (restored) =>
      persistOrRollBack(state, exchange, pair, () => dcaState.applyConsolidationRecovery(state, [restored])),
  });

  if (result.success && result.newOrderId == null) {
    // Every eligible order filled during its cancel window (issue #150): no
    // consolidated order was placed and no asset is held. Do NOT push a phantom
    // consolidated entry (orderId: null) into state — the filled originals are
    // detected and closed by the engine's normal fill reconciliation on the next
    // sync. Advance the consolidation schedule so we don't immediately retry, then
    // persist. Skip the ordersConsolidated event (nothing was consolidated).
    stampConsolidationRun();
    dcaState.saveState(state, exchange, pair);
    cycleLogger.info(`ℹ️ [${exchange}] Consolidation placed no order — all eligible orders filled during cancel (${result.filledDuringCancelOrderIds?.length || 0} filled)`);
    return result;
  }

  if (result.success) {
    // The accepted-sell handoff already applied and saved the consolidated row.
    // Log the transaction
    logger.logConsolidation(result, state, exchange, pair);

    // Emit event
    tradeEvents.ordersConsolidated(
      exchange,
      result.consolidatedCount,
      result.newOrderId,
      result.consolidatedPrice,
      result.consolidatedAsset
    );

    cycleLogger.info(`ℹ️ [${exchange}] Consolidation complete: ${result.consolidatedCount} orders -> 1 @ $${result.consolidatedPrice.toFixed(2)}`);
  } else {
    // Consolidation cancelled the original sells before its place failed; the
    // recovery path re-placed them under new exchange IDs (issue #149). Re-point
    // tracked state at the new IDs and flag any sell that couldn't be re-placed,
    // then persist so the engine doesn't keep tracking the cancelled orders.
    if (result.restoredOrders?.length || result.failedRestoreOrderIds?.length || result.unresolvedRestoreOrderIds?.length) {
      // Two distinct "not resting" outcomes, reported with different reasons so
      // an operator never mistakes one for the other: a DEFINITIVE failure (the
      // restore was attempted and rejected — safe to manually re-place) versus
      // an UNRESOLVED outcome (never restored, or the restore's own outcome was
      // ambiguous — the order may already be resting live, so a manual
      // re-placement risks a double-sell; #676). Applied
      // as two calls so each set gets its own reason.
      dcaState.applyConsolidationRecovery(state, result.restoredOrders, result.failedRestoreOrderIds);
      if (result.unresolvedRestoreOrderIds?.length) {
        dcaState.applyConsolidationRecovery(
          state, [], result.unresolvedRestoreOrderIds,
          'restore outcome unknown — this order may already be resting live on the exchange; do NOT manually re-place until an operator reconciles the fund\'s placement intent',
          result.unresolvedRestores,
        );
      }
      dcaState.saveState(state, exchange, pair);
      if (result.failedRestoreOrderIds?.length) {
        cycleLogger.error(`❌ [${exchange}] ${result.failedRestoreOrderIds.length} sell(s) left naked after failed consolidation — operator action needed: ${result.failedRestoreOrderIds.join(', ')}`, {
          failedRestoreOrderIds: result.failedRestoreOrderIds,
          nakedOrderCount: result.failedRestoreOrderIds.length,
          operatorActionRequired: true,
        });
      }
      if (result.unresolvedRestoreOrderIds?.length) {
        cycleLogger.error(`❌ [${exchange}] ${result.unresolvedRestoreOrderIds.length} sell(s) left in an UNKNOWN state after consolidation — may already be resting live; operator must reconcile before any manual re-placement: ${result.unresolvedRestoreOrderIds.join(', ')}`, {
          unresolvedRestoreOrderIds: result.unresolvedRestoreOrderIds,
          unresolvedOrderCount: result.unresolvedRestoreOrderIds.length,
          operatorActionRequired: true,
        });
      }
    }
    cycleLogger.error(`❌ [${exchange}] Consolidation failed: ${result.error}`, {
      error: result.error,
      cancelledOrderIds: result.cancelledOrderIds,
      skippedOrderIds: result.skippedOrderIds,
    });
    tradeEvents.error(exchange, `Consolidation failed: ${result.error}`);
  }

  return result;
};

/**
 * Recover durable 'awaiting_sell' rows left by a crash between the buy-save and
 * sell placement (issue #129). recordBuyFill persists the buy as 'awaiting_sell'
 * BEFORE sell placement (issue #106); if the process dies before
 * attachSellOrder/markSellPlacementFailed runs, the row is durable but invisible
 * to getPendingOrders (status filter) and has no recovery path — the filled buy
 * sits with no tracked sell while later intervals keep buying.
 *
 * For each such row, re-derive the buyDetails the sell-placement path expects
 * from the persisted fields (buyOrderId/buyPrice/buyQuantity) and re-attempt the
 * sell via the same orderManager.placeSellOrderWithRetry used post-buy. An
 * accepted sell is attached and saved by its handoff before its placement
 * intent is released (issue #1886); on failure mark sell_failed for operator
 * follow-up. Dry-run rows are never persisted as awaiting_sell, so this only
 * ever sees real orders. A failure is NOT saved here — the caller persists once
 * after reconciliation.
 *
 * @param {BotState} state - Current state (mutated in place)
 * @param {ExchangeConfig} config - Configuration
 * @param {Object} adapter - Exchange adapter
 * @param {string} exchange - Exchange name
 * @param {string} [pair] - Fund pair (default: the exchange's default fund)
 * @returns {Promise<{recovered: number, failed: number}>} Reconciliation outcome
 */
const reconcileAwaitingSells = async (state, config, adapter, exchange, pair) => {
  const cycleLogger = dcaLogger(exchange, config.productId);
  const awaiting = (state.orders || []).filter(o => o.status === 'awaiting_sell');
  if (awaiting.length === 0) {
    return { recovered: 0, failed: 0 };
  }

  cycleLogger.info(`ℹ️ 🔧 [${exchange}] Reconciling ${awaiting.length} orphaned awaiting_sell row(s) before new buy`);

  let recovered = 0;
  let failed = 0;

  for (const order of awaiting) {
    if (order.sellPlacementUnresolved) {
      const refusal = await priorSellRefusal(order.sellPlacementUnresolved, config, adapter, exchange, pair);
      if (refusal) {
        cycleLogger.warn(`Awaiting sell for buy ${order.buyOrderId} held: ${refusal.error}`, { intentId: refusal.intentId });
        continue;
      }
    }
    const buyDetails = sellDetailsForRow(order);

    let sellOrder;
    try {
      sellOrder = await orderManager.placeSellOrderWithRetry(config, buyDetails, adapter, 3, { exchange, pair },
        sellOwnerHandoff(state, order.buyOrderId, exchange, pair));
    } catch (err) {
      dcaState.markSellPlacementFailed(state, order.buyOrderId, err.message, unresolvedSellPlacement(err));
      cycleLogger.error(`❌ 🔧 [${exchange}] Recovery sell failed for buy ${order.buyOrderId} — marked sell_failed: ${err.message}`, {
        orderId: order.buyOrderId,
        buyPrice: order.buyPrice,
        buyQuantity: order.buyQuantity,
        error: err.message,
      });
      tradeEvents.error(exchange, `Recovery sell placement failed: ${err.message}`, { buyOrderId: order.buyOrderId });
      failed += 1;
      continue;
    }

    cycleLogger.info(`ℹ️ 🔧 [${exchange}] Recovery sell placed for buy ${order.buyOrderId}: ${sellOrder.orderId} @ ${sellOrder.limitPrice}`);
    tradeEvents.sellPlaced(exchange, sellOrder.orderId, sellOrder.baseSize, sellOrder.limitPrice);
    recovered += 1;
  }

  return { recovered, failed };
};

/**
 * Operator-facing view of a pending DCA buy.
 * @param {Object} pending - `state.pendingDcaBuy`
 * @returns {Object} Public summary
 */
const describePendingBuy = (pending) => ({
  orderId: pending.orderId,
  clientOrderId: pending.clientOrderId ?? null,
  requestedUsdc: pending.requestedUsdc ?? null,
  runId: pending.runId ?? null,
  acceptedAt: pending.acceptedAt ?? null,
  lastCheckedAt: pending.lastCheckedAt ?? null,
  statusChecks: pending.statusChecks ?? 0,
  lastError: pending.lastError ?? null,
});

/**
 * Cycle result for an accepted buy whose fill is not yet confirmed (issue #963).
 * Distinct from a rejected purchase: the exchange took the order, the fund
 * still owns it, and no second buy is placed until it resolves.
 * @param {Object} pending - `state.pendingDcaBuy`
 * @param {ExchangeConfig} config - Fund configuration
 * @param {string} exchange - Exchange name
 * @param {string} reason - Why the fill could not be confirmed
 * @returns {CycleResult} Pending-recovery result
 */
const pendingBuyResult = (pending, config, exchange, reason) => ({
  status: 'buy_fill_pending',
  exchange,
  intervalType: config.intervalType,
  pendingBuy: describePendingBuy(pending),
  error: reason,
  message: `Buy order ${pending.orderId} (interval ${pending.runId}) was accepted by the exchange, but its fill could not be confirmed yet: ${reason}. `
    + 'It is awaiting fill recovery and a second buy has been withheld. Retrying the trade resumes this same order — it will not place a new buy.',
});

/**
 * Persist state without letting a write failure replace the caller's result.
 * Used only where the on-disk copy already holds everything that matters (a
 * pending record's check counters) and the in-memory update is informational.
 * @param {BotState} state - State to save
 * @param {string} exchange - Exchange name
 * @param {string|undefined} pair - Fund pair
 * @param {{warn: Function}} cycleLogger - Logger
 * @returns {void}
 */
const saveStateBestEffort = (state, exchange, pair, cycleLogger) => {
  try {
    dcaState.saveState(state, exchange, pair);
  } catch (err) {
    cycleLogger.warn(`⚠️ [${exchange}] Could not persist pending-buy check details: ${err.message}`, { error: err.message });
  }
};

/**
 * Gate an explicit recovery-only request (`pendingBuyOrderId` given) before any
 * exchange call. Every rejection leaves the fund untouched and places no buy.
 * @param {BotState} state - Fund state
 * @param {ExchangeConfig} config - Fund configuration
 * @param {string} exchange - Exchange name
 * @param {string|undefined} pendingBuyOrderId - Order the operator asked to recover; undefined for an ordinary cycle
 * @returns {CycleResult|null} Rejection result, or null when the cycle may proceed
 */
const rejectRecoveryRequest = (state, config, exchange, pendingBuyOrderId) => {
  if (pendingBuyOrderId === undefined) return null;
  if (!state.pendingDcaBuy) {
    return { success: true, status: 'no_pending_buy', exchange, message: 'No buy is awaiting recovery. No new buy was placed.' };
  }
  if (state.pendingDcaBuy.orderId !== pendingBuyOrderId) {
    return { success: false, status: 'pending_buy_changed', exchange, pendingBuy: describePendingBuy(state.pendingDcaBuy),
      message: 'The pending buy changed. Refresh status before recovering it.' };
  }
  if (config.dryRun) {
    return { success: false, status: 'recovery_blocked', exchange,
      message: 'Turn off Dry Run to recover this accepted live buy.' };
  }
  return null;
};

/**
 * Final result of an explicit recovery-only run, which never purchases.
 * @param {Object|null} recoveredBuy - The booked recovered buy, if one was booked
 * @param {string} exchange - Exchange name
 * @param {string} orderId - Recovered order id
 * @returns {CycleResult} Recovery outcome
 */
const recoveryOnlyResult = (recoveredBuy, exchange, orderId) => ({
  success: true,
  status: recoveredBuy ? 'buy_recovered' : 'buy_recovery_settled',
  exchange,
  orderId,
  message: recoveredBuy ? 'Buy fill recovered and covering sell recorded. No new buy was placed.'
    : 'Buy recovery settled. No new buy was placed.',
});

/**
 * Resume this fund's accepted-but-unconfirmed buy by order id, BEFORE any new
 * buy is considered (issue #963). It stays pending — across restarts — until
 * the exchange reports a real fill (booked once, under its original interval)
 * or a confirmed zero-fill terminal status (released). Nothing here reads the
 * current interval's price or allocation.
 * @param {{state: BotState, config: ExchangeConfig, adapter: Object, exchange: string, pair: string|undefined, cycleLogger: Object}} ctx - Cycle context
 * @param {Function} bookAndCoverBuy - The cycle's single booking/covering owner
 * @param {string} currentRunId - Interval of this cycle (fallback for a pending record without a runId)
 * @returns {Promise<{terminal: CycleResult} | {recoveredBuy: {buyResult: import('./types').BuyResult, runId: string, sellOrder: Object, holdbackAsset: number}|null}>}
 *   `terminal` is the cycle's final response; otherwise the cycle proceeds, with the recovered buy if one was booked
 */
const resumePendingDcaBuy = async ({ state, config, adapter, exchange, pair, cycleLogger }, bookAndCoverBuy, currentRunId) => {
  const pending = state.pendingDcaBuy;
  if (!pending?.orderId) return { recoveredBuy: null };

  const resumed = await orderManager.awaitBuyOutcome(pending.orderId, adapter, orderManager.PENDING_BUY_RESUME_POLL);

  if (resumed.outcome === 'unresolved') {
    dcaState.notePendingDcaBuyCheck(state, pending.orderId, resumed.reason);
    saveStateBestEffort(state, exchange, pair, cycleLogger);
    cycleLogger.warn(`⏸️ [${exchange}] Buy ${pending.orderId} (interval ${pending.runId}) still awaiting fill recovery: ${resumed.reason} — no new buy placed`, {
      orderId: pending.orderId,
      runId: pending.runId,
      reason: resumed.reason,
    });
    tradeEvents.skipped(exchange, `Buy ${pending.orderId} awaiting fill recovery`);
    return { terminal: pendingBuyResult(pending, config, exchange, resumed.reason) };
  }

  if (resumed.outcome === 'unfilled') {
    // Confirmed by the exchange: terminal, nothing executed, no money moved.
    dcaState.retirePendingDcaBuy(state, pending.orderId);
    dcaState.saveState(state, exchange, pair);
    cycleLogger.warn(`⚠️ [${exchange}] Pending buy ${pending.orderId} ended ${resumed.status} with no fill — released`, {
      orderId: pending.orderId,
      runId: pending.runId,
      status: resumed.status,
    });
    return { recoveredBuy: null };
  }

  const runId = pending.runId ?? currentRunId;
  cycleLogger.info(`ℹ️ 🔧 [${exchange}] Recovered fill for pending buy ${pending.orderId} (interval ${runId}): ${resumed.fill.assetAmount} @ ${resumed.fill.price}`, {
    orderId: pending.orderId,
    runId,
    assetAmount: resumed.fill.assetAmount,
    price: resumed.fill.price,
  });
  tradeEvents.buyFilled(exchange, resumed.fill.assetAmount, resumed.fill.price, resumed.fill.fees || resumed.fill.netFees || 0);
  const covered = await bookAndCoverBuy(resumed.fill, runId);
  if ('failure' in covered) return { terminal: { ...covered.failure, recoveredPendingBuy: true } };
  if ('alreadyBooked' in covered) return { recoveredBuy: null };
  return { recoveredBuy: { buyResult: resumed.fill, runId, sellOrder: covered.sellOrder, holdbackAsset: covered.holdbackAsset } };
};

/**
 * Place one real interval buy and book/cover it. The accepted order is recorded
 * as this fund's pending buy (durably) before its dispatch intent is released
 * and before its fill is polled, so a status outage cannot orphan it (issue #963).
 * @param {{state: BotState, config: ExchangeConfig, adapter: Object, exchange: string, pair: string|undefined, cycleLogger: Object}} ctx - Cycle context
 * @param {Function} bookAndCoverBuy - The cycle's single booking/covering owner
 * @param {{amount: number, runId: string}} buy - Quote amount to spend and the interval it belongs to
 * @returns {Promise<{terminal: CycleResult} | {failure: CycleResult} | {buyResult: import('./types').BuyResult, sellOrder: Object, holdbackAsset: number}>}
 *   `terminal`: no booked purchase (fill pending, or accepted-handoff failed); `failure`: booked but its covering sell failed
 */
const executeRecoverableDcaBuy = async ({ state, config, adapter, exchange, pair, cycleLogger }, bookAndCoverBuy, { amount, runId }) => {
  let buyResult;
  try {
    buyResult = await orderManager.executeDailyBuy(config, amount, adapter, { exchange, pair }, {
      onAccepted: (accepted) => {
        dcaState.recordPendingDcaBuy(state, {
          orderId: accepted.orderId,
          clientOrderId: accepted.clientOrderId ?? null,
          requestedUsdc: amount,
          runId,
          intervalType: config.intervalType,
          strategy: config.dcaStrategy === 'fibonacci' ? 'fibonacci' : 'fixed',
          productId: config.productId,
        });
        try {
          dcaState.saveState(state, exchange, pair);
        } catch (err) {
          dcaState.retirePendingDcaBuy(state, accepted.orderId);
          throw err;
        }
      },
    });
  } catch (err) {
    const pending = state.pendingDcaBuy;
    if (err.buyFillPending && pending && pending.orderId === err.orderId) {
      dcaState.notePendingDcaBuyCheck(state, pending.orderId, err.reason ?? err.message);
      saveStateBestEffort(state, exchange, pair, cycleLogger);
      cycleLogger.error(`⏸️ [${exchange}] Buy ${pending.orderId} accepted but its fill is unconfirmed (${err.reason ?? err.message}) — retained for recovery; no further buy will be placed until it resolves`, {
        orderId: pending.orderId,
        runId: pending.runId,
        reason: err.reason ?? err.message,
      });
      tradeEvents.error(exchange, `Buy ${pending.orderId} awaiting fill recovery`, { buyOrderId: pending.orderId });
      return { terminal: pendingBuyResult(pending, config, exchange, err.reason ?? err.message) };
    }
    if (err.buyUnfilled && pending && pending.orderId === err.orderId) {
      // Confirmed terminal zero fill: a definitive non-purchase. Release it.
      dcaState.retirePendingDcaBuy(state, pending.orderId);
      dcaState.saveState(state, exchange, pair);
    }
    if (err.handoffFailed) {
      tradeEvents.error(exchange, err.message, { buyOrderId: err.orderId ?? null });
      return {
        terminal: {
          status: 'placement_unresolved',
          exchange,
          intentId: err.intentId ?? null,
          orderId: err.orderId ?? null,
          error: err.message,
          message: `Buy order ${err.orderId} was accepted by the exchange, but recording it for fill recovery failed. `
            + 'Its placement intent stays blocking, so no further buy will be placed; reconcile the intent (adopt, then import the fill) once state can be written.',
        },
      };
    }
    throw err;
  }
  tradeEvents.buyFilled(exchange, buyResult.assetAmount, buyResult.price, buyResult.fees || buyResult.netFees || 0);

  const covered = await bookAndCoverBuy(buyResult, runId);
  if ('failure' in covered) return { failure: covered.failure };
  if ('alreadyBooked' in covered) {
    throw new Error(`Buy ${buyResult.orderId} was already booked; refusing to report it as a new purchase`);
  }
  return { buyResult, sellOrder: covered.sellOrder, holdbackAsset: covered.holdbackAsset };
};

/**
 * Run the interval DCA cycle for one fund
 * @param {string} [exchange] - Exchange name (default: coinbase)
 * @param {string} [pair] - Fund pair (default: the exchange's default fund)
 * @param {{pendingBuyOrderId?: string}} [options] - Recover only this accepted buy, without purchasing again
 * @returns {Promise<CycleResult>} Result of the cycle
 */
const runIntervalCycle = async (exchange = 'coinbase', pair, { pendingBuyOrderId } = {}) => {
  const config = loadConfig(exchange, pair);
  const cycleLogger = dcaLogger(exchange, config.productId);
  const state = dcaState.loadState(config, exchange, pair);
  const recoveryOnly = pendingBuyOrderId !== undefined;
  const rejectedRecovery = rejectRecoveryRequest(state, config, exchange, pendingBuyOrderId);
  if (rejectedRecovery) return rejectedRecovery;
  const intervalLabel = formatInterval(config.intervalType);
  const adapter = getAdapter(exchange);
  const isFibonacci = config.dcaStrategy === 'fibonacci';

  // Initialize Fibonacci state if needed
  if (isFibonacci) {
    dcaState.initFibonacciState(state, config);
  }

  // Check if enabled
  if (!config.enabled && !recoveryOnly) {
    cycleLogger.info(`ℹ️ [${exchange}] Critical Mass is disabled in config`);
    tradeEvents.disabled(exchange);
    return { status: 'disabled', exchange };
  }

  // An interrupted DCA-to-Regime import owns this fund's state.json until
  // recovery completes it (issue #860) — never buy on a mixed generation.
  if (hasPendingDcaImport(exchange, pair)) {
    cycleLogger.warn(`⚠️ [${exchange}] DCA import recovery is pending for this fund — skipping cycle`);
    tradeEvents.skipped(exchange, 'DCA import recovery pending');
    return { status: 'import_recovery_pending', exchange };
  }

  // Check if already ran this interval. Log only: every gateway restart
  // re-checks each fund here, and a trade event would reach Telegram each time.
  if (!recoveryOnly && dcaState.checkIfRanThisInterval(state, config.intervalType)) {
    cycleLogger.info(`ℹ️ [${exchange}] Already ran this ${intervalLabel} interval (${state.lastRunId})`);
    return { status: 'already_ran', lastRunId: state.lastRunId, intervalType: config.intervalType, exchange };
  }

  tradeEvents.starting(exchange, intervalLabel);

  // Settle the prior sell before buying more; uncovered buys may keep the position nonzero.
  if (isFibonacci && state.fibActiveSellOrderId) {
    const fibFill = await orderManager.checkFibonacciSellFill(state.fibActiveSellOrderId, adapter);
    if (fibFill?.cancelled) {
      // Off the book without completing: credit what it executed, keep the
      // cycle and its holdback, and let the next consolidated sell re-cover
      // the unsold remainder (issue #1887).
      dcaState.settleFibCancelledSell(state, fibFill);
      dcaState.saveState(state, exchange, pair);
      cycleLogger.warn(`⚠️ [${exchange}] Fibonacci sell ${fibFill.orderId} ended without completing after executing ${fibFill.filledSize} ${getBaseCurrency(config.productId)} → net proceeds $${(fibFill.netProceeds || 0).toFixed(2)}; cycle continues at position ${state.fibPosition || 0}`, {
        orderId: fibFill.orderId,
        filledSize: fibFill.filledSize,
        netProceeds: fibFill.netProceeds,
      });
    } else if (fibFill) {
      const cyclePosition = state.fibPosition || 0;
      dcaState.settleFibSellAndCarryUncoveredBuys(state, fibFill);
      logger.logFibSellFilled(fibFill, state, cyclePosition, exchange, pair);
      dcaState.saveState(state, exchange, pair);
      cycleLogger.info(`ℹ️ [${exchange}] Fibonacci cycle complete - now at position ${state.fibPosition || 0}`);
      tradeEvents.cycleComplete(exchange, 'fib_cycle_complete', { profit: fibFill.netProceeds, buysInCycle: cyclePosition });
    }
  }

  // Sync order statuses (check for filled sells) - for fixed strategy
  let filledOrders = [];
  if (!recoveryOnly && !isFibonacci) {
    filledOrders = await syncOrderStatuses(state, exchange, pair);

    if (filledOrders.length > 0) {
      cycleLogger.info(`ℹ️ [${exchange}] ${filledOrders.length} orders filled since last run`);
      dcaState.saveState(state, exchange, pair);
    }

    // Recover orphaned awaiting_sell rows (crash between buy-save and sell
    // placement) BEFORE evaluating a new buy — otherwise the filled buy sits
    // with no tracked sell while later intervals keep buying (issue #129).
    if (config.dryRun !== true) {
      const recon = await reconcileAwaitingSells(state, config, adapter, exchange, pair);
      if (recon.recovered > 0 || recon.failed > 0) {
        dcaState.saveState(state, exchange, pair);
      }
    }
  }

  // A placement whose outcome we could not establish (ambiguous response we
  // could not reconcile, or a crash inside the dispatch window) leaves a
  // durable intent on disk. An order we cannot see may be resting live against
  // this fund's capital, so no new buy may be submitted until an operator
  // reconciles it — and because the record is on disk, the block survives a
  // restart. Status, fill sync and awaiting-sell recovery above all still run.
  const blockingIntents = placementIntents.getBlockingPlacementIntents(exchange, pair);
  if (blockingIntents.length > 0) {
    const [oldest] = blockingIntents;
    cycleLogger.error(`⏸️ [${exchange}] Interval cycle held — ${blockingIntents.length} unresolved placement intent(s); oldest ${oldest.action ?? 'order'} ${oldest.id} needs operator reconcile`, {
      pendingIntents: blockingIntents.length,
      intentId: oldest.id,
      action: oldest.action ?? null,
      clientOrderId: oldest.clientOrderId ?? null,
    });
    return {
      status: 'placement_unresolved',
      exchange,
      pendingIntents: blockingIntents.length,
      intentId: oldest.id,
      message: `Unresolved placement intent ${oldest.id} — reconcile it before this fund places another order`,
    };
  }

  if (isFibonacci && state.fibSellPlacementUnresolved) {
    const refusal = await priorSellRefusal(state.fibSellPlacementUnresolved, config, adapter, exchange, pair);
    if (refusal) {
      cycleLogger.warn(`Fibonacci cycle held: ${refusal.error}`, { intentId: refusal.intentId });
      return { status: 'placement_unresolved', exchange, ...refusal, message: refusal.error };
    }
    delete state.fibSellPlacementUnresolved;
    dcaState.saveState(state, exchange, pair);
  }

  const currentRunId = getRunIdentifier(config.intervalType);
  const cycleContext = { state, config, adapter, exchange, pair, cycleLogger };

  /**
   * Book a filled real buy (exactly once, retiring its pending record in the
   * same save) and cover it with a sell. The buy is persisted BEFORE sell
   * placement so a sell-placement throw cannot lose it (issue #106).
   * @param {import('./types').BuyResult} buyResult - Confirmed fill
   * @param {string} runId - Interval the buy belongs to
   * @returns {Promise<{alreadyBooked: true} | {failure: CycleResult} | {sellOrder: Object, holdbackAsset: number}>} Outcome
   */
  const bookAndCoverBuy = async (buyResult, runId) => {
    /**
     * Contain a sell-placement failure: the buy is already persisted (with
     * lastRunId set), so the cycle's accounting survives and the next
     * interval cannot double-buy. Fixed strategy marks the order entry
     * 'sell_failed'; the operator finishes it with retryFailedSell (issue
     * #1035). Fibonacci self-heals next cycle via its consolidated sell
     * (which re-covers the full cumulative position).
     * @param {Error} err - The sell-placement error
     * @returns {{failure: CycleResult}} Partial-cycle result
     */
    const sellPlacementFailed = (err) => {
      cycleLogger.error(`❌ [${exchange}] Sell placement failed after buy ${buyResult.orderId} — buy persisted (lastRunId=${state.lastRunId}), sell skipped: ${err.message}`, {
        orderId: buyResult.orderId,
        lastRunId: state.lastRunId,
        error: err.message,
      });
      tradeEvents.error(exchange, `Sell placement failed: ${err.message}`, { buyOrderId: buyResult.orderId });
      return {
        failure: {
          status: 'sell_placement_failed',
          intervalType: config.intervalType,
          buyResult,
          error: err.message,
          exchange,
          state: {
            totalAllocated: state.totalAllocated,
            assetReserves: state.assetReserves,
            outstandingOrdersUSDC: state.outstandingOrdersUSDC,
            intervalsRun: state.totalIntervalsRun,
          },
        },
      };
    };

    const booked = dcaState.bookDcaBuy(state, buyResult, config, { strategy: isFibonacci ? 'fibonacci' : 'fixed', runId });
    // Booking and retiring the pending record land in this one save.
    dcaState.saveState(state, exchange, pair);
    if (!booked) {
      cycleLogger.warn(`⚠️ [${exchange}] Buy ${buyResult.orderId} was already booked — not crediting it again`, { orderId: buyResult.orderId });
      return { alreadyBooked: true };
    }

    let sellOrder;
    let holdbackAsset;

    if (isFibonacci) {
      const cycleInfo = dcaState.getFibonacciCycleInfo(state);
      // The cycle the sell in sellOrder covers: the booked cycle, or the carried cycle after an alreadyFilled settle.
      let sellCycleInfo = cycleInfo;
      logger.logFibBuy(buyResult, state, cycleInfo, exchange, pair);

      try {
        const fibSellResult = await orderManager.placeFibonacciSellOrder(
          config,
          cycleInfo.cumulativeAsset,
          cycleInfo.avgCostBasis,
          state.fibActiveSellOrderId,
          adapter,
          { exchange, pair },
          dcaState.getFibCycleSold(state),
          fibSellHandoff(state, exchange, pair)
        );

        if (fibSellResult.alreadyFilled) {
          // Rare case: previous order filled between check and now
          const fibFill = await orderManager.checkFibonacciSellFill(state.fibActiveSellOrderId, adapter);
          if (!fibFill || fibFill.cancelled) {
            // No complete fill to settle (details unavailable, or the refused
            // cancel was for an order that ended cancelled) — leave
            // fibActiveSellOrderId intact so next cycle's check resolves it
            throw new Error(`fill details unavailable for filled fib sell ${state.fibActiveSellOrderId}`);
          }
          // The sell filled after this interval’s buy was already booked. The
          // covered position is what the filled sell sold; read it before settle resets it.
          const soldCyclePosition = state.fibSellOrderCoveredPosition || 0;
          // Carry every uncovered buy (this interval's plus any whose sell placement failed earlier) forward.
          dcaState.settleFibSellAndCarryUncoveredBuys(state, fibFill);
          dcaState.saveState(state, exchange, pair);
          logger.logFibSellFilled(fibFill, state, soldCyclePosition, exchange, pair);
          // Size the replacement from the carried cycle, not just this buy: the
          // carried cumulative and its average cost basis cover every uncovered buy.
          const carriedCycleInfo = dcaState.getFibonacciCycleInfo(state);
          sellCycleInfo = carriedCycleInfo;
          const newFibSellResult = await orderManager.placeFibonacciSellOrder(
            config,
            carriedCycleInfo.cumulativeAsset,
            carriedCycleInfo.avgCostBasis,
            null,
            adapter,
            { exchange, pair },
            undefined,
            fibSellHandoff(state, exchange, pair)
          );
          sellOrder = newFibSellResult.sellOrder;
          holdbackAsset = newFibSellResult.holdbackAsset;
        } else {
          // A partially-executed previous sell (cancelled here, or already
          // cancelled/expired) was rolled into this consolidated order; the
          // handoff booked the already-executed proceeds with the new sell
          // (issues #200 Bug B, #1887). The cycle is NOT reset; holdback is
          // realized only when the consolidated sell fully fills.
          if (fibSellResult.prevFill) {
            cycleLogger.info(`ℹ️ [${exchange}] Credited partially-filled prev fib sell ${fibSellResult.prevFill.orderId}: ${fibSellResult.prevFill.filledSize.toFixed(8)} ${getBaseCurrency(config.productId)} → net proceeds $${(fibSellResult.prevFill.netProceeds || 0).toFixed(2)}`);
          }
          sellOrder = fibSellResult.sellOrder;
          holdbackAsset = fibSellResult.holdbackAsset;
        }
      } catch (err) {
        return sellPlacementFailed(err);
      }

      logger.logFibSellOrder(sellOrder, state, sellCycleInfo, exchange, pair);
      tradeEvents.sellPlaced(exchange, sellOrder.orderId, sellOrder.baseSize, sellOrder.limitPrice);
    } else {
      holdbackAsset = buyResult.assetAmount * (config.holdbackPercent / 100);
      logger.logBuy(buyResult, state, exchange, pair);

      try {
        sellOrder = await orderManager.placeSellOrderWithRetry(config, buyResult, adapter, 3, { exchange, pair },
          sellOwnerHandoff(state, buyResult.orderId, exchange, pair));
      } catch (err) {
        dcaState.markSellPlacementFailed(state, buyResult.orderId, err.message, unresolvedSellPlacement(err));
        dcaState.saveState(state, exchange, pair);
        return sellPlacementFailed(err);
      }

      logger.logSellOrder(sellOrder, state, exchange, pair);
      tradeEvents.sellPlaced(exchange, sellOrder.orderId, sellOrder.baseSize, sellOrder.limitPrice);
    }

    // Persist the live sell now: a recovered earlier-interval buy is followed
    // by this interval's own checks, which may return before the cycle's
    // final save, and a placed sell must never be left tracked only in memory.
    dcaState.saveState(state, exchange, pair);
    return { sellOrder, holdbackAsset };
  };

  // An accepted buy whose fill was never confirmed is resumed before any new
  // buy is considered; it either ends the cycle (still unresolved, or its
  // covering sell failed) or lets this interval proceed (issue #963).
  const resumedPending = await resumePendingDcaBuy(cycleContext, bookAndCoverBuy, currentRunId);
  if (resumedPending.terminal) return resumedPending.terminal;
  const { recoveredBuy } = resumedPending;

  // This explicit recovery action must never fall through into the current
  // interval's purchase, even for an old buy or a terminal zero-fill order.
  // Booking/covering above already persisted the original order's outcome.
  if (recoveryOnly) {
    return recoveryOnlyResult(recoveredBuy, exchange, pendingBuyOrderId);
  }

  /**
   * Finish a cycle whose buy is booked and covered: persist, log, emit, run
   * auto-consolidation and build the success result.
   * @param {{buyResult: Object, sellOrder: Object, holdbackAsset: number, isDryRun: boolean, extra?: Object}} done - Completed buy
   * @returns {Promise<CycleResult>} Cycle result
   */
  const completeCycle = async ({ buyResult, sellOrder, holdbackAsset, isDryRun, extra = {} }) => {
    const modeLabel = isDryRun ? '[DRY-RUN] ' : '';

    // Save state
    dcaState.saveState(state, exchange, pair);

    const baseCurrency = getBaseCurrency(config.productId);

    cycleLogger.info(`ℹ️ [${exchange}] ${modeLabel}=== ${intervalLabel} Cycle Complete ===`);
    cycleLogger.info(`ℹ️ [${exchange}] ${modeLabel}Bought: ${buyResult.assetAmount.toFixed(8)} ${baseCurrency} at ${buyResult.price.toFixed(2)}`);
    cycleLogger.info(`ℹ️ [${exchange}] ${modeLabel}Sell order: ${sellOrder.baseSize.toFixed(8)} ${baseCurrency} at ${sellOrder.limitPrice.toFixed(2)}`);
    cycleLogger.info(`ℹ️ [${exchange}] ${modeLabel}Holdback (reserves): ${holdbackAsset.toFixed(8)} ${baseCurrency}`);
    cycleLogger.info(`ℹ️ [${exchange}] ${modeLabel}Total ${baseCurrency} reserves: ${state.assetReserves.toFixed(8)} ${baseCurrency}`);
    cycleLogger.info(`ℹ️ [${exchange}] ${modeLabel}Outstanding sell orders: ${state.outstandingOrdersUSDC.toFixed(2)}`);

    // Emit cycle complete event
    tradeEvents.cycleComplete(exchange, isDryRun ? 'dry_run_success' : 'success', {
      assetAmount: buyResult.assetAmount,
      buyPrice: buyResult.price,
      sellPrice: sellOrder.limitPrice,
      holdbackAsset,
      assetReserves: state.assetReserves,
      outstandingOrdersUSDC: state.outstandingOrdersUSDC,
    });

    // Check if auto-consolidation is needed (only for non-dry-run, fixed strategy only)
    // Fibonacci strategy handles its own consolidated sell orders
    if (!isDryRun && !isFibonacci) {
      const pendingCount = dcaState.getPendingOrders(state).length;

      // Threshold-based consolidation
      if (config.consolidateAfterOrders > 0 && pendingCount > config.consolidateAfterOrders) {
        cycleLogger.info(`ℹ️ [${exchange}] Auto-consolidation triggered: ${pendingCount} orders > ${config.consolidateAfterOrders} threshold`);
        const consolResult = await executeConsolidation(exchange, pair).catch(err => {
          cycleLogger.error(`❌ [${exchange}] Auto-consolidation failed: ${err.message}`, {
            trigger: 'auto',
            pendingCount,
            threshold: config.consolidateAfterOrders,
            error: err.message,
          });
          tradeEvents.error(exchange, `Auto-consolidation failed: ${err.message}`);
          return { success: false, error: err.message };
        });
        if (!consolResult?.success) {
          cycleLogger.warn(`⚠️ [${exchange}] Auto-consolidation unsuccessful, will retry next cycle`, {
            trigger: 'auto',
            pendingCount,
            threshold: config.consolidateAfterOrders,
          });
        }
      }
      // Interval-based consolidation (only if threshold didn't trigger and we have 2+ orders)
      else if (pendingCount >= 2 && shouldRunConsolidation(state.lastConsolidationId, config.consolidateInterval)) {
        cycleLogger.info(`ℹ️ [${exchange}] Scheduled consolidation triggered: ${config.consolidateInterval} interval`);
        await executeConsolidation(exchange, pair).catch(err => {
          cycleLogger.error(`❌ [${exchange}] Scheduled consolidation failed: ${err.message}`, {
            trigger: 'scheduled',
            consolidateInterval: config.consolidateInterval,
            error: err.message,
          });
          tradeEvents.error(exchange, `Scheduled consolidation failed: ${err.message}`);
        });
      }
    }

    const result = {
      status: isDryRun ? 'dry_run_success' : 'success',
      dryRun: isDryRun,
      intervalType: config.intervalType,
      buyResult,
      sellOrder,
      holdbackAsset,
      exchange,
      ...extra,
      state: {
        totalAllocated: state.totalAllocated,
        assetReserves: state.assetReserves,
        outstandingOrdersUSDC: state.outstandingOrdersUSDC,
        intervalsRun: state.totalIntervalsRun,
      },
    };

    // Add Fibonacci-specific info if using that strategy
    if (isFibonacci) {
      const cycleInfo = dcaState.getFibonacciCycleInfo(state);
      result.fibonacci = {
        position: cycleInfo.position,
        cumulativeCost: cycleInfo.cumulativeCost,
        cumulativeAsset: cycleInfo.cumulativeAsset,
        avgCostBasis: cycleInfo.avgCostBasis,
        activeSellOrderId: cycleInfo.activeSellOrderId,
      };
    }

    return result;
  };

  /** Summary of a recovered buy, attached to this cycle's result. */
  const recoveredSummary = recoveredBuy
    ? { recoveredPendingBuy: { orderId: recoveredBuy.buyResult.orderId, runId: recoveredBuy.runId, assetAmount: recoveredBuy.buyResult.assetAmount, price: recoveredBuy.buyResult.price } }
    : {};

  // The recovered buy WAS this interval's buy: the interval is satisfied, so
  // report it and place nothing more. A buy recovered from an earlier interval
  // is booked under that interval, and this interval proceeds normally.
  if (recoveredBuy && recoveredBuy.runId === currentRunId) {
    return completeCycle({
      buyResult: recoveredBuy.buyResult,
      sellOrder: recoveredBuy.sellOrder,
      holdbackAsset: recoveredBuy.holdbackAsset,
      isDryRun: false,
      extra: recoveredSummary,
    });
  }

  // Check current price against max threshold
  const currentPrice = await adapter.getCurrentPrice(config.productId);
  // Fail closed: NaN/0/negative compare false against maxBuyPrice and would
  // silently bypass the operator's risk cap on a market-buy path.
  if (!Number.isFinite(currentPrice) || !(currentPrice > 0)) {
    cycleLogger.error(`❌ [${exchange}] Invalid ${config.productId} price from adapter: ${currentPrice} — refusing to trade`, {
      exchange,
      productId: config.productId,
      currentPrice: String(currentPrice),
    });
    // Throw rather than return: the scheduler only re-runs a cycle from its
    // rejection path (planScheduledRetry), and an unusable ticker is a
    // transient data error, not a deliberate skip like price_too_high.
    throw Object.assign(new Error(`Unusable ${config.productId} price from ${exchange} adapter: ${currentPrice}`), {
      code: 'PRICE_UNAVAILABLE',
      exchange,
      productId: config.productId,
    });
  }
  cycleLogger.info(`ℹ️ [${exchange}] Current ${config.productId} price: ${currentPrice.toFixed(2)}`);
  tradeEvents.priceCheck(exchange, config.productId, currentPrice);

  if (currentPrice > config.maxBuyPrice) {
    cycleLogger.warn(`⚠️ [${exchange}] Price ${currentPrice} exceeds max buy price ${config.maxBuyPrice}`, {
      currentPrice,
      maxBuyPrice: config.maxBuyPrice,
    });
    tradeEvents.skipped(exchange, `Price $${currentPrice.toFixed(2)} exceeds max $${config.maxBuyPrice}`);
    return {
      status: 'price_too_high',
      currentPrice,
      maxBuyPrice: config.maxBuyPrice,
      exchange,
    };
  }

  // Check balance first
  const quoteCurrency = getQuoteCurrency(config.productId);
  const balance = await adapter.getAccountBalance(quoteCurrency);
  cycleLogger.info(`ℹ️ [${exchange}] ${quoteCurrency} balance: ${balance.available.toFixed(2)} available, ${balance.hold.toFixed(2)} on hold`);
  tradeEvents.balanceCheck(exchange, quoteCurrency, balance.available);

  // Calculate buy amount based on strategy
  let actualBuyAmount;

  if (isFibonacci) {
    // Fibonacci strategy: use Fibonacci sequence for buy amounts
    const fibPosition = state.fibPosition || 0;
    const fibAmount = getFibonacciBuyAmount(fibPosition, config.fibBaseAmount);

    cycleLogger.info(`ℹ️ [${exchange}] Fibonacci position ${fibPosition}: target buy amount $${fibAmount.toFixed(2)}`);

    // Check allocation cap (same as fixed strategy)
    const { remaining } = dcaState.checkAllocationRemaining(state, config);
    if (remaining <= 0) {
      cycleLogger.info(`ℹ️ [${exchange}] Full allocation has been used`);
      return { status: 'fully_allocated', totalAllocated: state.totalAllocated, exchange };
    }

    // Cap Fibonacci amount to remaining allocation
    const cappedFibAmount = Math.min(fibAmount, remaining);
    if (cappedFibAmount < fibAmount) {
      cycleLogger.info(`ℹ️ [${exchange}] Fibonacci amount capped to remaining allocation: $${cappedFibAmount.toFixed(2)} (was $${fibAmount.toFixed(2)})`);
    }

    // Wait if insufficient funds for (capped) Fibonacci amount
    if (balance.available < cappedFibAmount) {
      cycleLogger.info(`ℹ️ [${exchange}] Waiting for funds: need $${cappedFibAmount.toFixed(2)}, have $${balance.available.toFixed(2)}`);
      tradeEvents.skipped(exchange, `Waiting for funds: need $${cappedFibAmount.toFixed(2)}`);
      return {
        status: 'waiting_funds',
        required: cappedFibAmount,
        available: balance.available,
        fibPosition,
        exchange,
      };
    }

    actualBuyAmount = cappedFibAmount;
  } else {
    // Fixed strategy: use allocation-based amounts
    const { remaining, intervalAmount } = dcaState.checkAllocationRemaining(state, config);

    if (remaining <= 0) {
      cycleLogger.info(`ℹ️ [${exchange}] Full allocation has been used`);
      return { status: 'fully_allocated', totalAllocated: state.totalAllocated, exchange };
    }

    if (intervalAmount < config.minOrderSize) {
      cycleLogger.info(`ℹ️ [${exchange}] Interval amount ${intervalAmount} below minimum ${config.minOrderSize}`);
      return { status: 'below_minimum', intervalAmount, minOrderSize: config.minOrderSize, exchange };
    }

    // Use the minimum of: interval amount, remaining allocation, or available balance
    actualBuyAmount = Math.min(intervalAmount, remaining, balance.available);

    // If balance is below interval amount, use what's available
    if (balance.available < intervalAmount) {
      cycleLogger.warn(`⚠️ [${exchange}] Balance ${balance.available.toFixed(2)} below interval amount ${intervalAmount.toFixed(2)}, using what's available`, {
        available: balance.available,
        intervalAmount,
      });
    }
  }

  // Check if we have enough to meet minimum order size
  if (actualBuyAmount < config.minOrderSize) {
    cycleLogger.error(`❌ [${exchange}] Available amount ${actualBuyAmount.toFixed(2)} below minimum ${config.minOrderSize}`, {
      actualBuyAmount,
      minOrderSize: config.minOrderSize,
    });
    tradeEvents.error(exchange, `Insufficient balance: $${actualBuyAmount.toFixed(2)} below minimum $${config.minOrderSize}`, { available: balance.available, required: config.minOrderSize });
    return {
      status: 'insufficient_balance',
      available: balance.available,
      required: config.minOrderSize,
      exchange,
    };
  }

  const isDryRun = config.dryRun === true;
  const modeLabel = isDryRun ? '[DRY-RUN] ' : '';

  cycleLogger.info(`ℹ️ [${exchange}] ${modeLabel}Allocation: ${state.totalAllocated}/${config.totalAllocation} used, buying ${actualBuyAmount.toFixed(2)}`);

  let buyResult, sellOrder;

  // Emit buy placing event
  tradeEvents.buyPlacing(exchange, actualBuyAmount, config.productId);

  let holdbackAsset;

  if (isDryRun) {
    // Simulate the trade without executing
    const simulatedBtcAmount = actualBuyAmount / currentPrice;
    const simulatedFees = actualBuyAmount * FEE_RATE;
    const simulatedRebates = actualBuyAmount * REBATE_RATE;

    buyResult = {
      orderId: `dry-run-buy-${Date.now()}`,
      price: currentPrice,
      assetAmount: simulatedBtcAmount,
      usdcAmount: actualBuyAmount,
      fees: simulatedFees,
      rebates: simulatedRebates,
      netFees: simulatedFees - simulatedRebates,
      actualCost: actualBuyAmount + (simulatedFees - simulatedRebates),
      status: 'SIMULATED',
    };

    const assetCcy = getBaseCurrency(config.productId);
    cycleLogger.info(`ℹ️ [${exchange}] ${modeLabel}Simulated buy: ${buyResult.assetAmount.toFixed(8)} ${assetCcy} at ${buyResult.price.toFixed(2)}`);
    tradeEvents.buyFilled(exchange, buyResult.assetAmount, buyResult.price, buyResult.fees);

    if (isFibonacci) {
      // Fibonacci dry run: update state first to get cumulative values
      dcaState.updateAfterFibBuy(state, buyResult, config);
      const cycleInfo = dcaState.getFibonacciCycleInfo(state);

      const sellQuantity = cycleInfo.cumulativeAsset * (1 - config.holdbackPercent / 100);
      const sellPrice = cycleInfo.avgCostBasis * (1 + config.sellMarkupPercent / 100);
      holdbackAsset = cycleInfo.cumulativeAsset * (config.holdbackPercent / 100);

      sellOrder = {
        orderId: `dry-run-fib-sell-${Date.now()}`,
        success: true,
        baseSize: sellQuantity,
        limitPrice: sellPrice,
        status: 'SIMULATED',
      };

      dcaState.updateAfterFibSellOrder(state, sellOrder, sellQuantity, holdbackAsset);
      logger.logFibBuy(buyResult, state, cycleInfo, exchange, pair);
      logger.logFibSellOrder(sellOrder, state, cycleInfo, exchange, pair);
    } else {
      // Fixed dry run
      const sellQuantity = simulatedBtcAmount * (1 - config.holdbackPercent / 100);
      const sellPrice = currentPrice * (1 + config.sellMarkupPercent / 100);
      holdbackAsset = simulatedBtcAmount * (config.holdbackPercent / 100);

      sellOrder = {
        orderId: `dry-run-sell-${Date.now()}`,
        success: true,
        baseSize: sellQuantity,
        limitPrice: sellPrice,
        status: 'SIMULATED',
      };

      dcaState.updateAfterBuy(state, buyResult, sellOrder, config);
      logger.logBuy(buyResult, state, exchange, pair);
      logger.logSellOrder(sellOrder, state, exchange, pair);
    }

    cycleLogger.info(`ℹ️ [${exchange}] ${modeLabel}Simulated sell order: ${sellOrder.baseSize.toFixed(8)} ${assetCcy} at ${sellOrder.limitPrice.toFixed(2)}`);
    tradeEvents.sellPlaced(exchange, sellOrder.orderId, sellOrder.baseSize, sellOrder.limitPrice);
  } else {
    // Execute real trades.
    const live = await executeRecoverableDcaBuy(cycleContext, bookAndCoverBuy, { amount: actualBuyAmount, runId: currentRunId });
    if (live.terminal) return live.terminal;
    if (live.failure) return { ...live.failure, ...recoveredSummary };
    ({ buyResult, sellOrder, holdbackAsset } = live);
  }

  return completeCycle({ buyResult, sellOrder, holdbackAsset, isDryRun, extra: recoveredSummary });
};

/**
 * Check status only (no trading) for one fund
 * @param {string} [exchange] - Exchange name (default: coinbase)
 * @param {string} [pair] - Fund pair (default: the exchange's default fund)
 * @returns {Promise<StatusResult>} Current status
 */
const checkStatus = async (exchange = 'coinbase', pair) => {
  // Reconciliation writes fills, so the public entry point holds the fund lock
  // across this load/await/save and registers it with the maintenance drain.
  const fund = resolveFundPairOrUndefined(exchange, pair);
  const config = loadConfig(exchange, fund);
  const state = dcaState.loadState(config, exchange, fund);
  const adapter = getAdapter(exchange);

  // Sync order statuses
  const filledOrders = await syncOrderStatuses(state, exchange, fund);

  if (filledOrders.length > 0) {
    dcaState.saveState(state, exchange, fund);
  }

  const currentPrice = await adapter.getCurrentPrice(config.productId);
  const { remaining, intervalAmount } = dcaState.checkAllocationRemaining(state, config);

  return {
    exchange,
    pair: fund ?? null,
    currentPrice,
    placementIntents: placementIntents.describePlacementIntents(exchange, fund),
    config: {
      productId: config.productId,
      totalAllocation: config.totalAllocation,
      intervalsToSpread: config.intervalsToSpread,
      intervalType: config.intervalType,
      sellMarkupPercent: config.sellMarkupPercent,
      holdbackPercent: config.holdbackPercent,
      maxBuyPrice: config.maxBuyPrice,
      enabled: config.enabled,
      dryRun: config.dryRun,
    },
    state: {
      totalAllocated: state.totalAllocated,
      remaining,
      intervalAmount,
      totalIntervalsRun: state.totalIntervalsRun,
      usdcFundSize: state.usdcFundSize,
      assetReserves: state.assetReserves,
      outstandingOrdersUSDC: state.outstandingOrdersUSDC,
      outstandingOrdersAsset: state.outstandingOrdersAsset,
      pendingOrders: dcaState.getPendingOrders(state).length,
      lastRunId: state.lastRunId,
      lastRunTimestamp: state.lastRunTimestamp,
      pendingBuy: state.pendingDcaBuy ? describePendingBuy(state.pendingDcaBuy) : null,
      failedSells: dcaState.getFailedSellOrders(state),
    },
    recentFills: filledOrders.length,
  };
};

/**
 * Find a prior placement by its exchange order id when available, or by the
 * client order id sent at dispatch. Only a positive not-found may return null.
 * @param {Object} identity
 * @param {ExchangeConfig} config
 * @param {Object} adapter
 */
const lookupDcaPlacement = async ({ orderId, clientOrderId, placedAt }, config, adapter) => {
  if (orderId) return adapter.getOrder(orderId);
  if (typeof adapter.findOrderByClientOrderId !== 'function') {
    throw new Error(`This exchange cannot look up client order id ${clientOrderId}`);
  }
  return adapter.findOrderByClientOrderId(clientOrderId, config.productId, { placedAt });
};

/**
 * Persist the guard before releasing the intent, even when the operator
 * discards it. Until then the fund is blocked; afterward only the covered
 * buys (or the active Fibonacci cycle) remain guarded. Older intents can
 * refresh existing row markers but lack the coverage needed to infer new ones.
 * @param {Object} intent
 * @param {string|undefined} orderId
 * @param {ExchangeConfig} config
 * @param {string} exchange
 * @param {string|undefined} pair
 * @returns {boolean} Whether the sell's coverage is accounted for in state
 */
const persistSellPlacementGuard = (intent, orderId, config, exchange, pair) => {
  const state = dcaState.loadState(config, exchange, pair);
  if (orderId && (state.fibActiveSellOrderId === orderId || state.orders.some(row => row.orderId === orderId))) {
    // A crash after the handoff save can leave the intent file behind.
    return true;
  }

  const identity = {
    intentId: intent.id,
    clientOrderId: intent.clientOrderId ?? null,
    ...(orderId ? { orderId } : {}),
    ...(intent.createdAt ? { placedAt: intent.createdAt } : {}),
  };
  if (intent.dcaSellCoverage?.fibonacciCycle || intent.action === 'fibonacci_sell') {
    state.fibSellPlacementUnresolved = identity;
  } else {
    const covered = new Set(intent.dcaSellCoverage?.buyOrderIds ?? []);
    const rows = state.orders.filter(row =>
      ['awaiting_sell', 'sell_failed', 'pending'].includes(row.status) &&
      (covered.has(row.buyOrderId) || row.sellPlacementUnresolved?.intentId === intent.id));
    if (rows.length === 0) return false;
    for (const row of rows) row.sellPlacementUnresolved = { ...row.sellPlacementUnresolved, ...identity };
  }
  dcaState.saveState(state, exchange, pair);
  return true;
};

/**
 * Operator reconcile of one unresolved DCA placement intent under the fund lock.
 * Adoption requires a positive exchange match. Discard is the operator's
 * confirmation that the placement is safe to release; if it has a lookup
 * identity, any future sell covering the same assets still checks it first.
 * @param {string} exchange
 * @param {string|undefined} pair
 * @param {string} intentId
 * @param {'adopt'|'discard'} action
 * @returns {Promise<{success: boolean, message?: string, error?: string, orderId?: string}>}
 */
const reconcilePlacementIntent = async (exchange, pair, intentId, action) => {
  if (action !== 'adopt' && action !== 'discard') {
    return { success: false, error: `Unknown reconcile action '${action}' (expected 'adopt' or 'discard')` };
  }
  const intent = placementIntents.describePlacementIntents(exchange, pair).find(i => i.id === intentId && placementIntents.isBlockingPlacementIntent(i));
  if (!intent) return { success: false, error: `No unresolved placement intent ${intentId} on this fund (an in-flight dispatch is not reconcilable)` };

  const isSell = intent.side === 'sell';
  if (isSell && hasPendingDcaImport(exchange, pair)) {
    return { success: false, error: 'DCA import recovery is pending for this fund — retry after it completes' };
  }
  const config = isSell || action === 'adopt' ? loadConfig(exchange, pair) : null;
  let found = null;
  let orderId = isSell ? intent.orderId : undefined;
  if (action === 'adopt') {
    if (!orderId && !intent.clientOrderId) {
      return { success: false, error: 'This intent carries no exchange or client order id. Check the exchange manually, cancel any duplicate, then discard it.' };
    }

    try {
      found = await lookupDcaPlacement({ orderId, clientOrderId: intent.clientOrderId, placedAt: intent.createdAt }, config, getAdapter(exchange));
    } catch (err) {
      return { success: false, error: `Lookup failed (${err.message}) — the intent stays pending` };
    }
    if (!found?.orderId) {
      return { success: false, error: 'The exchange returned no matching order. If you have confirmed it is absent, discard the intent.' };
    }
    orderId = found.orderId;
  }

  if (isSell) {
    try {
      const guarded = persistSellPlacementGuard(intent, orderId, config, exchange, pair);
      if (!guarded && isAdoptableOrder(found)) {
        return { success: false, error: 'The sell could not be linked to its covered buys. Check the exchange, resolve any live order or fills, then discard the intent.' };
      }
    } catch (err) {
      return { success: false, error: `Could not save placement recovery to fund state (${err.message}) — the intent stays pending` };
    }
  }

  const removed = placementIntents.resolvePlacementIntent(exchange, pair, intentId);
  if (!removed) return { success: false, error: `Placement intent ${intentId} was already resolved` };

  const cycleLogger = dcaLogger(exchange, pair);
  if (action === 'discard') {
    cycleLogger.warn(`🧹 [${exchange}] Operator discarded placement intent ${intentId} (${intent.action ?? 'order'})`, {
      intentId,
      action: intent.action ?? null,
      clientOrderId: intent.clientOrderId ?? null,
      orderId,
    });
    return { success: true, message: `Discarded ${intent.action ?? 'placement'} intent` };
  }

  cycleLogger.info(`ℹ️ ✅ [${exchange}] Operator matched placement intent ${intentId} to exchange order ${orderId} (status ${found.status})`, {
    intentId,
    orderId,
    clientOrderId: intent.clientOrderId,
    status: found.status,
  });
  return {
    success: true,
    orderId,
    message: isSell
      ? `Matched exchange sell ${orderId} (status ${found.status}). Re-covering the same assets requires confirmation that the sell is absent or ended without fills.`
      : `Exchange order ${orderId} (status ${found.status}) matched this intent. Intent cleared; import the fill through Transactions → Import so the ledger books it.`,
  };
};

/**
 * Prevent another sell while a prior intent remains or the exchange cannot
 * prove that the earlier sell is absent or terminal with nothing executed.
 * @param {UnresolvedDcaSell} prior - Recorded unknown-outcome placement
 * @param {ExchangeConfig} config - Fund configuration
 * @param {Object} adapter - Exchange adapter
 * @param {string} exchange - Exchange name
 * @param {string|undefined} pair - Fund pair
 * @returns {Promise<Object|null>} Refusal result, or null when safe to re-cover
 */
const priorSellRefusal = async (prior, config, adapter, exchange, pair) => {
  const refuse = (error, extra = {}) => ({
    success: false,
    code: 'placement_unresolved',
    intentId: prior.intentId,
    clientOrderId: prior.clientOrderId ?? null,
    error,
    ...extra,
  });

  if (placementIntents.getBlockingPlacementIntents(exchange, pair).some(i => i.id === prior.intentId)) {
    return refuse(`The earlier sell attempt (intent ${prior.intentId}) is still unresolved — reconcile it before retrying`);
  }
  // A legacy intent without either identity can only have been discarded
  // after the operator checked the exchange.
  if (!prior.orderId && !prior.clientOrderId) return null;

  try {
    const found = await lookupDcaPlacement(prior, config, adapter);
    // A reported completion percentage can be positive before filled size is populated.
    if (found === null || (found?.filledSize === 0 && !(found.completionPercentage > 0) && !isAdoptableOrder(found))) return null;
    if (found) {
      const orderId = found.orderId || prior.orderId;
      return refuse(
        `The earlier sell attempt exists on the exchange as order ${orderId} (status ${found.status}) — not placing a second sell`,
        { orderId, orderStatus: found.status ?? null },
      );
    }
    return refuse('The exchange returned no status for the earlier sell — not placing another sell');
  } catch (err) {
    return refuse(`Could not check the exchange for the earlier sell attempt (${err.message}) — not placing another sell`);
  }
};

/**
 * Operator retry of one failed fixed-DCA sell placement (issue #1035).
 *
 * Finishes the ORIGINAL buy's sell: the buy row is found by its buyOrderId and
 * covered through the same placeSellOrderWithRetry / attachSellOrder pair the
 * cycle uses. No buy is submitted, nothing is booked or credited again and the
 * interval schedule is untouched. Refuses while any placement intent on the
 * fund is unresolved or the row's own earlier sell may be live. A rejected
 * retry leaves the row 'sell_failed' with the new reason.
 *
 * Called under the fund lock (see module.exports), so it cannot interleave
 * with a cycle, a consolidation or a duplicate retry of the same fund.
 * @param {string} exchange - Exchange name
 * @param {string|undefined} pair - Fund pair (resolved)
 * @param {string} buyOrderId - Buy whose sell failed
 * @returns {Promise<Object>} Result: `success`, plus `code` on refusal
 */
const retryFailedSell = async (exchange, pair, buyOrderId) => {
  const config = loadConfig(exchange, pair);
  const cycleLogger = dcaLogger(exchange, config.productId);

  if (config.dcaStrategy === 'fibonacci') {
    return { success: false, code: 'unsupported_strategy', error: 'Fibonacci funds re-cover uncovered buys with their next consolidated sell; there is no per-buy sell to retry' };
  }
  if (config.dryRun === true) {
    return { success: false, code: 'dry_run', error: 'This fund is in Dry Run mode — turn Dry Run off to place a real sell' };
  }
  if (hasPendingDcaImport(exchange, pair)) {
    return { success: false, code: 'import_recovery_pending', error: 'DCA import recovery is pending for this fund — retry after it completes' };
  }

  const state = dcaState.loadState(config, exchange, pair);
  const order = (state.orders || []).find(o => o.buyOrderId === buyOrderId);
  if (!order) {
    return { success: false, code: 'not_found', error: `No tracked buy ${buyOrderId} on this fund` };
  }
  if (order.status !== 'sell_failed') {
    return { success: false, code: 'not_failed', status: order.status, error: `Buy ${buyOrderId} has no failed sell to retry (status ${order.status})` };
  }

  const blocking = placementIntents.getBlockingPlacementIntents(exchange, pair);
  if (blocking.length > 0) {
    const [oldest] = blocking;
    return {
      success: false,
      code: 'placement_unresolved',
      intentId: oldest.id,
      clientOrderId: oldest.clientOrderId ?? null,
      error: `Unresolved placement intent ${oldest.id} (${oldest.action ?? 'order'}) — reconcile it before retrying this sell`,
    };
  }

  const adapter = getAdapter(exchange);
  if (order.sellPlacementUnresolved?.intentId) {
    const refusal = await priorSellRefusal(order.sellPlacementUnresolved, config, adapter, exchange, pair);
    if (refusal) return refusal;
  }

  dcaState.reopenFailedSell(state, buyOrderId);
  dcaState.saveState(state, exchange, pair);

  const buyDetails = sellDetailsForRow(order);
  let sellOrder;
  try {
    sellOrder = await orderManager.placeSellOrderWithRetry(config, buyDetails, adapter, 3, { exchange, pair },
      sellOwnerHandoff(state, buyOrderId, exchange, pair));
  } catch (err) {
    const unresolved = unresolvedSellPlacement(err);
    dcaState.markSellPlacementFailed(state, buyOrderId, err.message, unresolved);
    dcaState.saveState(state, exchange, pair);
    cycleLogger.error(`❌ 🔁 [${exchange}] Retry of failed sell for buy ${buyOrderId} did not place: ${err.message}`, {
      orderId: buyOrderId,
      error: err.message,
      unresolvedIntentId: unresolved?.intentId ?? null,
    });
    tradeEvents.error(exchange, `Sell retry failed: ${err.message}`, { buyOrderId });
    return {
      success: false,
      code: err.placementPending ? 'placement_unresolved' : 'sell_rejected',
      intentId: unresolved?.intentId ?? null,
      clientOrderId: unresolved?.clientOrderId ?? null,
      error: err.message,
    };
  }

  // The handoff already attached and saved the sell before its intent cleared.
  logger.logSellOrder(sellOrder, state, exchange, pair);
  cycleLogger.info(`ℹ️ 🔁 [${exchange}] Retried sell placed for buy ${buyOrderId}: ${sellOrder.orderId} @ ${sellOrder.limitPrice}`, {
    orderId: buyOrderId,
    sellOrderId: sellOrder.orderId,
    limitPrice: sellOrder.limitPrice,
  });
  tradeEvents.sellPlaced(exchange, sellOrder.orderId, sellOrder.baseSize, sellOrder.limitPrice);
  return {
    success: true,
    buyOrderId,
    sellOrder: { orderId: sellOrder.orderId, baseSize: sellOrder.baseSize, limitPrice: sellOrder.limitPrice },
    message: `Sell ${sellOrder.orderId} placed for buy ${buyOrderId}`,
  };
};

/**
 * Stamp the fund a mutating entry point actually acted on onto its result.
 *
 * Done once here rather than at each of the cycle's many return points, so
 * every outcome — success, skip, refusal, failure — names its fund and a
 * future drift between the caller's selector and the fund the engine used is
 * visible to the client instead of silent (#546).
 * @template {Object} T
 * @param {Promise<T>} result - The entry point's result
 * @param {string|undefined} pair - Fund the call resolved to
 * @returns {Promise<T & {pair: string|null}>} Result carrying its fund
 */
const withFund = (result, pair) => result.then((value) => ({ ...value, pair: pair ?? null }));

const MAX_FUND_OPERATIONS = 8;
const MAX_GATEWAY_OPERATIONS = 32;

/** @type {Map<string, number>} */
const fundOperationCounts = new Map();
let gatewayOperationCount = 0;

class DcaBusyError extends Error {
  constructor(message = 'DCA queue capacity reached; retry after outstanding operations complete', details = {}) {
    super(message);
    this.name = 'DcaBusyError';
    this.code = 'dca-busy';
    this.status = 503;
    this.statusCode = 503;
    this.retryAfter = 1;
    this.headers = { 'Retry-After': '1' };
    this.success = false;
    this.error = message;
    if (details.exchange) this.exchange = details.exchange;
    if (details.pair) this.pair = details.pair;
    if (details.fund) this.fund = details.fund;
  }
}

const isDcaBusy = (value) => Boolean(
  value && (value.code === 'dca-busy' || value.name === 'DcaBusyError')
);

/**
 * Wrap a mutating entry point: resolve its fund once, register it with the
 * restore drain (issue #429) and serialize it with the fund's other
 * state-writing operations (issue #1035).
 *
 * Admitted work is bounded to at most MAX_FUND_OPERATIONS per fund and
 * MAX_GATEWAY_OPERATIONS across the gateway (issue #1814). Excess operations
 * are rejected immediately with a typed dca-busy failure before registering
 * as pending writes or chaining onto fund locks.
 * @template T
 * @param {string} label - Pending-write label prefix
 * @param {string} exchange - Exchange name
 * @param {string} [pair] - Requested fund pair
 * @param {(fund: string|undefined) => Promise<T>} run - The operation
 * @returns {Promise<T & {pair: string|null}>} Result carrying its fund
 */
const runFundWrite = (label, exchange, pair, run) => {
  const fund = resolveFundPairOrUndefined(exchange, pair);
  const key = fundKey(exchange, fund);

  const currentFundOps = fundOperationCounts.get(key) || 0;
  if (currentFundOps >= MAX_FUND_OPERATIONS || gatewayOperationCount >= MAX_GATEWAY_OPERATIONS) {
    return Promise.reject(new DcaBusyError(
      `DCA operation capacity reached for fund ${key} (${currentFundOps}/${MAX_FUND_OPERATIONS}) or gateway (${gatewayOperationCount}/${MAX_GATEWAY_OPERATIONS}); retry later`,
      { exchange, pair, fund }
    ));
  }

  gatewayOperationCount++;
  fundOperationCounts.set(key, currentFundOps + 1);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    gatewayOperationCount = Math.max(0, gatewayOperationCount - 1);
    const count = (fundOperationCounts.get(key) || 1) - 1;
    if (count <= 0) {
      fundOperationCounts.delete(key);
    } else {
      fundOperationCounts.set(key, count);
    }
  };

  try {
    return withFund(
      trackPendingWrite(`${label}:${key}`, () => withFundLock(key, () => run(fund))),
      fund
    ).finally(release);
  } catch (syncErr) {
    release();
    throw syncErr;
  }
};

// The mutating entry points are exported wrapped so a backup restore can join
// one that was already in flight when it took the maintenance lock (issue
// #429), and so they never interleave on one fund (issue #1035). The wrapper
// also resolves the target fund once, so the pending-write label, the work
// itself and the echoed result all name the same fund. Internal calls (e.g.
// consolidation from inside a cycle) stay unwrapped — they are already covered
// by the outer cycle's registration, lock and fund.
module.exports = {
  reconcilePlacementIntent: (exchange = 'coinbase', pair, intentId, action) =>
    runFundWrite('dca-placement-reconcile', exchange, pair, (fund) => reconcilePlacementIntent(exchange, fund, intentId, action)),
  runIntervalCycle: (exchange = 'coinbase', pair) =>
    runFundWrite('dca-cycle', exchange, pair, (fund) => runIntervalCycle(exchange, fund)),
  resumePendingBuy: (exchange = 'coinbase', pair, orderId) =>
    runFundWrite('dca-buy-recovery', exchange, pair, (fund) => {
      if (typeof orderId !== 'string' || !orderId.trim()) {
        return Promise.resolve({ success: false, status: 'invalid_order_id', message: 'A pending buy order id is required.' });
      }
      return runIntervalCycle(exchange, fund, { pendingBuyOrderId: orderId });
    }),
  retryFailedSell: (exchange = 'coinbase', pair, buyOrderId) =>
    runFundWrite('dca-sell-retry', exchange, pair, (fund) => retryFailedSell(exchange, fund, buyOrderId)),
  checkStatus: (exchange = 'coinbase', pair) =>
    runFundWrite('dca-status', exchange, pair, (fund) => checkStatus(exchange, fund)),
  syncFundOrders: (exchange = 'coinbase', pair) =>
    runFundWrite('dca-sync', exchange, pair, (fund) => syncFundOrders(exchange, fund)),
  syncOrderStatuses,
  reconcileAwaitingSells,
  loadConfig,
  executeConsolidation: (exchange = 'coinbase', pair, orderIds = null) =>
    runFundWrite('dca-consolidation', exchange, pair, (fund) => executeConsolidation(exchange, fund, orderIds)),
  // For a state.json writer outside this module: the engine-side DCA-to-Regime
  // import, which the gateway proxies under this lock (issue #2100).
  runFundWrite,
  DcaBusyError,
  isDcaBusy,
  MAX_FUND_OPERATIONS,
  MAX_GATEWAY_OPERATIONS,
  _test: {
    getOperationCounts: () => ({
      gateway: gatewayOperationCount,
      funds: new Map(fundOperationCounts),
    }),
    resetOperationCounts: () => {
      gatewayOperationCount = 0;
      fundOperationCounts.clear();
    },
  },
};
