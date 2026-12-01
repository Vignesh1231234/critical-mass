// @ts-check
// Simple DCA and Fibonacci state transitions (split out of the former
// state-tracker facade). Persistence is delegated to fund-state-storage, which
// owns file I/O and the save-version bookkeeping.
const {
  normalizeConfig,
  getRunIdentifier,
  hasRunThisInterval
} = require('./interval-utils');

/**
 * @typedef {import('./types').BotState} BotState
 * @typedef {import('./types').TrackedOrder} TrackedOrder
 * @typedef {import('./types').ExchangeConfig} ExchangeConfig
 * @typedef {import('./types').AllocationInfo} AllocationInfo
 * @typedef {import('./types').BuyResult} BuyResult
 * @typedef {import('./types').SellOrder} SellOrder
 * @typedef {import('./types').FilledSellOrder} FilledSellOrder
 * @typedef {import('./types').IntervalType} IntervalType
 * @typedef {import('./types').FibonacciFillDetails} FibonacciFillDetails
 * @typedef {import('./types').FibonacciCycleInfo} FibonacciCycleInfo
 */

const { createInitialFibState, resetFibState, getUncoveredFibBuys, getAverageCostBasis, getLegacyFibCycleSoldAsset } = require('./fibonacci-utils');
const { loadRawConfig } = require('./config-utils');
const { createContextLogger } = require('./logger');
const fundStateStorage = require('./fund-state-storage');
const { getStateFile, saveState } = fundStateStorage;

const stateTrackerLogger = createContextLogger();

/**
 * Create initial state structure
 * @param {ExchangeConfig} config - Configuration object
 * @returns {BotState} Initial state
 */
const createInitialState = (config) => ({
  initialAllocation: config.totalAllocation,
  totalAllocated: 0,
  totalIntervalsRun: 0,
  usdcFundSize: config.totalAllocation,
  assetReserves: 0,
  outstandingOrdersUSDC: 0,
  outstandingOrdersAsset: 0,
  totalFees: 0,
  totalRebates: 0,
  netFees: 0,
  lastRunId: null,
  lastRunTimestamp: null,
  orders: [],
});

/**
 * Migrate old state format to new format
 * @param {BotState} state - State object
 * @returns {BotState} Migrated state
 */
const migrateState = (state) => {
  // Migrate totalDaysRun -> totalIntervalsRun
  if (state.totalDaysRun !== undefined && state.totalIntervalsRun === undefined) {
    state.totalIntervalsRun = state.totalDaysRun;
    delete state.totalDaysRun;
  }
  // Migrate lastRunDate -> lastRunId
  if (state.lastRunDate && !state.lastRunId) {
    state.lastRunId = `daily-migrated-${state.lastRunDate}`;
    state.lastRunTimestamp = new Date(state.lastRunDate).getTime();
    delete state.lastRunDate;
  }
  // Ensure new fields exist
  if (state.totalIntervalsRun === undefined) state.totalIntervalsRun = 0;
  if (state.lastRunId === undefined) state.lastRunId = null;
  if (state.lastRunTimestamp === undefined) state.lastRunTimestamp = null;

  // Migrate BTC-named fields to asset-agnostic names (old state files on disk)
  // NOTE: old key names are constructed to avoid being renamed by refactoring scripts
  const _old = (prefix, suffix) => prefix + suffix;
  if (_old('btc', 'Reserves') in state) {
    state.assetReserves = state[_old('btc', 'Reserves')];
    delete state[_old('btc', 'Reserves')];
  }
  if (_old('outstandingOrders', 'BTC') in state) {
    state.outstandingOrdersAsset = state[_old('outstandingOrders', 'BTC')];
    delete state[_old('outstandingOrders', 'BTC')];
  }
  if (_old('fibCumulative', 'BTC') in state) {
    state.fibCumulativeAsset = state[_old('fibCumulative', 'BTC')];
    delete state[_old('fibCumulative', 'BTC')];
  }
  if (state.assetReserves === undefined) state.assetReserves = 0;
  if (state.outstandingOrdersAsset === undefined) state.outstandingOrdersAsset = 0;

  // A Fibonacci cycle saved before the cycle-wide sold quantity was tracked
  // recovers it from its sell's coverage, so the next replacement does not
  // re-sell asset an earlier partial already sold (issue #1890).
  if (state.fibCycleSoldAsset === undefined && state.fibActiveSellOrderId) {
    state.fibCycleSoldAsset = getLegacyFibCycleSoldAsset(state);
  }

  // Migrate order-level BTC fields
  if (state.orders) {
    for (const order of state.orders) {
      if (_old('buyQuantity', 'BTC') in order) {
        order.buyQuantity = order[_old('buyQuantity', 'BTC')];
        delete order[_old('buyQuantity', 'BTC')];
      }
      if (_old('sellQuantity', 'BTC') in order) {
        order.sellQuantity = order[_old('sellQuantity', 'BTC')];
        delete order[_old('sellQuantity', 'BTC')];
      }
      if (_old('holdback', 'BTC') in order) {
        order.holdbackAsset = order[_old('holdback', 'BTC')];
        delete order[_old('holdback', 'BTC')];
      }
    }
  }

  return state;
};

/**
 * Load state from file
 * @param {ExchangeConfig|null} [config] - Configuration for initial state if file doesn't exist
 * @param {string} [exchange] - Exchange name (default: coinbase)
 * @returns {BotState} Current state
 */
