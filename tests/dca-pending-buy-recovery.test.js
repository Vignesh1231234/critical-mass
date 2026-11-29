// @ts-check
// issue #963 — an accepted DCA market buy must stay owned until its fill is
// known.
//
// placeWithUnknownReconcile used to release the dispatch intent on acceptance,
// and executeDailyBuy then polled the fill. A rejected status read (or an
// exhausted poll) threw out of the cycle before anything was booked: no
// lastRunId, no allocation, no tracked order, no intent — so the next call in
// the same interval bought again, and a buy that did execute was invisible to
// DCA accounting and sell recovery.
//
// These tests drive the real cycle, order manager, placement-intent store and
// state tracker against temporary fund data and a stub adapter. Nothing touches
// a live exchange.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fundPaths = require('../src/fund-paths');
const configUtils = require('../src/config-utils');
const orderManager = require('../src/order-manager');
const dcaState = require('../src/dca-state');
const placementIntents = require('../src/placement-intent-storage');
const adapters = require('../src/adapters');
const logger = require('../src/logger');
const { getRunIdentifier } = require('../src/interval-utils');

const DCA_ENGINE = require.resolve('../src/dca-engine');
const EXCHANGE_ROUTES = require.resolve('../src/routes/exchange-routes');

const EXCHANGE = 'coinbase';
const PAIR = 'BTC-USDC';
const PRICE = 50000;

/** @type {string} */
let tmpDir;
/** @type {Object} */
let originals;
/** @type {Object} */
let fundConfig;
/** @type {typeof import('../src/dca-engine')} */
let dcaEngine;
/** @type {ReturnType<typeof makeExchange>} */
let exchange;

const stateFile = () => path.join(tmpDir, EXCHANGE, PAIR, 'state.json');
const readState = () => JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
const readIntents = () => placementIntents.loadPlacementIntents(EXCHANGE, PAIR);

/** Seed a fund's state.json in the per-fund layout. */
const seedState = (extra = {}) => {
  fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
  fs.writeFileSync(stateFile(), JSON.stringify({
    ...dcaState.createInitialState(fundConfig),
    ...extra,
  }, null, 2));
};

/**
 * A stub exchange whose order-status endpoint can be scripted per test.
 * `statusMode`: 'reject' (outage), 'open' (never terminal), 'filled',
 * 'cancelled' (terminal zero fill).
 */
const makeExchange = () => {
  const ex = {
    statusMode: 'reject',
    placedBuys: /** @type {Array<{productId: string, amount: number}>} */ ([]),
    statusReads: 0,
    adapter: {
      name: EXCHANGE,
      getCurrentPrice: async () => PRICE,
      getAccountBalance: async () => ({ available: 100000, hold: 0 }),
      placeMarketBuy: async (productId, amount) => {
        ex.placedBuys.push({ productId, amount });
        return { success: true, orderId: `buy-${ex.placedBuys.length}`, clientOrderId: `coid-${ex.placedBuys.length}` };
      },
      getOrder: async (orderId) => {
        ex.statusReads += 1;
        if (ex.statusMode === 'reject') throw new Error('503 Service Unavailable');
        if (ex.statusMode === 'open') return { orderId, status: 'OPEN', filledSize: 0, filledValue: 0, averageFilledPrice: 0 };
        if (ex.statusMode === 'cancelled') return { orderId, status: 'CANCELLED', filledSize: 0, filledValue: 0, averageFilledPrice: 0 };
        return { orderId, status: 'FILLED', filledSize: 0.0019, filledValue: 99.5, averageFilledPrice: 52368.42 };
      },
      getOrderFillSummary: async () => ({ totalFees: 0.6, totalRebates: 0.1, netFees: 0.5, fills: [] }),
    },
  };
  return ex;
};

