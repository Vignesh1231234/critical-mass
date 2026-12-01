// @ts-check
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { reconcileAwaitingSells } = require('../src/dca-engine');
const { createInitialState, recordBuyFill, getPendingOrders } = require('../src/dca-state');
const dcaState = require('../src/dca-state');
const placementIntents = require('../src/placement-intent-storage');
const fundPaths = require('../src/fund-paths');
const configUtils = require('../src/config-utils');
const orderManager = require('../src/order-manager');
const adapters = require('../src/adapters');
const logger = require('../src/logger');
const { useVirtualClock } = require('./virtual-clock');

// ---------------------------------------------------------------------------
// issue #129 — recover durable 'awaiting_sell' rows after a crash between the
// buy-save (recordBuyFill, issue #106) and sell placement. Such rows are
// invisible to getPendingOrders (status filter) and previously had no recovery
// path. reconcileAwaitingSells, run at the top of the cycle before any new buy,
// re-attempts the sell via the same placeSellOrderWithRetry path and either
// promotes the row to 'pending' (sell placed) or marks it 'sell_failed'.
// ---------------------------------------------------------------------------

const config = {
  productId: 'BTC-USD',
  totalAllocation: 6000,
  intervalsToSpread: 60,
  intervalType: 'daily',
  holdbackPercent: 10,
  sellMarkupPercent: 5,
};

const makeBuy = (orderId) => ({
  orderId,
  assetAmount: 0.001,
  price: 100000,
  usdcAmount: 100,
  fees: 0.1,
  rebates: 0,
  netFees: 0.1,
});

// Build a state that has only durable awaiting_sell rows — the exact footprint
// a crash between recordBuyFill+saveState and attachSellOrder would leave.
const stateWithAwaitingSells = (buyOrderIds) => {
  const state = createInitialState(config);
  for (const id of buyOrderIds) {
    recordBuyFill(state, makeBuy(id), config);
  }
  // recordBuyFill leaves every row as awaiting_sell (no sell attached yet)
  assert.equal(state.orders.every(o => o.status === 'awaiting_sell'), true);
  return state;
};

describe('reconcileAwaitingSells (issue #129)', () => {
  it('no awaiting_sell rows → no-op, no adapter calls', async () => {
    const state = createInitialState(config);
    let placeCalls = 0;
    const adapter = {
      getCurrentPrice: async () => { placeCalls++; return 100000; },
      placeLimitSell: async () => { placeCalls++; return { success: true, orderId: 's' }; },
    };

    const result = await reconcileAwaitingSells(state, config, adapter, 'coinbase');
    assert.deepEqual(result, { recovered: 0, failed: 0 });
    assert.equal(placeCalls, 0);
  });

  it('places the sell for an orphaned awaiting_sell row and promotes it to pending', async () => {
    const state = stateWithAwaitingSells(['buy-1']);
    const calls = [];
    const adapter = {
      getCurrentPrice: async () => 100000,
      placeLimitSell: async (productId, size, price) => {
        calls.push({ productId, size, price });
        return { success: true, orderId: 'sell-1', baseSize: size, limitPrice: price };
      },
    };

    const result = await reconcileAwaitingSells(state, config, adapter, 'coinbase');

    assert.deepEqual(result, { recovered: 1, failed: 0 });
    assert.equal(calls.length, 1);
    // sell quantity = buyQuantity * (1 - holdback%) = 0.001 * 0.9
    assert.ok(Math.abs(calls[0].size - 0.0009) < 1e-9);
    // sell price = buyPrice * (1 + markup%) = 100000 * 1.05
    assert.ok(calls[0].price > 100000);

    const order = state.orders[0];
    assert.equal(order.status, 'pending');
    assert.equal(order.orderId, 'sell-1');
    assert.equal(getPendingOrders(state).length, 1);
    // outstanding sell totals committed by attachSellOrder
    assert.ok(Math.abs(state.outstandingOrdersAsset - 0.0009) < 1e-9);
  });

  it('sizes the recovery sell from the row, not a since-changed holdbackPercent', async () => {
    const state = stateWithAwaitingSells(['buy-1']);
    const sizes = [];
    const adapter = {
      getCurrentPrice: async () => 100000,
      placeLimitSell: async (productId, size, price) => {
        sizes.push(size);
        return { success: true, orderId: 'sell-1', baseSize: size, limitPrice: price };
      },
    };

    await reconcileAwaitingSells(state, { ...config, holdbackPercent: 50 }, adapter, 'coinbase');

    assert.ok(Math.abs(sizes[0] - state.orders[0].sellQuantity) < 1e-12);
    assert.ok(Math.abs(state.outstandingOrdersAsset - sizes[0]) < 1e-12);
  });

  it('marks the row sell_failed when placement keeps failing', async (t) => {
    const clock = useVirtualClock(t); // placeSellOrderWithRetry waits PLACEMENT_RETRY_DELAY_MS between attempts
    const state = stateWithAwaitingSells(['buy-1']);
    const adapter = {
      getCurrentPrice: async () => 100000,
      placeLimitSell: async () => ({ success: false, errorMessage: 'exchange 500' }),
    };

    const result = await clock.run(reconcileAwaitingSells(state, config, adapter, 'coinbase'));

    assert.deepEqual(result, { recovered: 0, failed: 1 });
    const order = state.orders[0];
    assert.equal(order.status, 'sell_failed');
    assert.ok(order.sellFailedReason);
    assert.ok(order.sellFailedAt);
    // No phantom sell committed
    assert.equal(state.outstandingOrdersAsset, 0);
    assert.equal(getPendingOrders(state).length, 0);
  });

  it('reconciles each row independently — one recovers, one fails', async (t) => {
    const clock = useVirtualClock(t);
    const state = stateWithAwaitingSells(['buy-ok', 'buy-bad']);
    const adapter = {
      getCurrentPrice: async () => 100000,
      placeLimitSell: async (productId, size, price) => {
        // Fail only the second buy's recovery by toggling on call order
        return adapter._calls++ === 0
          ? { success: true, orderId: 'sell-ok', baseSize: size, limitPrice: price }
          : { success: false, errorMessage: 'rejected' };
      },
      _calls: 0,
    };

    const result = await clock.run(reconcileAwaitingSells(state, config, adapter, 'coinbase'));

    assert.equal(result.recovered, 1);
    assert.equal(result.failed, 1);
    const ok = state.orders.find(o => o.buyOrderId === 'buy-ok');
    const bad = state.orders.find(o => o.buyOrderId === 'buy-bad');
    assert.equal(ok.status, 'pending');
    assert.equal(bad.status, 'sell_failed');
  });
});

// ---------------------------------------------------------------------------
// issue #1035 — a 'sell_failed' row is terminal for the automatic paths:
// reconcileAwaitingSells selects only awaiting_sell and pending-order sync only
// pending, so a real bought quantity sat with no tracked sell and no operator
// exit. retryFailedSell finishes the ORIGINAL buy's sell without buying,
// booking or crediting again, and refuses whenever an earlier sell for the fund
// may be live.
//
// These drive the real engine, order manager (placeSellOrderWithRetry and the
// durable placement-intent funnel) and state tracker against temporary fund
// data and a stub adapter. Nothing touches a live exchange.
// ---------------------------------------------------------------------------

const DCA_ENGINE = require.resolve('../src/dca-engine');
const EXCHANGE = 'coinbase';
const PAIR = 'BTC-USDC';
const PRICE = 50000;

