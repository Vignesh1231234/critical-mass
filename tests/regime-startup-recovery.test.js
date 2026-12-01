// Issue #1601: the live startup-recovery sequence lives in
// regime-startup-recovery.js. Pins the factory's contract in isolation — phase
// order, the corrupt-state early return, call-time accessors, and the TP
// re-placement phases. Engine-level behavior stays covered by the startup,
// offline-fill-recovery and restart suites that drive engine.start().
//
// Disk safety: throwaway pair '__test1601__' -> data/coinbase/__test1601__/,
// deleted in after().
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const os = require('os');
const { createFundStateBackup, restoreFundStateBackup } = require('../src/backup-service');
const { createStartupRecovery } = require('../src/regime-startup-recovery');
const { createFillLedger } = require('../src/fill-ledger');
const { createInitialRegimePositionState } = require('../src/regime-state-store');

const TEST_PAIR = '__test1601__';
const JUNK_DIR = path.join(require('../src/paths').DATA_DIR, 'coinbase', TEST_PAIR);
after(() => fs.rmSync(JUNK_DIR, { recursive: true, force: true }));

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

const make = (overrides = {}, { adapter: adapterOver = {}, executor: executorOver = {} } = {}) => {
  const calls = [];
  const log = (name, value) => (...args) => { calls.push(name); return typeof value === 'function' ? value(...args) : value; };
  const positionState = createInitialRegimePositionState();
  const fillLedger = createFillLedger('coinbase', TEST_PAIR, TEST_PAIR);
  const replacePositionState = (next) => {
    for (const key of Object.keys(positionState)) delete positionState[key];
    Object.assign(positionState, next);
  };
  let adapter = {
    getOpenOrders: log('getOpenOrders', async () => []),
    getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
    getCurrentPrice: log('getCurrentPrice', async () => 100),
    cancelOrder: async () => ({ success: false }),
    ...adapterOver,
  };
  const executor = {
    getPendingEntries: () => new Map(),
    getOrderPlacedAt: () => null,
    markSettled: () => {},
    removeBodyTracking: log('removeBodyTracking'),
    restorePendingOrder: () => {},
    restoreBodyTpOrder: () => {},
    safeCancelOrder: async (orderId) => {
      const ack = await adapter.cancelOrder(orderId);
      return { cancelled: !!ack.success, filled: false, filledSize: 0 };
    },
    ...executorOver,
  };
  const deps = {
    exchange: 'coinbase', pair: TEST_PAIR, productId: TEST_PAIR, baseCurrency: 'BTC',
    fundLabel: `coinbase/${TEST_PAIR}`, config: { celestialEnabled: true, tpMaxPercent: 5, tpMinPercent: 0.5 },
    logger: noopLogger,
    positionState, replacePositionState, createInitialPositionState: createInitialRegimePositionState,
    fillLedger,
    closedTrades: { load: log('closedTrades.load'), migrateFromFills: log('closedTrades.migrateFromFills') },
    pendingMergeTpOrders: new Map(), completedMergeTpOrders: new Map(),
    getAdapter: () => adapter,
    getOrderExecutor: () => executor,
    getRecoveryModule: () => ({
      recoverState: log('recoverState', async () => ({ position: { totalAsset: 0, totalCostBasis: 0, avgCostBasis: 0, cycleBuys: 0 } })),
    }),
    getPriceIncrement: () => 0.01,
    getProductDetails: () => ({ baseMinSize: '0.0001', baseIncrement: '0.00000001', quoteIncrement: '0.01' }),
    lookupOrNull: (label, subject, lookup) => lookup.catch(() => null),
    restoredEntryStaleMs: () => 60_000,
    calculateDynamicTpPercent: () => 1,
    handleOrderFill: log('handleOrderFill', async () => {}),
    knownTpCancelExecution: () => null,
    bookTpCancelExecution: log('bookTpCancelExecution', async () => {}),
    catchUpTerminalEntry: log('catchUpTerminalEntry', async () => ({ outcome: 'empty' })),
    cancelBodyTpForReplace: log('cancelBodyTpForReplace', async () => 'cancelled'),
    placeBodyTp: log('placeBodyTp', async () => {}),
    placeTakeProfitOrder: log('placeTakeProfitOrder', async () => {}),
    planBodyTp: () => ({ skip: 'test' }),
    sizeBodyTpAt: (body) => ({ sellQty: body.assetQty, holdbackQty: 0, fullQtyFallback: false }),
    linkBodyBuysToTp: log('linkBodyBuysToTp'),
    recoverUnbookedOwnedEntryTranches: log('recoverUnbookedOwnedEntryTranches', async () => 0),
    sealLegacyClosure: log('sealLegacyClosure', () => 0),
    loadLiveState: log('loadLiveState', () => true),
    saveLiveState: log('saveLiveState'),
    refreshRealizedFromCyclePairs: log('refreshRealizedFromCyclePairs'),
    syncActiveCycleIdAfterRecalc: log('syncActiveCycleIdAfterRecalc', () => false),
    resyncLiveCycleCountersAfterRecalc: log('resyncLiveCycleCountersAfterRecalc', () => false),
    ...overrides,
  };
  return { api: createStartupRecovery(deps), calls, positionState, executor, setAdapter: (v) => { adapter = v; } };
};