/** Re-require the engine, as a restarted process would. */
const restartEngine = () => {
  delete require.cache[DCA_ENGINE];
  dcaEngine = require('../src/dca-engine');
};

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dca-pending-buy-'));
  exchange = makeExchange();
  fundConfig = {
    productId: PAIR,
    totalAllocation: 1000,
    maxBuyPrice: 200000,
    enabled: true,
    dryRun: false,
    dcaStrategy: 'fixed',
    fibBaseAmount: 10,
    intervalType: 'daily',
    intervalsToSpread: 10,
    minOrderSize: 1,
    holdbackPercent: 10,
    sellMarkupPercent: 2,
    consolidateAfterOrders: 0,
    consolidateInterval: 'never',
  };

  originals = {
    getExchangeDataDir: fundPaths.getExchangeDataDir,
    getFundConfig: configUtils.getFundConfig,
    getDefaultPair: configUtils.getDefaultPair,
    getAdapter: adapters.getAdapter,
    placeSellOrderWithRetry: orderManager.placeSellOrderWithRetry,
    placeFibonacciSellOrder: orderManager.placeFibonacciSellOrder,
    checkFilledOrders: orderManager.checkFilledOrders,
    checkFibonacciSellFill: orderManager.checkFibonacciSellFill,
    saveState: dcaState.saveState,
    logBuy: logger.logBuy,
    logSellOrder: logger.logSellOrder,
    logFibBuy: logger.logFibBuy,
    logFibSellOrder: logger.logFibSellOrder,
    logFibSellFilled: logger.logFibSellFilled,
    buyPoll: { ...orderManager.BUY_FILL_POLL },
    resumePoll: { ...orderManager.PENDING_BUY_RESUME_POLL },
  };

  fundPaths.getExchangeDataDir = (ex) => {
    const dir = path.join(tmpDir, ex);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  configUtils.getDefaultPair = () => PAIR;
  configUtils.getFundConfig = () => ({ ...fundConfig });
  adapters.getAdapter = () => exchange.adapter;

  // Sells are not under test; the buy-side money move and its accounting are.
  orderManager.placeSellOrderWithRetry = async (_config, buyDetails, _adapter, _retries, _scope, options) => {
    const sellOrder = {
      orderId: `sell-for-${buyDetails.orderId}`,
      success: true,
      baseSize: buyDetails.assetAmount * 0.9,
      limitPrice: buyDetails.price * 1.02,
    };
    await options?.onAccepted?.(sellOrder);
    return sellOrder;
  };
  orderManager.placeFibonacciSellOrder = async (_config, cumulativeAsset, avgCostBasis, _prevOrderId, _adapter, _scope, _cycleSold, options) => {
    const placed = {
      sellOrder: { orderId: 'fib-sell-1', success: true, baseSize: cumulativeAsset * 0.9, limitPrice: avgCostBasis * 1.02 },
      sellQuantity: cumulativeAsset * 0.9,
      holdbackAsset: cumulativeAsset * 0.1,
      prevFill: null,
    };
    await options?.onAccepted?.(placed);
    return placed;
  };
  orderManager.checkFilledOrders = async () => [];
  orderManager.BUY_FILL_POLL.delayMs = 0;
  orderManager.PENDING_BUY_RESUME_POLL.delayMs = 0;

  logger.logBuy = () => {};
  logger.logSellOrder = () => {};
  logger.logFibBuy = () => {};
  logger.logFibSellOrder = () => {};
  logger.logFibSellFilled = () => {};

  restartEngine();
});