const loadState = (config = null, exchange = 'coinbase', pair) => {
  if (!config) {
    const raw = loadRawConfig();
    config = /** @type {ExchangeConfig} */ (raw.exchanges?.[exchange]
      ? { ...raw.global, ...raw.exchanges[exchange] }
      : raw);
  }

  const state = fundStateStorage.loadState(config, exchange, pair, { createInitialState, migrateState });

  // Sync usdcFundSize if totalAllocation changed in config. Apply IN MEMORY
  // only — do NOT persist from this read path. loadState is called from the
  // gateway's GET/status handlers, and a write here races the DCA engine's own
  // save (two processes writing state.json), which can clobber concurrent
  // accounting updates. The adjustment is idempotent across loads (it derives
  // from config.totalAllocation − disk initialAllocation each time), and the
  // engine's next legitimate save persists the corrected values (issue #108).
  if (config.totalAllocation !== state.initialAllocation) {
    const delta = config.totalAllocation - state.initialAllocation;
    state.usdcFundSize += delta;
    state.initialAllocation = config.totalAllocation;
  }

  return state;
};

/**
 * Check if there's allocation remaining
 * @param {BotState} state - Current state
 * @param {ExchangeConfig} config - Configuration
 * @returns {AllocationInfo}
 */
const checkAllocationRemaining = (state, config) => {
  const normalized = normalizeConfig(config);
  const remaining = normalized.totalAllocation - state.totalAllocated;
  const intervalAmount = Math.min(
    normalized.totalAllocation / normalized.intervalsToSpread,
    remaining
  );

  return { remaining, intervalAmount };
};

/**
 * Check if bot already ran this interval
 * @param {BotState} state - Current state
 * @param {IntervalType} intervalType - Interval type from config
 * @returns {boolean}
 */
const checkIfRanThisInterval = (state, intervalType) =>
  hasRunThisInterval(state.lastRunId, intervalType);

/**
 * Record a confirmed buy fill before any sell order exists.
 * Persisting this immediately after the fill — BEFORE sell placement —
 * guarantees a sell-placement failure cannot lose the buy: totalAllocated,
 * reserves, and lastRunId are all set here, so the next interval cannot
 * double-buy (issue #106).
 * @param {BotState} state - Current state
 * @param {BuyResult} buyDetails - Buy order details
 * @param {ExchangeConfig} config - Configuration
 * @param {string|null} [runId] - Interval the buy belongs to (defaults to the current one; a recovered buy keeps its original interval)
 * @returns {BotState} Updated state
 */
const recordBuyFill = (state, buyDetails, config, runId = null) => {
  const normalized = normalizeConfig(config);
  const holdbackAsset = buyDetails.assetAmount * (config.holdbackPercent / 100);
  const sellQuantity = buyDetails.assetAmount - holdbackAsset;

  // Extract fee details (with defaults for backwards compatibility)
  const buyFees = buyDetails.fees || 0;
  const buyRebates = buyDetails.rebates || 0;
  const buyNetFees = buyDetails.netFees || 0;

  state.totalAllocated += buyDetails.usdcAmount;
  state.totalIntervalsRun += 1;
  // Actual cost includes net fees
  state.usdcFundSize -= (buyDetails.usdcAmount + buyNetFees);
  state.assetReserves += holdbackAsset;
  state.lastRunId = runId ?? getRunIdentifier(normalized.intervalType);
  state.lastRunTimestamp = Date.now();

  // Update cumulative fee tracking
  state.totalFees = (state.totalFees || 0) + buyFees;
  state.totalRebates = (state.totalRebates || 0) + buyRebates;
  state.netFees = (state.netFees || 0) + buyNetFees;

  state.orders.push({
    orderId: null,
    buyOrderId: buyDetails.orderId,
    buyPrice: buyDetails.price,
    buyQuantity: buyDetails.assetAmount,
    buyUSDC: buyDetails.usdcAmount,
    buyFees: buyFees,
    buyRebates: buyRebates,
    buyNetFees: buyNetFees,
    buyCostBasis: buyDetails.usdcAmount + buyNetFees,
    sellPrice: null,
    sellQuantity: sellQuantity,
    holdbackAsset: holdbackAsset,
    status: 'awaiting_sell',
    runId: state.lastRunId,
    createdAt: new Date().toISOString(),
  });

  return state;
};

/**
 * Find the order entry recorded by recordBuyFill that has no sell attached yet
 * @param {BotState} state - Current state
 * @param {string} buyOrderId - Buy order ID
 * @returns {TrackedOrder|undefined} Matching order entry
 */
const findAwaitingSellOrder = (state, buyOrderId) =>
  state.orders.find(o => o.buyOrderId === buyOrderId && o.status === 'awaiting_sell');

/**
 * Attach a successfully placed sell order to a previously recorded buy fill
 * @param {BotState} state - Current state
 * @param {string} buyOrderId - Buy order ID the sell covers
 * @param {SellOrder} sellOrder - Placed sell order details
 * @returns {BotState} Updated state
 */
const attachSellOrder = (state, buyOrderId, sellOrder) => {
  const order = findAwaitingSellOrder(state, buyOrderId);
  if (!order) {
    stateTrackerLogger.warn(`⚠️ attachSellOrder: no awaiting_sell order for buy ${buyOrderId} — sell ${sellOrder?.orderId} not linked`, {
      buyOrderId,
      sellOrderId: sellOrder?.orderId,
    });
    return state;
  }

  order.orderId = sellOrder.orderId;
  order.sellPrice = sellOrder.limitPrice;
  order.status = 'pending';
  delete order.sellPlacementUnresolved;
  state.outstandingOrdersAsset += order.sellQuantity;
  state.outstandingOrdersUSDC += order.sellQuantity * sellOrder.limitPrice;

  return state;
};

