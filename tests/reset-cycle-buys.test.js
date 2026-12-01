// @ts-check
//
// Tests for the operator resetCycleBuys() action (issue #232).
//
// Exercises the REAL resetCycleBuys() closure inside createRegimeEngine via the
// engine's _test hooks, with mock exchange deps injected so no network is hit.
//
// Disk safety: the engine is constructed with a throwaway pair/productId
// ('__test232__') so any state / fill-ledger persistence lands in
// data/coinbase/__test232__/, which the suite deletes in after().
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { createRegimeEngine, restorePersistedCycleId } = require('../src/regime-engine');
const { loadRegimeState } = require('../src/regime-state-store');

const TEST_PAIR = '__test232__';
const JUNK_DIR = path.join(require('../src/paths').DATA_DIR, 'coinbase', TEST_PAIR);

const engines = [];

after(() => {
  for (const eng of engines) eng._test.clearTimers();
  fs.rmSync(JUNK_DIR, { recursive: true, force: true });
});

const PRODUCT_DETAILS = { baseMinSize: '0.0001', baseIncrement: '0.00000001' };

const makeAdapter = (over = {}) => ({
  getOrder: async () => ({ filledSize: 0, status: 'OPEN' }),
  getOrderFills: async () => [],
  getPositions: async () => [],
  ...over,
});

const makeExecutor = (over = {}) => ({
  cancelBodyTpOrder: async () => ({ cancelled: true }),
  placeBodyTpOrder: async () => ({ success: true, orderId: 'tp-new-1' }),
  checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
  cancelAllLadderOrders: async () => ({ cancelled: 0 }),
  getPendingLadderOrders: () => [],
  markSettled: () => {},
  removeBodyTracking: () => {},
  handleOrderFill: () => {},
  getPendingCounts: () => ({ total: 0 }),
  isLadderOrder: () => false,
  getOrderPlacedAt: () => null,
  ...over,
});

const makeBody = (id, avgPrice, qty, tpOrderId = 'tp-1') => ({
  id,
  tier: 'ASTEROID',
  assetQty: qty,
  costBasis: qty * avgPrice,
  avgPrice,
  tpPrice: avgPrice * 1.01,
  tpOrderId,
  assetOnOrder: qty,
  buyOrders: [{ orderId: `buy-${id}` }],
  sourceOrderIds: [],
});

/**
 * Build a running engine with mock deps, a filled cycle, and cycleBuys at the cap.
 * @param {{ maxCycleBuys?: number, bodies?: Array }} [opts]
 */
const makeEngine = ({ maxCycleBuys = 3, bodies } = {}) => {
  const eng = createRegimeEngine('coinbase', TEST_PAIR, { dryRun: false, productId: TEST_PAIR, maxCycleBuys }, {});
  eng._test.setRunning(true);
  eng._test.setProductDetails(PRODUCT_DETAILS);
  eng._test.setAdapter(makeAdapter());
  eng._test.setOrderExecutor(makeExecutor());

  const ledger = eng.getFillLedger();
  ledger.startNewCycle();
  // Ingest buy fills so getCurrentCycleAllBuysCount() reflects a busy cycle.
  for (let i = 0; i < maxCycleBuys; i++) {
    ledger.ingestFill({ tradeId: `t-${i}`, orderId: `buy-${i}`, side: 'buy', price: '50000', size: '0.01' }, null, { skipPersist: true });
  }

  const pos = eng._getPositionState();
  pos.celestialBodies = bodies || [makeBody('bodyA', 50000, 0.05), makeBody('bodyB', 50100, 0.03)];
  pos.totalAsset = pos.celestialBodies.reduce((s, b) => s + b.assetQty, 0);
  pos.cycleBuys = maxCycleBuys; // at the cap → buys paused

  engines.push(eng);
  return eng;
};

