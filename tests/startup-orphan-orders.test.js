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
  const sequence = []; // cancels and adoptions, in order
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
      sequence.push(['cancel', orderId]);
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
      sequence.push(['adopt', tpOrderId, bodyId]);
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
    reconcile: async () => ({ updated: false }),
  });
  engines.push(eng);
  return { eng, events, restores, sequence };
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

  it('zero candidates, confirmed cancel: the remainder is cancelled, the unattributed sale is warned, the gate stays open and the body gets its TP', async () => {
    const pair = nextPair();
    const orphan = sell(pair, { size: 0.003, originalSize: 0.005, filledSize: 0.002, status: 'PARTIALLY_FILLED' });
    const { eng, events, lines } = await startWith(pair, [makeBody()], {
      openOrders: () => [orphan],
      getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.002 }),
    });

    assert.deepEqual(events.map(e => e[0]), ['cancelOrder', 'placeBodyTpOrder'], 'its sale reduces no body, so nothing is gated');
    assert.equal(events[0][1], orphan.orderId);
    assert.ok(has(lines, 'warn', `${orphan.orderId.slice(0, 8)}`));
    assert.ok(has(lines, 'warn', '0.002 BTC executed'), JSON.stringify(lines.filter(l => l[0] === 'warn')));
    assert.equal(eng._getPositionState().orphanGate, undefined);
  });

  it('zero candidates, unconfirmed cancel: gated (blocking no body) until the order is terminal, then released although it executed', async () => {
    const pair = nextPair();
    const orphan = sell(pair, { size: 0.003, originalSize: 0.005, filledSize: 0.002, status: 'PARTIALLY_FILLED' });
    let terminal = false;
    const { eng, events, lines } = await startWith(pair, [makeBody()], {
      openOrders: () => (terminal ? [] : [orphan]),
      cancelOrder: async () => ({ success: false }),
      getOrder: async (orderId) => (orderId === orphan.orderId
        ? { status: terminal ? 'CANCELLED' : 'PARTIALLY_FILLED', filledSize: 0.002 }
        : { status: 'OPEN', filledSize: 0 }),
    });
    assert.deepEqual(events.map(e => e[0]), ['cancelOrder', 'placeBodyTpOrder'], 'gated, but sized for no body: the body still gets its TP');
    const entry = eng._getPositionState().orphanGate.orders[orphan.orderId];
    assert.deepEqual(entry.matchedBodyIds, [], 'recorded as zero-candidate');
    assert.equal(entry.maxExecuted, 0.002);

    await eng._test.reconcileTick();
    assert.ok(eng._getPositionState().orphanGate, 'still live: still gated');

    terminal = true;
    const { lines: tickLines } = await captureLogs(() => eng._test.reconcileTick());
    assert.equal(eng._getPositionState().orphanGate, undefined, 'released once terminal: no body to protect');
    assert.ok(has(tickLines, 'warn', '0.002 BTC executed'), JSON.stringify(tickLines));
    assert.deepEqual(events.map(e => e[0]), ['cancelOrder', 'placeBodyTpOrder']);
    void lines;
  });

  it('a partially filled tagged orphan sized for a body (by its original size) is adopted — the normal partial path books it', async () => {
    const { size, price } = await plannedTpFor(makeBody());
    const pair = nextPair();
    const orphan = sell(pair, { size: size - 0.001, originalSize: size, filledSize: 0.001, price, status: 'PARTIALLY_FILLED' });
    const { eng, events, bodies, restores } = await startWith(pair, [makeBody()], { openOrders: () => [orphan] });

    assert.deepEqual(events, [], 'not cancelled, and no TP placed beside it');
    assert.equal(bodies[0].tpOrderId, orphan.orderId, 'adopted');
    assert.equal(bodies[0].assetOnOrder, size, 'owned at the size it was placed for');
    assert.deepEqual(restores.map(r => r.assetOnOrder), [size]);
    await eng._test.ensureTakeProfitPlaced();
    assert.deepEqual(events, [], 'the body is covered');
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
    const { eng, lines } = await startWith(pair, [], {
      openOrders: () => [orphan],
      safeCancelOrder: async () => ({ cancelled: false, filled: true, filledSize: 0.004 }),
    });
    assert.ok(has(lines, 'warn', `${orphan.orderId.slice(0, 8)}`));
    assert.ok(has(lines, 'warn', '0.004 BTC executed'), JSON.stringify(lines.filter(l => l[0] === 'warn')));
    assert.equal(eng._getPositionState().orphanGate, undefined, 'a confirmed cancel with zero candidate bodies does not gate');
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

  // --- review rounds 2 and 3: the fund-level orphan gate --------------------

  const twin = (id) => makeBody({ id, buyOrders: [{ orderId: `buy-${id}`, price: 90000, assetQty: 0.01, sizeUsdc: 900 }], sourceOrderIds: [`buy-${id}`] });
  const gateOf = (eng) => eng._getPositionState().orphanGate?.orders || {};

  it('B: a body an unresolved intent targets is reserved — a second same-size orphan is cancelled, not adopted, and the reconciler attaches the intended order', async () => {
    const { size, price } = await plannedTpFor(twin('probe-b'));
    const pair = nextPair();
    const intended = sell(pair, { size, originalSize: size, price, createdTime: '2026-11-21T07:53:41Z' });
    const stray = sell(pair, { size, originalSize: size, price, createdTime: '2026-11-21T07:50:00Z' });
    const intent = recordPlacementIntent({ exchange: 'coinbase', pair, productId: 'BTC-USDC', action: 'body_tp', side: 'sell',
      price, size, bodyId: 'body-x', clientOrderId: intended.clientOrderId });
    updatePlacementIntent('coinbase', pair, intent.id, { instanceId: 'crashed-process' });

    const { eng, events, bodies } = await startWith(pair, [twin('body-x')], {
      openOrders: () => [stray, intended],
      findOrderByClientOrderId: async (clientOrderId) => (clientOrderId === intended.clientOrderId
        ? { orderId: intended.orderId, status: 'OPEN', filledSize: 0, price, size } : null),
    });
    assert.equal(bodies[0].tpOrderId, null, 'the stray is not adopted onto the reserved body');
    assert.deepEqual(events.filter(e => e[0] === 'cancelOrder'), [['cancelOrder', stray.orderId]], 'the stray is cancelled; the intended order is untouched');
    assert.deepEqual(gateOf(eng), {}, 'a confirmed clean cancel leaves nothing gated');

    await eng._test.reconcilePendingPlacements();
    assert.equal(eng._getPositionState().celestialBodies[0].tpOrderId, intended.orderId);
  });

  it('C: cancels resolve before any adoption — a partial and an unfilled orphan for one body', async () => {
    const { size, price } = await plannedTpFor(makeBody());
    const pair = nextPair();
    const partial = sell(pair, { size: size - 0.002, originalSize: size, filledSize: 0.002, price, status: 'PARTIALLY_FILLED', createdTime: '2026-11-21T08:00:00Z' });
    const unfilled = sell(pair, { size, originalSize: size, price, createdTime: '2026-11-21T07:00:00Z' });
    const { sequence, bodies, eng } = await startWith(pair, [makeBody()], { openOrders: () => [unfilled, partial] });

    assert.equal(bodies[0].tpOrderId, partial.orderId, 'the partial is adopted so its sale is booked');
    assert.deepEqual(sequence, [['cancel', unfilled.orderId], ['adopt', partial.orderId, BODY_ID]], 'the competing cancel is resolved first');
    assert.deepEqual(gateOf(eng), {});
  });

  it('C / P1#2: an unconfirmed cancel of a competing orphan gates both — the left-behind winner too — and nothing is adopted or placed', async () => {
    const { size, price } = await plannedTpFor(makeBody());
    const pair = nextPair();
    const first = sell(pair, { size, originalSize: size, price, createdTime: '2026-11-21T07:00:00Z' });
    const second = sell(pair, { size, originalSize: size, price, createdTime: '2026-11-21T08:00:00Z' });
    const { events, bodies, eng, lines } = await startWith(pair, [makeBody()], {
      openOrders: () => [first, second],
      cancelOrder: async () => ({ success: false }),
    });
    assert.equal(bodies[0].tpOrderId, null, 'not adopted while a competing orphan may be live');
    assert.deepEqual(events, [['cancelOrder', second.orderId]], 'no TP placed');
    assert.deepEqual(Object.keys(gateOf(eng)).sort(), [first.orderId, second.orderId].sort(), 'each order has its own entry');
    assert.deepEqual(gateOf(eng)[first.orderId].matchedBodyIds, [BODY_ID]);
    assert.ok(has(lines, 'warn', `Not adopting orphaned engine TP ${first.orderId.slice(0, 8)}`));
  });

  it('P1#3: a confirmed cancel that found execution on an ambiguous orphan gates every candidate body — no full-size TPs, even after a restart', async () => {
    const { size, price } = await plannedTpFor(twin('probe-p13'));
    const pair = nextPair();
    const orphan = sell(pair, { size, originalSize: size, price });
    const opts = {
      openOrders: () => [orphan],
      safeCancelOrder: async () => ({ cancelled: true, filled: false, filledSize: 0.003 }),
      getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.003 }),
    };
    const first = await startWith(pair, [twin('twin-a'), twin('twin-b')], opts);
    assert.deepEqual(first.events.filter(e => e[0] === 'placeBodyTpOrder'), []);
    assert.deepEqual(gateOf(first.eng)[orphan.orderId], { ...gateOf(first.eng)[orphan.orderId], matchedBodyIds: ['twin-a', 'twin-b'], maxExecuted: 0.003 });
    await first.eng.stop();

    const second = await startWith(pair, [], { ...opts, openOrders: () => [] });
    assert.deepEqual(second.events.filter(e => e[0] === 'placeBodyTpOrder'), [], 'still gated after the restart');
    assert.equal(gateOf(second.eng)[orphan.orderId].maxExecuted, 0.003);
  });

  it('a confirmed cancel that found execution on a single-candidate orphan gates that body — no full-size TP for asset that was sold', async () => {
    const { size, price } = await plannedTpFor(makeBody());
    const pair = nextPair();
    const winner = sell(pair, { size, originalSize: size, price, createdTime: '2026-11-21T07:00:00Z' });
    const loser = sell(pair, { size, originalSize: size, price, createdTime: '2026-11-21T08:00:00Z' });
    const { events, eng } = await startWith(pair, [makeBody()], {
      openOrders: () => [winner, loser],
      safeCancelOrder: async (orderId) => (orderId === loser.orderId
        ? { cancelled: true, filled: false, filledSize: 0.003 }
        : { cancelled: true, filled: false, filledSize: 0 }),
      getOrder: async (orderId) => ({ status: 'CANCELLED', filledSize: orderId === loser.orderId ? 0.003 : 0 }),
    });
    assert.deepEqual(events.filter(e => e[0] === 'placeBodyTpOrder'), [], 'no fresh TP sized for the full body');
    assert.deepEqual(gateOf(eng)[loser.orderId]?.matchedBodyIds, [BODY_ID], 'its one candidate body is held');
    assert.equal(gateOf(eng)[loser.orderId].maxExecuted, 0.003);
  });

  it('P1#1 / D: two unresolved orphans are two entries; the reconcile tick releases each only when its order ends unfilled; a zero-candidate entry holds no body', async () => {
    const { size, price } = await plannedTpFor(twin('probe-d'));
    const pair = nextPair();
    const o1 = sell(pair, { size, originalSize: size, price });
    const o2 = sell(pair, { size: size / 2, originalSize: size / 2, price }); // sized for no body
    const done = new Set();
    const { eng, events } = await startWith(pair, [twin('twin-a'), twin('twin-b')], {
      openOrders: () => [o1, o2].filter(o => !done.has(o.orderId)),
      cancelOrder: async () => ({ success: false }),
      getOrder: async (orderId) => ({ status: done.has(orderId) ? 'CANCELLED' : 'OPEN', filledSize: 0 }),
    });
    assert.deepEqual(Object.keys(gateOf(eng)).sort(), [o1.orderId, o2.orderId].sort());

    await eng._test.ensureTakeProfitPlaced();
    assert.deepEqual(events.filter(e => e[0] === 'placeBodyTpOrder'), [], 'o1 holds both twins');

    done.add(o1.orderId);
    await eng._test.reconcileTick();
    assert.deepEqual(Object.keys(gateOf(eng)), [o2.orderId], 'one released, the other still gated');
    assert.deepEqual(gateOf(eng)[o2.orderId].matchedBodyIds, [], 'sized for no body');
    await eng._test.ensureTakeProfitPlaced();
    assert.deepEqual(events.filter(e => e[0] === 'placeBodyTpOrder').map(e => e[1]).sort(), ['twin-a', 'twin-b'],
      'a zero-candidate entry blocks no body');

    done.add(o2.orderId);
    await eng._test.reconcileTick();
    assert.deepEqual(gateOf(eng), {});
  });

  it('F: the gate is persisted; on restart an order that ended unfilled leaves it and the bodies get their TPs', async () => {
    const { size, price } = await plannedTpFor(twin('probe-f1'));
    const pair = nextPair();
    const orphan = sell(pair, { size, originalSize: size, price });
    let state = 'open';
    const opts = {
      openOrders: () => (state === 'open' ? [orphan] : []),
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: state === 'open' ? 'OPEN' : 'CANCELLED', filledSize: 0 }),
    };
    const first = await startWith(pair, [twin('twin-a'), twin('twin-b')], opts);
    assert.deepEqual(gateOf(first.eng)[orphan.orderId].matchedBodyIds, ['twin-a', 'twin-b']);
    await first.eng.stop();

    state = 'cancelled';
    const second = await startWith(pair, [], opts);
    assert.deepEqual(gateOf(second.eng), {}, 'released after re-checking the order');
    assert.deepEqual(second.events.map(e => e[0]), ['placeBodyTpOrder', 'placeBodyTpOrder']);
  });

  it('F: an order that executed while the engine was stopped keeps the gate closed on restart — no full-size TP', async () => {
    const { size, price } = await plannedTpFor(twin('probe-f2'));
    const pair = nextPair();
    const orphan = sell(pair, { size, originalSize: size, price });
    let state = 'open';
    const opts = {
      openOrders: () => (state === 'open' ? [orphan] : []),
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => (state === 'open' ? { status: 'OPEN', filledSize: 0 } : { status: 'CANCELLED', filledSize: 0.003 }),
    };
    const first = await startWith(pair, [twin('twin-a'), twin('twin-b')], opts);
    await first.eng.stop();

    state = 'executed';
    const second = await startWith(pair, [], opts);
    assert.deepEqual(second.events, [], 'no TP for a body whose orphan sold');
    assert.equal(gateOf(second.eng)[orphan.orderId].maxExecuted, 0.003);
    assert.ok(has(second.lines, 'warn', '0.003 BTC executed'));
    await second.eng._test.ensureTakeProfitPlaced();
    assert.deepEqual(second.events, []);
  });

  // --- review round 5: an entry holds only its candidate bodies -------------

  /** Start with `bodies` and a persisted gate entry naming `matchedBodyIds`. */
  const startGated = async (bodies, matchedBodyIds, opts = {}) => {
    const pair = nextPair();
    const ctx = makeEngine(pair, opts);
    const pos = ctx.eng._getPositionState();
    pos.celestialBodies = bodies;
    pos.orphanGate = { orders: { 'gated-elsewhere-1': { matchedBodyIds, maxExecuted: 0, reason: 'cancel not confirmed', since: 1 } } };
    const { result, lines } = await captureLogs(() => ctx.eng.start());
    assert.equal(result.success, true, `start() must succeed: ${result.error}`);
    return { ...ctx, lines, pair };
  };

  it('round 5: startup places the missing TP of every body the gate does not name, and only holds the candidate', async () => {
    const { events, eng, lines } = await startGated([twin('cand-a'), twin('free-b')], ['cand-a']);
    assert.deepEqual(events.filter(e => e[0] === 'placeBodyTpOrder').map(e => e[1]), ['free-b']);
    assert.equal(eng._getPositionState().celestialBodies.find(b => b.id === 'cand-a').tpOrderId, null);
    assert.ok(has(lines, 'warn', 'held by the orphan gate'), JSON.stringify(lines.filter(l => l[0] === 'warn')));
    await eng._test.ensureTakeProfitPlaced();
    assert.deepEqual(events.filter(e => e[0] === 'placeBodyTpOrder').map(e => e[1]), ['free-b'], 'the safety net agrees');
  });

  it('round 5: the startup reprice never cancels a candidate body\'s TP', async () => {
    const cand = twin('cand-reprice');
    Object.assign(cand, { tpOrderId: 'tp-cand-reprice', tpPrice: 95000, assetOnOrder: 0.009, needsTpReprice: true });
    const tpOrder = { orderId: 'tp-cand-reprice', productId: 'BTC-USDC', side: 'SELL', status: 'OPEN', size: 0.009, originalSize: 0.009, price: 95000, filledSize: 0, clientOrderId: null };
    const { eng, events } = await startGated([cand], ['cand-reprice'], { openOrders: () => [tpOrder] });
    const body = eng._getPositionState().celestialBodies[0];
    assert.equal(body.tpOrderId, 'tp-cand-reprice', 'kept its working TP');
    assert.equal(body.needsTpReprice, true, 'still flagged; repriced once the gate releases it');
    assert.deepEqual(events.filter(e => e[0] === 'placeBodyTpOrder'), []);
  });

  it('round 5: rebuildTP rebuilds every other body and names the candidate it left without a TP', async () => {
    const { eng, events } = await startGated([twin('cand-r'), twin('free-r')], ['cand-r'], {});
    eng._getPositionState().celestialBodies.find(b => b.id === 'free-r').tpOrderId = null;
    eng._test.setRunning(true);
    const result = await eng.rebuildTP();
    assert.equal(result.success, false);
    assert.match(result.message, /orphan gate/i);
    assert.match(result.message, /cand-r/);
    assert.deepEqual(events.filter(e => e[0] === 'placeBodyTpOrder').map(e => e[1]), ['free-r', 'free-r']);
  });

  it('round 5 item 2: the reconcile tick retries a failed orphan cancel every 5th tick, then releases the entry once the order is confirmed gone', async () => {
    const { CANCEL_RETRY_EVERY_RECHECKS } = require('../src/orphan-gate');
    const { size, price } = await plannedTpFor(twin('probe-retry'));
    const pair = nextPair();
    const orphan = sell(pair, { size, originalSize: size, price });
    let cancelWorks = false;
    let gone = false;
    const { eng, events } = await startWith(pair, [twin('twin-a'), twin('twin-b')], {
      openOrders: () => (gone ? [] : [orphan]),
      cancelOrder: async () => { if (cancelWorks) gone = true; return { success: cancelWorks }; },
      getOrder: async (orderId) => ({ status: orderId === orphan.orderId && gone ? 'CANCELLED' : 'OPEN', filledSize: 0 }),
    });
    const cancels = () => events.filter(e => e[0] === 'cancelOrder' && e[1] === orphan.orderId).length;
    assert.equal(cancels(), 1);
    assert.ok(gateOf(eng)[orphan.orderId]);

    cancelWorks = true;
    for (let i = 1; i < CANCEL_RETRY_EVERY_RECHECKS; i++) await eng._test.reconcileTick();
    assert.equal(cancels(), 1, 'backed off between retries');
    await eng._test.reconcileTick();
    assert.equal(cancels(), 2, 'retried');
    assert.ok(gateOf(eng)[orphan.orderId], 'released on the next check, once the order reads terminal and is gone');
    await eng._test.reconcileTick();
    assert.deepEqual(gateOf(eng), {});
    await eng._test.ensureTakeProfitPlaced();
    assert.deepEqual(events.filter(e => e[0] === 'placeBodyTpOrder').map(e => e[1]).sort(), ['twin-a', 'twin-b']);
  });

  it('round 5: an incomplete listing skips the startup pass; the reconcile tick re-runs it (waiting out an in-flight fill) and then rectifies', async () => {
    const { RECTIFY_RETRY_BASE_TICKS } = require('../src/regime-startup-recovery');
    const pair = nextPair();
    const orphan = sell(pair);
    let complete = false;
    const { eng, events, lines } = await startWith(pair, [], {
      openOrders: () => (complete ? [orphan] : Object.defineProperty([orphan], 'incomplete', { value: true })),
    });
    assert.deepEqual(events, [], 'nothing decided from a truncated listing');
    assert.ok(has(lines, 'warn', 'incomplete'), JSON.stringify(lines.filter(l => l[0] === 'warn')));

    complete = true;
    eng._test.setFillInProgress(1);
    for (let i = 0; i < RECTIFY_RETRY_BASE_TICKS + 2; i++) await eng._test.reconcileTick();
    assert.deepEqual(events, [], 'waits while a fill is in flight');
    eng._test.setFillInProgress(0);
    await eng._test.reconcileTick();
    assert.deepEqual(events, [['cancelOrder', orphan.orderId]]);
  });

  it('round 5: an executed orphan whose price is not its body\'s planned TP price is cancelled, not adopted, and its candidate is gated', async () => {
    const probe = await startWith(nextPair(), [makeBody()]);
    const plan = probe.eng._test.planBodyTp(makeBody(), { overrideTpPct: 4 });
    const size = Math.floor(plan.sellQty * 1e8 + 1e-6) / 1e8;
    // Control: unfilled, the same order is adopted on its size alone.
    const controlPair = nextPair();
    const control = sell(controlPair, { size, originalSize: size, price: plan.tpPrice });
    const adopted = await startWith(controlPair, [makeBody()], { openOrders: () => [control] });
    assert.equal(adopted.bodies[0].tpOrderId, control.orderId);

    const pair = nextPair();
    const orphan = sell(pair, { size: size - 0.001, originalSize: size, filledSize: 0.001, price: plan.tpPrice, status: 'PARTIALLY_FILLED' });
    const { events, bodies, eng } = await startWith(pair, [makeBody()], {
      openOrders: () => [orphan],
      getOrder: async (orderId) => (orderId === orphan.orderId ? { status: 'CANCELLED', filledSize: 0.001 } : { status: 'OPEN', filledSize: 0 }),
    });
    assert.notEqual(bodies[0].tpOrderId, orphan.orderId, 'not adopted');
    assert.deepEqual(events, [['cancelOrder', orphan.orderId]], 'cancelled; no TP for the body it may have sold');
    assert.deepEqual(gateOf(eng)[orphan.orderId].matchedBodyIds, [BODY_ID]);
    assert.equal(gateOf(eng)[orphan.orderId].maxExecuted, 0.001);
  });

  it('round 5: a gated order still open at restart is cancelled against its persisted maxExecuted — a sale the listing omits keeps the entry', async () => {
    const { size, price } = await plannedTpFor(twin('probe-mx'));
    const pair = nextPair();
    const orphan = sell(pair, { size, originalSize: size, price }); // the listing reports no fill
    const ctx = makeEngine(pair, { openOrders: () => [orphan] });
    const pos = ctx.eng._getPositionState();
    pos.celestialBodies = [twin('twin-a'), twin('twin-b')];
    pos.orphanGate = { orders: { [orphan.orderId]: { matchedBodyIds: ['twin-a', 'twin-b'], maxExecuted: 0.003, reason: 'cancel not confirmed', since: 1 } } };
    assert.equal((await captureLogs(() => ctx.eng.start())).result.success, true);
    assert.deepEqual(ctx.events, [['cancelOrder', orphan.orderId]], 'cancelled, and no TP placed for either candidate');
    assert.equal(gateOf(ctx.eng)[orphan.orderId].maxExecuted, 0.003, 'the high-water mark still says it sold');
  });

  it('round 6 (M4): a reconcile tick that releases a gate entry persists the change', async () => {
    const { loadFundRegimeState } = require('../src/regime-state-store');
    const pair = nextPair();
    const orphan = sell(pair, { size: 0.123, originalSize: 0.123 }); // sized for no body
    let gone = false;
    const { eng } = await startWith(pair, [], {
      openOrders: () => (gone ? [] : [orphan]),
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: gone ? 'CANCELLED' : 'OPEN', filledSize: 0 }),
    });
    assert.ok(loadFundRegimeState('coinbase', pair).position.orphanGate, 'saved gated at startup');
    gone = true;
    await eng._test.reconcileTick();
    assert.deepEqual(gateOf(eng), {});
    assert.equal(loadFundRegimeState('coinbase', pair).position.orphanGate, undefined, 'the release reached disk');
  });

  it('E: while the gate is closed, rebuildTP reports it instead of claiming success, and the hourly summary lists it', async (t) => {
    const { size, price } = await plannedTpFor(twin('probe-e'));
    const pair = nextPair();
    const orphan = sell(pair, { size, originalSize: size, price });
    const { eng, events } = await startWith(pair, [twin('twin-a'), twin('twin-b')], {
      openOrders: () => [orphan],
      cancelOrder: async () => ({ success: false }),
    });
    eng._test.setRunning(true);
    const result = await eng.rebuildTP();
    assert.equal(result.success, false);
    assert.match(result.message, /orphan gate/i);
    assert.match(result.message, new RegExp(orphan.orderId.slice(0, 8)));
    assert.deepEqual(events.filter(e => e[0] === 'placeBodyTpOrder'), [], 'the rebuild does not bypass the gate');

    const later = Date.now() + 2 * 60 * 60 * 1000; // past the hourly summary's interval
    t.mock.method(Date, 'now', () => later);
    const { lines } = await captureLogs(() => eng._test.updateMetrics());
    assert.ok(has(lines, 'warn', `Orphan gate: 1 order(s)`), JSON.stringify(lines.slice(0, 5)));
  });
});