describe('createStartupRecovery (issue #1601)', () => {
  it('exposes restoreAll and checkOfflineOrderFills', () => {
    const { api } = make();
    assert.deepEqual(Object.keys(api).sort(), ['checkOfflineOrderFills', 'restoreAll', 'retryOrphanRectification']);
  });

  it('restoreAll runs the recovery phases in the original startImpl order and resolves null', async () => {
    const { api, calls } = make();
    assert.equal(await api.restoreAll(), null);
    assert.deepEqual(calls, [
      'loadLiveState',
      'recoverState',
      'recoverUnbookedOwnedEntryTranches',
      'sealLegacyClosure',
      'getOpenOrders', // offline-fill snapshot
      'getCurrentPrice',
      'getOpenOrders', // orphan-sell / entry-restore snapshot
      'closedTrades.load',
      'closedTrades.migrateFromFills',
      'syncActiveCycleIdAfterRecalc',
      'resyncLiveCycleCountersAfterRecalc',
      'saveLiveState',
    ]);
  });

  it('a corrupt saved state returns the structured start failure before touching the exchange', async () => {
    const { api, calls } = make({
      loadLiveState: () => { throw new Error('regime-state.json is corrupt'); },
    });
    assert.deepEqual(await api.restoreAll(), {
      success: false, error: 'regime-state.json is corrupt', needsOperator: true,
    });
    assert.deepEqual(calls, []);
  });

  it('resolves the adapter at call time, so a swapped adapter is the one queried', async () => {
    const { api, setAdapter, calls, positionState } = make();
    positionState.celestialBodies = [{ id: 'body-aaaaaaaa', tier: 'ASTEROID', assetQty: 0.01, tpOrderId: 'tp-dead-1', tpPrice: 101, assetOnOrder: 0.01, needsTpReprice: true }];
    setAdapter({
      getOpenOrders: async () => { calls.push('swapped.getOpenOrders'); return []; },
      getOrder: async () => ({ status: 'CANCELLED', filledSize: 0 }),
    });
    assert.deepEqual(await api.checkOfflineOrderFills(), { tpFilled: false, entriesFilled: 0 });
    assert.ok(calls.includes('swapped.getOpenOrders'));
    // Cancelled without partials: tracking cleared for re-placement.
    assert.ok(calls.includes('removeBodyTracking'));
    const [body] = positionState.celestialBodies;
    assert.equal(body.tpOrderId, null);
    assert.equal(body.tpPrice, 0);
    assert.equal(body.assetOnOrder, 0);
    assert.equal(body.needsTpReprice, false);
  });

  it('offline-filled body TPs route through the live handleOrderFill pipeline', async () => {
    const { api, calls, positionState } = make({}, {
      adapter: { getOrder: async () => ({ status: 'FILLED', filledSize: 0.01, filledValue: 1.02, averageFilledPrice: 102 }) },
    });
    positionState.celestialBodies = [{ id: 'body-bbbbbbbb', tier: 'ASTEROID', assetQty: 0.01, tpOrderId: 'tp-filled-1', tpPrice: 102 }];
    await api.checkOfflineOrderFills();
    assert.deepEqual(calls.filter(c => c === 'handleOrderFill'), ['handleOrderFill']);
  });

  it('a body left without a TP gets one placed during restoreAll', async () => {
    const { api, calls, positionState } = make({
      loadLiveState: () => {
        positionState.celestialBodies = [{ id: 'body-cccccccc', tier: 'ASTEROID', assetQty: 0.01, costBasis: 1, avgPrice: 100, tpOrderId: null, buyOrders: [] }];
        return true;
      },
    });
    await api.restoreAll();
    assert.ok(calls.indexOf('placeBodyTp') > calls.indexOf('closedTrades.migrateFromFills'));
    assert.ok(calls.indexOf('placeBodyTp') < calls.lastIndexOf('saveLiveState'));
  });

  it('rectifies this fund\'s orphaned sells before placing missing body TPs', async () => {
    const { createEngineClientOrderId } = require('../src/engine-client-order-id');
    const orphan = {
      orderId: 'orphan-sell-1', side: 'SELL', status: 'OPEN', size: 0.5, originalSize: 0.5, price: 200, filledSize: 0,
      clientOrderId: createEngineClientOrderId('coinbase', TEST_PAIR),
    };
    const { api, calls, positionState } = make({
      loadLiveState: () => {
        positionState.celestialBodies = [{ id: 'body-dddddddd', tier: 'ASTEROID', assetQty: 0.01, costBasis: 1, avgPrice: 100, tpOrderId: null, buyOrders: [] }];
        return true;
      },
    }, { adapter: { cancelOrder: (...args) => { calls.push('cancelOrder'); return Promise.resolve({ success: true }); }, getOpenOrders: async () => [orphan] } });
    await api.restoreAll();
    assert.ok(calls.includes('cancelOrder'), 'the orphan (sized for no body) is cancelled');
    assert.ok(calls.indexOf('cancelOrder') < calls.indexOf('placeBodyTp'), 'before missing body TPs are placed');
  });
});