describe('#232 resetCycleBuys() — operator reset to resume buying', () => {
  it('refuses when the engine is not running', async () => {
    const eng = makeEngine();
    eng._test.setRunning(false);
    const result = await eng.resetCycleBuys();
    assert.equal(result.success, false);
    assert.match(result.message, /not running/i);
  });

  it('refuses while a merge is in progress', async () => {
    const eng = makeEngine();
    eng._test.setMergeInProgress(true);
    const result = await eng.resetCycleBuys();
    assert.equal(result.success, false);
    assert.match(result.message, /merge, reconcile, or fill/i);
    // Cycle counter untouched by the refusal.
    assert.equal(eng._getPositionState().cycleBuys, 3);
  });

  it('refuses while a reconcile is in progress', async () => {
    const eng = makeEngine();
    eng._test.setReconcileInProgress(true);
    const result = await eng.resetCycleBuys();
    assert.equal(result.success, false);
    assert.match(result.message, /merge, reconcile, or fill/i);
  });

  it('refuses when the fund is draining, rather than closing it (issue #232 follow-up)', async () => {
    // resetCycle() treats a DRAINING lifecycle as the close trigger for the
    // NEXT cycle boundary and transitions straight to CLOSED (stopping the
    // engine). An operator clicking "resume buying" must not accidentally
    // close/stop a draining fund instead.
    const eng = makeEngine();
    eng._getPositionState().lifecycle = 'draining';
    const result = await eng.resetCycleBuys();
    assert.equal(result.success, false);
    assert.match(result.message, /draining/i);
    assert.equal(eng._getPositionState().lifecycle, 'draining', 'lifecycle must not be advanced to closed by a refused reset');
    assert.equal(eng._getPositionState().cycleBuys, 3, 'cycle counter untouched by the refusal');
  });

  it('refuses when the fund is already closed (issue #232 follow-up)', async () => {
    const eng = makeEngine();
    eng._getPositionState().lifecycle = 'closed';
    const result = await eng.resetCycleBuys();
    assert.equal(result.success, false);
    assert.match(result.message, /closed/i);
  });

  it('refuses while a legacy core TP is still resting, rather than orphaning it (issue #232 follow-up)', async () => {
    // resetCycle() nulls activeTpOrderId/assetOnOrder WITHOUT cancelling the
    // exchange order — safe only when called after that TP already filled
    // (its other call sites). In legacy core mode, hitting the cycle-buy cap
    // does not imply the TP filled; it's typically still resting live over
    // the whole accumulated position. Wiping tracking here would orphan it.
    const eng = makeEngine();
    eng._getPositionState().activeTpOrderId = 'live-core-tp-1';
    const result = await eng.resetCycleBuys();
    assert.equal(result.success, false);
    assert.match(result.message, /resting/i);
    assert.equal(eng._getPositionState().activeTpOrderId, 'live-core-tp-1', 'the live TP must not be silently untracked');
    assert.equal(eng._getPositionState().cycleBuys, 3, 'cycle counter untouched by the refusal');
  });

  it('refuses while a fill is in progress (issue #232 follow-up)', async () => {
    // A fill mid-handling may already be ingested into the ledger under the
    // about-to-be-superseded cycle but not yet reflected in cycleBuys —
    // resetting the cycle boundary underneath it would desync cycleBuys from
    // the ledger (see consolidateDustBodies' identical gate at line ~3350).
    const eng = makeEngine();
    eng._test.setFillInProgress(1);
    const result = await eng.resetCycleBuys();
    assert.equal(result.success, false);
    assert.match(result.message, /merge, reconcile, or fill/i);
    // Cycle counter untouched by the refusal.
    assert.equal(eng._getPositionState().cycleBuys, 3);
  });

  it('on success resets cycleBuys to 0, starts a new cycle, and preserves bodies', async () => {
    const eng = makeEngine({ maxCycleBuys: 3 });
    const ledger = eng.getFillLedger();
    const cycleIdBefore = ledger.getCurrentCycleId();

    // Sanity: the pre-reset cycle is at the cap (buys paused).
    assert.equal(ledger.getCurrentCycleAllBuysCount(), 3);
    assert.equal(eng._getPositionState().cycleBuys, 3);
    ledger.persist();
    const bodiesBefore = eng._getPositionState().celestialBodies.map(b => b.id);
    assert.deepEqual(bodiesBefore, ['bodyA', 'bodyB']);

    const result = await eng.resetCycleBuys();

    assert.equal(result.success, true);
    assert.match(result.message, /re-enabled/i);
    assert.ok(result.status, 'returns engine status');

    // cycleBuys reset to 0 in position state and in the returned status.
    assert.equal(eng._getPositionState().cycleBuys, 0);
    assert.equal(result.status.position.cycleBuys, 0);

    // A NEW fill-ledger cycle was started → the fresh cycle has 0 buys, and the
    // old cycle's fills no longer count toward the current-cycle buy limit.
    assert.notEqual(ledger.getCurrentCycleId(), cycleIdBefore);
    assert.equal(ledger.getCurrentCycleAllBuysCount(), 0);
    assert.equal(
      eng._getPositionState().activeCycleId,
      ledger.getCurrentCycleId(),
      'the reset stores the new cycle boundary in live state'
    );

    // A fresh ledger would otherwise choose the most recent still-open cycle
    // from fills. Verify the persisted operator boundary is what a restart
    // applies, even when the pre-reset fills are the only ledger evidence.
    const savedState = loadRegimeState('coinbase', TEST_PAIR);
    assert.equal(savedState.position.activeCycleId, ledger.getCurrentCycleId());
    const restarted = createRegimeEngine(
      'coinbase',
      TEST_PAIR,
      { dryRun: false, productId: TEST_PAIR, maxCycleBuys: 3 },
      {}
    );
    engines.push(restarted);
    assert.equal(
      restorePersistedCycleId(
        restarted.getFillLedger(),
        savedState.position,
        { info: () => {} },
        'coinbase'
      ),
      true
    );
    assert.equal(restarted.getFillLedger().getCurrentCycleId(), ledger.getCurrentCycleId());

    // Resume buying after the restart, then reset again. The restored boundary
    // had no fills on disk at boot, so the ledger must reserve that cycle number
    // even though load() could only see the prior cycle.
    const restartedLedger = restarted.getFillLedger();
    restartedLedger.ingestFill({
      tradeId: 'after-reset-restart', orderId: 'buy-after-reset-restart',
      side: 'buy', price: '50000', size: '0.01',
    });
    restarted._test.setRunning(true);
    restarted._test.setProductDetails(PRODUCT_DETAILS);
    restarted._test.setAdapter(makeAdapter());
    restarted._test.setOrderExecutor(makeExecutor());
    Object.assign(restarted._getPositionState(), structuredClone(savedState.position), { cycleBuys: 1 });
    assert.equal(restartedLedger.getCurrentCycleAllBuysCount(), 1);

    const resetAgain = await restarted.resetCycleBuys();
    assert.equal(resetAgain.success, true);
    assert.notEqual(restartedLedger.getCurrentCycleId(), savedState.position.activeCycleId,
      'the next reset must advance past the cycle restored without fills');
    assert.equal(restartedLedger.getCurrentCycleAllBuysCount(), 0,
      'buys after restart must remain in the prior cycle');
    assert.equal(loadRegimeState('coinbase', TEST_PAIR).position.activeCycleId, restartedLedger.getCurrentCycleId());

    // Open celestial bodies (and their TPs) are preserved across the reset.
    const bodiesAfter = eng._getPositionState().celestialBodies.map(b => b.id);
    assert.deepEqual(bodiesAfter, ['bodyA', 'bodyB']);
    assert.ok(eng._getPositionState().celestialBodies.every(b => b.tpOrderId), 'TP orders preserved');
  });
});