afterEach(() => {
  fundPaths.getExchangeDataDir = originals.getExchangeDataDir;
  configUtils.getFundConfig = originals.getFundConfig;
  configUtils.getDefaultPair = originals.getDefaultPair;
  adapters.getAdapter = originals.getAdapter;
  orderManager.placeSellOrderWithRetry = originals.placeSellOrderWithRetry;
  orderManager.placeFibonacciSellOrder = originals.placeFibonacciSellOrder;
  orderManager.checkFilledOrders = originals.checkFilledOrders;
  orderManager.checkFibonacciSellFill = originals.checkFibonacciSellFill;
  dcaState.saveState = originals.saveState;
  logger.logBuy = originals.logBuy;
  logger.logSellOrder = originals.logSellOrder;
  logger.logFibBuy = originals.logFibBuy;
  logger.logFibSellOrder = originals.logFibSellOrder;
  logger.logFibSellFilled = originals.logFibSellFilled;
  Object.assign(orderManager.BUY_FILL_POLL, originals.buyPoll);
  Object.assign(orderManager.PENDING_BUY_RESUME_POLL, originals.resumePoll);
  delete require.cache[DCA_ENGINE];
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** Assert the fund booked nothing and still owns exactly `orderId`. */
const assertPendingOnly = (orderId) => {
  const state = readState();
  assert.equal(state.pendingDcaBuy?.orderId, orderId, 'the accepted order must stay owned');
  assert.equal(state.lastRunId, null, 'no guessed booking');
  assert.equal(state.totalAllocated, 0);
  assert.deepEqual(state.orders, []);
};

describe('accepted buy followed by a failed status read (issue #963)', () => {
  it('returns a pending recovery outcome and retains the accepted order durably', async () => {
    seedState();
    const result = await dcaEngine.runIntervalCycle(EXCHANGE, PAIR);

    assert.equal(result.status, 'buy_fill_pending');
    assert.equal(result.pendingBuy.orderId, 'buy-1');
    assert.equal(result.pendingBuy.clientOrderId, 'coid-1');
    assert.equal(result.pendingBuy.runId, getRunIdentifier('daily'));
    assert.equal(result.pendingBuy.requestedUsdc, 100);
    assert.match(result.message, /awaiting fill recovery/);
    assert.match(result.message, /second buy has been withheld/);
    assert.match(result.message, /resumes this same order/);

    assertPendingOnly('buy-1');
    assert.match(readState().pendingDcaBuy.lastError, /503/);
    assert.deepEqual(readIntents(), [], 'ownership moved to the pending record; the dispatch intent is released');
  });

  it('submits no second buy on repeated calls in the same interval or after a restart', async () => {
    seedState();
    await dcaEngine.runIntervalCycle(EXCHANGE, PAIR);
    const second = await dcaEngine.runIntervalCycle(EXCHANGE, PAIR);
    restartEngine();
    const third = await dcaEngine.runIntervalCycle(EXCHANGE, PAIR);

    assert.equal(exchange.placedBuys.length, 1, 'exactly one buy reached the exchange');
    assert.equal(second.status, 'buy_fill_pending');
    assert.equal(third.status, 'buy_fill_pending');
    assert.equal(third.pendingBuy.orderId, 'buy-1');
    assertPendingOnly('buy-1');
    assert.equal(readState().pendingDcaBuy.statusChecks, 3);
  });

  it('keeps an exhausted fill poll recoverable instead of freeing the fund', async () => {
    seedState();
    exchange.statusMode = 'open';
    const first = await dcaEngine.runIntervalCycle(EXCHANGE, PAIR);
    const second = await dcaEngine.runIntervalCycle(EXCHANGE, PAIR);

    assert.equal(first.status, 'buy_fill_pending');
    assert.match(first.error, /no terminal status after 10 attempt/);
    assert.equal(second.status, 'buy_fill_pending');
    assert.equal(exchange.placedBuys.length, 1);
    assertPendingOnly('buy-1');
  });

  it('books the original order once, with actual fill and fees, when status returns (fixed)', async () => {
    seedState();
    await dcaEngine.runIntervalCycle(EXCHANGE, PAIR);
    exchange.statusMode = 'filled';

    const result = await dcaEngine.runIntervalCycle(EXCHANGE, PAIR);

    assert.equal(result.status, 'success');
    assert.equal(result.recoveredPendingBuy.orderId, 'buy-1');
    assert.equal(exchange.placedBuys.length, 1, 'recovery must not buy again for the same interval');
    const state = readState();
    assert.equal(state.pendingDcaBuy, undefined, 'pending retired in the booking save');
    assert.equal(state.totalAllocated, 99.5, 'actual filled value, not the requested amount');
    assert.equal(state.netFees, 0.5);
    assert.equal(state.totalIntervalsRun, 1);
    assert.equal(state.lastRunId, getRunIdentifier('daily'));
    assert.equal(state.orders.length, 1);
    assert.equal(state.orders[0].buyOrderId, 'buy-1');
    assert.equal(state.orders[0].buyQuantity, 0.0019);
    assert.equal(state.orders[0].runId, getRunIdentifier('daily'));
    assert.equal(state.orders[0].status, 'pending', 'the recovered buy is covered by a sell');

    // A gateway restart re-checks every fund: an already-ran interval must not
    // emit trade events, which the notifier would forward to Telegram.
    const { tradeEvents } = require('../src/trade-events');
    const emitted = [];
    const onTrade = (event) => emitted.push(event.type);
    tradeEvents.on('trade', onTrade);
    let again;
    try {
      again = await dcaEngine.runIntervalCycle(EXCHANGE, PAIR);
    } finally {
      tradeEvents.off('trade', onTrade);
    }
    assert.equal(again.status, 'already_ran');
    assert.deepEqual(emitted, []);
    assert.equal(readState().totalAllocated, 99.5, 'never credited twice');
  });

  it('books the original order once when status returns (Fibonacci)', async () => {
    fundConfig.dcaStrategy = 'fibonacci';
    seedState();
    const pending = await dcaEngine.runIntervalCycle(EXCHANGE, PAIR);
    assert.equal(pending.status, 'buy_fill_pending');
    assert.equal(readState().pendingDcaBuy.strategy, 'fibonacci');
    assert.equal(readState().fibPosition, 0, 'no guessed Fibonacci booking');

    exchange.statusMode = 'filled';
    const result = await dcaEngine.runIntervalCycle(EXCHANGE, PAIR);

    assert.equal(result.status, 'success');
    assert.equal(exchange.placedBuys.length, 1);
    const state = readState();
    assert.equal(state.pendingDcaBuy, undefined);
    assert.equal(state.fibPosition, 1);
    assert.equal(state.fibCumulativeAsset, 0.0019);
    assert.equal(state.fibCumulativeCost, 100, 'filled value + net fees');
    assert.equal(state.totalAllocated, 99.5);
    assert.equal(state.lastRunId, getRunIdentifier('daily'));
    assert.equal(state.fibActiveSellOrderId, 'fib-sell-1');
    assert.deepEqual(state.bookedDcaBuyOrderIds, ['buy-1']);
  });

  it('books a buy recovered in a later interval under its ORIGINAL interval', async () => {
    seedState({
      pendingDcaBuy: {
        orderId: 'old-buy', clientOrderId: 'coid-old', requestedUsdc: 100,
        runId: 'daily-2000-01-01', intervalType: 'daily', strategy: 'fixed',
        acceptedAt: '2000-01-01T00:00:00.000Z', statusChecks: 2, lastError: '503',
      },
    });
    exchange.statusMode = 'filled';
    // Keep the current interval from buying so the recovered booking is observable.
    fundConfig.maxBuyPrice = 1;

    const result = await dcaEngine.runIntervalCycle(EXCHANGE, PAIR);

    assert.equal(result.status, 'price_too_high');
    assert.equal(exchange.placedBuys.length, 0);
    const state = readState();
    assert.equal(state.pendingDcaBuy, undefined);
    assert.equal(state.lastRunId, 'daily-2000-01-01');
    assert.equal(state.orders[0].runId, 'daily-2000-01-01');
    assert.equal(state.orders[0].buyOrderId, 'old-buy');
    assert.equal(state.orders[0].status, 'pending', 'the recovered buy\'s live sell is persisted');
    assert.equal(state.orders[0].orderId, 'sell-for-old-buy');
  });

  it('persists the replacement Fibonacci sell when an earlier-interval recovery is followed by a skip', async () => {
    fundConfig.dcaStrategy = 'fibonacci';
    seedState({
      fibPosition: 0, fibCumulativeAsset: 0, fibCumulativeCost: 0, fibActiveSellOrderId: null, fibCycleStartTime: null,
      pendingDcaBuy: { orderId: 'old-buy', runId: 'daily-2000-01-01', requestedUsdc: 100, strategy: 'fibonacci' },
    });
    exchange.statusMode = 'filled';
    fundConfig.maxBuyPrice = 1;

    const result = await dcaEngine.runIntervalCycle(EXCHANGE, PAIR);

    assert.equal(result.status, 'price_too_high');
    const state = readState();
    assert.equal(state.pendingDcaBuy, undefined);
    assert.equal(state.fibActiveSellOrderId, 'fib-sell-1', 'the live consolidated sell is tracked on disk');
    assert.equal(state.fibPosition, 1);
    assert.equal(state.lastRunId, 'daily-2000-01-01');
  });

  it('releases a confirmed terminal zero-fill order without fabricating a purchase', async () => {
    seedState();
    await dcaEngine.runIntervalCycle(EXCHANGE, PAIR);
    exchange.statusMode = 'cancelled';
    // A fresh buy after the release must itself complete for the cycle to finish.
    let reads = 0;
    const getOrder = exchange.adapter.getOrder;
    exchange.adapter.getOrder = async (orderId) => {
      reads += 1;
      if (orderId === 'buy-2') exchange.statusMode = 'filled';
      return getOrder(orderId);
    };

    const result = await dcaEngine.runIntervalCycle(EXCHANGE, PAIR);

    assert.ok(reads > 0);
    assert.equal(result.status, 'success');
    assert.equal(exchange.placedBuys.length, 2, 'the released interval may buy');
    const state = readState();
    assert.equal(state.pendingDcaBuy, undefined);
    assert.deepEqual(state.orders.map(o => o.buyOrderId), ['buy-2'], 'buy-1 was never booked');
  });

  it('treats a first-poll terminal zero fill as a definitive non-purchase and releases ownership', async () => {
    seedState();
    exchange.statusMode = 'cancelled';
    await assert.rejects(() => dcaEngine.runIntervalCycle(EXCHANGE, PAIR), /was CANCELLED/);
    const state = readState();
    assert.equal(state.pendingDcaBuy, undefined);
    assert.equal(state.totalAllocated, 0);
    assert.deepEqual(readIntents(), []);
  });
});

describe('handoff and bookkeeping failure boundaries (issue #963)', () => {
  it('a failed accepted-buy handoff leaves a blocking dispatch intent, never a rejection', async () => {
    seedState();
    let saves = 0;
    dcaState.saveState = (...args) => {
      saves += 1;
      if (saves === 1) throw new Error('ENOSPC: no space left on device');
      return originals.saveState(...args);
    };

    const result = await dcaEngine.runIntervalCycle(EXCHANGE, PAIR);

    assert.equal(result.status, 'placement_unresolved');
    assert.equal(result.orderId, 'buy-1');
    assert.match(result.message, /accepted by the exchange/);
    assert.equal(exchange.statusReads, 0, 'the fill is not polled without an owner');

    const intents = readIntents();
    assert.equal(intents.length, 1);
    assert.equal(intents[0].status, 'unresolved');
    assert.equal(intents[0].orderId, 'buy-1');
    assert.equal(intents[0].clientOrderId, 'coid-1');
    assert.equal(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR).length, 1);

    const again = await dcaEngine.runIntervalCycle(EXCHANGE, PAIR);
    assert.equal(again.status, 'placement_unresolved');
    assert.equal(exchange.placedBuys.length, 1, 'no replacement buy');
  });

  it('a failure during final bookkeeping neither double-credits nor buys again', async () => {
    seedState();
    await dcaEngine.runIntervalCycle(EXCHANGE, PAIR);
    exchange.statusMode = 'filled';

    dcaState.saveState = () => { throw new Error('EIO: i/o error'); };
    await assert.rejects(() => dcaEngine.runIntervalCycle(EXCHANGE, PAIR), /EIO/);
    dcaState.saveState = originals.saveState;
    assertPendingOnly('buy-1');

    restartEngine();
    const result = await dcaEngine.runIntervalCycle(EXCHANGE, PAIR);
    assert.equal(result.status, 'success');
    const state = readState();
    assert.equal(state.totalAllocated, 99.5);
    assert.equal(state.orders.length, 1);
    assert.equal(exchange.placedBuys.length, 1);
  });

  it('a pending record for an already-booked buy is retired without a second credit', async () => {
    const config = { ...fundConfig };
    const booked = dcaState.createInitialState(config);
    dcaState.bookDcaBuy(booked, {
      orderId: 'old-buy', price: 52368.42, assetAmount: 0.0019, usdcAmount: 99.5, fees: 0.6, rebates: 0.1, netFees: 0.5,
    }, config, { strategy: 'fixed', runId: 'daily-2000-01-01' });
    booked.orders[0].status = 'pending';
    // A stale pending record for the same order (as if retiring it had been lost).
    seedState({ ...booked, pendingDcaBuy: { orderId: 'old-buy', runId: 'daily-2000-01-01', requestedUsdc: 100 } });
    exchange.statusMode = 'filled';

    const result = await dcaEngine.runIntervalCycle(EXCHANGE, PAIR);

    assert.equal(result.status, 'success');
    const state = readState();
    assert.equal(state.pendingDcaBuy, undefined);
    assert.equal(state.orders.filter(o => o.buyOrderId === 'old-buy').length, 1, 'never booked twice');
    assert.equal(state.totalAllocated, 199, 'the old buy once + this interval\'s new buy');
    assert.equal(exchange.placedBuys.length, 1);
  });
});

describe('dca-state pending-buy helpers (issue #963)', () => {
  const config = { productId: PAIR, totalAllocation: 1000, intervalsToSpread: 10, intervalType: 'daily', holdbackPercent: 10 };
  const fill = { orderId: 'b1', price: 50000, assetAmount: 0.002, usdcAmount: 100, fees: 0.2, rebates: 0, netFees: 0.2 };

  it('bookDcaBuy books once and retires the pending record in the same mutation', () => {
    const state = dcaState.createInitialState(config);
    dcaState.recordPendingDcaBuy(state, { orderId: 'b1', requestedUsdc: 100, runId: 'daily-x' });

    assert.equal(dcaState.bookDcaBuy(state, fill, config, { strategy: 'fixed', runId: 'daily-x' }), true);
    assert.equal(state.pendingDcaBuy, undefined);
    assert.equal(state.lastRunId, 'daily-x');
    assert.equal(state.totalAllocated, 100);

    assert.equal(dcaState.bookDcaBuy(state, fill, config, { strategy: 'fixed', runId: 'daily-x' }), false);
    assert.equal(state.totalAllocated, 100);
    assert.equal(state.orders.length, 1);
  });

  it('recognises buys booked before the booked-id history existed', () => {
    const state = dcaState.createInitialState(config);
    dcaState.recordBuyFill(state, fill, config);
    delete state.bookedDcaBuyOrderIds;
    assert.equal(dcaState.isDcaBuyBooked(state, 'b1'), true);
  });

  it('a retained intent blocks this process even while its row reads as our own dispatch', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'retain-intent-'));
    const prev = fundPaths.getExchangeDataDir;
    fundPaths.getExchangeDataDir = () => tmp;
    try {
      const intent = placementIntents.recordPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action: 'dca_buy' });
      assert.equal(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR).length, 0, 'own in-flight dispatch does not block');
      placementIntents.retainPlacementIntentInProcess(intent.id);
      assert.equal(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR).length, 1);
      placementIntents.resolvePlacementIntent(EXCHANGE, PAIR, intent.id);
      assert.equal(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR).length, 0);
    } finally {
      fundPaths.getExchangeDataDir = prev;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('explicit pending buy recovery never places a new buy', () => {
  const seedPending = (extra = {}) => seedState({
    pendingDcaBuy: { orderId: 'old-buy', runId: 'daily-2000-01-01', requestedUsdc: 100, strategy: fundConfig.dcaStrategy },
    ...extra,
  });

  for (const strategy of ['fixed', 'fibonacci']) {
    it(`recovers an older ${strategy} buy while automation is paused, then safely repeats`, async () => {
      fundConfig.dcaStrategy = strategy;
      fundConfig.enabled = false;
      seedPending();
      exchange.statusMode = 'filled';
      const result = await dcaEngine.resumePendingBuy(EXCHANGE, PAIR, 'old-buy');
      assert.equal(result.success, true);
      assert.equal(result.status, 'buy_recovered');
      assert.equal(exchange.placedBuys.length, 0);
      assert.equal(readState().pendingDcaBuy, undefined);
      assert.equal(readState().totalAllocated, 99.5);
      assert.equal(readState().lastRunId, 'daily-2000-01-01');
      assert.equal(strategy === 'fixed' ? readState().orders[0].orderId : readState().fibActiveSellOrderId,
        strategy === 'fixed' ? 'sell-for-old-buy' : 'fib-sell-1');
      const again = await dcaEngine.resumePendingBuy(EXCHANGE, PAIR, 'old-buy');
      assert.equal(again.status, 'no_pending_buy');
      assert.equal(exchange.placedBuys.length, 0);
      assert.equal(readState().totalAllocated, 99.5);
    });
  }

  it('releases a zero-fill cancelled order without making its replacement buy', async () => {
    seedPending();
    exchange.statusMode = 'cancelled';
    const result = await dcaEngine.resumePendingBuy(EXCHANGE, PAIR, 'old-buy');
    assert.equal(result.success, true);
    assert.equal(readState().pendingDcaBuy, undefined);
    assert.equal(readState().totalAllocated, 0);
    assert.equal(exchange.placedBuys.length, 0);
  });

  it('settles a filled Fibonacci sell before covering all carried and recovered buys', async () => {
    fundConfig.dcaStrategy = 'fibonacci';
    seedPending({
      fibCumulativeAsset: 0.003, fibCumulativeCost: 150, fibPosition: 2,
      fibSellOrderCoveredAsset: 0.002, fibSellOrderCoveredCost: 100, fibSellOrderCoveredPosition: 1,
      fibActiveSellOrderId: 'filled-prior-sell', fibPendingHoldback: 0,
    });
    exchange.statusMode = 'filled';
    orderManager.checkFibonacciSellFill = async id => {
      assert.equal(id, 'filled-prior-sell');
      return { filledSize: 0.002, fillValue: 110, netProceeds: 110 };
    };
    const sells = [];
    const placeSell = orderManager.placeFibonacciSellOrder;
    orderManager.placeFibonacciSellOrder = async (...args) => { sells.push(args); return placeSell(...args); };
    const result = await dcaEngine.resumePendingBuy(EXCHANGE, PAIR, 'old-buy');
    assert.equal(result.success, true);
    assert.equal(sells.length, 1);
    assert.equal(sells[0][1], 0.001 + 0.0019, 'carry the uncovered buy as well as the recovered fill');
    assert.equal(sells[0][3], null, 'the completed sell was settled before replacement');
    assert.equal(readState().fibSellOrderCoveredAsset, 0.001 + 0.0019);
    assert.equal(readState().fibSellOrderCoveredCost, 150, 'carry 50 cost and recover 100 including fees');
    assert.equal(exchange.placedBuys.length, 0);
  });

  it('retains an unresolved order across a restart with the same visible identity', async () => {
    seedPending();
    const first = await dcaEngine.resumePendingBuy(EXCHANGE, PAIR, 'old-buy');
    restartEngine();
    const second = await dcaEngine.resumePendingBuy(EXCHANGE, PAIR, 'old-buy');
    assert.equal(first.status, 'buy_fill_pending');
    assert.equal(second.pendingBuy.orderId, 'old-buy');
    assert.equal(readState().pendingDcaBuy.statusChecks, 2);
    assert.equal(exchange.placedBuys.length, 0);
  });

  it('rejects stale/missing identities and Dry Run before reading an exchange order', async () => {
    seedPending();
    for (const id of [undefined, '', 'different-buy']) {
      const result = await dcaEngine.resumePendingBuy(EXCHANGE, PAIR, id);
      assert.equal(result.success, false);
      if (id) assert.equal(result.pendingBuy.orderId, 'old-buy');
    }
    fundConfig.dryRun = true;
    assert.equal((await dcaEngine.resumePendingBuy(EXCHANGE, PAIR, 'old-buy')).status, 'recovery_blocked');
    assert.equal(exchange.statusReads, 0);
    assert.equal(exchange.placedBuys.length, 0);
    assert.equal(readState().pendingDcaBuy.orderId, 'old-buy');
  });

  it('retains placement and interrupted-import guards', async () => {
    seedPending();
    const intent = placementIntents.recordPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action: 'dca_buy' });
    placementIntents.retainPlacementIntentInProcess(intent.id);
    const result = await dcaEngine.resumePendingBuy(EXCHANGE, PAIR, 'old-buy');
    assert.equal(result.status, 'placement_unresolved');
    assert.equal(result.intentId, intent.id);
    placementIntents.resolvePlacementIntent(EXCHANGE, PAIR, intent.id);
    fs.writeFileSync(path.join(tmpDir, EXCHANGE, PAIR, '.dca-import-journal.json'), '{}');
    assert.equal((await dcaEngine.resumePendingBuy(EXCHANGE, PAIR, 'old-buy')).status, 'import_recovery_pending');
    assert.equal(exchange.statusReads, 0);
  });

  it('reports booked capital separately when its covering sell fails', async () => {
    seedPending();
    exchange.statusMode = 'filled';
    orderManager.placeSellOrderWithRetry = async () => { throw new Error('cover rejected'); };
    const result = await dcaEngine.resumePendingBuy(EXCHANGE, PAIR, 'old-buy');
    assert.equal(result.status, 'sell_placement_failed');
    assert.equal(result.recoveredPendingBuy, true);
    assert.equal(readState().pendingDcaBuy, undefined);
    assert.equal(readState().orders[0].status, 'sell_failed');
    assert.equal(readState().totalAllocated, 99.5);
    assert.equal(exchange.placedBuys.length, 0);
  });

  it('serializes two simultaneous recovery attempts and books once', async () => {
    seedPending();
    exchange.statusMode = 'filled';
    const results = await Promise.all([
      dcaEngine.resumePendingBuy(EXCHANGE, PAIR, 'old-buy'),
      dcaEngine.resumePendingBuy(EXCHANGE, PAIR, 'old-buy'),
    ]);
    assert.deepEqual(results.map(r => r.status), ['buy_recovered', 'no_pending_buy']);
    assert.equal(readState().orders.length, 1);
    assert.equal(readState().totalAllocated, 99.5);
    assert.equal(exchange.placedBuys.length, 0);
  });
});