describe('restore-to-startup recovery-buy ownership (#1893)', () => {
  const OPEN_BUY = 'recovery-buy-open-1893';
  const openBuy = { orderId: OPEN_BUY, side: 'BUY', price: 90, size: 1, originalSize: 1, filledSize: 0, status: 'OPEN' };
  const runStartup = async () => {
    const cancelled = [];
    const { api } = make({}, { adapter: {
      getOpenOrders: async () => [openBuy],
      cancelOrder: async (id) => { cancelled.push(id); return { success: true }; },
    } });
    await api.restoreAll();
    return cancelled;
  };

  it('never cancels the recovery buy: unreadable snapshot metadata is refused, the valid destination record survives', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-1893-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const paths = { dataDir: path.join(root, 'data'), baseConfigFile: path.join(root, 'config.json') };
    const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); };
    write(paths.baseConfigFile, { exchanges: { coinbase: { pairs: { [TEST_PAIR]: {} } } } });
    const fund = path.join(paths.dataDir, 'coinbase', TEST_PAIR);
    write(path.join(fund, 'fill-ledger.json'), []);
    write(path.join(fund, 'regime-state.json'), {});
    write(path.join(fund, 'manual-trades.json'), 'null');
    // Hourly publication of the invalid sidecar is refused.
    assert.equal(createFundStateBackup({ paths, now: new Date('2026-10-03') }).success, false);
    // A transferred point whose sidecar became unreadable after publication.
    write(path.join(fund, 'manual-trades.json'), { trades: [] });
    const created = createFundStateBackup({ paths, now: new Date('2026-10-04') });
    assert.equal(created.success, true, created.error);
    write(path.join(paths.dataDir, 'backups', 'fund-state', created.snapshotId, 'coinbase', TEST_PAIR, 'manual-trades.json'), 'null');
    const validRecord = { trades: [{ id: 'mt-1', buyOrderId: OPEN_BUY, status: 'buy_pending' }] };
    write(path.join(fund, 'manual-trades.json'), validRecord);
    const restored = restoreFundStateBackup(created.snapshotId, 'coinbase', TEST_PAIR, { paths });
    assert.equal(restored.success, false);
    const survived = JSON.parse(fs.readFileSync(path.join(fund, 'manual-trades.json'), 'utf8'));
    assert.deepEqual(survived, validRecord);

    // Startup against the surviving destination record (valid-sidecar control).
    fs.mkdirSync(JUNK_DIR, { recursive: true });
    fs.writeFileSync(path.join(JUNK_DIR, 'manual-trades.json'), JSON.stringify(survived));
    assert.deepEqual(await runStartup(), []);
    fs.rmSync(path.join(JUNK_DIR, 'manual-trades.json'));
  });

  it('a valid corrective-buy sidecar spares its open buy at startup (control)', async () => {
    fs.mkdirSync(JUNK_DIR, { recursive: true });
    fs.writeFileSync(path.join(JUNK_DIR, 'pending-corrective-buys.json'), JSON.stringify([{ buyOrderId: OPEN_BUY, filled: false, cancelled: false }]));
    assert.deepEqual(await runStartup(), []);
    fs.rmSync(path.join(JUNK_DIR, 'pending-corrective-buys.json'));
  });

  it('keeps ownership from readable rows when a sibling row is unreadable', async () => {
    fs.mkdirSync(JUNK_DIR, { recursive: true });
    fs.writeFileSync(path.join(JUNK_DIR, 'manual-trades.json'), JSON.stringify({ trades: [{ id: 'mt-1', buyOrderId: OPEN_BUY, status: 'buy_pending' }, null] }));
    assert.deepEqual(await runStartup(), []);
    fs.writeFileSync(path.join(JUNK_DIR, 'manual-trades.json'), JSON.stringify({ trades: [{ id: 'mt-1', buyOrderId: OPEN_BUY, status: 'buy_pending' }] }));
    fs.writeFileSync(path.join(JUNK_DIR, 'pending-corrective-buys.json'), JSON.stringify([null, { buyOrderId: 'other', filled: false }]));
    assert.deepEqual(await runStartup(), []);
    fs.rmSync(path.join(JUNK_DIR, 'manual-trades.json'));
    fs.rmSync(path.join(JUNK_DIR, 'pending-corrective-buys.json'));
  });
});