describe('retryFailedSell (issue #1035)', () => {
  /** @type {string} */
  let tmpDir;
  /** @type {Object} */
  let originals;
  /** @type {Object} */
  let fundConfig;
  /** @type {any} */
  let engine;
  /** @type {any} */
  let ex;

  const stateFile = () => path.join(tmpDir, EXCHANGE, PAIR, 'state.json');
  const readState = () => JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
  const writeState = (state) => fs.writeFileSync(stateFile(), JSON.stringify(state, null, 2));
  const readIntents = () => placementIntents.loadPlacementIntents(EXCHANGE, PAIR);
  /** Re-require the engine, as a restarted process would. */
  const restartEngine = () => {
    delete require.cache[DCA_ENGINE];
    engine = require('../src/dca-engine');
  };

  /**
   * Stub exchange. `sellMode`: 'reject' (definitive), 'accept', or 'unknown'
   * (ambiguous POST carrying a client id). `lookup`: what a client-order-id
   * lookup returns — 'throw', null (absent) or an order object.
   */
  const makeExchange = () => {
    const stub = {
      sellMode: 'reject',
      lookup: /** @type {any} */ ('throw'),
      /** @type {Promise<void>|null} */
      sellGate: null,
      placedBuys: 0,
      sellAttempts: /** @type {Array<{size: number, price: number}>} */ ([]),
      acceptedSells: 0,
      adapter: {
        name: EXCHANGE,
        getCurrentPrice: async () => PRICE,
        getAccountBalance: async () => ({ available: 100000, hold: 0 }),
        placeMarketBuy: async () => {
          stub.placedBuys += 1;
          return { success: true, orderId: `buy-${stub.placedBuys}`, clientOrderId: `buy-coid-${stub.placedBuys}` };
        },
        getOrder: async (orderId) => {
          if (orderId === 'sell-live') {
            if (stub.lookup === 'throw') throw new Error('lookup 503');
            return stub.lookup;
          }
          return { orderId, status: 'FILLED', filledSize: 0.002, filledValue: 100, averageFilledPrice: PRICE };
        },
        getOrderFillSummary: async () => ({ totalFees: 0.5, totalRebates: 0, netFees: 0.5, fills: [] }),
        placeLimitSell: async (_productId, size, price) => {
          stub.sellAttempts.push({ size, price });
          if (stub.sellGate) await stub.sellGate;
          if (stub.sellMode === 'accept') {
            stub.acceptedSells += 1;
            return { success: true, orderId: `sell-${stub.acceptedSells}`, baseSize: size, limitPrice: price };
          }
          if (stub.sellMode === 'unknown') {
            const err = /** @type {any} */ (new Error('socket hang up'));
            err.unknownOutcome = true;
            err.clientOrderId = `sell-coid-${stub.sellAttempts.length}`;
            throw err;
          }
          return { success: false, errorMessage: 'INSUFFICIENT_FUND' };
        },
        findOrderByClientOrderId: async () => {
          if (stub.lookup === 'throw') throw new Error('lookup 503');
          return stub.lookup;
        },
      },
    };
    return stub;
  };

  /** Run a live cycle whose buy fills and whose covering sell fails. */
  const buyWithFailedSell = async (sellMode = 'reject') => {
    ex.sellMode = sellMode;
    const result = await engine.runIntervalCycle(EXCHANGE, PAIR);
    assert.equal(result.status, 'sell_placement_failed', JSON.stringify(result));
    const [row] = readState().orders;
    assert.equal(row.status, 'sell_failed');
    return row;
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dca-sell-retry-'));
    ex = makeExchange();
    fundConfig = {
      productId: PAIR,
      totalAllocation: 1000,
      maxBuyPrice: 200000,
      enabled: true,
      dryRun: false,
      dcaStrategy: 'fixed',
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
      checkFilledOrders: orderManager.checkFilledOrders,
      buyPoll: { ...orderManager.BUY_FILL_POLL },
      logBuy: logger.logBuy,
      logSellOrder: logger.logSellOrder,
      setTimeout: global.setTimeout,
    };
    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(tmpDir, exchange);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    configUtils.getDefaultPair = () => PAIR;
    configUtils.getFundConfig = () => ({ ...fundConfig });
    adapters.getAdapter = () => ex.adapter;
    orderManager.checkFilledOrders = async () => [];
    orderManager.BUY_FILL_POLL.delayMs = 0;
    logger.logBuy = () => {};
    logger.logSellOrder = () => {};
    // placeSellOrderWithRetry and the reconcile lookup back off with real
    // timers between attempts; collapse them so failure paths stay fast.
    const realSetTimeout = originals.setTimeout;
    // @ts-ignore — test-only shim
    global.setTimeout = (fn, _ms, ...args) => realSetTimeout(fn, 0, ...args);

    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    writeState(dcaState.createInitialState(fundConfig));
    restartEngine();
  });

  afterEach(() => {
    global.setTimeout = originals.setTimeout;
    fundPaths.getExchangeDataDir = originals.getExchangeDataDir;
    configUtils.getFundConfig = originals.getFundConfig;
    configUtils.getDefaultPair = originals.getDefaultPair;
    adapters.getAdapter = originals.getAdapter;
    orderManager.checkFilledOrders = originals.checkFilledOrders;
    Object.assign(orderManager.BUY_FILL_POLL, originals.buyPoll);
    logger.logBuy = originals.logBuy;
    logger.logSellOrder = originals.logSellOrder;
    delete require.cache[DCA_ENGINE];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('failure -> cold reload -> retry covers the original buy once, without buying or crediting again', async () => {
    const row = await buyWithFailedSell();
    const booked = readState();
    assert.match(row.sellFailedReason, /INSUFFICIENT_FUND/);

    // The automatic paths leave the row alone: that is the bug being fixed.
    restartEngine();
    const status = await engine.checkStatus(EXCHANGE, PAIR);
    assert.equal(status.state.pendingOrders, 0);
    assert.equal(status.state.failedSells.length, 1, 'the failed step stays visible after reload');
    assert.equal(status.state.failedSells[0].buyOrderId, row.buyOrderId);
    assert.equal(status.state.failedSells[0].buyQuantity, row.buyQuantity);
    assert.match(status.state.failedSells[0].sellFailedReason, /INSUFFICIENT_FUND/);

    ex.sellMode = 'accept';
    const attemptsBefore = ex.sellAttempts.length;
    const result = await engine.retryFailedSell(EXCHANGE, PAIR, row.buyOrderId);

    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(result.pair, PAIR);
    assert.equal(result.sellOrder.orderId, 'sell-1');
    assert.equal(ex.sellAttempts.length - attemptsBefore, 1, 'exactly one sell placed');
    assert.equal(ex.placedBuys, 1, 'no new buy');
    assert.ok(Math.abs(ex.sellAttempts.at(-1).size - row.sellQuantity) < 1e-12, 'sells the original buy quantity less holdback');

    const after = readState();
    const covered = after.orders.find(o => o.buyOrderId === row.buyOrderId);
    assert.equal(after.orders.length, 1);
    assert.equal(covered.status, 'pending');
    assert.equal(covered.orderId, 'sell-1');
    assert.equal(covered.sellFailedReason, undefined);
    assert.equal(covered.sellRetryCount, 1);
    assert.ok(Math.abs(after.outstandingOrdersAsset - row.sellQuantity) < 1e-12, 'sell accounting restored');
    assert.ok(Math.abs(after.outstandingOrdersUSDC - row.sellQuantity * covered.sellPrice) < 1e-9);
    // Booking is untouched: nothing credited, no interval advanced.
    for (const key of ['totalAllocated', 'usdcFundSize', 'assetReserves', 'lastRunId', 'totalIntervalsRun', 'bookedDcaBuyOrderIds']) {
      assert.deepEqual(after[key], booked[key], `${key} must not change`);
    }
    assert.deepEqual(readIntents(), []);

    const again = await engine.retryFailedSell(EXCHANGE, PAIR, row.buyOrderId);
    assert.equal(again.success, false);
    assert.equal(again.code, 'not_failed');
    assert.equal(ex.sellAttempts.length - attemptsBefore, 1, 'a covered buy is never sold twice');
  });

  it('a rejected retry keeps the row sell_failed with its new reason, and it stays retryable', async () => {
    const row = await buyWithFailedSell();
    ex.sellMode = 'reject';

    const rejected = await engine.retryFailedSell(EXCHANGE, PAIR, row.buyOrderId);
    assert.equal(rejected.success, false);
    assert.equal(rejected.code, 'sell_rejected');
    let stored = readState().orders[0];
    assert.equal(stored.status, 'sell_failed');
    assert.match(stored.sellFailedReason, /INSUFFICIENT_FUND/);
    assert.equal(stored.sellPlacementUnresolved, undefined, 'a definitive rejection is not an unknown outcome');
    assert.equal(readState().outstandingOrdersAsset, 0);

    ex.sellMode = 'accept';
    const ok = await engine.retryFailedSell(EXCHANGE, PAIR, row.buyOrderId);
    assert.equal(ok.success, true, JSON.stringify(ok));
    stored = readState().orders[0];
    assert.equal(stored.status, 'pending');
    assert.equal(stored.sellRetryCount, 2);
  });

  it('an unknown-outcome sell blocks retry until it is ruled out, then a later retry succeeds', async () => {
    // The cycle's own sell is ambiguous and the reconcile lookup is
    // inconclusive: the intent stays on disk, its identity on the row.
    const row = await buyWithFailedSell('unknown');
    const [intent] = readIntents();
    assert.ok(intent, 'the ambiguous sell keeps its placement intent');
    assert.deepEqual(row.sellPlacementUnresolved, { intentId: intent.id, clientOrderId: intent.clientOrderId });
    assert.ok(intent.clientOrderId);

    ex.sellMode = 'accept';
    const attempts = ex.sellAttempts.length;

    const blocked = await engine.retryFailedSell(EXCHANGE, PAIR, row.buyOrderId);
    assert.equal(blocked.success, false);
    assert.equal(blocked.code, 'placement_unresolved');
    assert.equal(blocked.intentId, intent.id, 'the reconciliation identity is returned');
    assert.equal(blocked.clientOrderId, intent.clientOrderId);
    assert.equal(ex.sellAttempts.length, attempts, 'no sell while the earlier one may be live');

    // An operator adopts it (the lookup finds it resting): the intent is
    // gone, but the earlier sell is live — still no second sell.
    ex.lookup = { orderId: 'sell-live', status: 'OPEN', filledSize: 0 };
    const adopted = await engine.reconcilePlacementIntent(EXCHANGE, PAIR, intent.id, 'adopt');
    assert.equal(adopted.success, true, JSON.stringify(adopted));
    const live = await engine.retryFailedSell(EXCHANGE, PAIR, row.buyOrderId);
    assert.equal(live.code, 'placement_unresolved');
    assert.equal(live.orderId, 'sell-live');
    assert.equal(ex.sellAttempts.length, attempts);

    // A lookup failure is never read as absence.
    ex.lookup = 'throw';
    const unchecked = await engine.retryFailedSell(EXCHANGE, PAIR, row.buyOrderId);
    assert.equal(unchecked.code, 'placement_unresolved');
    assert.equal(ex.sellAttempts.length, attempts);

    // The earlier sell ended with nothing executed: safe to cover the buy.
    ex.lookup = { orderId: 'sell-live', status: 'CANCELLED', filledSize: 0 };
    const ok = await engine.retryFailedSell(EXCHANGE, PAIR, row.buyOrderId);
    assert.equal(ok.success, true, JSON.stringify(ok));
    assert.equal(ex.sellAttempts.length, attempts + 1);
    assert.equal(readState().orders[0].status, 'pending');
  });

  it("a retry whose own placement is ambiguous stays blocked with the new intent's identity", async () => {
    const row = await buyWithFailedSell();
    ex.sellMode = 'unknown';

    const result = await engine.retryFailedSell(EXCHANGE, PAIR, row.buyOrderId);
    assert.equal(result.success, false);
    assert.equal(result.code, 'placement_unresolved');
    const [intent] = readIntents();
    assert.equal(result.intentId, intent.id);
    const stored = readState().orders[0];
    assert.equal(stored.status, 'sell_failed');
    assert.deepEqual(stored.sellPlacementUnresolved, { intentId: intent.id, clientOrderId: intent.clientOrderId });

    ex.sellMode = 'accept';
    const attempts = ex.sellAttempts.length;
    restartEngine();
    const again = await engine.retryFailedSell(EXCHANGE, PAIR, row.buyOrderId);
    assert.equal(again.code, 'placement_unresolved');
    assert.equal(ex.sellAttempts.length, attempts);
  });

  it('concurrent duplicate retries place exactly one sell', async () => {
    const row = await buyWithFailedSell();
    ex.sellMode = 'accept';
    /** @type {() => void} */
    let release = () => {};
    ex.sellGate = new Promise((resolve) => { release = resolve; });
    const attempts = ex.sellAttempts.length;

    const first = engine.retryFailedSell(EXCHANGE, PAIR, row.buyOrderId);
    const second = engine.retryFailedSell(EXCHANGE, PAIR, row.buyOrderId);
    await new Promise((resolve) => setImmediate(resolve));
    release();
    const results = await Promise.all([first, second]);

    assert.equal(results.filter(r => r.success).length, 1, JSON.stringify(results));
    assert.equal(results.find(r => !r.success).code, 'not_failed');
    assert.equal(ex.sellAttempts.length - attempts, 1);
    assert.equal(readState().orders.filter(o => o.status === 'pending').length, 1);
  });

  it('a cycle started during a retry waits instead of re-placing the reopened buy', async () => {
    const row = await buyWithFailedSell();
    // Next interval, so the cycle would run its awaiting-sell recovery.
    writeState({ ...readState(), lastRunId: 'an-earlier-interval' });
    ex.sellMode = 'accept';
    /** @type {() => void} */
    let release = () => {};
    ex.sellGate = new Promise((resolve) => { release = resolve; });
    const attempts = ex.sellAttempts.length;

    const retry = engine.retryFailedSell(EXCHANGE, PAIR, row.buyOrderId);
    const cycle = engine.runIntervalCycle(EXCHANGE, PAIR);
    await new Promise((resolve) => setImmediate(resolve));
    ex.sellGate = null;
    release();
    const [retried, cycled] = await Promise.all([retry, cycle]);

    assert.equal(retried.success, true, JSON.stringify(retried));
    assert.equal(cycled.status, 'success', JSON.stringify(cycled));
    // One sell for the retried buy, one for the cycle's own new buy — never a
    // second sell for the reopened row.
    assert.equal(ex.sellAttempts.length - attempts, 2);
    const orders = readState().orders;
    assert.equal(orders.length, 2);
    assert.deepEqual(orders.map(o => o.status), ['pending', 'pending']);
    assert.equal(new Set(orders.map(o => o.orderId)).size, 2);
  });

  it('sells the quantity booked at buy time even if holdbackPercent changed since', async () => {
    const row = await buyWithFailedSell();
    const booked = readState();
    fundConfig.holdbackPercent = 50;
    ex.sellMode = 'accept';

    const result = await engine.retryFailedSell(EXCHANGE, PAIR, row.buyOrderId);

    assert.equal(result.success, true, JSON.stringify(result));
    assert.ok(Math.abs(ex.sellAttempts.at(-1).size - row.sellQuantity) < 1e-12, 'placed size matches the row');
    const after = readState();
    assert.ok(Math.abs(after.outstandingOrdersAsset - row.sellQuantity) < 1e-12, 'accounting matches the placed size');
    assert.equal(after.assetReserves, booked.assetReserves, 'reserves booked at buy time are untouched');
  });

  it('refuses rows it does not own and funds that cannot place a real sell', async () => {
    const row = await buyWithFailedSell();
    ex.sellMode = 'accept';
    const attempts = ex.sellAttempts.length;

    assert.equal((await engine.retryFailedSell(EXCHANGE, PAIR, 'no-such-buy')).code, 'not_found');
    fundConfig.dryRun = true;
    assert.equal((await engine.retryFailedSell(EXCHANGE, PAIR, row.buyOrderId)).code, 'dry_run');
    fundConfig.dryRun = false;
    fundConfig.dcaStrategy = 'fibonacci';
    assert.equal((await engine.retryFailedSell(EXCHANGE, PAIR, row.buyOrderId)).code, 'unsupported_strategy');
    assert.equal(ex.sellAttempts.length, attempts);
    assert.equal(readState().orders[0].status, 'sell_failed');
  });

  // -------------------------------------------------------------------------
  // issue #1886 — every fixed-DCA sell owner (new buy, awaiting-sell recovery,
  // operator retry) attaches and saves the accepted sell BEFORE its placement
  // intent is released. Previously the intent was cleared first, so a crash or
  // failed save in between left an awaiting_sell row with no sell id and no
  // blocking intent, and restart recovery placed a second sell for the buy.
  // -------------------------------------------------------------------------
  describe('accepted-sell ownership is durable before the intent clears (issue #1886)', () => {
    /** @type {Function} */
    let realSaveState;

    beforeEach(() => {
      realSaveState = dcaState.saveState;
    });

    afterEach(() => {
      dcaState.saveState = realSaveState;
    });

    /**
     * Capture what a crash just before each state save would leave on disk,
     * for every save after the exchange accepted a sell, plus the final disk.
     * @param {() => Promise<any>} run - Operation under test
     * @returns {Promise<Array<{stateRaw: string, intents: Object[]}>>} Crash snapshots
     */
    const crashPointsAfterAcceptance = async (run) => {
      const acceptedBefore = ex.acceptedSells;
      const snapshots = [];
      const snapshot = () => snapshots.push({ stateRaw: fs.readFileSync(stateFile(), 'utf8'), intents: readIntents() });
      dcaState.saveState = (...args) => {
        if (ex.acceptedSells > acceptedBefore) snapshot();
        return realSaveState(...args);
      };
      await run();
      dcaState.saveState = realSaveState;
      snapshot();
      assert.ok(ex.acceptedSells > acceptedBefore, 'the run accepted a sell');
      return snapshots;
    };

    /**
     * Restore one crash snapshot as a restarted process would find it.
     * @param {{stateRaw: string, intents: Object[]}} crash - Crash snapshot
     */
    const restoreCrashPoint = (crash) => {
      fs.writeFileSync(stateFile(), crash.stateRaw);
      placementIntents.savePlacementIntents(crash.intents.map(i => ({ ...i, instanceId: 'a-process-that-died' })), EXCHANGE, PAIR);
      restartEngine();
    };

    /**
     * Run restart recovery and require that the buy is never sold twice.
     * @param {{stateRaw: string, intents: Object[]}} crash - Crash snapshot
     * @param {string} buyOrderId - Buy whose sell was accepted
     * @param {string} sellOrderId - The accepted sell
     */
    const assertOwnedAfterRestart = async (crash, buyOrderId, sellOrderId) => {
      restoreCrashPoint(crash);

      const state = dcaState.loadState(fundConfig, EXCHANGE, PAIR);
      const row = state.orders.find(o => o.buyOrderId === buyOrderId);
      const blocking = placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR);
      assert.ok(row.orderId === sellOrderId || blocking.length > 0,
        `crash leaves a durable owner: row ${row.status}/${row.orderId}, ${blocking.length} blocking intent(s)`);

      ex.sellMode = 'accept';
      const attempts = ex.sellAttempts.length;
      await engine.reconcileAwaitingSells(state, fundConfig, ex.adapter, EXCHANGE, PAIR);
      assert.equal(ex.sellAttempts.length, attempts, 'restart recovery places no second sell for the buy');
    };

    it('new-buy path: no crash point after acceptance loses the sell owner', async () => {
      ex.sellMode = 'accept';
      const crashes = await crashPointsAfterAcceptance(async () => {
        const result = await engine.runIntervalCycle(EXCHANGE, PAIR);
        assert.equal(result.status, 'success', JSON.stringify(result));
      });
      const [row] = readState().orders;
      assert.equal(row.orderId, 'sell-1');
      assert.ok(crashes.length >= 2);
      for (const crash of crashes) await assertOwnedAfterRestart(crash, row.buyOrderId, 'sell-1');
    });

    it('adopts a market buy by its saved client id after a crash before the response', async () => {
      ex.sellMode = 'accept';
      const place = ex.adapter.placeMarketBuy;
      let crash;
      let sentId;
      ex.adapter.placeMarketBuy = async (productId, amount, options) => {
        sentId = options?.clientOrderId;
        crash = { stateRaw: fs.readFileSync(stateFile(), 'utf8'), intents: readIntents() };
        return { ...await place(productId, amount), clientOrderId: sentId };
      };
      assert.equal((await engine.runIntervalCycle(EXCHANGE, PAIR)).status, 'success');
      ex.adapter.placeMarketBuy = place;
      restoreCrashPoint(crash);

      const [intent] = placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR);
      assert.match(sentId, /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/);
      assert.equal(intent.action, 'dca_buy');
      assert.equal(intent.status, 'dispatching');
      assert.equal(intent.sizeUsdc, 100);
      assert.equal(intent.clientOrderId, sentId);
      assert.equal(intent.orderId, undefined);

      const lookups = [];
      ex.adapter.findOrderByClientOrderId = async (clientOrderId, productId) => {
        lookups.push([clientOrderId, productId]);
        return { orderId: 'buy-1', status: 'FILLED' };
      };
      const adopted = await engine.reconcilePlacementIntent(EXCHANGE, PAIR, intent.id, 'adopt');
      assert.equal(adopted.success, true, JSON.stringify(adopted));
      assert.equal(adopted.orderId, 'buy-1');
      assert.deepEqual(lookups, [[sentId, PAIR]]);
      assert.deepEqual(readIntents(), []);
      assert.equal(ex.placedBuys, 1);
    });

    it('fixed cover: adopts a sell after a crash before its response was recorded', async () => {
      ex.sellMode = 'accept';
      const place = ex.adapter.placeLimitSell;
      let crash;
      ex.adapter.placeLimitSell = async (productId, size, price, { clientOrderId }) => {
        const accepted = await place(productId, size, price);
        crash = { stateRaw: fs.readFileSync(stateFile(), 'utf8'), intents: readIntents() };
        assert.equal(crash.intents[0].clientOrderId, clientOrderId);
        assert.ok(clientOrderId);
        assert.equal(crash.intents[0].orderId, undefined);
        return accepted;
      };
      assert.equal((await engine.runIntervalCycle(EXCHANGE, PAIR)).status, 'success');
      ex.adapter.placeLimitSell = place;
      restoreCrashPoint(crash);

      const [intent] = readIntents();
      assert.deepEqual(intent.dcaSellCoverage, { buyOrderIds: ['buy-1'] });
      ex.lookup = { orderId: 'sell-live', status: 'OPEN', filledSize: 0 };
      const saveFault = () => { throw new Error('ENOSPC'); };
      dcaState.saveState = saveFault;
      const failed = await engine.reconcilePlacementIntent(EXCHANGE, PAIR, intent.id, 'adopt');
      assert.equal(failed.success, false);
      assert.match(failed.error, /ENOSPC/);
      assert.equal(readIntents()[0].id, intent.id, 'a failed recovery save keeps the intent');
      dcaState.saveState = realSaveState;
      assert.equal((await engine.reconcilePlacementIntent(EXCHANGE, PAIR, intent.id, 'adopt')).success, true);
      assert.deepEqual(readIntents(), []);

      const state = readState();
      assert.equal(state.orders[0].status, 'awaiting_sell');
      assert.equal(state.orders[0].sellPlacementUnresolved.orderId, 'sell-live');
      const recover = () => engine.reconcileAwaitingSells(state, fundConfig, ex.adapter, EXCHANGE, PAIR);
      assert.deepEqual(await recover(), { recovered: 0, failed: 0 });
      assert.equal(ex.sellAttempts.length, 1);
      ex.lookup = { orderId: 'sell-live', status: 'CANCELLED', filledSize: 0 };
      assert.deepEqual(await recover(), { recovered: 1, failed: 0 });
      assert.equal(readState().orders[0].sellPlacementUnresolved, undefined);
    });

    it('fixed cover: discards a crashed placement confirmed absent by client id', async () => {
      const place = ex.adapter.placeLimitSell;
      let crash;
      ex.adapter.placeLimitSell = async (...args) => {
        crash ??= { stateRaw: fs.readFileSync(stateFile(), 'utf8'), intents: readIntents() };
        return place(...args);
      };
      await buyWithFailedSell();
      restoreCrashPoint(crash);
      ex.adapter.placeLimitSell = place;
      ex.sellMode = 'accept';
      ex.lookup = null;
      const [intent] = readIntents();
      assert.equal((await engine.reconcilePlacementIntent(EXCHANGE, PAIR, intent.id, 'discard')).success, true);
      const state = readState();
      assert.equal(state.orders[0].sellPlacementUnresolved.clientOrderId, intent.clientOrderId);
      assert.deepEqual(await engine.reconcileAwaitingSells(state, fundConfig, ex.adapter, EXCHANGE, PAIR), { recovered: 1, failed: 0 });
    });

    it('awaiting-sell recovery path: no crash point after acceptance loses the sell owner', async () => {
      const failed = await buyWithFailedSell();
      // Rewrite the failed row into the crash footprint recovery owns.
      const seeded = readState();
      const seededRow = seeded.orders[0];
      seededRow.status = 'awaiting_sell';
      delete seededRow.sellFailedReason;
      delete seededRow.sellFailedAt;
      writeState(seeded);

      ex.sellMode = 'accept';
      const crashes = await crashPointsAfterAcceptance(async () => {
        const state = dcaState.loadState(fundConfig, EXCHANGE, PAIR);
        const recon = await engine.reconcileAwaitingSells(state, fundConfig, ex.adapter, EXCHANGE, PAIR);
        assert.deepEqual(recon, { recovered: 1, failed: 0 });
      });
      const row = readState().orders[0];
      assert.equal(row.status, 'pending', 'recovery saved the sell itself, without a caller save');
      assert.equal(row.orderId, 'sell-1');
      for (const crash of crashes) await assertOwnedAfterRestart(crash, failed.buyOrderId, 'sell-1');
    });

    it('failed-sell retry path: no crash point after acceptance loses the sell owner', async () => {
      const failed = await buyWithFailedSell();
      ex.sellMode = 'accept';
      const crashes = await crashPointsAfterAcceptance(async () => {
        const result = await engine.retryFailedSell(EXCHANGE, PAIR, failed.buyOrderId);
        assert.equal(result.success, true, JSON.stringify(result));
      });
      assert.equal(readState().orders[0].orderId, 'sell-1');
      for (const crash of crashes) await assertOwnedAfterRestart(crash, failed.buyOrderId, 'sell-1');
    });

    it('a reconciled acceptance goes through the same handoff with its requested size and price', async () => {
      ex.sellMode = 'unknown';
      ex.lookup = { orderId: 'sell-adopted', status: 'OPEN', filledSize: 0 };
      /** @type {any[]} */
      const savedSellPrices = [];
      dcaState.saveState = (state, ...rest) => {
        const row = state.orders?.[0];
        if (row?.orderId === 'sell-adopted') savedSellPrices.push({ sellPrice: row.sellPrice, intents: readIntents().length });
        return realSaveState(state, ...rest);
      };

      const result = await engine.runIntervalCycle(EXCHANGE, PAIR);

      assert.equal(result.status, 'success', JSON.stringify(result));
      const [attempt] = ex.sellAttempts;
      assert.equal(savedSellPrices[0].sellPrice, attempt.price, 'handoff saw the requested limit price');
      assert.equal(savedSellPrices[0].intents, 1, 'saved while the intent still guarded the order');
      const after = readState();
      assert.equal(after.orders[0].status, 'pending');
      assert.ok(Math.abs(after.outstandingOrdersAsset - attempt.size) < 1e-12);
      assert.ok(Math.abs(after.outstandingOrdersUSDC - attempt.size * attempt.price) < 1e-9);
      assert.deepEqual(readIntents(), []);
    });

    it('a failed handoff save keeps the accepted sell recoverable without crediting it or placing another', async () => {
      ex.sellMode = 'accept';
      let failedOnce = false;
      dcaState.saveState = (state, ...rest) => {
        if (!failedOnce && state.orders?.some(o => o.orderId === 'sell-1')) {
          failedOnce = true;
          throw new Error('ENOSPC: no space left on device');
        }
        return realSaveState(state, ...rest);
      };

      const result = await engine.runIntervalCycle(EXCHANGE, PAIR);

      assert.equal(failedOnce, true);
      assert.equal(result.status, 'sell_placement_failed', JSON.stringify(result));
      assert.match(result.error, /accepted but not handed off/);
      assert.equal(ex.sellAttempts.length, 1, 'an accepted sell is never retried as a rejection');
      const [intent] = readIntents();
      assert.equal(intent.status, 'unresolved');
      assert.equal(intent.orderId, 'sell-1');
      const stored = readState();
      const [row] = stored.orders;
      assert.equal(row.status, 'sell_failed');
      assert.equal(row.orderId, null);
      assert.deepEqual(row.sellPlacementUnresolved, { intentId: intent.id, clientOrderId: intent.clientOrderId, orderId: 'sell-1' });
      assert.equal(stored.outstandingOrdersAsset, 0, 'outstanding exposure is not credited for an unowned sell');
      assert.equal(stored.outstandingOrdersUSDC, 0);

      // Restart: the retained intent still blocks a retry.
      placementIntents.savePlacementIntents(readIntents().map(i => ({ ...i, instanceId: 'a-process-that-died' })), EXCHANGE, PAIR);
      restartEngine();
      const blocked = await engine.retryFailedSell(EXCHANGE, PAIR, row.buyOrderId);
      assert.equal(blocked.code, 'placement_unresolved');

      // Even once the operator clears the intent, the accepted sell's own id
      // rules out a second sell while it is live.
      const discarded = await engine.reconcilePlacementIntent(EXCHANGE, PAIR, intent.id, 'discard');
      assert.equal(discarded.success, true, JSON.stringify(discarded));
      const live = await engine.retryFailedSell(EXCHANGE, PAIR, row.buyOrderId);
      assert.equal(live.code, 'placement_unresolved');
      assert.equal(live.orderId, 'sell-1');
      assert.equal(ex.sellAttempts.length, 1);

      // Cancelled with nothing executed: now safe to cover the buy.
      ex.adapter.getOrder = async (orderId) => ({ orderId, status: 'CANCELLED', filledSize: 0 });
      const ok = await engine.retryFailedSell(EXCHANGE, PAIR, row.buyOrderId);
      assert.equal(ok.success, true, JSON.stringify(ok));
      assert.equal(ex.sellAttempts.length, 2);
    });

    describe('consolidation, restore and Fibonacci sells (issue #2098)', () => {
      /** @type {Set<string>} */
      let cancelled;
      /** @type {Function} */
      let originalLogFibSellOrder;

      beforeEach(() => {
        cancelled = new Set();
        originalLogFibSellOrder = logger.logFibSellOrder;
        logger.logFibSellOrder = () => {};
        ex.adapter.cancelOrder = async (orderId) => { cancelled.add(orderId); return { success: true }; };
        const buyStatus = ex.adapter.getOrder;
        ex.adapter.getOrder = async (orderId) => {
          if (orderId.startsWith('buy-')) return buyStatus(orderId);
          return { orderId, status: cancelled.has(orderId) ? 'CANCELLED' : 'OPEN', completionPercentage: 0, filledSize: 0 };
        };
      });

      afterEach(() => {
        logger.logFibSellOrder = originalLogFibSellOrder;
      });

      /** Seed two tracked resting sells, `a` and `b`. */
      const seedRestingSells = () => {
        const state = dcaState.createInitialState(fundConfig);
        for (const [id, buyId] of [['a', 'buy-a'], ['b', 'buy-b']]) {
          dcaState.recordBuyFill(state, { orderId: buyId, assetAmount: id === 'a' ? 0.002 : 0.004, price: PRICE, usdcAmount: id === 'a' ? 100 : 200, netFees: 0 }, fundConfig);
          dcaState.attachSellOrder(state, buyId, { orderId: id, limitPrice: PRICE * 1.02 });
        }
        writeState(state);
        restartEngine();
        return state;
      };

      /** Reject the consolidated (largest) sell so the originals are restored. */
      const rejectConsolidatedPlace = () => {
        const place = ex.adapter.placeLimitSell;
        ex.adapter.placeLimitSell = async (productId, size, price) => (size > 0.004
          ? { success: false, errorMessage: 'post only would cross' }
          : place(productId, size, price));
      };

      /** Throw on the first save whose state matches, as a full disk would. */
      const failSaveOnce = (matches) => {
        const fault = { fired: false };
        dcaState.saveState = (state, ...rest) => {
          if (!fault.fired && matches(state)) {
            fault.fired = true;
            throw new Error('ENOSPC: no space left on device');
          }
          return realSaveState(state, ...rest);
        };
        return fault;
      };

      /** Every accepted sell is named by state.json or by a still-blocking intent. */
      const assertNeverOrphaned = (crashes, ownedIds) => {
        for (const crash of crashes) {
          const saved = JSON.parse(crash.stateRaw);
          const owned = ownedIds(saved);
          assert.ok(owned || crash.intents.length > 0, 'a crash here leaves neither the saved sell id nor a blocking intent');
        }
      };

      const useFibonacci = () => {
        fundConfig.dcaStrategy = 'fibonacci';
        fundConfig.fibBaseAmount = 100;
      };

      it('Fibonacci: no crash point after acceptance loses the sell owner', async () => {
        useFibonacci();
        ex.sellMode = 'accept';
        const crashes = await crashPointsAfterAcceptance(async () => {
          const result = await engine.runIntervalCycle(EXCHANGE, PAIR);
          assert.equal(result.status, 'success', JSON.stringify(result));
        });
        assert.equal(readState().fibActiveSellOrderId, 'sell-1');
        assert.deepEqual(readIntents(), []);
        assertNeverOrphaned(crashes, (saved) => saved.fibActiveSellOrderId === 'sell-1');
      });

      it('Fibonacci: adopting a replacement after a crash guards the cycle after the old sell settles', async () => {
        useFibonacci();
        ex.sellMode = 'accept';
        assert.equal((await engine.runIntervalCycle(EXCHANGE, PAIR)).status, 'success');
        writeState({ ...readState(), lastRunId: 'an-earlier-interval' });
        const [crash] = await crashPointsAfterAcceptance(async () => {
          assert.equal((await engine.runIntervalCycle(EXCHANGE, PAIR)).status, 'success');
        });
        restoreCrashPoint(crash);
        assert.equal(readState().fibActiveSellOrderId, 'sell-1');
        const [intent] = readIntents();
        assert.equal(intent.status, 'dispatching');
        assert.equal(intent.orderId, 'sell-2', 'the exchange id survives a crash inside handoff');
        assert.deepEqual(intent.dcaSellCoverage, { fibonacciCycle: true });
        assert.equal((await engine.reconcilePlacementIntent(EXCHANGE, PAIR, intent.id, 'adopt')).success, true);
        assert.deepEqual(readIntents(), []);
        writeState({ ...readState(), lastRunId: 'an-earlier-interval' });

        const held = await engine.runIntervalCycle(EXCHANGE, PAIR);
        assert.equal(held.status, 'placement_unresolved', JSON.stringify(held));
        assert.equal(ex.sellAttempts.length, 2);
        assert.equal(ex.placedBuys, 2);
        assert.equal(readState().fibActiveSellOrderId, null);
        assert.equal(readState().fibSellPlacementUnresolved.orderId, 'sell-2');

        cancelled.add('sell-2');
        assert.equal((await engine.runIntervalCycle(EXCHANGE, PAIR)).status, 'success');
        assert.equal(ex.sellAttempts.length, 3);
        assert.equal(readState().fibSellPlacementUnresolved, undefined);
      });

      it('Fibonacci: a failed handoff save keeps a blocking intent with the accepted id and applies nothing', async () => {
        useFibonacci();
        ex.sellMode = 'accept';
        assert.equal((await engine.runIntervalCycle(EXCHANGE, PAIR)).status, 'success');
        writeState({ ...readState(), lastRunId: 'an-earlier-interval' });
        restartEngine();
        const before = readState();
        // The replaced sell executed part of its size, so the handoff credits it too.
        ex.adapter.getOrder = async (orderId) => {
          if (orderId.startsWith('buy-')) return { orderId, status: 'FILLED', filledSize: 0.002, filledValue: 100, averageFilledPrice: PRICE };
          const status = cancelled.has(orderId) ? 'CANCELLED' : 'OPEN';
          return { orderId, status, filledSize: 0.0005, filledValue: 25, averageFilledPrice: PRICE };
        };
        const fault = failSaveOnce((state) => state.fibActiveSellOrderId === 'sell-2');
        const saved = [];
        const failing = dcaState.saveState;
        dcaState.saveState = (state, ...rest) => { failing(state, ...rest); saved.push(structuredClone(state)); };

        const result = await engine.runIntervalCycle(EXCHANGE, PAIR);

        assert.equal(fault.fired, true);
        assert.equal(result.status, 'sell_placement_failed', JSON.stringify(result));
        const [intent] = readIntents();
        assert.equal(intent.status, 'unresolved');
        assert.equal(intent.orderId, 'sell-2');
        const after = readState();
        assert.equal(after.fibActiveSellOrderId, before.fibActiveSellOrderId);
        assert.equal(after.fibCycleSoldAsset || 0, before.fibCycleSoldAsset || 0);
        assert.equal(result.state.outstandingOrdersUSDC, before.outstandingOrdersUSDC, 'the unsaved mutations were rolled back in memory');
        assert.ok(saved.every(s => s.fibActiveSellOrderId !== 'sell-2'));
      });

      it('consolidation: no crash point after acceptance loses the sell owner', async () => {
        seedRestingSells();
        ex.sellMode = 'accept';
        const crashes = await crashPointsAfterAcceptance(async () => {
          assert.equal((await engine.executeConsolidation(EXCHANGE, PAIR)).success, true);
        });
        assertNeverOrphaned(crashes, (saved) => saved.orders.some(o => o.orderId === 'sell-1'));
        assert.deepEqual(readState().orders.map(o => o.status), ['consolidated', 'consolidated', 'pending']);
        assert.deepEqual(readIntents(), []);
      });

      it('restore: each restored sell is saved before its intent clears', async () => {
        seedRestingSells();
        ex.sellMode = 'accept';
        rejectConsolidatedPlace();
        const crashes = await crashPointsAfterAcceptance(async () => {
          const result = await engine.executeConsolidation(EXCHANGE, PAIR);
          assert.deepEqual(result.restoredOrders, [{ oldOrderId: 'a', newOrderId: 'sell-1' }, { oldOrderId: 'b', newOrderId: 'sell-2' }]);
        });
        // The second restore is dispatched only after the first is durable.
        for (const crash of crashes) {
          const ids = JSON.parse(crash.stateRaw).orders.map(o => o.orderId);
          if (ids.includes('sell-2')) assert.ok(ids.includes('sell-1'));
        }
        assert.ok(crashes.some(c => c.intents.length === 1 && JSON.parse(c.stateRaw).orders[0].orderId === 'sell-1'));
        const after = readState();
        assert.deepEqual(after.orders.map(o => [o.orderId, o.restoredFrom, o.status]), [['sell-1', 'a', 'pending'], ['sell-2', 'b', 'pending']]);
        assert.deepEqual(readIntents(), []);
      });

      for (const restoring of [false, true]) {
        it(`${restoring ? 'restore' : 'consolidation'}: adopting after a crash keeps the covered rows guarded through cancel sync`, async () => {
          seedRestingSells();
          ex.sellMode = 'accept';
          if (restoring) rejectConsolidatedPlace();
          const [crash] = await crashPointsAfterAcceptance(() => engine.executeConsolidation(EXCHANGE, PAIR));
          restoreCrashPoint(crash);
          const [intent] = readIntents();
          const covered = restoring ? ['buy-a'] : ['buy-a', 'buy-b'];
          assert.deepEqual(intent.dcaSellCoverage, { buyOrderIds: covered });
          assert.equal(intent.orderId, 'sell-1');
          assert.equal((await engine.reconcilePlacementIntent(EXCHANGE, PAIR, intent.id, 'adopt')).success, true);
          assert.deepEqual(readIntents(), []);

          // The saved originals still name the exchange orders that were
          // cancelled. Observe those cancellations through the normal sync.
          orderManager.checkFilledOrders = originals.checkFilledOrders;
          await engine.syncFundOrders(EXCHANGE, PAIR);
          const attempts = ex.sellAttempts.length;
          for (const row of readState().orders) {
            assert.equal(row.status, 'sell_failed');
            if (covered.includes(row.buyOrderId)) {
              assert.equal(row.sellPlacementUnresolved.orderId, 'sell-1');
              const retry = await engine.retryFailedSell(EXCHANGE, PAIR, row.buyOrderId);
              assert.equal(retry.code, 'placement_unresolved', JSON.stringify(retry));
            } else {
              assert.equal(row.sellPlacementUnresolved, undefined);
            }
          }
          assert.equal(ex.sellAttempts.length, attempts);

          cancelled.add('sell-1');
          assert.equal((await engine.retryFailedSell(EXCHANGE, PAIR, 'buy-a')).success, true);
          assert.equal(ex.sellAttempts.length, attempts + 1);
        });
      }

      /** Retry stays refused through intent resolution while `orderId`'s sell is live. */
      const assertNoDuplicateAfterOperator = async (buyOrderId, intentId, action) => {
        ex.sellMode = 'accept';
        const attempts = ex.sellAttempts.length;
        const resolved = await engine.reconcilePlacementIntent(EXCHANGE, PAIR, intentId, action);
        assert.equal(resolved.success, true, JSON.stringify(resolved));
        const retry = await engine.retryFailedSell(EXCHANGE, PAIR, buyOrderId);
        assert.equal(retry.code, 'placement_unresolved', JSON.stringify(retry));
        assert.equal(ex.sellAttempts.length, attempts, 'no second sell while the earlier one is live');
      };

      it('consolidation: a failed handoff save records the accepted sell on every consolidated row', async () => {
        const seeded = seedRestingSells();
        ex.sellMode = 'accept';
        const fault = failSaveOnce((state) => state.orders.some(o => o.orderId === 'sell-1'));

        const result = await engine.executeConsolidation(EXCHANGE, PAIR);

        assert.equal(fault.fired, true);
        assert.equal(result.success, false);
        assert.equal(result.pending, true);
        const [intent] = readIntents();
        assert.equal(intent.orderId, 'sell-1');
        const after = readState();
        assert.equal(after.orders.length, 2, 'the unsaved consolidated row is rolled back');
        for (const row of after.orders) {
          assert.equal(row.status, 'sell_failed');
          assert.equal(row.consolidatedInto, undefined);
          assert.deepEqual(row.sellPlacementUnresolved, { intentId: intent.id, clientOrderId: intent.clientOrderId, orderId: 'sell-1' });
        }
        assert.ok(Math.abs(after.outstandingOrdersAsset) < 1e-12, `${seeded.outstandingOrdersAsset} removed once`);
        assert.equal(ex.sellAttempts.length, 1, 'no restore over an accepted consolidated sell');
        await assertNoDuplicateAfterOperator('buy-a', intent.id, 'discard');
      });

      it('restore: a failed handoff save records the accepted sell only on its own row', async () => {
        seedRestingSells();
        ex.sellMode = 'accept';
        rejectConsolidatedPlace();
        const fault = failSaveOnce((state) => state.orders.some(o => o.orderId === 'sell-1'));

        const result = await engine.executeConsolidation(EXCHANGE, PAIR);

        assert.equal(fault.fired, true);
        const [intent] = readIntents();
        assert.equal(intent.orderId, 'sell-1');
        assert.deepEqual(result.unresolvedRestoreOrderIds, ['a', 'b']);
        const [a, b] = readState().orders;
        assert.deepEqual([a.orderId, a.status, a.restoredFrom], ['a', 'sell_failed', undefined]);
        assert.deepEqual(a.sellPlacementUnresolved, { intentId: intent.id, clientOrderId: intent.clientOrderId, orderId: 'sell-1' });
        assert.equal(b.status, 'sell_failed');
        assert.equal(b.sellPlacementUnresolved, undefined, 'b was never dispatched');
        assert.match(b.sellFailedReason, new RegExp(`never attempted.*${intent.id}`));
        assert.equal(ex.sellAttempts.length, 1);
        await assertNoDuplicateAfterOperator('buy-a', intent.id, 'discard');
      });

      it('an unknown consolidated sell stays unrepeatable after the operator adopts it', async () => {
        seedRestingSells();
        ex.sellMode = 'unknown';
        ex.lookup = 'throw';

        await engine.executeConsolidation(EXCHANGE, PAIR);

        const [intent] = readIntents();
        for (const row of readState().orders) {
          assert.equal(row.status, 'sell_failed');
          assert.deepEqual(row.sellPlacementUnresolved, { intentId: intent.id, clientOrderId: intent.clientOrderId });
        }
        ex.lookup = { orderId: 'sell-live', status: 'OPEN', filledSize: 0 };
        await assertNoDuplicateAfterOperator('buy-a', intent.id, 'adopt');
        const other = await engine.retryFailedSell(EXCHANGE, PAIR, 'buy-b');
        assert.equal(other.orderId, 'sell-live', 'every consolidated row is held');
        const getOrder = ex.adapter.getOrder;
        ex.adapter.getOrder = async (orderId) => orderId === 'sell-live' ? ex.lookup : getOrder(orderId);
        const attempts = ex.sellAttempts.length;
        for (const execution of [
          { status: 'FILLED', filledSize: 0.0054 },
          { status: 'CANCELLED', filledSize: 0, completionPercentage: 25 },
        ]) {
          ex.lookup = { orderId: 'sell-live', ...execution };
          const retry = await engine.retryFailedSell(EXCHANGE, PAIR, 'buy-a');
          assert.equal(retry.code, 'placement_unresolved', `Prior sell reported ${execution.status} with execution`);
        }
        assert.equal(ex.sellAttempts.length, attempts);
      });

      it('an unknown restore sell stays unrepeatable after adoption; the undispatched row remains retryable', async () => {
        seedRestingSells();
        ex.sellMode = 'unknown';
        ex.lookup = 'throw';
        rejectConsolidatedPlace();

        await engine.executeConsolidation(EXCHANGE, PAIR);

        const [intent] = readIntents();
        const [a, b] = readState().orders;
        assert.deepEqual(a.sellPlacementUnresolved, { intentId: intent.id, clientOrderId: intent.clientOrderId });
        assert.equal(b.sellPlacementUnresolved, undefined);
        ex.lookup = { orderId: 'sell-live', status: 'OPEN', filledSize: 0 };
        await assertNoDuplicateAfterOperator('buy-a', intent.id, 'adopt');
        const other = await engine.retryFailedSell(EXCHANGE, PAIR, 'buy-b');
        assert.equal(other.success, true, JSON.stringify(other));
      });
    });
  });

  // -------------------------------------------------------------------------
  // issue #1887 — a sell that ends CANCELLED/EXPIRED after executing part of
  // its size. Fixed DCA credits it once through repeated syncs and reloads and
  // leaves only the unsold remainder as a retryable failed sell; Fibonacci
  // credits it, keeps its cycle and shrinks every replacement.
  // -------------------------------------------------------------------------
  describe('terminal partial sells (issue #1887)', () => {
    /** @type {Record<string, Object>} */
    let sellStatus;
    /** @type {Array<string>} */
    let feeLookups;
    /** @type {Array<Object>} */
    let loggedSellFills;
    /** @type {Function} */
    let originalLogSellFilled;

    beforeEach(() => {
      sellStatus = {};
      feeLookups = [];
      loggedSellFills = [];
      const buyStatus = ex.adapter.getOrder;
      ex.adapter.getOrder = async (orderId) => sellStatus[orderId] ?? buyStatus(orderId);
      // An accepted cancel takes a resting sell off the book; the engine re-reads
      // it to confirm the final execution (issue #1889).
      ex.adapter.cancelOrder = async (orderId) => {
        const resting = sellStatus[orderId];
        if (resting && resting.status === 'OPEN') sellStatus[orderId] = { ...resting, status: 'CANCELLED' };
        return { success: true };
      };
      ex.adapter.getOrderFillSummary = async (orderId) => {
        feeLookups.push(orderId);
        return { totalFees: 0.5, totalRebates: 0, netFees: 0.5, fills: [] };
      };
      // Drive the real fill reconciliation, not the suite's empty stub.
      orderManager.checkFilledOrders = originals.checkFilledOrders;
      originalLogSellFilled = logger.logSellFilled;
      logger.logSellFilled = (fill) => { loggedSellFills.push(fill); };
    });

    afterEach(() => {
      logger.logSellFilled = originalLogSellFilled;
    });

    /** Run a live cycle whose buy fills and whose covering sell rests. */
    const buyWithRestingSell = async () => {
      ex.sellMode = 'accept';
      const result = await engine.runIntervalCycle(EXCHANGE, PAIR);
      assert.equal(result.status, 'success', JSON.stringify(result));
      const [row] = readState().orders;
      assert.equal(row.status, 'pending');
      return row;
    };

    it('fixed DCA: a cancelled partial is credited once across repeated syncs and reloads, and only the remainder is re-sold', async () => {
      const row = await buyWithRestingSell();
      const booked = readState();
      const executed = row.sellQuantity * 0.4;
      const value = executed * row.sellPrice;
      sellStatus[row.orderId] = { orderId: row.orderId, status: 'CANCELLED', filledSize: executed, filledValue: value, averageFilledPrice: row.sellPrice };

      const first = await engine.syncFundOrders(EXCHANGE, PAIR);
      assert.equal(first.filledOrders.length, 1);
      const settled = readState();
      assert.ok(Math.abs(settled.usdcFundSize - (booked.usdcFundSize + value - 0.5)) < 1e-9, 'net proceeds credited');
      assert.ok(Math.abs(settled.netFees - (booked.netFees + 0.5)) < 1e-12);
      assert.ok(Math.abs(settled.outstandingOrdersAsset) < 1e-12, 'no resting sell remains');
      assert.ok(Math.abs(settled.outstandingOrdersUSDC) < 1e-9);
      assert.equal(settled.assetReserves, booked.assetReserves, 'holdback untouched');
      const [failed] = settled.orders;
      assert.equal(failed.status, 'sell_failed');
      assert.ok(Math.abs(failed.sellQuantity - (row.sellQuantity - executed)) < 1e-12);
      assert.equal(loggedSellFills.length, 1, 'the executed portion is logged once');

      // Repeated sync, then a cold restart: nothing is credited again.
      const second = await engine.syncFundOrders(EXCHANGE, PAIR);
      assert.equal(second.filledOrders.length, 0);
      restartEngine();
      const status = await engine.checkStatus(EXCHANGE, PAIR);
      assert.deepEqual(readState(), settled);
      assert.equal(status.state.failedSells.length, 1, 'the unsold remainder stays visible');
      assert.equal(status.state.pendingOrders, 0);

      const attempts = ex.sellAttempts.length;
      const retried = await engine.retryFailedSell(EXCHANGE, PAIR, row.buyOrderId);
      assert.equal(retried.success, true, JSON.stringify(retried));
      assert.equal(ex.sellAttempts.length - attempts, 1);
      assert.ok(Math.abs(ex.sellAttempts.at(-1).size - (row.sellQuantity - executed)) < 1e-12, 'only the unsold remainder is offered');
      const resting = readState();
      assert.ok(Math.abs(resting.outstandingOrdersAsset - (row.sellQuantity - executed)) < 1e-12);

      const remainderOrder = retried.sellOrder.orderId;
      const remainderValue = (row.sellQuantity - executed) * resting.orders[0].sellPrice;
      sellStatus[remainderOrder] = { orderId: remainderOrder, status: 'FILLED', filledSize: row.sellQuantity - executed, filledValue: remainderValue, averageFilledPrice: resting.orders[0].sellPrice };
      await engine.syncFundOrders(EXCHANGE, PAIR);
      const done = readState();
      const [filled] = done.orders;
      assert.equal(filled.status, 'filled');
      assert.ok(Math.abs(filled.sellQuantity - row.sellQuantity) < 1e-12, 'the row reports the whole sold quantity');
      assert.ok(Math.abs(filled.netProceeds - (value - 0.5 + remainderValue - 0.5)) < 1e-9);
      assert.ok(Math.abs(done.usdcFundSize - (booked.usdcFundSize + value + remainderValue - 1)) < 1e-9);
      assert.ok(Math.abs(done.outstandingOrdersAsset) < 1e-12);
      assert.equal(ex.placedBuys, 1, 'no buy along the way');
    });

    it('fixed DCA: a zero-fill expiry credits nothing and leaves the whole sell retryable', async () => {
      const row = await buyWithRestingSell();
      const booked = readState();
      feeLookups.length = 0;
      sellStatus[row.orderId] = { orderId: row.orderId, status: 'EXPIRED', filledSize: 0, filledValue: 0, averageFilledPrice: 0 };

      await engine.syncFundOrders(EXCHANGE, PAIR);

      const after = readState();
      assert.equal(after.usdcFundSize, booked.usdcFundSize);
      assert.equal(after.netFees, booked.netFees);
      assert.equal(after.outstandingOrdersAsset, 0);
      assert.equal(after.orders[0].status, 'sell_failed');
      assert.ok(Math.abs(after.orders[0].sellQuantity - row.sellQuantity) < 1e-12);
      assert.deepEqual(feeLookups, [], 'no fee lookup when nothing executed');
      assert.equal(loggedSellFills.length, 0);
    });

    it('fixed DCA: an UNKNOWN status keeps the sell owned and pending; a full fill books once', async () => {
      const row = await buyWithRestingSell();
      const booked = readState();
      sellStatus[row.orderId] = { orderId: row.orderId, status: 'UNKNOWN', filledSize: row.sellQuantity * 0.4, filledValue: 1, averageFilledPrice: 0 };

      assert.equal((await engine.syncFundOrders(EXCHANGE, PAIR)).filledOrders.length, 0);
      assert.deepEqual(readState(), booked, 'nothing changes while the status is unconfirmed');

      const value = row.sellQuantity * row.sellPrice;
      sellStatus[row.orderId] = { orderId: row.orderId, status: 'FILLED', filledSize: row.sellQuantity, filledValue: value, averageFilledPrice: row.sellPrice };
      await engine.syncFundOrders(EXCHANGE, PAIR);
      await engine.syncFundOrders(EXCHANGE, PAIR);
      const after = readState();
      assert.equal(after.orders[0].status, 'filled');
      assert.ok(Math.abs(after.usdcFundSize - (booked.usdcFundSize + value - 0.5)) < 1e-9, 'credited once');
    });

    describe('unavailable fee detail is never a permanent zero (issue #1892)', () => {
      const failFees = (orderId) => { throw Object.assign(new Error(`fills incomplete for ${orderId}`), { incompleteFills: true }); };

      it('fixed DCA: the status fee credits 103 of a 105 sell even when fill history is down, once', async () => {
        const row = await buyWithRestingSell();
        const booked = readState();
        ex.adapter.getOrderFillSummary = async (id) => { feeLookups.push(id); failFees(id); };
        sellStatus[row.orderId] = { orderId: row.orderId, status: 'FILLED', filledSize: row.sellQuantity, filledValue: 105, averageFilledPrice: row.sellPrice, totalFees: 2 };

        assert.equal((await engine.syncFundOrders(EXCHANGE, PAIR)).filledOrders.length, 1);
        await engine.syncFundOrders(EXCHANGE, PAIR);
        const after = readState();
        assert.equal(after.orders[0].status, 'filled');
        assert.equal(after.orders[0].sellNetFees, 2);
        assert.equal(after.orders[0].netProceeds, 103);
        assert.ok(Math.abs(after.usdcFundSize - (booked.usdcFundSize + 103)) < 1e-9);
      });

      it('fixed DCA: with no authoritative fee the sell stays pending until history recovers, then finalizes once', async () => {
        const row = await buyWithRestingSell();
        const booked = readState();
        let historyUp = false;
        ex.adapter.getOrderFillSummary = async (id) => {
          feeLookups.push(id);
          if (!historyUp) failFees(id);
          return { totalFees: 2, totalRebates: 0, netFees: 2, fills: [] };
        };
        // Zero in the status is the adapter default/placeholder, not proof of a zero fee.
        sellStatus[row.orderId] = { orderId: row.orderId, status: 'FILLED', filledSize: row.sellQuantity, filledValue: 105, averageFilledPrice: row.sellPrice, totalFees: 0 };

        assert.equal((await engine.syncFundOrders(EXCHANGE, PAIR)).filledOrders.length, 0);
        assert.deepEqual(readState(), booked, 'nothing is finalized or credited while fees are unknown');
        assert.equal(readState().orders[0].status, 'pending');

        historyUp = true;
        restartEngine();
        assert.equal((await engine.syncFundOrders(EXCHANGE, PAIR)).filledOrders.length, 1);
        assert.equal((await engine.syncFundOrders(EXCHANGE, PAIR)).filledOrders.length, 0);
        const after = readState();
        assert.equal(after.orders[0].status, 'filled');
        assert.equal(after.orders[0].netProceeds, 103);
        assert.ok(Math.abs(after.usdcFundSize - (booked.usdcFundSize + 103)) < 1e-9, 'credited exactly once');
        assert.equal(ex.placedBuys, 1, 'no replacement order');
      });

      it('fixed DCA: a cancelled partial with unknown fees stays pending, then books once', async () => {
        const row = await buyWithRestingSell();
        const booked = readState();
        let historyUp = false;
        ex.adapter.getOrderFillSummary = async (id) => {
          if (!historyUp) failFees(id);
          return { totalFees: 0.5, totalRebates: 0, netFees: 0.5, fills: [] };
        };
        const executed = row.sellQuantity * 0.4;
        sellStatus[row.orderId] = { orderId: row.orderId, status: 'CANCELLED', filledSize: executed, filledValue: executed * row.sellPrice, averageFilledPrice: row.sellPrice };

        assert.equal((await engine.syncFundOrders(EXCHANGE, PAIR)).filledOrders.length, 0);
        assert.deepEqual(readState(), booked);
        historyUp = true;
        assert.equal((await engine.syncFundOrders(EXCHANGE, PAIR)).filledOrders.length, 1);
        assert.equal((await engine.syncFundOrders(EXCHANGE, PAIR)).filledOrders.length, 0);
        assert.equal(readState().orders[0].status, 'sell_failed');
      });

      it('genuine zero fees and signed rebates are still honored', async () => {
        ex.adapter.getOrderFillSummary = async () => ({ totalFees: 0, totalRebates: 0, netFees: 0, fills: [] });
        const row = await buyWithRestingSell();
        sellStatus[row.orderId] = { orderId: row.orderId, status: 'FILLED', filledSize: row.sellQuantity, filledValue: 105, averageFilledPrice: row.sellPrice };
        await engine.syncFundOrders(EXCHANGE, PAIR);
        assert.equal(readState().orders[0].netProceeds, 105);

        const rebateOrders = await orderManager.checkFilledOrders([{ orderId: 'rb' }], {
          name: EXCHANGE,
          getOrder: async () => ({ status: 'FILLED', filledSize: 1, filledValue: 105, averageFilledPrice: 105, totalFees: -0.4 }),
          getOrderFillSummary: async () => { throw new Error('down'); },
        });
        assert.equal(rebateOrders[0].netFees, -0.4);
        assert.equal(rebateOrders[0].rebates, 0.4);
        assert.equal(rebateOrders[0].netProceeds, 105.4);
      });

      it('Fibonacci: a filled sell with unknown fees is not settled or replaced until fees return', async () => {
        fundConfig.dcaStrategy = 'fibonacci';
        fundConfig.fibBaseAmount = 100;
        ex.sellMode = 'accept';
        const nextInterval = () => writeState({ ...readState(), lastRunId: 'an-earlier-interval' });
        assert.equal((await engine.runIntervalCycle(EXCHANGE, PAIR)).status, 'success');
        const first = readState();
        const sellId = first.fibActiveSellOrderId;
        let historyUp = false;
        ex.adapter.getOrderFillSummary = async (id) => {
          if (!historyUp) failFees(id);
          return { totalFees: 0.5, totalRebates: 0, netFees: 0.5, fills: [] };
        };
        sellStatus[sellId] = { orderId: sellId, status: 'FILLED', filledSize: first.outstandingOrdersAsset, filledValue: 105, averageFilledPrice: 52000 };

        nextInterval();
        await engine.runIntervalCycle(EXCHANGE, PAIR);
        const stuck = readState();
        assert.equal(stuck.fibActiveSellOrderId, sellId, 'the filled sell stays the cycle\'s owned sell');
        assert.equal(stuck.fibCreditedSellOrderIds?.length ?? 0, 0);

        historyUp = true;
        restartEngine();
        nextInterval();
        const attempts = ex.sellAttempts.length;
        await engine.runIntervalCycle(EXCHANGE, PAIR);
        const settledState = readState();
        assert.notEqual(settledState.fibActiveSellOrderId, sellId);
        assert.ok(ex.sellAttempts.length > attempts);
      });
    });

    it('Fibonacci: an expired partial is credited once, keeps its cycle and holdback, and shrinks every replacement', async () => {
      fundConfig.dcaStrategy = 'fibonacci';
      fundConfig.fibBaseAmount = 100;
      ex.sellMode = 'accept';
      const nextInterval = () => writeState({ ...readState(), lastRunId: 'an-earlier-interval' });

      assert.equal((await engine.runIntervalCycle(EXCHANGE, PAIR)).status, 'success');
      const first = readState();
      const firstSell = first.fibActiveSellOrderId;
      const firstQty = ex.sellAttempts.at(-1).size;
      const executed = firstQty * 0.4;
      const value = executed * 52000;
      sellStatus[firstSell] = { orderId: firstSell, status: 'EXPIRED', filledSize: executed, filledValue: value, averageFilledPrice: 52000 };

      nextInterval();
      assert.equal((await engine.runIntervalCycle(EXCHANGE, PAIR)).status, 'success');
      const second = readState();
      const boughtAsset = second.fibCumulativeAsset - first.fibCumulativeAsset;
      const target = second.fibCumulativeAsset * (1 - fundConfig.holdbackPercent / 100);
      assert.ok(Math.abs(ex.sellAttempts.at(-1).size - (target - executed)) < 1e-12, 'replacement excludes the executed portion');
      assert.ok(Math.abs(second.fibCycleSoldAsset - executed) < 1e-12);
      assert.deepEqual(second.fibCreditedSellOrderIds, [firstSell]);
      assert.equal(second.fibPosition, 2, 'the cycle continues');
      assert.ok(boughtAsset > 0);
      assert.equal(second.assetReserves, first.assetReserves, 'holdback is not realized by a partial');
      assert.ok(Math.abs(second.fibPendingHoldback - second.fibCumulativeAsset * fundConfig.holdbackPercent / 100) < 1e-12);
      const allocated = second.totalAllocated - first.totalAllocated;
      // Fund: + executed proceeds (less 0.5 sell fee) − this interval's buy (plus its 0.5 fee).
      assert.ok(Math.abs(second.usdcFundSize - (first.usdcFundSize + value - 0.5 - allocated - 0.5)) < 1e-9);
      assert.ok(Math.abs(second.outstandingOrdersAsset - (target - executed)) < 1e-12, 'exposure is the resting replacement');

      // A later replacement (the resting sell untouched, another buy) still
      // subtracts what already sold — and credits nothing again.
      const replacement = second.fibActiveSellOrderId;
      sellStatus[replacement] = { orderId: replacement, status: 'OPEN', filledSize: 0, filledValue: 0, averageFilledPrice: 0 };
      restartEngine();
      nextInterval();
      assert.equal((await engine.runIntervalCycle(EXCHANGE, PAIR)).status, 'success');
      const third = readState();
      const thirdTarget = third.fibCumulativeAsset * (1 - fundConfig.holdbackPercent / 100);
      assert.ok(Math.abs(ex.sellAttempts.at(-1).size - (thirdTarget - executed)) < 1e-12);
      assert.ok(Math.abs(third.fibCycleSoldAsset - executed) < 1e-12);
      assert.ok(Math.abs(third.usdcFundSize - (second.usdcFundSize - (third.totalAllocated - second.totalAllocated) - 0.5)) < 1e-9, 'no second credit');

      // An unconfirmed status keeps the resting sell owned: no replacement.
      const owned = third.fibActiveSellOrderId;
      sellStatus[owned] = { orderId: owned, status: 'UNKNOWN', filledSize: 0, filledValue: 0, averageFilledPrice: 0 };
      const attempts = ex.sellAttempts.length;
      nextInterval();
      assert.equal((await engine.runIntervalCycle(EXCHANGE, PAIR)).status, 'sell_placement_failed');
      assert.equal(ex.sellAttempts.length, attempts, 'no second sell beside a possibly-live one');
      assert.equal(readState().fibActiveSellOrderId, owned);
    });

    // issue #2099 — the active sell fills between the top-of-cycle check and the
    // replacement placement. The carried cycle must be sized and costed as a whole.
    describe('already-filled race with uncovered buys carried forward (issue #2099)', () => {
      /** @type {string} */
      let sellId;
      /** @type {number} */
      let sellQty;
      /** @type {Array<Object>} */
      let loggedSellOrders;
      /** @type {Function} */
      let originalLogFibSellOrder;

      /** Interval 1 books buy #1 and places its sell; then seed buy #2, whose sell never placed (uncovered). */
      const seedUncoveredBuy = async () => {
        ex.sellMode = 'accept';
        assert.equal((await engine.runIntervalCycle(EXCHANGE, PAIR)).status, 'success');
        const first = readState();
        sellId = first.fibActiveSellOrderId;
        sellQty = first.outstandingOrdersAsset;
        const extraAsset = 0.02;
        const extraCost = extraAsset * PRICE;
        writeState({
          ...first,
          lastRunId: 'an-earlier-interval',
          fibCumulativeAsset: first.fibCumulativeAsset + extraAsset,
          fibCumulativeCost: first.fibCumulativeCost + extraCost,
          fibPosition: first.fibPosition + 1,
        });
        restartEngine();
        return { uncoveredAsset: extraAsset };
      };

      /** Top-of-cycle read sees the sell still open; the placement read and every later read see it filled. */
      const fillOnSecondRead = () => {
        const base = ex.adapter.getOrder;
        let reads = 0;
        ex.adapter.getOrder = async (orderId) => {
          if (orderId !== sellId) return base(orderId);
          reads += 1;
          if (reads === 1) return { orderId, status: 'OPEN', filledSize: 0, filledValue: 0, averageFilledPrice: 0 };
          return { orderId, status: 'FILLED', filledSize: sellQty, filledValue: sellQty * PRICE, averageFilledPrice: PRICE };
        };
      };

      beforeEach(() => {
        fundConfig.dcaStrategy = 'fibonacci';
        fundConfig.fibBaseAmount = 100;
        loggedSellOrders = [];
        originalLogFibSellOrder = logger.logFibSellOrder;
        logger.logFibSellOrder = (sellOrder, state, cycleInfo) => { loggedSellOrders.push({ sellOrder, cycleInfo }); };
      });

      afterEach(() => {
        logger.logFibSellOrder = originalLogFibSellOrder;
      });

      it('sizes and costs the replacement sell from the whole carried cycle, with its full holdback', async () => {
        const { uncoveredAsset } = await seedUncoveredBuy();
        loggedSellOrders.length = 0; // only the race interval's sell is under test
        fillOnSecondRead();
        ex.sellMode = 'accept';
        const attempts = ex.sellAttempts.length;

        const result = await engine.runIntervalCycle(EXCHANGE, PAIR);
        assert.equal(result.status, 'success', JSON.stringify(result));

        const after = readState();
        // Carried cycle: buy #2 (uncovered) + buy #3 (this interval). Buy #1 was covered by the sell that filled.
        const carriedAsset = after.fibCumulativeAsset;
        assert.ok(carriedAsset - uncoveredAsset > 0, 'this interval\'s buy is carried too');
        assert.equal(ex.sellAttempts.length, attempts + 1, 'exactly one replacement sell');
        const placed = ex.sellAttempts.at(-1);
        assert.ok(Math.abs(placed.size - carriedAsset * 0.9) < 1e-9, `size ${placed.size} covers the carried cycle`);
        assert.ok(Math.abs(after.fibPendingHoldback - carriedAsset * 0.1) < 1e-9, 'holdback covers every carried buy');
        assert.ok(Math.abs(after.outstandingOrdersAsset - placed.size) < 1e-12);

        const carriedAvg = after.fibCumulativeCost / after.fibCumulativeAsset;
        assert.ok(Math.abs(placed.price - carriedAvg * 1.02) < 1e-6, 'priced from the combined average cost basis');

        assert.equal(loggedSellOrders.length, 1);
        assert.ok(Math.abs(loggedSellOrders[0].cycleInfo.cumulativeAsset - carriedAsset) < 1e-12, 'logs the carried cycle, not the pre-reset one');
      });

      it('a replacement placement that fails after the settle leaves the carried buys durable and covered by the next sell', async () => {
        const { uncoveredAsset } = await seedUncoveredBuy();
        const beforeReserves = readState().assetReserves;
        const beforeHoldback = readState().fibPendingHoldback;
        fillOnSecondRead();
        ex.sellMode = 'reject';

        const failed = await engine.runIntervalCycle(EXCHANGE, PAIR);
        assert.equal(failed.status, 'sell_placement_failed', JSON.stringify(failed));
        const afterFailure = readState();
        // The filled cycle was settled and saved before the placement failed.
        assert.equal(afterFailure.fibActiveSellOrderId, null);
        assert.ok(Math.abs(afterFailure.assetReserves - (beforeReserves + beforeHoldback)) < 1e-9, 'settled holdback is credited once');
        assert.ok(afterFailure.fibCumulativeAsset > uncoveredAsset, 'the carried buys are not dropped');
        assert.equal(afterFailure.fibSellOrderCoveredAsset, 0);

        // Next interval (buy #4) places one sell covering everything still carried.
        ex.sellMode = 'accept';
        writeState({ ...readState(), lastRunId: 'an-earlier-interval' });
        assert.equal((await engine.runIntervalCycle(EXCHANGE, PAIR)).status, 'success');
        const recovered = readState();
        assert.ok(Math.abs(ex.sellAttempts.at(-1).size - recovered.fibCumulativeAsset * 0.9) < 1e-9);
        assert.ok(recovered.fibCumulativeAsset > afterFailure.fibCumulativeAsset);
      });
    });
  });

  // -------------------------------------------------------------------------
  // issue #1891 — consolidation aborts while cancelling (a cancel is rejected
  // or throws, or a post-cancel status read fails). The earlier sells are
  // already cancelled on the exchange, so the public engine caller must
  // restore them and persist the outcome rather than leave state claiming
  // they are still resting.
  // -------------------------------------------------------------------------
  describe('consolidation aborted mid-cancel (issue #1891)', () => {
    /** @type {Record<string, 'cancelled'|'filled'>} */
    let remote;
    /** @type {string[]} */
    let cancelCalls;
    /** @type {Record<string, 'false'|'throw'>} */
    let cancelFault;
    /** @type {Record<string, boolean>} */
    let statusFault;
    /** @type {Set<string>} */
    let fillOnCancel;

    beforeEach(() => {
      fillOnCancel = new Set();
      remote = {};
      cancelCalls = [];
      cancelFault = {};
      statusFault = {};
      ex.adapter.cancelOrder = async (orderId) => {
        cancelCalls.push(orderId);
        if (cancelFault[orderId] === 'throw') throw new Error('cancel 503');
        if (cancelFault[orderId] === 'false') return { success: false };
        remote[orderId] = fillOnCancel.has(orderId) ? 'filled' : 'cancelled';
        return { success: true };
      };
      const buyStatus = ex.adapter.getOrder;
      ex.adapter.getOrder = async (orderId) => {
        if (orderId.startsWith('buy-')) return buyStatus(orderId);
        if (remote[orderId] && statusFault[orderId]) throw new Error('status 503');
        if (remote[orderId] === 'filled') return { orderId, status: 'FILLED', completionPercentage: 100 };
        return { orderId, status: remote[orderId] ? 'CANCELLED' : 'OPEN', completionPercentage: 0 };
      };
    });

    /** Run one real cycle, then clone its resting sell into `count` tracked sells. */
    const restingSells = async (count) => {
      ex.sellMode = 'accept';
      assert.equal((await engine.runIntervalCycle(EXCHANGE, PAIR)).status, 'success');
      const state = readState();
      const [first] = state.orders;
      const ids = [first.orderId];
      for (let i = 2; i <= count; i++) {
        const id = `live-${i}`;
        ids.push(id);
        state.orders.push({ ...first, orderId: id, buyOrderId: `buy-extra-${i}` });
      }
      state.outstandingOrdersAsset = first.sellQuantity * count;
      state.outstandingOrdersUSDC = first.sellQuantity * first.sellPrice * count;
      writeState(state);
      restartEngine();
      return { ids, size: first.sellQuantity, price: first.sellPrice };
    };

    const rowFor = (state, buyOrderId) => state.orders.find(o => o.buyOrderId === buyOrderId);

    const faults = [
      { name: 'a later cancel returns false', arm: (id) => { cancelFault[id] = 'false'; }, reason: /Failed to cancel order live-2/ },
      { name: 'a later cancel throws', arm: (id) => { cancelFault[id] = 'throw'; }, reason: /Failed to cancel order live-2: cancel 503/ },
      { name: 'a later status read fails', arm: (id) => { statusFault[id] = true; }, reason: /Failed to confirm cancellation of order live-2: status 503/ },
    ];

    for (const fault of faults) {
      it(`${fault.name}: the earlier cancelled sell is restored and durably replaced; the uncertain and untouched sells are left alone`, async () => {
        const { ids, size } = await restingSells(3);
        const [a, b, c] = ids;
        const before = readState();
        const buyOfA = before.orders[0].buyOrderId;
        fault.arm(b);
        ex.sellMode = 'accept';
        const placed = ex.sellAttempts.length;

        const result = await engine.executeConsolidation(EXCHANGE, PAIR);

        assert.equal(result.success, false);
        assert.match(result.error, fault.reason);
        assert.deepEqual(cancelCalls, [a, b], 'the sell after the failing one is never touched');
        assert.deepEqual(result.cancelledOrderIds, [a]);
        assert.deepEqual(result.restoredOrders, [{ oldOrderId: a, newOrderId: 'sell-2' }]);
        assert.deepEqual(result.failedRestoreOrderIds, []);
        assert.deepEqual(result.unresolvedRestoreOrderIds, []);
        assert.equal(ex.sellAttempts.length - placed, 1, 'exactly one restore sell: the uncertain order is not re-placed');
        assert.ok(Math.abs(ex.sellAttempts.at(-1).size - size) < 1e-12);

        // Cold reload: the restored id is durable; nothing else changed.
        restartEngine();
        const after = readState();
        assert.equal(rowFor(after, buyOfA).orderId, 'sell-2');
        assert.equal(rowFor(after, buyOfA).restoredFrom, a);
        assert.equal(rowFor(after, buyOfA).status, 'pending');
        assert.deepEqual(after.orders.slice(1).map(o => o.orderId), [b, c]);
        assert.ok(after.orders.every(o => o.status === 'pending'));
        assert.equal(after.outstandingOrdersAsset, before.outstandingOrdersAsset);
        assert.equal(after.outstandingOrdersUSDC, before.outstandingOrdersUSDC);
        assert.deepEqual(readIntents(), []);
        const status = await engine.checkStatus(EXCHANGE, PAIR);
        assert.equal(status.state.pendingOrders, 3);
        assert.equal(status.state.failedSells.length, 0);
      });
    }

    it('a definitively failed restore is flagged sell_failed and persisted with its exposure removed', async () => {
      const { ids, size, price } = await restingSells(3);
      const [a, b, c] = ids;
      const before = readState();
      cancelFault[b] = 'false';
      ex.sellMode = 'reject';

      const result = await engine.executeConsolidation(EXCHANGE, PAIR);

      assert.deepEqual(result.failedRestoreOrderIds, [a]);
      assert.deepEqual(result.restoredOrders, []);
      restartEngine();
      const after = readState();
      assert.equal(after.orders[0].status, 'sell_failed');
      assert.match(after.orders[0].sellFailedReason, /could not be re-placed/);
      assert.deepEqual(after.orders.slice(1).map(o => [o.orderId, o.status]), [[b, 'pending'], [c, 'pending']]);
      assert.ok(Math.abs(after.outstandingOrdersAsset - (before.outstandingOrdersAsset - size)) < 1e-12);
      assert.ok(Math.abs(after.outstandingOrdersUSDC - (before.outstandingOrdersUSDC - size * price)) < 1e-9);
      const status = await engine.checkStatus(EXCHANGE, PAIR);
      assert.equal(status.state.pendingOrders, 2);
      assert.equal(status.state.failedSells.length, 1, 'the unrestored sell stays visible');
    });

    it('an unresolved restore is flagged unknown and its placement intent keeps blocking the fund', async () => {
      const { ids } = await restingSells(2);
      const [a, b] = ids;
      cancelFault[b] = 'throw';
      ex.sellMode = 'unknown';
      ex.lookup = 'throw';

      const result = await engine.executeConsolidation(EXCHANGE, PAIR);

      assert.deepEqual(result.unresolvedRestoreOrderIds, [a]);
      assert.deepEqual(result.restoredOrders, []);
      restartEngine();
      const after = readState();
      assert.equal(after.orders[0].status, 'sell_failed');
      assert.match(after.orders[0].sellFailedReason, /may already be resting live/);
      assert.equal(after.orders[1].orderId, b);
      assert.equal(after.orders[1].status, 'pending');
      assert.equal(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR).length, 1);
    });

    it('a sell that filled during its cancel window is not restored; the other earlier sell is', async () => {
      const { ids } = await restingSells(3);
      const [a, b, c] = ids;
      fillOnCancel.add(a);
      cancelFault[c] = 'false';
      ex.sellMode = 'accept';
      const placed = ex.sellAttempts.length;

      const result = await engine.executeConsolidation(EXCHANGE, PAIR);

      assert.deepEqual(result.filledDuringCancelOrderIds, [a]);
      assert.deepEqual(result.cancelledOrderIds, [b]);
      assert.deepEqual(result.restoredOrders, [{ oldOrderId: b, newOrderId: 'sell-2' }]);
      assert.equal(ex.sellAttempts.length - placed, 1, 'the filled sell is never re-sold');
      restartEngine();
      const after = readState();
      assert.deepEqual(after.orders.map(o => o.orderId), [a, 'sell-2', c], 'the filled sell is left for normal fill reconciliation');
    });

    it('a first-order failure cancels nothing, restores nothing and changes no state', async () => {
      const { ids } = await restingSells(2);
      cancelFault[ids[0]] = 'false';
      const before = readState();
      const placed = ex.sellAttempts.length;

      const result = await engine.executeConsolidation(EXCHANGE, PAIR);

      assert.equal(result.success, false);
      assert.deepEqual(result.cancelledOrderIds, []);
      assert.deepEqual(result.restoredOrders, []);
      assert.equal(ex.sellAttempts.length, placed);
      assert.deepEqual(readState(), before);
    });
  });
});