/**
 * Record (or clear) the identity of a sell that was dispatched for a row and may
 * be resting live. Without an intent id nothing was dispatched.
 * @param {TrackedOrder} order - Row to update
 * @param {{intentId?: string|null, clientOrderId?: string|null, orderId?: string|null}|null|undefined} unresolved - Unknown-outcome placement identity
 * @returns {void}
 */
const setUnresolvedSell = (order, unresolved) => {
  if (!unresolved?.intentId) {
    delete order.sellPlacementUnresolved;
    return;
  }
  order.sellPlacementUnresolved = {
    intentId: unresolved.intentId,
    clientOrderId: unresolved.clientOrderId ?? null,
    ...(unresolved.orderId ? { orderId: unresolved.orderId } : {}),
  };
};

/**
 * Mark a recorded buy fill whose sell placement failed.
 * Excluded from pending-order checks (status filter) but kept visible in
 * state for operator follow-up — the buy's accounting is already recorded.
 *
 * `unresolved` names the placement intent of a sell whose outcome is UNKNOWN
 * (dispatched, ambiguous response, reconciliation inconclusive). It travels
 * with the row so an operator retry can refuse to place a second sell while
 * that earlier one may be resting live (issue #1035). A sell the exchange
 * accepted but whose ownership could not be saved also carries its `orderId`
 * (issue #1886).
 * @param {BotState} state - Current state
 * @param {string} buyOrderId - Buy order ID
 * @param {string} reason - Failure reason
 * @param {{intentId: string, clientOrderId?: string|null, orderId?: string|null}|null} [unresolved] - Unknown-outcome placement identity
 * @returns {BotState} Updated state
 */
const markSellPlacementFailed = (state, buyOrderId, reason, unresolved = null) => {
  const order = findAwaitingSellOrder(state, buyOrderId);
  if (!order) {
    stateTrackerLogger.warn(`⚠️ markSellPlacementFailed: no awaiting_sell order for buy ${buyOrderId} — failure not recorded (reason: ${reason})`, {
      buyOrderId,
      reason,
    });
    return state;
  }

  order.status = 'sell_failed';
  order.sellFailedReason = reason;
  order.sellFailedAt = new Date().toISOString();
  setUnresolvedSell(order, unresolved);

  return state;
};

/**
 * Buy rows whose covering sell could not be placed (status 'sell_failed').
 * @param {BotState} state - Current state
 * @returns {TrackedOrder[]} Failed sell placements
 */
const getFailedSellOrders = (state) => (state.orders || []).filter(o => o.status === 'sell_failed');

/**
 * Return a 'sell_failed' row to 'awaiting_sell' ahead of an operator retry, so
 * the canonical attachSellOrder/markSellPlacementFailed pair applies to it
 * again. The caller persists this BEFORE dispatching the sell: a crash between
 * dispatch and attach then leaves an awaiting_sell row (recovered by the next
 * cycle, guarded by the placement intent) rather than a sell_failed row that
 * hides a live sell. Touches no accounting — the buy was booked once already.
 * @param {BotState} state - Current state
 * @param {string} buyOrderId - Buy order ID
 * @returns {TrackedOrder|null} The reopened row, or null when no failed row matches
 */
const reopenFailedSell = (state, buyOrderId) => {
  const order = (state.orders || []).find(o => o.buyOrderId === buyOrderId && o.status === 'sell_failed');
  if (!order) return null;

  order.status = 'awaiting_sell';
  order.sellRetryCount = (order.sellRetryCount || 0) + 1;
  order.lastSellFailedReason = order.sellFailedReason ?? null;
  delete order.sellFailedReason;
  delete order.sellFailedAt;
  delete order.sellPlacementUnresolved;
  return order;
};

/**
 * Update state after a buy order with the sell already placed (dry-run path
 * and any caller that has both halves up front). Composes recordBuyFill +
 * attachSellOrder so both paths share one accounting implementation.
 * @param {BotState} state - Current state
 * @param {BuyResult} buyDetails - Buy order details
 * @param {SellOrder} sellOrder - Sell order details
 * @param {ExchangeConfig} config - Configuration
 * @returns {BotState} Updated state
 */
const updateAfterBuy = (state, buyDetails, sellOrder, config) => {
  recordBuyFill(state, buyDetails, config);
  return attachSellOrder(state, buyDetails.orderId, sellOrder);
};

/**
 * Update state when a sell order fills (includes fee tracking)
 * @param {BotState} state - Current state
 * @param {FilledSellOrder} fillDetails - Fill details including fees/rebates
 * @returns {BotState} Updated state
 */
const updateAfterSellFill = (state, fillDetails) => {
  // Extract fee details (with defaults for backwards compatibility)
  const sellFees = fillDetails.fees || 0;
  const sellRebates = fillDetails.rebates || 0;
  const sellNetFees = fillDetails.netFees || 0;

  // Net proceeds after fees
  const netProceeds = fillDetails.netProceeds ?? (fillDetails.fillValue - sellNetFees);

  state.usdcFundSize += netProceeds;
  state.outstandingOrdersAsset -= fillDetails.filledSize;

  // Update cumulative fee tracking
  state.totalFees = (state.totalFees || 0) + sellFees;
  state.totalRebates = (state.totalRebates || 0) + sellRebates;
  state.netFees = (state.netFees || 0) + sellNetFees;

  // Find and update the order
  const orderIndex = state.orders.findIndex(o => o.orderId === fillDetails.orderId);
  if (orderIndex >= 0) {
    const order = state.orders[orderIndex];
    state.outstandingOrdersUSDC -= order.sellQuantity * order.sellPrice;
    order.status = 'filled';
    order.filledAt = new Date().toISOString();
    order.actualFillValue = fillDetails.fillValue;
    order.sellFees = sellFees;
    order.sellRebates = sellRebates;
    order.sellNetFees = sellNetFees;
    order.netProceeds = netProceeds;
    foldExecutedSells(order);
  }

  return state;
};