describe('orphan rectification never fails the fund\'s start, and heals itself (review rounds 1 and 5)', () => {
  const { createEngineClientOrderId } = require('../src/engine-client-order-id');
  const { RECTIFY_RETRY_BASE_TICKS } = require('../src/regime-startup-recovery');
  const ownOrphan = (over = {}) => ({
    orderId: 'orphan-throw-1', side: 'SELL', status: 'OPEN', size: 0.5, originalSize: 0.5, price: 200, filledSize: 0,
    clientOrderId: createEngineClientOrderId('coinbase', TEST_PAIR), ...over,
  });
  const bodyE = () => ({ id: 'body-eeeeeeee', tier: 'ASTEROID', assetQty: 0.01, costBasis: 1, avgPrice: 100, tpOrderId: null, buyOrders: [] });
  const bodyF = () => ({ id: 'body-ffffffff', tier: 'ASTEROID', assetQty: 0.01, costBasis: 1, avgPrice: 100, tpOrderId: 'tp-f', tpPrice: 101, assetOnOrder: 0.01, buyOrders: [] });
  const truncated = (orders) => Object.defineProperty([...orders], 'incomplete', { value: true });
  /** Run `n` reconcile ticks' worth of re-run attempts. */
  const ticks = async (api, n) => { for (let i = 0; i < n; i++) await api.retryOrphanRectification(); };

  it('a throwing pass with an untracked tagged sell leaves a sentinel holding only the bodies that were without a TP; a later reconcile re-run that succeeds removes it', async () => {
    const warnings = [];
    let sizingBroken = true;
    let cancelled = false;
    const { api, calls, positionState } = make({
      logger: { ...noopLogger, warn: (m) => warnings.push(m) },
      sizeBodyTpAt: (body) => { if (sizingBroken) throw new Error('sizing exploded'); return { sellQty: body.assetQty, holdbackQty: 0, fullQtyFallback: false }; },
      loadLiveState: () => {
        positionState.celestialBodies = [bodyE(), bodyF()];
        return true;
      },
    }, { adapter: {
      getOpenOrders: async () => (cancelled ? [] : [ownOrphan(), { orderId: 'tp-f', side: 'SELL', status: 'OPEN', size: 0.01, price: 101 }]),
      cancelOrder: async () => { cancelled = true; return { success: true }; },
      getOrder: async () => ({ status: cancelled ? 'CANCELLED' : 'OPEN', filledSize: 0 }),
    } });

    assert.equal(await api.restoreAll(), null, 'startup completes');
    assert.ok(warnings.some(w => w.includes('Orphaned-order rectification failed: sizing exploded')), warnings.join('\n'));
    assert.ok(!calls.includes('placeBodyTp'), 'no possibly-second TP beside an orphan nobody could classify');
    const gated = Object.entries(positionState.orphanGate?.orders || {});
    assert.equal(gated.length, 1);
    assert.match(gated[0][0], /^unknown:/);
    assert.deepEqual(gated[0][1].matchedBodyIds, ['body-eeeeeeee'], 'the body that already had a TP is not held');

    sizingBroken = false;
    await ticks(api, RECTIFY_RETRY_BASE_TICKS - 1);
    assert.ok(positionState.orphanGate, 'backed off');
    assert.equal(cancelled, false);
    await ticks(api, 1);
    assert.equal(cancelled, true, 'the re-run classified and cancelled the orphan');
    assert.equal(positionState.orphanGate, undefined, 'the sentinel left once the re-run succeeded');
  });

  it('a throwing pass with no untracked tagged sell adds nothing and still places the TP', async () => {
    const { createOrphanGate } = require('../src/orphan-gate');
    const warnings = [];
    let positionStateRef = null;
    const gateProxy = {};
    const { api, calls, positionState } = make({
      logger: { ...noopLogger, warn: (m) => warnings.push(m) },
      loadLiveState: () => { positionStateRef.celestialBodies = [bodyE()]; return true; },
      orphanGate: gateProxy,
    }, { adapter: { getOpenOrders: async () => [ownOrphan({ clientOrderId: 'manual-1' })] } });
    positionStateRef = positionState;
    // The real gate, whose recheck (inside the pass) throws.
    Object.assign(gateProxy, createOrphanGate({ positionState, logger: noopLogger, exchange: 'coinbase', productId: TEST_PAIR, baseCurrency: 'BTC' }),
      { recheck: async () => { throw new Error('recheck exploded'); } });
    await api.restoreAll();
    assert.ok(warnings.some(w => w.includes('recheck exploded')), warnings.join('\n'));
    assert.equal(positionState.orphanGate, undefined);
    assert.ok(calls.includes('placeBodyTp'));
  });

  it('re-runs back off: each failed re-run doubles the wait', async () => {
    let attempts = 0;
    const { api, positionState } = make({
      sizeBodyTpAt: () => { attempts++; throw new Error('sizing exploded'); },
      loadLiveState: () => { positionState.celestialBodies = [bodyE()]; return true; },
    }, { adapter: { getOpenOrders: async () => [ownOrphan()] } });
    await api.restoreAll();
    const seen = [];
    for (let tick = 1; tick <= RECTIFY_RETRY_BASE_TICKS * 7; tick++) {
      const before = attempts;
      await api.retryOrphanRectification();
      if (attempts > before) seen.push(tick);
    }
    const b = RECTIFY_RETRY_BASE_TICKS;
    assert.deepEqual(seen, [b, b + 2 * b, b + 2 * b + 4 * b], 're-runs after N, then 2N, then 4N ticks');
  });

  it('an incomplete open-order listing skips the startup pass (no adopt, no cancel); the reconcile re-run rectifies once the listing is complete', async () => {
    const warnings = [];
    let complete = false;
    let cancelled = false;
    const { api, positionState } = make({
      logger: { ...noopLogger, warn: (m) => warnings.push(m) },
      loadLiveState: () => { positionState.celestialBodies = []; return true; },
    }, { adapter: {
      getOpenOrders: async () => (cancelled ? [] : complete ? [ownOrphan()] : truncated([ownOrphan()])),
      cancelOrder: async () => { cancelled = true; return { success: true }; },
      getOrder: async () => ({ status: cancelled ? 'CANCELLED' : 'OPEN', filledSize: 0 }),
    } });
    await api.restoreAll();
    assert.equal(cancelled, false, 'nothing is cancelled from a truncated listing');
    assert.ok(warnings.some(w => /incomplete/i.test(w) && /rectification/i.test(w)), warnings.join('\n'));

    complete = true;
    await ticks(api, RECTIFY_RETRY_BASE_TICKS);
    assert.equal(cancelled, true);
    assert.equal(positionState.orphanGate, undefined);
  });

  it('an incomplete listing with no visible tagged sell adds no gate entry and places TPs normally', async () => {
    const { api, calls, positionState } = make({
      loadLiveState: () => { positionState.celestialBodies = [bodyE()]; return true; },
    }, { adapter: { getOpenOrders: async () => truncated([]) } });
    await api.restoreAll();
    assert.equal(positionState.orphanGate, undefined);
    assert.ok(calls.includes('placeBodyTp'));
  });

  it('an incomplete listing that shows an untracked tagged sell holds the bodies without a TP (sentinel) until the re-run classifies it', async () => {
    let complete = false;
    let cancelled = false;
    const { api, calls, positionState } = make({
      loadLiveState: () => { positionState.celestialBodies = [bodyE()]; return true; },
    }, { adapter: {
      getOpenOrders: async () => (cancelled ? [] : complete ? [ownOrphan()] : truncated([ownOrphan()])),
      cancelOrder: async () => { cancelled = true; return { success: true }; },
      getOrder: async () => ({ status: cancelled ? 'CANCELLED' : 'OPEN', filledSize: 0 }),
    } });
    await api.restoreAll();
    assert.ok(!calls.includes('placeBodyTp'), 'no TP beside an orphan nobody could classify');
    assert.deepEqual(Object.values(positionState.orphanGate.orders)[0].matchedBodyIds, ['body-eeeeeeee']);
    complete = true;
    await ticks(api, RECTIFY_RETRY_BASE_TICKS);
    assert.equal(cancelled, true);
    assert.equal(positionState.orphanGate, undefined);
  });

  it('a persisted sentinel survives a restart whose pass fails again, and leaves only when a pass succeeds', async () => {
    let sizingBroken = true;
    const persisted = { orders: { 'unknown:1': { matchedBodyIds: ['body-eeeeeeee'], maxExecuted: 0, reason: 'rectification failed: earlier', since: 1 } } };
    const { api, positionState } = make({
      sizeBodyTpAt: (body) => { if (sizingBroken) throw new Error('still broken'); return { sellQty: body.assetQty, holdbackQty: 0, fullQtyFallback: false }; },
      loadLiveState: () => { positionState.celestialBodies = [bodyE()]; positionState.orphanGate = structuredClone(persisted); return true; },
    }, { adapter: { getOpenOrders: async () => [ownOrphan()], cancelOrder: async () => ({ success: true }) } });
    await api.restoreAll();
    assert.deepEqual(Object.keys(positionState.orphanGate.orders), ['unknown:1'], 'the same sentinel, not dropped at load');
    sizingBroken = false;
    await ticks(api, RECTIFY_RETRY_BASE_TICKS);
    assert.equal(positionState.orphanGate, undefined);
  });

  it('round 6 (M1): a TP the fund tracked when the re-run listed open orders is never treated as an orphan, even if it fills before planning', async () => {
    const warnings = [];
    let sizingBroken = true;
    let armed = false;
    const cancels = [];
    const tag = createEngineClientOrderId('coinbase', TEST_PAIR);
    const ownTp = { orderId: 'tp-f', side: 'SELL', status: 'OPEN', size: 0.01, originalSize: 0.01, price: 101, filledSize: 0, clientOrderId: tag };
    const { api, positionState } = make({
      logger: { ...noopLogger, warn: (m) => warnings.push(m) },
      sizeBodyTpAt: (body) => { if (sizingBroken) throw new Error('sizing exploded'); return { sellQty: body.assetQty, holdbackQty: 0, fullQtyFallback: false }; },
      loadLiveState: () => { positionState.celestialBodies = [bodyE(), bodyF()]; return true; },
    }, { adapter: {
      getOpenOrders: async () => {
        const listing = [ownOrphan(), ownTp];
        // Body F's TP fills and is booked between the listing and planning.
        if (armed) positionState.celestialBodies = positionState.celestialBodies.filter(b => b.id !== 'body-ffffffff');
        return listing;
      },
      cancelOrder: async (orderId) => { cancels.push(orderId); return { success: true }; },
      getOrder: async (orderId) => (orderId === 'tp-f' ? { status: 'FILLED', filledSize: 0.01 } : { status: cancels.includes(orderId) ? 'CANCELLED' : 'OPEN', filledSize: 0 }),
    } });
    await api.restoreAll();
    assert.ok(positionState.orphanGate, 'the startup pass failed and left the sentinel');
    sizingBroken = false;
    armed = true;
    warnings.length = 0;
    await ticks(api, RECTIFY_RETRY_BASE_TICKS);
    assert.ok(!cancels.includes('tp-f'), 'the booked TP was not cancelled as an orphan');
    assert.ok(!warnings.some(w => w.includes('tp-f')), warnings.join('\n'));
    assert.ok(!(positionState.orphanGate?.orders || {})['tp-f'], 'and not gated');
    assert.ok(cancels.includes('orphan-throw-1'), 'the real orphan is still handled');
  });

  it('round 6 (M4): a re-run that changes only the gate saves live state', async () => {
    // Startup sees an incomplete listing showing an own orphan: the sentinel
    // is added and a re-run is owed. The re-run's listing no longer shows a
    // tagged sell, so its pass adopts nothing and only removes the sentinel.
    let complete = false;
    const { api, calls, positionState } = make({
      loadLiveState: () => { positionState.celestialBodies = [bodyE()]; return true; },
    }, { adapter: {
      getOpenOrders: async () => (complete ? [ownOrphan({ clientOrderId: 'manual-1' })] : truncated([ownOrphan()])),
    } });
    await api.restoreAll();
    assert.ok(positionState.orphanGate, 'the sentinel holds the body');
    complete = true;
    const saves = () => calls.filter(c => c === 'saveLiveState').length;
    const before = saves();
    await ticks(api, RECTIFY_RETRY_BASE_TICKS);
    assert.equal(positionState.orphanGate, undefined, 'the re-run removed the sentinel');
    assert.equal(saves(), before + 1, 'and persisted it');
  });
});
