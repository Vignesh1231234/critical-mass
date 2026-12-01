// @ts-check
//
// Review round 2: can startup ADOPT a partially filled, exactly-size-matched,
// fund-tagged orphan onto its TP-less body, and leave the rest to the normal
// fill path? This drives the REAL order executor the engine builds (its
// checkPendingOrderFills poll → onFillDetected → handleOrderFill → partial-sell
// freeze, booking and re-place) against an in-memory exchange, and checks the
// tranche that executed before adoption is booked exactly once with the
// prorated cost, the body keeps the remainder, and the body completes when its
// re-placed TP fills.
//
// The engine's executor captures the cached coinbase adapter instance at
// construction, so the test patches that instance's methods (t.mock.method)
// and fails on any real network call. Disk safety: a disposable data root.
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-startup-orphan-partial-test');

const configUtils = require('../src/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => {};

const websocketFeedModule = require('../src/websocket-feed');
const originalCreateWebSocketFeed = websocketFeedModule.createWebSocketFeed;
websocketFeedModule.createWebSocketFeed = () => ({ connect: () => {}, disconnect: () => {} });

const { createRegimeEngine } = require('../src/regime-engine');
const { getAdapter } = require('../src/adapters');
const { createEngineClientOrderId } = require('../src/engine-client-order-id');

const engines = [];
after(async () => {
  for (const eng of engines) {
    await eng.stop().catch(() => {});
    eng._test.clearTimers();
  }
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  websocketFeedModule.createWebSocketFeed = originalCreateWebSocketFeed;
  isolatedData.cleanup();
});

const flush = async (until, label) => {
  for (let i = 0; i < 200; i++) {
    if (until()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${label}`);
};

const near = (actual, expected, label, tolerance = 1e-9) => assert.ok(Math.abs(actual - expected) < tolerance, `${label}: ${actual} vs ${expected}`);
// USD amounts are rounded to cents (roundUSDC) by the booking.
const CENT = 0.0051;

/**
 * In-memory exchange for one product: resting orders with cumulative fills,
 * trade rows per order, cancel and placement.
 */
const makeExchange = () => {
  const orders = new Map(); // orderId -> {orderId, side, size, price, filled, status, clientOrderId, trades: []}
  let placed = 0;
  const statusOf = (o) => ({
    orderId: o.orderId, productId: 'BTC-USDC', side: o.side, status: o.status,
    filledSize: o.filled, filledValue: o.trades.reduce((s, t) => s + t.size * t.price, 0),
    averageFilledPrice: o.price, completionPercentage: (o.filled / o.size) * 100, totalFees: 0,
    createdTime: '2026-11-21T07:53:41Z', clientOrderId: o.clientOrderId,
  });
  const fill = (orderId, size) => {
    const o = orders.get(orderId);
    o.trades.push({ size, price: o.price, tradeId: `${orderId}-t${o.trades.length + 1}` });
    o.filled += size;
    o.status = o.filled >= o.size - 1e-12 ? 'FILLED' : 'PARTIALLY_FILLED';
  };
  const methods = {
    getProductDetails: async () => ({ baseMinSize: '0.00001', baseIncrement: '0.00000001', quoteIncrement: '0.01', price: 92000 }),
    getCurrentPrice: async () => 92000,
    getAccountBalance: async () => ({ available: 0, hold: 0 }),
    getCandles: async () => [],
    getBidAsk: async () => ({ bid: 91999, ask: 92001 }),
    loadCredentials: () => ({ apiKey: 'test', apiSecret: 'test' }),
    getOpenOrders: async () => [...orders.values()]
      .filter(o => o.status === 'OPEN' || o.status === 'PARTIALLY_FILLED')
      .map(o => ({ ...statusOf(o), size: o.size - o.filled, originalSize: o.size, price: o.price })),
    getOrder: async (orderId) => {
      const o = orders.get(orderId);
      if (!o) throw Object.assign(new Error(`order ${orderId} not found`), { status: 404 });
      return statusOf(o);
    },
    getOrderFills: async (orderId) => (orders.get(orderId)?.trades || []).map(t => ({
      tradeId: t.tradeId, orderId, side: 'sell', price: String(t.price), size: String(t.size),
      totalCommission: '0', rebate: '0', tradeTime: new Date().toISOString(),
    })),
    cancelOrder: async (orderId) => {
      const o = orders.get(orderId);
      if (!o || o.status === 'FILLED') return { success: false };
      o.status = 'CANCELLED';
      return { success: true };
    },
    placeLimitSell: async (_productId, size, price, options = {}) => {
      const orderId = `placed-${++placed}`;
      orders.set(orderId, { orderId, side: 'SELL', size, price, filled: 0, status: 'OPEN', clientOrderId: options.clientOrderId, trades: [] });
      return { success: true, orderId, clientOrderId: options.clientOrderId, baseSize: size, limitPrice: price };
    },
  };
  return { orders, methods, fill };
};

const runScenario = async (t, { preIngested }) => {
    const fetchCalls = [];
    t.mock.method(global, 'fetch', async (url) => { fetchCalls.push(String(url)); throw new Error('network disabled in test'); });

    const pair = `__orphan_partial_${process.pid}_${preIngested ? 'pre' : 'fresh'}__`;
    const exchange = makeExchange();
    const shared = getAdapter('coinbase');
    for (const [name, impl] of Object.entries(exchange.methods)) {
      if (typeof shared[name] === 'function') t.mock.method(shared, name, impl);
      else { shared[name] = impl; t.after(() => { delete shared[name]; }); }
    }

    const eng = createRegimeEngine('coinbase', pair, { dryRun: false, productId: 'BTC-USDC' }, {});
    engines.push(eng);
    eng._test.setRecoveryModule({
      recoverState: async () => ({
        position: { totalAsset: 0, totalCostBasis: 0, avgCostBasis: 0, cycleBuys: 0, lastEntryPrice: 0, lastEntryTime: 0 },
        openOrders: new Map(), discrepancies: [],
      }),
    });
    const body = {
      id: 'body-partial-orphan', tier: 'satellite', assetQty: 0.01, avgPrice: 90000, costBasis: 900,
      tpOrderId: null, tpPrice: 0, assetOnOrder: 0,
      sourceOrderIds: ['buy-partial-1'], buyOrders: [{ orderId: 'buy-partial-1', price: 90000, assetQty: 0.01, sizeUsdc: 900 }],
    };
    eng._getPositionState().celestialBodies = [body];
    eng._getPositionState().totalAsset = 0.01;
    eng.getFillLedger().ingestFill({ tradeId: 'trade-buy-partial-1', orderId: 'buy-partial-1', side: 'buy', price: '90000', size: '0.01' });

    // The orphan is exactly the TP the engine would place for this body, and
    // 0.004 of it sold (in two trades) while no body owned it.
    const { tpPrice, sellQty } = eng._test.planBodyTp(body);
    exchange.orders.set('orphan-partial', {
      orderId: 'orphan-partial', side: 'SELL', size: sellQty, price: tpPrice, filled: 0, status: 'OPEN',
      clientOrderId: createEngineClientOrderId('coinbase', pair), trades: [],
    });
    exchange.fill('orphan-partial', 0.0025);
    exchange.fill('orphan-partial', 0.0015);
    if (preIngested) {
      // The trade rows reached the ledger before startup (e.g. a drift sweep
      // while the order was unowned): booking takes planSellBooking's replay
      // branch instead of booking freshly ingested rows.
      for (const row of await exchange.methods.getOrderFills('orphan-partial')) eng.getFillLedger().ingestFill(row);
    }
    const ledger = eng.getFillLedger();
    const buyConsumption = () => ledger.getFillsForOrder('buy-partial-1')[0].consumedBy || {};
    const heldOpenCost = () => ledger.getDerivedRealizedPnL().heldOpenBuyCostBasis;
    near(heldOpenCost(), 900, 'the whole buy is open before any sale', CENT);

    assert.equal((await eng.start()).success, true);
    const live = () => eng._getPositionState().celestialBodies.find(b => b.id === body.id);
    assert.equal(live().tpOrderId, 'orphan-partial', 'adopted onto its body');
    assert.equal([...exchange.orders.values()].filter(o => o.orderId.startsWith('placed-')).length, 0, 'no second TP at startup');

    // Normal polling: the executor sees the partial, the engine freezes it
    // (cancels the remainder), books the 0.004 tranche and re-places a TP.
    const exec = eng._test.getOrderExecutor();
    await exec.checkPendingOrderFills();
    await flush(() => live()?.tpOrderId?.startsWith('placed-'), 'the re-placed remainder TP');

    const orphanRows = ledger.getFillsForOrder('orphan-partial');
    near(orphanRows.reduce((s, r) => s + Number(r.size), 0), 0.004, 'pre-adoption tranche booked');
    assert.equal(orphanRows.length, 2, 'each trade ingested once');
    near(live().assetQty, 0.006, 'the body keeps the unsold remainder');
    near(live().costBasis, 540, 'cost prorated: 900 × (1 − 0.004/0.01)', CENT);
    const expectedPnl = 0.004 * tpPrice - 360;
    near(eng._getPositionState().realizedPnL, expectedPnl, 'realized = proceeds − prorated cost', CENT);
    assert.equal(exchange.orders.get('orphan-partial').status, 'CANCELLED', 'remainder frozen');
    // Per-sell annotations are written to every row of the order and read once.
    assert.equal(new Set(orphanRows.map(r => r.bodyPnl)).size, 1, 'one bodyPnl value on every row of the order');
    near(orphanRows[0].bodyPnl, expectedPnl, 'bodyPnl = proceeds − prorated cost', CENT);
    near(buyConsumption()['orphan-partial'], 0.004, 'the buy records what this sell consumed');
    near(heldOpenCost(), 540, 'heldOpenBuyCostBasis after the partial', CENT);

    // A second poll books nothing more.
    await exec.checkPendingOrderFills();
    await flush(() => true, 'settle');
    assert.equal(ledger.getFillsForOrder('orphan-partial').length, 2);
    near(eng._getPositionState().realizedPnL, expectedPnl, 'no double booking', CENT);

    // The re-placed TP fills: the body completes through the body-TP path.
    const remainderTp = exchange.orders.get(live().tpOrderId);
    exchange.fill(remainderTp.orderId, remainderTp.size);
    await exec.checkPendingOrderFills();
    await flush(() => eng._getPositionState().celestialBodies.length === 0, 'the body to complete');

    // Holdback is zero-cost by design: the closing sale carries the cost
    // prorated to what it sold (CLAUDE.md P&L model).
    const remainderPnl = remainderTp.size * remainderTp.price - 540 * (remainderTp.size / 0.006);
    near(eng._getPositionState().realizedPnL, expectedPnl + remainderPnl, 'both sales booked once each', 2 * CENT);
    near(eng._getPositionState().realizedAssetPnL, 0.006 - remainderTp.size, 'the remainder TP\'s planned holdback is kept as reserves');
    near(buyConsumption()[remainderTp.orderId], 0.006, 'the closing sale consumes the rest (sold + holdback)');
    near(heldOpenCost(), 0, 'nothing of the buy is open once the body completes', CENT);
    assert.deepEqual(fetchCalls, [], 'no network');
};

describe('startup adopts a partially filled orphan; the real executor poll books it (review round 2)', () => {
  it('books the pre-adoption tranche exactly once at the prorated cost, keeps the remainder, then completes the body', async (t) => {
    await runScenario(t, { preIngested: false });
  });

  it('books it the same way when the orphan\'s trade rows were already in the ledger before startup (replay branch)', async (t) => {
    await runScenario(t, { preIngested: true });
  });
});