/** Per-row totals of what earlier cancelled sells executed (issue #1887). */
const EXECUTED_SELL_FIELDS = Object.freeze([
  'executedSellQuantity',
  'executedSellValue',
  'executedSellNetProceeds',
  'executedSellFees',
  'executedSellRebates',
  'executedSellNetFees',
]);

/**
 * Fold the portions earlier cancelled sells executed into a row's completed
 * sell totals, so the row reports everything it sold — not only its last
 * sell's remainder. Those portions were credited to the fund when booked, so
 * this touches no fund-level aggregate.
 * @param {TrackedOrder} order - Row whose final sell just completed
 * @returns {void}
 */
const foldExecutedSells = (order) => {
  if (!(order.executedSellQuantity > 0)) return;
  order.sellQuantity += order.executedSellQuantity;
  order.actualFillValue = (order.actualFillValue || 0) + (order.executedSellValue || 0);
  order.netProceeds = (order.netProceeds || 0) + (order.executedSellNetProceeds || 0);
  order.sellFees = (order.sellFees || 0) + (order.executedSellFees || 0);
  order.sellRebates = (order.sellRebates || 0) + (order.executedSellRebates || 0);
  order.sellNetFees = (order.sellNetFees || 0) + (order.executedSellNetFees || 0);
};

/**
 * Settle a pending sell that left the book CANCELLED/EXPIRED/FAILED (issue #1887).
 *
 * Its resting exposure is gone in full. Whatever it executed is real money:
 * the net proceeds and fees are credited here, once — the row leaves 'pending'
 * in the same mutation, so a repeated sync never sees it again. The unsold
 * remainder stays on the row as a 'sell_failed' sell of just that quantity,
 * visible and retryable through retryFailedSell without re-selling what
 * executed. A zero-fill cancellation credits nothing and keeps the whole
 * quantity retryable. A cancellation whose execution covered the whole sell
 * completes the row as filled. Holdback is untouched: it was booked with the
 * buy and never rested on the sell.
 * @param {BotState} state - Current state
 * @param {FilledSellOrder} fillDetails - What the cancelled sell executed
 * @returns {BotState} Updated state
 */
const settleCancelledSell = (state, fillDetails) => {
  const order = state.orders.find(o => o.orderId === fillDetails.orderId && o.status === 'pending');
  if (!order) return state;

  const restingQuantity = order.sellQuantity || 0;
  state.outstandingOrdersAsset = Math.max(0, state.outstandingOrdersAsset - restingQuantity);
  state.outstandingOrdersUSDC = Math.max(0, state.outstandingOrdersUSDC - restingQuantity * (order.sellPrice || 0));

  const executed = Math.max(0, Number(fillDetails.filledSize) || 0);
  const now = new Date().toISOString();
  if (executed > 0) {
    const sellFees = fillDetails.fees || 0;
    const sellRebates = fillDetails.rebates || 0;
    const sellNetFees = fillDetails.netFees || 0;
    const fillValue = fillDetails.fillValue || 0;
    const netProceeds = fillDetails.netProceeds ?? (fillValue - sellNetFees);

    state.usdcFundSize += netProceeds;
    state.totalFees = (state.totalFees || 0) + sellFees;
    state.totalRebates = (state.totalRebates || 0) + sellRebates;
    state.netFees = (state.netFees || 0) + sellNetFees;

    order.executedSellQuantity = (order.executedSellQuantity || 0) + executed;
    order.executedSellValue = (order.executedSellValue || 0) + fillValue;
    order.executedSellNetProceeds = (order.executedSellNetProceeds || 0) + netProceeds;
    order.executedSellFees = (order.executedSellFees || 0) + sellFees;
    order.executedSellRebates = (order.executedSellRebates || 0) + sellRebates;
    order.executedSellNetFees = (order.executedSellNetFees || 0) + sellNetFees;
    order.partialSellOrderIds = [...(order.partialSellOrderIds || []), fillDetails.orderId];
  }

  const remaining = restingQuantity - executed;
  if (remaining <= Math.max(1e-12, restingQuantity * 1e-9)) {
    // Executed in full despite the terminal label: the row is complete.
    order.sellQuantity = 0;
    order.status = 'filled';
    order.filledAt = now;
    order.actualFillValue = 0;
    order.netProceeds = 0;
    order.sellFees = 0;
    order.sellRebates = 0;
    order.sellNetFees = 0;
    foldExecutedSells(order);
    return state;
  }

  const status = fillDetails.status || 'CANCELLED';
  order.sellQuantity = remaining;
  order.status = 'sell_failed';
  order.sellFailedReason = executed > 0
    ? `sell ${fillDetails.orderId} ended ${status} after executing ${executed} of ${restingQuantity}; the unsold ${remaining} needs a new sell`
    : `sell ${fillDetails.orderId} ended ${status} with nothing executed`;
  order.sellFailedAt = now;
  return state;
};