describe('trade endpoints distinguish pending recovery from rejection (issue #963)', () => {
  const createFakeApp = () => {
    const handlers = {};
    const register = (method) => (route, handler) => { handlers[`${method} ${route}`] = handler; };
    return { handlers, get: register('GET'), put: register('PUT'), patch: register('PATCH'), post: register('POST'), delete: register('DELETE') };
  };
  const invoke = async (app, key, req = {}) => {
    const res = {
      statusCode: 200, body: null,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return this; },
    };
    await app.handlers[key]({ body: {}, params: {}, query: {}, ...req }, res);
    return res;
  };

  /** Register a route module with runIntervalCycle stubbed to `result`. */
  const withStubbedCycle = (routesPath, result, entryPoint = 'runIntervalCycle', calls = []) => {
    const engine = require('../src/dca-engine');
    const saved = { run: engine[entryPoint], getGlobalConfig: configUtils.getGlobalConfig, resolveConfiguredPair: configUtils.resolveConfiguredPair };
    engine[entryPoint] = async (...args) => { calls.push(args); return { pair: PAIR, ...result }; };
    configUtils.getGlobalConfig = () => ({ ...saved.getGlobalConfig(), simpleDcaEnabled: true });
    configUtils.resolveConfiguredPair = () => ({ pair: PAIR, error: null });
    delete require.cache[routesPath];
    delete require.cache[require.resolve('../src/routes/route-utils')];
    const app = createFakeApp();
    require(routesPath)(app, {
      exchangeIPCMap: {},
      parseTSV: () => [],
      calculateCostBasis: () => ({}),
      getNextTradeInfo: () => ({}),
    });
    return {
      app,
      restore: () => {
        engine[entryPoint] = saved.run;
        configUtils.getGlobalConfig = saved.getGlobalConfig;
        configUtils.resolveConfiguredPair = saved.resolveConfiguredPair;
        delete require.cache[routesPath];
        delete require.cache[require.resolve('../src/routes/route-utils')];
      },
    };
  };

  const pending = {
    status: 'buy_fill_pending',
    pendingBuy: { orderId: 'buy-1', runId: 'daily-x' },
    message: 'Buy order buy-1 (interval daily-x) was accepted by the exchange … awaiting fill recovery and a second buy has been withheld.',
  };

  for (const [name, result, status] of [
    ['pending', pending, 202],
    ['settled', { success: true, status: 'buy_recovered' }, 200],
    ['stale identity', { success: false, status: 'pending_buy_changed', pendingBuy: { orderId: 'new-buy' } }, 409],
    ['blocked', { status: 'placement_unresolved', intentId: 'blocking-intent' }, 409],
  ]) {
    it(`POST resume-pending-buy forwards fund and order identity and reports ${name}`, async () => {
      const calls = [];
      const { app, restore } = withStubbedCycle(EXCHANGE_ROUTES, result, 'resumePendingBuy', calls);
      try {
        const res = await invoke(app, 'POST /api/:exchange/resume-pending-buy', {
          params: { exchange: EXCHANGE }, query: { pair: PAIR }, body: { orderId: 'buy-1' },
        });
        assert.equal(res.statusCode, status);
        assert.deepEqual(calls, [[EXCHANGE, PAIR, 'buy-1']]);
        assert.equal(res.body.status, result.status);
        if (result.pendingBuy) assert.deepEqual(res.body.pendingBuy, result.pendingBuy);
      } finally { restore(); }
    });
  }

  it('POST resume-pending-buy rejects malformed input before entering the engine', async () => {
    const calls = [];
    const { app, restore } = withStubbedCycle(EXCHANGE_ROUTES, {}, 'resumePendingBuy', calls);
    try {
      for (const orderId of [undefined, '', ' ', 123, 'x'.repeat(201)]) {
        const res = await invoke(app, 'POST /api/:exchange/resume-pending-buy', {
          params: { exchange: EXCHANGE }, body: { orderId },
        });
        assert.equal(res.statusCode, 400);
      }
      assert.equal(calls.length, 0);
    } finally { restore(); }
  });

  it(`POST /api/:exchange/trade answers 202 with the pending order and recovery message`, async () => {
    const { app, restore } = withStubbedCycle(EXCHANGE_ROUTES, pending);
    try {
      const res = await invoke(app, 'POST /api/:exchange/trade', {
        params: { exchange: EXCHANGE },
      });
      assert.equal(res.statusCode, 202);
      assert.equal(res.body.status, 'buy_fill_pending');
      assert.equal(res.body.pendingBuy.orderId, 'buy-1');
      assert.match(res.body.message, /awaiting fill recovery/);
    } finally {
      restore();
    }
  });

  it(`POST /api/:exchange/trade keeps 200 for a completed cycle`, async () => {
    const { app, restore } = withStubbedCycle(EXCHANGE_ROUTES, { status: 'success' });
    try {
      const res = await invoke(app, 'POST /api/:exchange/trade', {
        params: { exchange: EXCHANGE },
      });
      assert.equal(res.statusCode, 200);
    } finally {
      restore();
    }
  });
});