describe('#675 recalculateAndRefresh re-points the persisted activeCycleId', () => {
  // Own throwaway pair so the ledger starts empty (the #232 tests above leave
  // fills in TEST_PAIR's ledger).
  const PAIR_675 = '__test675__';
  after(() => fs.rmSync(path.join(require('../src/paths').DATA_DIR, 'coinbase', PAIR_675), { recursive: true, force: true }));

  it('follows the live cycle through orphan-recovery renumbering and persists it', () => {
    const eng = createRegimeEngine('coinbase', PAIR_675, { dryRun: false, productId: PAIR_675, maxCycleBuys: 3 }, {});
    engines.push(eng);
    const ledger = eng.getFillLedger();
    const at = (h) => new Date(Date.parse('2026-01-01T00:00:00.000Z') + h * 3600_000).toISOString();
    const fill = (tradeId, orderId, side, h, cycleId) => ledger.ingestFill(
      { tradeId, orderId, side, price: '50000', size: '0.01', tradeTime: at(h) }, null, { cycleId, skipPersist: true });
    fill('r675-c1b', 'r675-c1-buy', 'buy', 10, 'cycle-1');
    fill('r675-c1s', 'r675-c1-sell', 'sell', 11, 'cycle-1');
    fill('r675-c2b1', 'r675-c2-buy-1', 'buy', 20, 'cycle-2');
    fill('r675-c2b2', 'r675-c2-buy-2', 'buy', 21, 'cycle-2');
    // Historical orphan pair (sync-fills / manual import stamp these null).
    fill('r675-o1b', 'r675-o1-buy', 'buy', 0, null);
    fill('r675-o1s', 'r675-o1-sell', 'sell', 1, null);
    ledger.setCurrentCycleId('cycle-2');
    eng._getPositionState().activeCycleId = 'cycle-2';

    const result = eng.recalculateAndRefresh();

    const live = ledger.getCurrentCycleId();
    assert.notEqual(live, 'cycle-2', 'orphan recovery renumbered the live cycle');
    assert.equal(result.activeCycleId, live);
    assert.equal(ledger.getCurrentCycleAllBuysCount(), 2, 'live cycle still holds its two buys');
    assert.equal(eng._getPositionState().activeCycleId, live, 'durable boundary follows the rename');
    assert.equal(loadRegimeState('coinbase', PAIR_675).position.activeCycleId, live, 'and is persisted');

    // Simulated restart restores the persisted ID onto the correct cycle.
    ledger.setCurrentCycleId('cycle-1');
    restorePersistedCycleId(ledger, loadRegimeState('coinbase', PAIR_675).position, { info: () => {} }, 'coinbase');
    assert.equal(ledger.getCurrentCycleAllBuysCount(), 2);
  });

  it('anchors recalc on the persisted boundary when the ledger guessed a different cycle', () => {
    const PAIR = '__test675b__';
    after(() => fs.rmSync(path.join(require('../src/paths').DATA_DIR, 'coinbase', PAIR), { recursive: true, force: true }));
    const eng = createRegimeEngine('coinbase', PAIR, { dryRun: false, productId: PAIR, maxCycleBuys: 3 }, {});
    engines.push(eng);
    const ledger = eng.getFillLedger();
    const at = (h) => new Date(Date.parse('2026-01-01T00:00:00.000Z') + h * 3600_000).toISOString();
    const fill = (tradeId, orderId, side, h, cycleId, size = '0.01') => ledger.ingestFill(
      { tradeId, orderId, side, price: '50000', size, tradeTime: at(h) }, null, { cycleId, skipPersist: true });
    fill('g-c1b', 'g-c1-buy', 'buy', 10, 'cycle-1');
    fill('g-c1s', 'g-c1-sell', 'sell', 11, 'cycle-1');
    // cycle-2 completed with holdback (sellRatio < 1) — load()'s heuristic guess.
    fill('g-c2b', 'g-c2-buy', 'buy', 20, 'cycle-2');
    fill('g-c2s', 'g-c2-sell', 'sell', 21, 'cycle-2', '0.009');
    fill('g-o1b', 'g-o1-buy', 'buy', 0, null);
    fill('g-o1s', 'g-o1-sell', 'sell', 1, null);
    ledger.setCurrentCycleId('cycle-2'); // what a SIGUSR1 reload's load() would guess
    eng._getPositionState().activeCycleId = 'cycle-3'; // operator reset: no fills yet

    eng.recalculateAndRefresh();

    const marker = eng._getPositionState().activeCycleId;
    assert.equal(marker, ledger.getCurrentCycleId());
    assert.equal(ledger.getCurrentCycleAllBuysCount(), 0, 'the post-reset boundary must not name a completed cycle');
    const completedIds = new Set(ledger.getAllFills().map(f => f.cycleId));
    assert.ok(!completedIds.has(marker), 'marker names no historical cycle');
  });

  it('never replaces an existing boundary with the ledger\'s guess when nothing was renamed', () => {
    const eng = createRegimeEngine('coinbase', PAIR_675, { dryRun: false, productId: PAIR_675, maxCycleBuys: 3 }, {});
    engines.push(eng);
    const ledger = eng.getFillLedger();
    // Simulate a SIGUSR1 reload: the ledger's current cycle fell back to its
    // own heuristic while the persisted operator boundary names a newer one.
    const guessed = ledger.getCurrentCycleId();
    eng._getPositionState().activeCycleId = 'cycle-99';

    const result = eng.recalculateAndRefresh();

    assert.deepStrictEqual(result.orphansFixed, 0);
    assert.notEqual(guessed, 'cycle-99');
    assert.equal(eng._getPositionState().activeCycleId, 'cycle-99', 'operator boundary preserved');
  });
});