/**
 * Get all pending orders
 * @param {BotState} state - Current state
 * @returns {TrackedOrder[]} Pending orders
 */
const getPendingOrders = (state) => state.orders.filter(o => o.status === 'pending');

/**
 * Update state after consolidating orders
 * @param {BotState} state - Current state
 * @param {TrackedOrder[]} consolidatedOrders - Orders that were consolidated
 * @param {string} newOrderId - ID of the new consolidated order
 * @param {number} newSellPrice - Sell price of the consolidated order
 * @param {number} newSellQuantity - BTC quantity in the consolidated order
 * @returns {BotState} Updated state
 */
const updateAfterConsolidation = (state, consolidatedOrders, newOrderId, newSellPrice, newSellQuantity) => {
  // Nothing was consolidated (e.g. every eligible order filled during its cancel
  // window — issue #150 returns newOrderId: null with no source orders). Never
  // build a consolidated entry from an empty set / null id: that pushes a phantom
  // 'pending' order with orderId: null into state, which then crashes the next
  // sync's adapter.getOrder(null) and inflates pending counts. State integrity
  // invariant — a consolidated order must have a real id and at least one source.
  if (!consolidatedOrders?.length || newOrderId == null) return;

  const now = new Date().toISOString();
  const sourceOrderIds = consolidatedOrders.map(o => o.orderId);

  // Calculate aggregated buy data from consolidated orders
  let totalBuyCostBasis = 0;
  let totalBuyQuantityBTC = 0;
  let totalHoldbackBTC = 0;
  let totalBuyFees = 0;
  let totalBuyRebates = 0;
  let totalBuyNetFees = 0;
  // Portions earlier cancelled sells executed (issue #1887) travel with the
  // consolidated row so its final fill still reports everything sold.
  const executedSells = Object.fromEntries(EXECUTED_SELL_FIELDS.map(field => [field, 0]));

  for (const order of consolidatedOrders) {
    for (const field of EXECUTED_SELL_FIELDS) executedSells[field] += order[field] || 0;
    totalBuyCostBasis += order.buyCostBasis || (order.buyUSDC + (order.buyNetFees || 0));
    totalBuyQuantityBTC += order.buyQuantity;
    totalHoldbackBTC += order.holdbackAsset || 0;
    totalBuyFees += order.buyFees || 0;
    totalBuyRebates += order.buyRebates || 0;
    totalBuyNetFees += order.buyNetFees || 0;

    // Mark original order as consolidated
    const orderIndex = state.orders.findIndex(o => o.orderId === order.orderId);
    if (orderIndex >= 0) {
      state.orders[orderIndex].status = 'consolidated';
      state.orders[orderIndex].consolidatedInto = newOrderId;
      state.orders[orderIndex].consolidatedAt = now;
    }
  }

  // Calculate weighted average buy price
  const weightedBuyPrice = totalBuyQuantityBTC > 0
    ? totalBuyCostBasis / totalBuyQuantityBTC
    : 0;

  // Create new consolidated order entry
  const consolidatedOrder = {
    orderId: newOrderId,
    buyOrderId: `consolidated-${Date.now()}`,
    buyPrice: weightedBuyPrice,
    buyQuantity: totalBuyQuantityBTC,
    buyUSDC: totalBuyCostBasis - totalBuyNetFees,
    buyFees: totalBuyFees,
    buyRebates: totalBuyRebates,
    buyNetFees: totalBuyNetFees,
    buyCostBasis: totalBuyCostBasis,
    sellPrice: newSellPrice,
    sellQuantity: newSellQuantity,
    holdbackAsset: totalHoldbackBTC,
    status: 'pending',
    createdAt: now,
    isConsolidated: true,
    sourceOrderIds,
    ...(executedSells.executedSellQuantity > 0 ? executedSells : {}),
  };

  state.orders.push(consolidatedOrder);

  return state;
};

/**
 * Sync state after a consolidation that FAILED to place its consolidated order
 * and fell back to re-placing the original sells (issue #149). The cancelled
 * exchange order IDs no longer exist, so re-point each tracked order at its new
 * ID; sells that could not be re-placed are naked, so flag them sell_failed
 * (which also excludes them from getPendingOrders).
 * @param {BotState} state - Current state (mutated in place)
 * @param {{oldOrderId: string, newOrderId: string}[]} [restoredOrders] - Re-placed sells
 * @param {string[]} [failedRestoreOrderIds] - Cancelled sells that could not be re-placed
 * @param {string} [reason] - Operator-facing `sellFailedReason` for each failed-restore order. Defaults to the "could not be re-placed" wording; callers pass a distinct reason when no restore was ever attempted (#676 review follow-up — e.g. the consolidated outcome was unknown and restoring was deliberately skipped because that order may already be live)
 * @param {import('./types').UnresolvedRestore[]} [unresolvedRestores] - Pending placement identity per order. A dispatched sell is recorded on its row so a retry cannot duplicate it (issue #2098); an order only blocked by another intent was never dispatched and gets its own reason instead
 * @returns {BotState} Updated state
 */
