// @ts-check
//
// Startup rectifies open sells no body tracks (orphans), automatically.
//
// Incident 2026-11-21 (Coinbase BTC-USDC): a roll-up raced the TP safety net,
// which placed a body TP for the roll-up's source body; the merge then removed
// that body and the TP belonged to nobody. Every restart only logged
// "Untracked sell order … NOT adopting (manual review required)". Startup now
// proves ownership by the fund-scoped client order id every regime placement
// carries, and adopts (a body without a TP that the order was sized for) or
// cancels (no such body) this fund's own orphans. Anything without this
// fund's tag is never touched.
//
// Drives the real engine start() with mock exchange deps (no network), like
// startup-tp-reprice.test.js. Disk safety: throwaway pairs under a disposable
// temp root, removed in after().
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-startup-orphan-orders-test');

const configUtils = require('../src/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => {};

const websocketFeedModule = require('../src/websocket-feed');
const originalCreateWebSocketFeed = websocketFeedModule.createWebSocketFeed;
websocketFeedModule.createWebSocketFeed = () => ({ connect: () => {}, disconnect: () => {} });

const { createRegimeEngine } = require('../src/regime-engine');
const { createEngineClientOrderId } = require('../src/engine-client-order-id');
const { recordPlacementIntent, updatePlacementIntent, getBlockingPlacementIntents, describePlacementIntents } = require('../src/placement-intent-storage');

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

/** Capture console output by level while `run` executes. */
const captureLogs = async (run) => {
  const lines = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  console.log = line => lines.push(['info', String(line)]);
  console.warn = line => lines.push(['warn', String(line)]);
  console.error = line => lines.push(['error', String(line)]);
  try {
    return { result: await run(), lines };
  } finally {
    Object.assign(console, original);
  }
};

const BODY_ID = 'body-orphan-test-1';
const makeBody = (over = {}) => ({
  id: BODY_ID,
  tier: 'satellite',
  assetQty: 0.01,
  avgPrice: 90000,
  costBasis: 900,
  tpOrderId: null,
  tpPrice: 0,
  assetOnOrder: 0,
  sourceOrderIds: ['buy-orphan-1'],
  buyOrders: [{ orderId: 'buy-orphan-1', price: 90000, assetQty: 0.01, sizeUsdc: 900 }],
  ...over,
});

let pairSeq = 0;
const nextPair = () => `__orphan_${process.pid}_${++pairSeq}__`;

/**
 * A started-ready engine whose adapter lists `openOrders` and records every
 * exchange-side and executor-side action, in order, on `events`.
 */
const DEFAULT_PRODUCT = { baseMinSize: '0.00001', baseIncrement: '0.00000001', quoteIncrement: '0.01' };
const makeEngine = (pair, { openOrders = () => [], cancelOrder, getOrder, getOrderFills, findOrderByClientOrderId, safeCancelOrder, productDetails = DEFAULT_PRODUCT } = {}) => {
  const events = [];
  const restores = [];
  const cancelled = new Set();
  const eng = createRegimeEngine('coinbase', pair, { dryRun: false, productId: 'BTC-USDC' }, {});
  const adapter = {
    getProductDetails: async () => productDetails,
    getCurrentPrice: async () => 92000,
    getOpenOrders: async () => openOrders(),
    getAccountBalance: async () => ({ available: 0, hold: 0 }),
    getOrder: getOrder || (async (orderId) => ({ status: cancelled.has(orderId) ? 'CANCELLED' : 'OPEN', filledSize: 0 })),
    getOrderFills: getOrderFills || (async () => []),
    cancelOrder: async (orderId) => {
      events.push(['cancelOrder', orderId]);
      const result = cancelOrder ? await cancelOrder(orderId) : { success: true };
      if (result.success) cancelled.add(orderId);
      return result;
    },
    loadCredentials: () => ({ apiKey: 'test', apiSecret: 'test' }),
    ...(findOrderByClientOrderId ? { findOrderByClientOrderId } : {}),
  };
  eng._test.setAdapter(adapter);
  eng._test.setOrderExecutor({
    // Same contract as the executor's safeCancelOrder (cancel, then read the
    // order to a terminal verdict), without its real-time poll delays.
    safeCancelOrder: safeCancelOrder || (async (orderId) => {
      const ack = await adapter.cancelOrder(orderId);
      const status = await adapter.getOrder(orderId);
      if (status?.status === 'FILLED') return { cancelled: false, filled: true, filledSize: status.filledSize };
      if (status?.status === 'CANCELLED') return { cancelled: true, filled: false, filledSize: status.filledSize || 0 };
      void ack;
      return { cancelled: false, filled: false, filledSize: 0 };
    }),
    capabilities: { liveReconciliation: true },
    adoptPlacement: (order, intent) => {
      restores.push({ bodyId: intent.bodyId, tpOrderId: order.orderId, assetOnOrder: intent.size, tpPrice: intent.price });
      return { tracked: true, message: 'adopted' };
    },
    getPendingOrdersList: () => [],
    isBodyTpOrder: () => false,
    isTrackedTpOrder: () => false,
    setPriceIncrement: () => {},
    getPendingCounts: () => ({ total: 0 }),
    getOrderPlacedAt: () => null,
    isLadderOrder: () => false,
    restorePendingOrder: () => {},
    markSettled: () => {},
    checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
    handleOrderFill: () => {},
    restoreBodyTpOrder: (bodyId, tpOrderId, assetOnOrder, tpPrice) => {
      restores.push({ bodyId, tpOrderId, assetOnOrder, tpPrice });
    },
    cancelBodyTpOrder: async () => ({ cancelled: true, filled: false, filledSize: 0 }),
    placeBodyTpOrder: async (size, price, bodyId) => {
      // The real executor refuses every placement while an intent blocks the fund.
      if (getBlockingPlacementIntents('coinbase', pair).length > 0) {
        events.push(['placementRefused', bodyId]);
        return { success: false, pending: true, errorMessage: 'unresolved placement intent' };
      }
      events.push(['placeBodyTpOrder', bodyId, size, price]);
      return { success: true, orderId: `tp-fresh-${events.length}` };
    },
    removeBodyTracking: () => {},
    exportState: () => ({}),
    cancelAllEntries: async () => {},
    cancelAllLadderOrders: async () => {},
    cancelTpOrder: async () => ({ cancelled: true }),
    handleOrderCancel: () => {},
  });
  eng._test.setRecoveryModule({
    recoverState: async () => ({
      position: { totalAsset: 0, totalCostBasis: 0, avgCostBasis: 0, cycleBuys: 0, lastEntryPrice: 0, lastEntryTime: 0 },
      openOrders: new Map(),
      discrepancies: [],
    }),
  });
  engines.push(eng);
  return { eng, events, restores };
};

/** Start an engine holding `bodies` (their buys in its ledger) and return what it did. */
const startWith = async (pair, bodies, opts) => {
  const ctx = makeEngine(pair, opts);
  ctx.eng._getPositionState().celestialBodies = bodies;
  const ledger = ctx.eng.getFillLedger();
  for (const body of bodies) {
    for (const buy of body.buyOrders || []) {
      ledger.ingestFill({ tradeId: `trade-${buy.orderId}`, orderId: buy.orderId, side: 'buy', price: String(buy.price), size: String(buy.assetQty) }, { skipPersist: true });
    }
  }
  const { result, lines } = await captureLogs(() => ctx.eng.start());
  assert.equal(result.success, true, `start() must succeed: ${result.error}`);
  return { ...ctx, lines, bodies: ctx.eng._getPositionState().celestialBodies };
};

/** The TP the engine itself places for makeBody() at startup — the size and price an orphan of it carries. */
const plannedTpFor = async (body) => {
  const { events } = await startWith(nextPair(), [body]);
  const placed = events.filter(e => e[0] === 'placeBodyTpOrder');
  assert.equal(placed.length, 1);
  const [, , size, price] = placed[0];
  return { size, price };
};

const sell = (pair, over = {}) => ({
  orderId: crypto.randomUUID(),
  productId: 'BTC-USDC',
  side: 'SELL',
  status: 'OPEN',
  size: 0.005,
  originalSize: 0.005,
  price: 99999,
  filledSize: 0,
  createdTime: '2026-11-21T07:53:41Z',
  clientOrderId: createEngineClientOrderId('coinbase', pair),
  ...over,
});

const has = (lines, level, text) => lines.some(([l, line]) => l === level && line.includes(text));

describe('startup rectifies this fund\'s orphaned engine sells', () => {
  it('adopts a tagged orphan TP into the body without a TP it was sized for, instead of placing a second sell', async () => {
    const { size, price } = await plannedTpFor(makeBody());
    const pair = nextPair();
    const orphan = sell(pair, { size, originalSize: size, price });
    const { events, restores, bodies, lines, eng } = await startWith(pair, [makeBody()], { openOrders: () => [orphan] });

    assert.deepEqual(events, [], 'no cancel and no new TP: the orphan is the body\'s TP');
    const [body] = bodies;
    assert.equal(body.tpOrderId, orphan.orderId);
    assert.equal(body.tpPrice, price);
    assert.equal(body.assetOnOrder, size);
    assert.deepEqual(restores, [{ bodyId: BODY_ID, tpOrderId: orphan.orderId, assetOnOrder: size, tpPrice: price }],
      'executor tracks it as a body TP, so its fill books through the normal body-TP path');
    assert.ok(has(lines, 'info', `Adopted orphaned engine TP ${orphan.orderId.slice(0, 8)}`));
    // The body's buys are linked to the adopted sell exactly as placeBodyTp links them.
    const buyRows = eng.getFillLedger().getFillsForOrder('buy-orphan-1');
    assert.ok(buyRows.length > 0);
    for (const row of buyRows) {
      assert.equal(row.sellOrderId, orphan.orderId);
      assert.equal(row.bodyId, BODY_ID);
    }
  });

  it('an adopted orphan TP that fills books through the normal body-TP path', async () => {
    const { size, price } = await plannedTpFor(makeBody());
    const pair = nextPair();
    const orphan = sell(pair, { size, originalSize: size, price });
    const { eng } = await startWith(pair, [makeBody()], {
      openOrders: () => [orphan],
      getOrderFills: async (orderId) => (orderId === orphan.orderId ? [{
        tradeId: `${orphan.orderId}-t1`, orderId: orphan.orderId, side: 'sell', price: String(price),
        size: String(size), totalCommission: '0', rebate: '0', tradeTime: new Date().toISOString(),
      }] : []),
    });

    await eng._test.handleOrderFill({ orderId: orphan.orderId, side: 'sell', isPartialFill: false });

    assert.equal(eng._getPositionState().celestialBodies.length, 0, 'the body closed on its TP fill');
    const sells = eng.getFillLedger().getFillsForOrder(orphan.orderId);
    assert.ok(sells.length > 0);
    for (const row of sells) {
      assert.notEqual(row.untrackedSell, true, 'booked as the body\'s own sale, not a foreign sell');
      assert.equal(typeof row.bodyPnl, 'number', 'cycle-pair P&L annotation written by the body-TP booking');
    }
    assert.ok(Math.abs(eng._getPositionState().realizedAssetPnL - (0.01 - size)) < 1e-9, 'the planned holdback is kept as reserves');
  });

  it('cancels a tagged orphan no body owns (the incident) and then places the missing body TP', async () => {
    const pair = nextPair();
    const orphan = sell(pair, { size: 0.01299744, originalSize: 0.01299744, price: 66424.72 });
    const { events, bodies, lines } = await startWith(pair, [makeBody()], { openOrders: () => [orphan] });

    assert.deepEqual(events.map(e => e[0]), ['cancelOrder', 'placeBodyTpOrder'],
      'the orphan is cancelled BEFORE missing body TPs are placed');
    assert.equal(events[0][1], orphan.orderId);
    assert.equal(events[1][1], BODY_ID);
    assert.notEqual(bodies[0].tpOrderId, orphan.orderId);
    assert.ok(has(lines, 'info', `Cancelled orphaned engine order ${orphan.orderId.slice(0, 8)}`));
    assert.ok(!lines.some(([, line]) => line.includes('NOT adopting')));
  });

  it('cancels a tagged orphan when the fund has no bodies at all', async () => {
    const pair = nextPair();
    const orphan = sell(pair);
    const { events } = await startWith(pair, [], { openOrders: () => [orphan] });
    assert.deepEqual(events, [['cancelOrder', orphan.orderId]]);
  });

  it('never touches a sell without this fund\'s tag — untagged (pre-change or manual) or another fund\'s', async () => {
    const pair = nextPair();
    const untagged = sell(pair, { clientOrderId: crypto.randomUUID() });
    const noId = sell(pair, { clientOrderId: null });
    const otherFund = sell(pair, { clientOrderId: createEngineClientOrderId('coinbase', 'ETH-USDC') });
    const { events, bodies, lines } = await startWith(pair, [makeBody({ tpOrderId: 'tp-own', tpPrice: 95000, assetOnOrder: 0.0099 })], {
      openOrders: () => [untagged, noId, otherFund, { ...sell(pair), orderId: 'tp-own' }],
    });

    assert.deepEqual(events, [], 'nothing cancelled, nothing placed');
    assert.equal(bodies[0].tpOrderId, 'tp-own');
    for (const order of [untagged, noId, otherFund]) {
      assert.ok(has(lines, 'info', `Open sell ${order.orderId.slice(0, 8)} on BTC-USDC was not placed by this fund; leaving it alone`), order.orderId);
    }
    assert.equal(lines.filter(([, line]) => line.includes('was not placed by this fund')).length, 3, 'one line per order per startup');
    assert.ok(!lines.some(([level, line]) => level === 'warn' && line.includes('was not placed by this fund')), 'info, not a warning');
  });

  it('cancels the remainder of a partially filled tagged orphan no body matches, warning with the executed quantity', async () => {
    const pair = nextPair();
    const orphan = sell(pair, { size: 0.003, originalSize: 0.005, filledSize: 0.002, status: 'PARTIALLY_FILLED' });
    const { events, lines } = await startWith(pair, [makeBody()], {
      openOrders: () => [orphan],
      getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.002 }),
    });

    assert.deepEqual(events.map(e => e[0]), ['cancelOrder', 'placeBodyTpOrder'], 'remainder cancelled, then the body gets its own TP');
    assert.equal(events[0][1], orphan.orderId);
    assert.ok(has(lines, 'warn', `${orphan.orderId.slice(0, 8)}`));
    assert.ok(has(lines, 'warn', '0.002 BTC executed'), JSON.stringify(lines.filter(l => l[0] === 'warn')));
  });

  it('a partially filled tagged orphan sized for a body is neither adopted nor cancelled, and that body gets no second TP', async () => {
    const { size, price } = await plannedTpFor(makeBody());
    const pair = nextPair();
    const orphan = sell(pair, { size: size - 0.001, originalSize: size, filledSize: 0.001, price, status: 'PARTIALLY_FILLED' });
    const { eng, events, bodies, lines } = await startWith(pair, [makeBody()], { openOrders: () => [orphan] });

    assert.deepEqual(events, [], 'not cancelled, and no TP placed beside it');
    assert.equal(bodies[0].tpOrderId, null, 'not adopted');
    assert.ok(has(lines, 'warn', `${orphan.orderId.slice(0, 8)}`));
    assert.ok(has(lines, 'warn', 'partially filled'));

    await eng._test.ensureTakeProfitPlaced();
    assert.deepEqual(events, [], 'the TP safety net holds that body too, for the rest of this run');
  });

  it('an unresolved orphan cancel holds the TP of every body the orphan was sized for, until the next startup', async () => {
    const twin = (id) => makeBody({ id, buyOrders: [{ orderId: `buy-${id}`, price: 90000, assetQty: 0.01, sizeUsdc: 900 }], sourceOrderIds: [`buy-${id}`] });
    const { size, price } = await plannedTpFor(twin('probe-twin'));
    const pair = nextPair();
    // Two identical bodies make the match ambiguous, so the orphan is cancelled.
    const orphan = sell(pair, { size, originalSize: size, price });
    let cancelWorks = false;
    const opts = {
      openOrders: () => [orphan],
      cancelOrder: async () => ({ success: cancelWorks }),
    };
    const first = await startWith(pair, [twin('twin-a'), twin('twin-b')], opts);
    assert.deepEqual(first.events, [['cancelOrder', orphan.orderId]], 'no replacement TP beside an orphan that may still be live');
    assert.ok(has(first.lines, 'warn', `Failed to cancel orphaned engine order ${orphan.orderId.slice(0, 8)}`));
    await first.eng._test.ensureTakeProfitPlaced();
    assert.deepEqual(first.events, [['cancelOrder', orphan.orderId]], 'the safety net holds them as well');
    await first.eng.stop();

    cancelWorks = true;
    const second = await startWith(pair, [twin('twin-a'), twin('twin-b')], opts);
    assert.deepEqual(second.events.map(e => e[0]), ['cancelOrder', 'placeBodyTpOrder', 'placeBodyTpOrder'], 'once cancelled, both bodies get TPs');
  });

  it('a fill discovered while cancelling an orphan is reported with the executed quantity', async () => {
    const pair = nextPair();
    const orphan = sell(pair, { size: 0.004, originalSize: 0.004 });
    const { lines } = await startWith(pair, [], {
      openOrders: () => [orphan],
      safeCancelOrder: async () => ({ cancelled: false, filled: true, filledSize: 0.004 }),
    });
    assert.ok(has(lines, 'warn', `${orphan.orderId.slice(0, 8)}`));
    assert.ok(has(lines, 'warn', '0.004 BTC executed'), JSON.stringify(lines.filter(l => l[0] === 'warn')));
  });

  it('a failing orphan cancel or adoption never fails the fund\'s start, and the other orphans are still handled', async () => {
    const pair = nextPair();
    const boom = sell(pair, { orderId: 'aaaaaaaa-boom' });
    const fine = sell(pair, { orderId: 'bbbbbbbb-fine' });
    const seen = [];
    const { lines } = await startWith(pair, [], {
      openOrders: () => [boom, fine],
      safeCancelOrder: async (orderId) => {
        seen.push(orderId);
        if (orderId === boom.orderId) throw new Error('exchange exploded');
        return { cancelled: true, filled: false, filledSize: 0 };
      },
    });
    assert.deepEqual(seen, [boom.orderId, fine.orderId]);
    assert.ok(has(lines, 'warn', 'exchange exploded'));
    assert.ok(has(lines, 'info', `Cancelled orphaned engine order ${fine.orderId.slice(0, 8)}`));
  });

  it('keeps an orphan whose cancel failed and retries it on the next startup', async () => {
    const pair = nextPair();
    const orphan = sell(pair);
    let cancelWorks = false;
    const opts = {
      openOrders: () => [orphan],
      cancelOrder: async () => ({ success: cancelWorks }),
      };
    const first = await startWith(pair, [], opts);
    assert.deepEqual(first.events, [['cancelOrder', orphan.orderId]]);
    assert.ok(has(first.lines, 'warn', `Failed to cancel orphaned engine order ${orphan.orderId.slice(0, 8)}`));
    await first.eng.stop();

    cancelWorks = true;
    const second = await startWith(pair, [], opts);
    assert.deepEqual(second.events, [['cancelOrder', orphan.orderId]], 'the next startup tries again');
    assert.ok(has(second.lines, 'info', `Cancelled orphaned engine order ${orphan.orderId.slice(0, 8)}`));
  });

  it('adopts only one of two orphans sized for the same body (the earlier) and cancels the other', async () => {
    const { size, price } = await plannedTpFor(makeBody());
    const pair = nextPair();
    const first = sell(pair, { size, originalSize: size, price, orderId: 'orphan-first', createdTime: '2026-11-21T07:53:41Z' });
    const second = sell(pair, { size, originalSize: size, price, orderId: 'orphan-second', createdTime: '2026-11-21T07:54:41Z' });
    const { events, bodies } = await startWith(pair, [makeBody()], { openOrders: () => [second, first] });

    assert.equal(bodies[0].tpOrderId, 'orphan-first');
    assert.deepEqual(events, [['cancelOrder', 'orphan-second']]);
  });

  it('does not adopt an orphan sized for a different quantity than the body now holds', async () => {
    const { size, price } = await plannedTpFor(makeBody());
    const pair = nextPair();
    const orphan = sell(pair, { size, originalSize: size, price });
    const grown = makeBody({ assetQty: 0.02, costBasis: 1800 });
    const { events, bodies } = await startWith(pair, [grown], { openOrders: () => [orphan] });

    assert.deepEqual(events.map(e => e[0]), ['cancelOrder', 'placeBodyTpOrder']);
    assert.notEqual(bodies[0].tpOrderId, orphan.orderId);
  });

  it('one-unit lots: a 2-unit orphan is never adopted onto a 1-unit body (size must equal what would be submitted)', async () => {
    const pair = nextPair();
    const productDetails = { baseMinSize: '1', baseIncrement: '1', quoteIncrement: '0.01' };
    const unitBody = makeBody({ assetQty: 1, avgPrice: 100, costBasis: 100, buyOrders: [{ orderId: 'buy-orphan-1', price: 100, assetQty: 1, sizeUsdc: 100 }] });
    const orphan = sell(pair, { size: 2, originalSize: 2, price: 110 });
    const { events, bodies } = await startWith(pair, [unitBody], { openOrders: () => [orphan], productDetails });

    assert.notEqual(bodies[0].tpOrderId, orphan.orderId, 'not adopted');
    assert.deepEqual(events.map(e => e[0]), ['cancelOrder', 'placeBodyTpOrder']);
    assert.equal(events[1][2], 1, 'the body gets its own 1-unit TP');
  });

  it('leaves an orphan that belongs to an unresolved placement intent to the placement reconciler, which attaches it to its own body', async () => {
    const twin = (id) => makeBody({ id, buyOrders: [{ orderId: `buy-${id}`, price: 90000, assetQty: 0.01, sizeUsdc: 900 }], sourceOrderIds: [`buy-${id}`] });
    const { size, price } = await plannedTpFor(twin('probe-x'));
    const pair = nextPair();
    const orphan = sell(pair, { size, originalSize: size, price });
    // A crash after dispatch: the intent names body X and the client id, and
    // its process is gone (a foreign instance's dispatching row blocks).
    const intent = recordPlacementIntent({ exchange: 'coinbase', pair, productId: 'BTC-USDC', action: 'body_tp', side: 'sell',
      price, size, bodyId: 'body-x', clientOrderId: orphan.clientOrderId });
    updatePlacementIntent('coinbase', pair, intent.id, { instanceId: 'crashed-process' });

    const { eng, events, bodies, lines } = await startWith(pair, [twin('body-x'), twin('body-y')], {
      openOrders: () => [orphan],
      findOrderByClientOrderId: async (clientOrderId) => (clientOrderId === orphan.clientOrderId
        ? { orderId: orphan.orderId, status: 'OPEN', filledSize: 0, price, size } : null),
    });

    assert.ok(!events.some(e => e[0] === 'cancelOrder'), 'never cancelled');
    assert.deepEqual(bodies.map(b => b.tpOrderId), [null, null], 'adopted onto neither twin by size');
    assert.ok(has(lines, 'info', `Open sell ${orphan.orderId.slice(0, 8)} on BTC-USDC belongs to unresolved placement intent ${intent.id}`));

    await eng._test.reconcilePendingPlacements();
    const live = eng._getPositionState().celestialBodies;
    assert.equal(live.find(b => b.id === 'body-x').tpOrderId, orphan.orderId, 'the reconciler attaches it to the intent\'s body');
    assert.equal(live.find(b => b.id === 'body-y').tpOrderId, null);
    assert.deepEqual(describePlacementIntents('coinbase', pair), [], 'intent resolved');
  });
});