describe('#705 live-cycle start boundary and counter resync', () => {
  const PAIR_705 = '__test705__';
  after(() => fs.rmSync(path.join(require('../src/paths').DATA_DIR, 'coinbase', PAIR_705), { recursive: true, force: true }));

  it('resetCycleBuys persists the new cycle\'s start time and a restart restores it', async () => {
    const PAIR = '__test705r__';
    after(() => fs.rmSync(path.join(require('../src/paths').DATA_DIR, 'coinbase', PAIR), { recursive: true, force: true }));
    const eng = createRegimeEngine('coinbase', PAIR, { dryRun: false, productId: PAIR, maxCycleBuys: 3 }, {});
    engines.push(eng);
    eng._test.setRunning(true);
    eng._test.setProductDetails(PRODUCT_DETAILS);
    eng._test.setAdapter(makeAdapter());
    eng._test.setOrderExecutor(makeExecutor());
    const ledger = eng.getFillLedger();
    ledger.startNewCycle();
    ledger.ingestFill({ tradeId: 'r705-b', orderId: 'r705-buy', side: 'buy', price: '50000', size: '0.01' });
    eng._getPositionState().cycleBuys = 3;

    const before = Date.now();
    const result = await eng.resetCycleBuys();
    assert.equal(result.success, true);

    const startedAt = eng._getPositionState().activeCycleStartedAt;
    assert.ok(Number.isFinite(startedAt) && startedAt >= before, 'reset records when the new cycle began');
    assert.equal(startedAt, ledger.getCurrentCycleStartedAt());
    const saved = loadRegimeState('coinbase', PAIR).position;
    assert.equal(saved.activeCycleStartedAt, startedAt, 'and persists it next to activeCycleId');

    const restarted = createRegimeEngine('coinbase', PAIR, { dryRun: false, productId: PAIR, maxCycleBuys: 3 }, {});
    engines.push(restarted);
    restorePersistedCycleId(restarted.getFillLedger(), saved, { info: () => {} }, 'coinbase');
    assert.equal(restarted.getFillLedger().getCurrentCycleId(), saved.activeCycleId);
    assert.equal(restarted.getFillLedger().getCurrentCycleStartedAt(), startedAt,
      'the empty post-reset cycle keeps its boundary across a restart');
  });

  it('recalculateAndRefresh folds a missed in-timeframe fill into the live cycle and resyncs cycleBuys', () => {
    const eng = createRegimeEngine('coinbase', PAIR_705, { dryRun: false, productId: PAIR_705, maxCycleBuys: 3 }, {});
    engines.push(eng);
    const ledger = eng.getFillLedger();
    const T0 = Date.parse('2026-01-01T00:00:00.000Z');
    const at = (h) => new Date(T0 + h * 3600_000).toISOString();
    const fill = (tradeId, orderId, side, h, cycleId) => ledger.ingestFill(
      { tradeId, orderId, side, price: '50000', size: '0.01', tradeTime: at(h) }, null, { cycleId, skipPersist: true });
    fill('f705-c1b', 'f705-c1-buy', 'buy', 10, 'cycle-1');
    fill('f705-c1s', 'f705-c1-sell', 'sell', 11, 'cycle-1');
    fill('f705-c2b', 'f705-c2-buy', 'buy', 21, 'cycle-2');
    // A later partial row of the live buy order, missed while down: attributed
    // by its order (not by time), so it moves the entry clock forward.
    fill('f705-c2b-p2', 'f705-c2-buy', 'buy', 21.5, null);
    // Engine was down at t=22h when this buy filled; sync-fills re-imported it null.
    fill('f705-miss', 'f705-missed-buy', 'buy', 22, null);
    // …and an older historical orphan that predates the reset at t=20h.
    fill('f705-old', 'f705-old-buy', 'buy', 5, null);
    const pos = eng._getPositionState();
    pos.activeCycleId = 'cycle-2';
    pos.activeCycleStartedAt = T0 + 20 * 3600_000;
    pos.cycleBuys = 1;
    pos.lastEntryTime = T0 + 21 * 3600_000;

    const summary = eng.recalculateAndRefresh();

    assert.equal(pos.lastEntryTime, T0 + 21.5 * 3600_000, 'entry clock follows the recovered partial row');

    assert.equal(ledger.getCurrentCycleAllBuysCount(), 2, 'the missed buy now counts toward the live cycle');
    assert.equal(pos.cycleBuys, 2, 'cycleBuys is resynced so the per-cycle entry limit sees it');
    assert.equal(summary.cycleBuys, pos.cycleBuys);
    // …but with no bodies the core totals come from rebuildPositionFromFills,
    // and an unlinked timestamp-folded buy must not enter the position a core
    // TP would be sized from (no automatic sell for it — R2).
    assert.equal(pos.totalAsset, 0.02, 'only the live buy order (both rows) is in the core position');
    assert.ok(ledger.getCurrentCycleFills().some(f => f.tradeId === 'f705-miss'));
    assert.ok(!ledger.getCurrentCycleFills().some(f => f.tradeId === 'f705-old'), 'pre-reset orphan stays out');
    assert.equal(pos.activeCycleId, ledger.getCurrentCycleId());
    assert.equal(pos.activeCycleStartedAt, T0 + 20 * 3600_000, 'start time survives the renumbering');
    assert.equal(loadRegimeState('coinbase', PAIR_705).position.cycleBuys, 2, 'and is persisted');
  });
});