const applyConsolidationRecovery = (state, restoredOrders = [], failedRestoreOrderIds = [], reason = 'consolidation place failed and sell could not be re-placed', unresolvedRestores = []) => {
  const now = new Date().toISOString();

  for (const { oldOrderId, newOrderId } of restoredOrders) {
    const order = state.orders.find(o => o.orderId === oldOrderId);
    if (order) {
      order.orderId = newOrderId;
      order.restoredFrom = oldOrderId;
      order.restoredAt = now;
    }
  }

  for (const oldOrderId of failedRestoreOrderIds) {
    const order = state.orders.find(o => o.orderId === oldOrderId);
    if (order) {
      order.status = 'sell_failed';
      const unresolved = unresolvedRestores.find(u => u.orderId === oldOrderId);
      order.sellFailedReason = unresolved?.blockedByIntentId
        ? `restore never attempted — blocked by unresolved placement intent ${unresolved.blockedByIntentId}; reconcile it before retrying`
        : reason;
      order.sellFailedAt = now;
      setUnresolvedSell(order, unresolved && { ...unresolved, orderId: unresolved.acceptedOrderId });
      // No resting sell remains for this order, so drop its exposure from the
      // pending-sell aggregates (Math.max guards against float drift).
      state.outstandingOrdersAsset = Math.max(0, state.outstandingOrdersAsset - (order.sellQuantity || 0));
      state.outstandingOrdersUSDC = Math.max(0, state.outstandingOrdersUSDC - ((order.sellQuantity || 0) * (order.sellPrice || 0)));
    }
  }

  return state;
};

/**
 * Initialize Fibonacci state fields if not present
 * @param {BotState} state - Current state
 * @param {ExchangeConfig} config - Configuration
 * @returns {BotState} State with Fibonacci fields initialized
 */
const initFibonacciState = (state, config) => {
  if (config.dcaStrategy !== 'fibonacci') return state;

  // Initialize Fibonacci fields if they don't exist
  if (state.fibPosition === undefined) {
    const fibState = createInitialFibState();
    Object.assign(state, fibState);
  }

  return state;
};

/**
 * Update state after a Fibonacci buy order
 * @param {BotState} state - Current state
 * @param {BuyResult} buyDetails - Buy order details
 * @param {ExchangeConfig} config - Configuration
 * @param {string|null} [runId] - Interval the buy belongs to (defaults to the current one; a recovered buy keeps its original interval)
 * @returns {BotState} Updated state
 */
const updateAfterFibBuy = (state, buyDetails, config, runId = null) => {
  const normalized = normalizeConfig(config);

  // Extract fee details
  const buyFees = buyDetails.fees || 0;
  const buyRebates = buyDetails.rebates || 0;
  const buyNetFees = buyDetails.netFees || 0;
  const costBasis = buyDetails.usdcAmount + buyNetFees;

  // Start cycle if this is the first buy
  if (state.fibCycleStartTime === null) {
    state.fibCycleStartTime = Date.now();
  }

  // Update cumulative tracking
  state.fibCumulativeCost = (state.fibCumulativeCost || 0) + costBasis;
  state.fibCumulativeAsset = (state.fibCumulativeAsset || 0) + buyDetails.assetAmount;

  // Increment position for next buy
  state.fibPosition = (state.fibPosition || 0) + 1;

  // Update standard tracking
  state.totalAllocated += buyDetails.usdcAmount;
  state.totalIntervalsRun += 1;
  state.usdcFundSize -= (buyDetails.usdcAmount + buyNetFees);
  state.lastRunId = runId ?? getRunIdentifier(normalized.intervalType);
  state.lastRunTimestamp = Date.now();

  // Update cumulative fee tracking
  state.totalFees = (state.totalFees || 0) + buyFees;
  state.totalRebates = (state.totalRebates || 0) + buyRebates;
  state.netFees = (state.netFees || 0) + buyNetFees;

  return state;
};

// ============================================================================
// Accepted DCA buys awaiting fill recovery (issue #963)
// ============================================================================

/** How many booked buy order ids to remember for exactly-once booking. */
const BOOKED_DCA_BUY_HISTORY = 200;

/**
 * Take ownership of an accepted market buy BEFORE its fill is polled.
 *
 * Between the exchange accepting a buy and the engine reading its fill, the
 * order is real money with no accounting row. Recording it here (and the caller
 * persisting state before the dispatch intent is released) means a failed or
 * exhausted status read leaves the order owned — the next cycle resumes it by
 * order id instead of buying again, across restarts.
 * @param {BotState} state - Current state (mutated)
 * @param {{orderId: string, clientOrderId?: string|null, requestedUsdc: number, runId: string, intervalType?: string, strategy?: string, productId?: string}} details - The accepted order
 * @returns {Object} The pending record
 */
const recordPendingDcaBuy = (state, details) => {
  const now = new Date().toISOString();
  state.pendingDcaBuy = {
    orderId: details.orderId,
    clientOrderId: details.clientOrderId ?? null,
    requestedUsdc: details.requestedUsdc,
    runId: details.runId,
    intervalType: details.intervalType ?? null,
    strategy: details.strategy ?? null,
    productId: details.productId ?? null,
    acceptedAt: now,
    lastCheckedAt: null,
    statusChecks: 0,
    lastError: null,
  };
  return state.pendingDcaBuy;
};

/**
 * Note an inconclusive fill check on the pending buy (it stays pending).
 * @param {BotState} state - Current state (mutated)
 * @param {string} orderId - Pending buy order id
 * @param {string} reason - Why the fill could not be established
 * @returns {Object|null} Updated record, or null when no matching record exists
 */
const notePendingDcaBuyCheck = (state, orderId, reason) => {
  const pending = state.pendingDcaBuy;
  if (!pending || pending.orderId !== orderId) return null;
  pending.lastCheckedAt = new Date().toISOString();
  pending.statusChecks = (pending.statusChecks || 0) + 1;
  pending.lastError = reason ?? null;
  return pending;
};

/**
 * Drop the pending record for `orderId` (booked, or confirmed never filled).
 * @param {BotState} state - Current state (mutated)
 * @param {string} orderId - Buy order id
 * @returns {boolean} True when a record was removed
 */
const retirePendingDcaBuy = (state, orderId) => {
  if (!state.pendingDcaBuy || state.pendingDcaBuy.orderId !== orderId) return false;
  delete state.pendingDcaBuy;
  return true;
};

/**
 * Whether a buy order has already been credited to this fund.
 * Fixed-strategy buys are also recognised by their order row, so buys booked
 * before the booked-id history existed still count.
 * @param {BotState} state - Current state
 * @param {string} orderId - Buy order id
 * @returns {boolean}
 */
const isDcaBuyBooked = (state, orderId) =>
  (state.bookedDcaBuyOrderIds || []).includes(orderId)
  || (state.orders || []).some(o => o.buyOrderId === orderId);

/**
 * Book a filled real DCA buy exactly once and retire its pending record in the
 * SAME state mutation, so the caller's single save either contains both or
 * neither. A crash or retry at this boundary therefore can never credit the
 * order twice (the id is remembered) nor lose it (the pending record survives
 * until the booking is durable).
 * @param {BotState} state - Current state (mutated)
 * @param {BuyResult} buyDetails - Confirmed fill
 * @param {ExchangeConfig} config - Fund configuration
 * @param {{strategy: 'fixed'|'fibonacci', runId?: string|null}} options - Strategy and the interval the buy belongs to
 * @returns {boolean} True when booked now; false when it was already booked
 */
const bookDcaBuy = (state, buyDetails, config, { strategy, runId = null }) => {
  const orderId = buyDetails.orderId;
  if (isDcaBuyBooked(state, orderId)) {
    retirePendingDcaBuy(state, orderId);
    return false;
  }
  if (strategy === 'fibonacci') {
    updateAfterFibBuy(state, buyDetails, config, runId);
  } else {
    recordBuyFill(state, buyDetails, config, runId);
  }
  state.bookedDcaBuyOrderIds = [...(state.bookedDcaBuyOrderIds || []), orderId].slice(-BOOKED_DCA_BUY_HISTORY);
  retirePendingDcaBuy(state, orderId);
  return true;
};

/**
 * Update state after placing a Fibonacci sell order
 * @param {BotState} state - Current state
 * @param {SellOrder} sellOrder - Sell order details
 * @param {number} sellQuantity - BTC quantity in sell order
 * @param {number} holdbackAsset - BTC held back as reserves (tracked but not added to reserves until cycle completes)
 * @returns {BotState} Updated state
 */
const updateAfterFibSellOrder = (state, sellOrder, sellQuantity, holdbackAsset) => {
  state.fibActiveSellOrderId = sellOrder.orderId;
  // Track cumulative holdback for this cycle, but don't add to reserves yet
  // Reserves are only credited when the cycle sell fills (in updateAfterFibSellFill)
  state.fibPendingHoldback = holdbackAsset;
  state.outstandingOrdersAsset = sellQuantity; // Replace, not add (consolidated order)
  state.outstandingOrdersUSDC = sellQuantity * sellOrder.limitPrice;

  // Snapshot what this (re-)consolidated order actually covers, so a later
  // fill can detect whether a subsequent buy folded into fibCumulative* AFTER
  // this snapshot (a failed re-consolidation attempt) and needs re-seeding
  // rather than being silently discarded on cycle reset (issue #200, Bug A).
  state.fibSellOrderCoveredAsset = state.fibCumulativeAsset || 0;
  state.fibSellOrderCoveredCost = state.fibCumulativeCost || 0;
  state.fibSellOrderCoveredPosition = state.fibPosition || 0;

  return state;
};

/**
 * Credit the completed sell and holdback, clear its cycle, and carry uncovered buys without booking another buy.
 * @param {BotState} state - Current state
 * @param {FibonacciFillDetails} fillDetails - Fill details
 * @returns {BotState} Same state with the completed cycle cleared and uncovered buys carried forward
 */
const settleFibSellAndCarryUncoveredBuys = (state, fillDetails) => {
  const sellFees = fillDetails.fees || 0;
  const sellRebates = fillDetails.rebates || 0;
  const sellNetFees = fillDetails.netFees || 0;
  const netProceeds = fillDetails.netProceeds || (fillDetails.fillValue - sellNetFees);

  // Return proceeds to fund
  state.usdcFundSize += netProceeds;
  state.outstandingOrdersAsset -= fillDetails.filledSize;
  state.outstandingOrdersUSDC = Math.max(0, state.outstandingOrdersUSDC - fillDetails.fillValue);

  // Credit holdback to reserves now that cycle is complete
  if (state.fibPendingHoldback > 0) {
    state.assetReserves += state.fibPendingHoldback;
  }

  // Update cumulative fee tracking
  state.totalFees = (state.totalFees || 0) + sellFees;
  state.totalRebates = (state.totalRebates || 0) + sellRebates;
  state.netFees = (state.netFees || 0) + sellNetFees;

  // Capture uncovered buys before reset clears both cumulative and coverage fields.
  const uncoveredBuys = getUncoveredFibBuys(state);

  // Reset Fibonacci cycle state (including fibPendingHoldback)
  const fibReset = resetFibState();
  Object.assign(state, fibReset);

  if (uncoveredBuys.asset > 1e-8) {
    state.fibCycleStartTime = Date.now();
    state.fibCumulativeAsset = uncoveredBuys.asset;
    state.fibCumulativeCost = uncoveredBuys.cost;
    state.fibPosition = Math.max(1, uncoveredBuys.position);
  }

  return state;
};