describe('#705 boot orphan-buy recovery skips timestamp-folded fills', () => {
  const { repairHistoricalFillAnnotations } = require('../src/regime-engine');
  const { createFillLedger } = require('../src/fill-ledger');
  const PAIR = '__test705s__';
  after(() => fs.rmSync(path.join(require('../src/paths').DATA_DIR, 'coinbase', PAIR), { recursive: true, force: true }));

  it('never offers a timeframe-attributed buy to a body merge (no automatic TP for unlinked imports)', () => {
    const ledger = createFillLedger('coinbase', PAIR, PAIR);
    const T0 = Date.parse('2026-01-01T00:00:00.000Z');
    const at = (h) => new Date(T0 + h * 3600_000).toISOString();
    ledger.setCurrentCycleId('cycle-1', T0);
    // Interrupted handleOrderFill: stamped into the live cycle, no body yet.
    ledger.ingestFill({ tradeId: 's705-live', orderId: 's705-live-buy', side: 'buy', price: '50000', size: '0.01', tradeTime: at(1) }, null, { skipPersist: true });
    // sync-fills import folded in by timestamp only.
    ledger.ingestFill({ tradeId: 's705-sync', orderId: 's705-sync-buy', side: 'buy', price: '50000', size: '0.01', tradeTime: at(2) }, null, { cycleId: null, skipPersist: true });
    const recalc = ledger.recalculateCycles();
    assert.equal(recalc.liveCycleOrphansAttributed, 1);
    assert.equal(ledger.getAllFills().find(f => f.tradeId === 's705-sync').cycleAttribution, 'timeframe');

    const offered = [];
    const noop = () => {};
    repairHistoricalFillAnnotations({
      fillLedger: ledger,
      positionState: { celestialBodies: [], activeTpOrderId: null },
      config: {},
      logger: { info: noop, warn: noop },
      baseCurrency: 'BTC',
      priceIncrement: 0.01,
      exchange: 'coinbase',
      celestialHierarchy: { findMergeTarget: (_bodies, newBuy) => { offered.push(newBuy.buyOrderId); return null; } },
      calculateDynamicTpPercent: () => 1,
      roundPrice: (p) => p,
      roundAsset: (q) => q,
      fmtPrice: String,
    });

    assert.deepStrictEqual(offered, ['s705-live-buy'], 'only the engine-stamped orphan is offered for adoption');
  });
});