/**
 * Credit the executed portion of a previous cycle sell that was only
 * PARTIALLY_FILLED before being cancelled and rolled into a new consolidated
 * sell (issue #200, Bug B). Unlike updateAfterFibSellFill this does NOT reset
 * the cycle and does NOT credit holdback reserves — the cycle continues and its
 * holdback is only realized when the (new) consolidated sell fully fills.
 * @param {BotState} state - Current state
 * @param {FibonacciFillDetails} fillDetails - Executed-portion fill details
 * @returns {BotState} Updated state
 */
const creditFibPartialSell = (state, fillDetails) => {
  // Exactly once per sell: a cancelled sell can be observed again (a restart,
  // or the replacement path seeing the same terminal order) after its credit
  // was saved (issue #1887).
  const credited = state.fibCreditedSellOrderIds || [];
  if (fillDetails.orderId && credited.includes(fillDetails.orderId)) return state;

  const sellFees = fillDetails.fees || 0;
  const sellRebates = fillDetails.rebates || 0;
  const sellNetFees = fillDetails.netFees || 0;
  const netProceeds = fillDetails.netProceeds || (fillDetails.fillValue - sellNetFees);

  // Return the already-realized proceeds to the fund
  state.usdcFundSize += netProceeds;
  state.outstandingOrdersAsset = Math.max(0, state.outstandingOrdersAsset - (fillDetails.filledSize || 0));
  state.outstandingOrdersUSDC = Math.max(0, state.outstandingOrdersUSDC - (fillDetails.fillValue || 0));

  // Update cumulative fee tracking
  state.totalFees = (state.totalFees || 0) + sellFees;
  state.totalRebates = (state.totalRebates || 0) + sellRebates;
  state.netFees = (state.netFees || 0) + sellNetFees;

  // Every later replacement in this cycle sells only what is still unsold.
  state.fibCycleSoldAsset = (state.fibCycleSoldAsset || 0) + (fillDetails.filledSize || 0);
  if (fillDetails.orderId) state.fibCreditedSellOrderIds = [...credited, fillDetails.orderId];

  return state;
};

/**
 * Settle the active Fibonacci sell after it left the book CANCELLED/EXPIRED
 * without completing (issue #1887). Its executed portion (if any) is credited
 * once via creditFibPartialSell; the cycle continues — cumulative, position and
 * pending holdback are untouched and the holdback is NOT realized. No sell
 * rests any more, so the active identity and outstanding exposure clear; the
 * next consolidated sell re-covers the cycle less what already sold.
 * @param {BotState} state - Current state
 * @param {FibonacciFillDetails} fillDetails - What the cancelled sell executed
 * @returns {BotState} Updated state
 */
const settleFibCancelledSell = (state, fillDetails) => {
  if ((fillDetails.filledSize || 0) > 0) creditFibPartialSell(state, fillDetails);
  if (state.fibActiveSellOrderId !== fillDetails.orderId) return state;
  state.fibActiveSellOrderId = null;
  state.outstandingOrdersAsset = 0;
  state.outstandingOrdersUSDC = 0;
  return state;
};

/**
 * The sold-so-far context a Fibonacci replacement sell needs (issue #1887).
 * @param {BotState} state - Current state
 * @returns {{soldAsset: number, creditedSellOrderIds: string[]}} Cycle sold context
 */
const getFibCycleSold = (state) => ({
  soldAsset: state.fibCycleSoldAsset || 0,
  creditedSellOrderIds: state.fibCreditedSellOrderIds || [],
});

/**
 * Get current Fibonacci cycle information
 * @param {BotState} state - Current state
 * @returns {FibonacciCycleInfo} Cycle information
 */
const getFibonacciCycleInfo = (state) => {
  const cumulativeCost = state.fibCumulativeCost || 0;
  const cumulativeAsset = state.fibCumulativeAsset || 0;

  return {
    position: state.fibPosition || 0,
    cumulativeCost,
    cumulativeAsset,
    avgCostBasis: getAverageCostBasis(cumulativeCost, cumulativeAsset),
    activeSellOrderId: state.fibActiveSellOrderId || null,
    cycleStartTime: state.fibCycleStartTime || null,
  };
};

module.exports = {
  loadState,
  saveState,
  createInitialState,
  migrateState,
  checkAllocationRemaining,
  checkIfRanThisInterval,
  recordBuyFill,
  findAwaitingSellOrder,
  attachSellOrder,
  markSellPlacementFailed,
  getFailedSellOrders,
  reopenFailedSell,
  updateAfterBuy,
  updateAfterSellFill,
  updateAfterConsolidation,
  applyConsolidationRecovery,
  getPendingOrders,
  getStateFile,
  // Fibonacci state management
  initFibonacciState,
  updateAfterFibBuy,
  recordPendingDcaBuy,
  notePendingDcaBuyCheck,
  retirePendingDcaBuy,
  isDcaBuyBooked,
  bookDcaBuy,
  updateAfterFibSellOrder,
  settleFibSellAndCarryUncoveredBuys,
  updateAfterFibSellFill: settleFibSellAndCarryUncoveredBuys,
  creditFibPartialSell,
  settleFibCancelledSell,
  getFibCycleSold,
  settleCancelledSell,
  getFibonacciCycleInfo,
};
