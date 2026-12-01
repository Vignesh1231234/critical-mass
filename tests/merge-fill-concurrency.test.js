// @ts-check
//
// Integration tests for the #196 merge↔fill concurrency surface.
//
// These exercise the REAL closures inside createRegimeEngine (consolidateDustBodies,
// _mergeBodyImpl, the handleOrderFill wrapper, and the reconcile tick) via the
// engine's _test hooks, with mock exchange deps injected so no network is hit.
//
// Disk safety: the engine is constructed with a throwaway pair/productId
// ('__test196__') so any state / fill-ledger persistence lands in a disposable
// temp root, which the suite deletes in after(). The concurrency-defer and
// fail-fast tests never reach a persistence call anyway — only the full-merge
// test does, and its writes are isolated + cleaned up.
const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-merge-fill-test');

// The merge-snapshot fill path credits realized P&L through config.json. Keep
// this integration suite isolated from the operator's shared fund config.
const configUtils = require('../src/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => {};

const { createRegimeEngine } = require('../src/regime-engine');

const TEST_PAIR = '__test196__';
const JUNK_DIR = isolatedData.fundDir('coinbase', TEST_PAIR);

// Every engine the suite builds, so we can clear the background TTL timers a
// merge schedules (5-min dedup sweeps) and let the process exit promptly.
const engines = [];

after(() => {
  for (const eng of engines) eng._test.clearTimers();
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  isolatedData.cleanup();
});

describe('expiring fill and merge records', () => {
  it('stop clears dedup and completed merge stores with their timers', async () => {
    const eng = makeEngine();
    for (const [name, store] of Object.entries(eng._test.expiringStores)) {
      store.add(`stop-${name}`, name === 'completedMerge' ? { tpOrderId: `stop-${name}` } : true);
    }
    eng._test.setRunning(true);
    assert.equal(eng._test.getExpiringTimerCount(), 4);

    await eng.stop();

    assert.deepEqual(eng._test.getExpiringStoreSizes(), { polling: 0, buy: 0, sell: 0, completedMerge: 0 });
    assert.equal(eng._test.getExpiringTimerCount(), 0);
  });

  it('keepHeartbeat stop preserves records but cancels their timers', async () => {
    const eng = makeEngine();
    for (const [name, store] of Object.entries(eng._test.expiringStores)) {
      store.add(`keep-${name}`, name === 'completedMerge' ? { tpOrderId: `keep-${name}` } : true);
    }

    await eng.stop({ keepHeartbeat: true });

    assert.deepEqual(eng._test.getExpiringStoreSizes(), { polling: 1, buy: 1, sell: 1, completedMerge: 1 });
    assert.equal(eng._test.getExpiringTimerCount(), 0);
  });
});

// ---------------------------------------------------------------------------
// Harness helpers
// ---------------------------------------------------------------------------

const PRODUCT_DETAILS = { baseMinSize: '0.0001', baseIncrement: '0.00000001' };

/** Mock exchange adapter; getOrder reports no partial fills by default. */
const makeAdapter = (over = {}) => ({
  getOrder: async () => ({ filledSize: 0, status: 'OPEN' }),
  getOrderFills: async () => [],
  getPositions: async () => [],
  ...over,
});

/** Mock order executor; cancels/places succeed by default. */
let tpCounter = 0;
const makeExecutor = (over = {}) => ({
  cancelBodyTpOrder: async () => ({ cancelled: true }),
  placeBodyTpOrder: async () => ({ success: true, orderId: `tp-new-${++tpCounter}` }),
  checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
  markSettled: () => {},
  removeBodyTracking: () => {},
  handleOrderFill: () => {},
  getPendingCounts: () => ({ total: 0 }),
  isLadderOrder: () => false,
  getOrderPlacedAt: () => null,
  ...over,
});

/** A celestial body. tpOrderId=null + sub-min qty makes it "stranded dust". */
const makeBody = (id, avgPrice, qty, tpOrderId = null) => ({
  id,
  tier: 'ASTEROID',
  assetQty: qty,
  costBasis: qty * avgPrice,
  avgPrice,
  tpPrice: tpOrderId ? avgPrice * 1.01 : 0,
  tpOrderId,
  assetOnOrder: 0,
  buyOrders: [{ orderId: `buy-${id}` }],
  sourceOrderIds: [],
});

/**
 * Build a running engine with mock deps and the given bodies.
 * @param {{ bodies?: Array, adapter?: Object, executor?: Object, recovery?: Object }} [opts]
 */
const makeEngine = ({ bodies = [], adapter, executor, recovery } = {}) => {
  const eng = createRegimeEngine('coinbase', TEST_PAIR, { dryRun: false, productId: TEST_PAIR }, {});
  eng._test.setRunning(true);
  eng._test.setProductDetails(PRODUCT_DETAILS);
  eng._test.setAdapter(makeAdapter(adapter || {}));
  eng._test.setOrderExecutor(makeExecutor(executor || {}));
  if (recovery) eng._test.setRecoveryModule(recovery);
  const pos = eng._getPositionState();
  pos.celestialBodies = bodies;
  pos.totalAsset = bodies.reduce((s, b) => s + b.assetQty, 0);
  engines.push(eng);
  return eng;
};

const { deferred } = require('./helpers/deferred');

const tick = () => new Promise((r) => setTimeout(r, 0));

// ---------------------------------------------------------------------------
// consolidateDustBodies — defer conditions (the #196 fill↔merge gate)
// ---------------------------------------------------------------------------

describe('#196 consolidateDustBodies — defers while the engine is busy', () => {
  const dustyBodies = () => [
    makeBody('dust', 50000, 0.00005),                 // sub-min, no TP → stranded dust
    makeBody('near', 50100, 0.01, 'tp-near'),         // healthy neighbour with a TP
  ];

  it('defers (no merge attempt) while a merge is already in flight', async () => {
    let getOrderCalls = 0;
    const eng = makeEngine({
      bodies: dustyBodies(),
      adapter: { getOrder: async () => { getOrderCalls++; return { filledSize: 0 }; } },
    });
    eng._test.setMergeInProgress(true);

    await eng._test.consolidateDustBodies();

    // Early-returned before reaching the merge primitive (which is what queries
    // getOrder) — proves the consolidator never STARTS a merge mid-merge.
    assert.equal(getOrderCalls, 0);
    assert.equal(eng._test.getFlags().dustMergeRetryAfter, 0, 'a defer must not set the failure cooldown');
  });

  it('defers while a reconcile is in flight', async () => {
    let getOrderCalls = 0;
    const eng = makeEngine({
      bodies: dustyBodies(),
      adapter: { getOrder: async () => { getOrderCalls++; return { filledSize: 0 }; } },
    });
    eng._test.setReconcileInProgress(true);

    await eng._test.consolidateDustBodies();

    assert.equal(getOrderCalls, 0);
    assert.equal(eng._test.getFlags().dustMergeRetryAfter, 0);
  });

  it('defers while a fill is in flight (the reverse #196 direction)', async () => {
    // fillInProgress > 0 means a buy/sell fill is mid-handling; starting a merge
    // now would race the fill's celestialBodies/TP rewrite. The consolidator
    // must yield. We simulate an in-flight fill by parking handleOrderFill on a
    // never-resolving merge wait, which holds fillInProgress at 1.
    let getOrderCalls = 0;
    const eng = makeEngine({
      bodies: dustyBodies(),
      adapter: { getOrder: async () => { getOrderCalls++; return { filledSize: 0 }; } },
    });
    eng._test.setMergeInProgress(true); // makes the fill wrapper park in its wait loop
    const fillPromise = eng._test.handleOrderFill({ orderId: 'x', side: 'buy', filledSize: 0 });
    await tick();
    assert.equal(eng._test.getFlags().fillInProgress, 1, 'fill should be counted as in-flight');

    // mergeInProgress is also set here, but the point is fillInProgress > 0 is an
    // independent gate. Clear merge so the consolidator's only blocker is the fill.
    eng._test.setMergeInProgress(false);
    await eng._test.consolidateDustBodies();
    assert.equal(getOrderCalls, 0, 'consolidator must defer while a fill is in flight');

    // Let the parked fill drain so the test exits cleanly.
    eng._test.setMergeInProgress(false);
    await fillPromise.catch(() => {});
  });

  it('defers while inside the dustMergeRetryAfter cooldown', async () => {
    let getOrderCalls = 0;
    const eng = makeEngine({
      bodies: dustyBodies(),
      adapter: { getOrder: async () => { getOrderCalls++; return { filledSize: 0 }; } },
    });
    eng._test.setDustMergeRetryAfter(Date.now() + 60_000);

    await eng._test.consolidateDustBodies();
    assert.equal(getOrderCalls, 0, 'cooldown must suppress the re-attempt');
  });

  it('no-ops with fewer than 2 bodies or no productDetails', async () => {
    let getOrderCalls = 0;
    const adapter = { getOrder: async () => { getOrderCalls++; return { filledSize: 0 }; } };

    const oneBody = makeEngine({ bodies: [makeBody('solo', 50000, 0.00005)], adapter });
    await oneBody._test.consolidateDustBodies();
    assert.equal(getOrderCalls, 0);

    const noDetails = makeEngine({ bodies: dustyBodies(), adapter });
    noDetails._test.setProductDetails(null);
    await noDetails._test.consolidateDustBodies();
    assert.equal(getOrderCalls, 0);
  });

  it('no-ops when no body is stranded dust', async () => {
    let getOrderCalls = 0;
    const eng = makeEngine({
      bodies: [makeBody('a', 50000, 0.01, 'tp-a'), makeBody('b', 51000, 0.02, 'tp-b')],
      adapter: { getOrder: async () => { getOrderCalls++; return { filledSize: 0 }; } },
    });
    await eng._test.consolidateDustBodies();
    assert.equal(getOrderCalls, 0, 'no dust → nothing to merge');
  });
});

// ---------------------------------------------------------------------------
// consolidateDustBodies — target selection + failure cooldown
// ---------------------------------------------------------------------------

describe('#196 consolidateDustBodies — target selection and cooldown', () => {
  it('selects the NEAREST body by avg price as the merge target', async () => {
    // Dust at 50000; candidates at 50100 (near) and 80000 (far). The merge must
    // target the near body. We make the merge abort at the partial-fill guard so
    // the test stays disk-free; the guard queries the chosen target's TP order,
    // revealing which body was selected.
    const queried = [];
    const eng = makeEngine({
      bodies: [
        makeBody('dust', 50000, 0.00005),
        makeBody('far', 80000, 0.01, 'tp-far'),
        makeBody('near', 50100, 0.01, 'tp-near'),
      ],
      adapter: {
        getOrder: async (orderId) => { queried.push(orderId); return { filledSize: 5 }; }, // partial → abort
      },
    });

    await eng._test.consolidateDustBodies();

    // Source ('dust') has no tpOrderId so it isn't queried; only the chosen
    // target is. The near body must be the one consulted.
    assert.deepEqual(queried, ['tp-near'], 'must merge into the nearest body, not the far one');
  });

  it('consolidates economic dust (above exchange min, cannot clear the $0.01 profit floor)', async () => {
    // 21 sats worth $0.02: sellable by size (min 1e-8) but never profitable, so
    // no TP is ever placed. The consolidator must still pick it up.
    const queried = [];
    const eng = makeEngine({
      bodies: [
        { ...makeBody('econ-dust', 84489.45, 2.1e-7), costBasis: 0.02 },
        makeBody('near', 84600, 0.01, 'tp-near'),
      ],
      adapter: {
        getOrder: async (orderId) => { queried.push(orderId); return { filledSize: 5 }; }, // partial → abort
      },
    });
    eng._test.setProductDetails({ baseMinSize: '0.00000001', baseIncrement: '0.00000001' });

    await eng._test.consolidateDustBodies();

    assert.deepEqual(queried, ['tp-near'], 'economic dust must be merged into the nearest body');
  });

  it('sets the 5-minute failure cooldown when a merge attempt fails', async () => {
    const before = Date.now();
    const eng = makeEngine({
      bodies: [makeBody('dust', 50000, 0.00005), makeBody('near', 50100, 0.01, 'tp-near')],
      adapter: { getOrder: async () => ({ filledSize: 5 }) }, // partial fill → merge aborts
    });

    await eng._test.consolidateDustBodies();

    const cooldown = eng._test.getFlags().dustMergeRetryAfter;
    assert.ok(cooldown >= before + 290_000, `cooldown should be ~5min out, got +${cooldown - before}ms`);
  });
});

// ---------------------------------------------------------------------------
// _mergeBodyImpl — targetId / merge-lock reentrancy / guards
// ---------------------------------------------------------------------------

describe('#196 _mergeBodyImpl — targetId and guards', () => {
  it('returns failure when the engine is not running', async () => {
    const eng = makeEngine({ bodies: [makeBody('a', 1, 1, 'tp-a'), makeBody('b', 2, 1, 'tp-b')] });
    eng._test.setRunning(false);
    const r = await eng._test.mergeBody('a', { targetId: 'b' });
    assert.equal(r.success, false);
    assert.match(r.message, /not running/i);
  });

  it('returns failure with fewer than 2 bodies', async () => {
    const eng = makeEngine({ bodies: [makeBody('solo', 1, 1, 'tp-solo')] });
    const r = await eng._test.mergeBody('solo', {});
    assert.equal(r.success, false);
    assert.match(r.message, /at least 2/i);
  });

  it('returns failure when the explicit targetId is not found', async () => {
    const eng = makeEngine({ bodies: [makeBody('a', 1, 1, 'tp-a'), makeBody('b', 2, 1, 'tp-b')] });
    const r = await eng._test.mergeBody('a', { targetId: 'ghost' });
    assert.equal(r.success, false);
    assert.match(r.message, /Target body ghost not found/);
  });

  it('aborts (no state mutation) when the target TP is partially filled', async () => {
    const bodies = [makeBody('a', 50000, 0.01, 'tp-a'), makeBody('b', 51000, 0.01, 'tp-b')];
    let cancelCalls = 0;
    const eng = makeEngine({
      bodies,
      adapter: { getOrder: async () => ({ filledSize: 0.003 }) }, // partial
      executor: { cancelBodyTpOrder: async () => { cancelCalls++; return { cancelled: true }; } },
    });
    const r = await eng._test.mergeBody('a', { targetId: 'b' });
    assert.equal(r.success, false);
    assert.match(r.message, /partially filled/i);
    assert.equal(cancelCalls, 0, 'must abort before cancelling any TP');
    assert.equal(eng._getPositionState().celestialBodies.length, 2, 'no body removed on abort');
  });

  it('rollupAllBodies nested merges reenter the lock rather than self-deadlocking', async () => {
    const eng = makeEngine({
      bodies: [
        makeBody('a', 50000, 0.01, 'tp-a'),
        makeBody('b', 51000, 0.01, 'tp-b'),
        makeBody('c', 52000, 0.01, 'tp-c'),
      ],
    });
    // An externally held flag still refuses a new public merge (not reentrancy).
    eng._test.setMergeInProgress(true);
    const locked = await eng.manualMergeBody('a', { targetId: 'b' });
    assert.equal(locked.success, false);
    assert.match(locked.message, /in progress/i);
    eng._test.setMergeInProgress(false);

    // Collapse-all holds the lock once and calls manualMergeBody per step;
    // those nested calls must reenter, not return "already in progress".
    const collapse = await eng.rollupAllBodies();
    assert.equal(collapse.success, true, `collapse should succeed: ${collapse.message}`);
    assert.equal(collapse.mergedCount, 2);
    assert.equal(eng._getPositionState().celestialBodies.length, 1);
    assert.equal(eng._test.getFlags().mergeInProgress, false);
  });
});

// ---------------------------------------------------------------------------
// manualMergeBody — public lock
// ---------------------------------------------------------------------------

describe('#196 manualMergeBody — lock acquisition', () => {
  it('rejects when a merge is already in progress', async () => {
    const eng = makeEngine({ bodies: [makeBody('a', 1, 1, 'tp-a'), makeBody('b', 2, 1, 'tp-b')] });
    eng._test.setMergeInProgress(true);
    const r = await eng.manualMergeBody('a', { targetId: 'b' });
    assert.equal(r.success, false);
    assert.match(r.message, /in progress/i);
  });

  it('rejects when a reconcile is already in progress', async () => {
    const eng = makeEngine({ bodies: [makeBody('a', 1, 1, 'tp-a'), makeBody('b', 2, 1, 'tp-b')] });
    eng._test.setReconcileInProgress(true);
    const r = await eng.manualMergeBody('a', { targetId: 'b' });
    assert.equal(r.success, false);
    assert.match(r.message, /in progress/i);
  });

  it('holds mergeInProgress for the duration of the merge and clears it after', async () => {
    let flagDuringMerge = null;
    const eng = makeEngine({
      bodies: [makeBody('a', 50000, 0.01, 'tp-a'), makeBody('b', 51000, 0.01, 'tp-b')],
      executor: {
        // Observe the lock state mid-merge (cancelBodyTpOrder runs inside the lock).
        cancelBodyTpOrder: async () => {
          flagDuringMerge = eng._test.getFlags().mergeInProgress;
          return { cancelled: true };
        },
      },
    });
    const r = await eng.manualMergeBody('a', { targetId: 'b' });
    assert.equal(r.success, true, `merge should succeed: ${r.message}`);
    assert.equal(flagDuringMerge, true, 'lock held during merge');
    assert.equal(eng._test.getFlags().mergeInProgress, false, 'lock released after merge');
  });

  it('#1342 a cancel that throws on the target leg leaves no Race-3 merge snapshots registered', async () => {
    let calls = 0;
    const eng = makeEngine({
      bodies: [makeBody('a', 50000, 0.01, 'tp-a'), makeBody('b', 51000, 0.01, 'tp-b')],
      executor: {
        cancelBodyTpOrder: async () => {
          if (++calls === 2) throw new Error('network blip');
          return { cancelled: true };
        },
      },
    });
    await assert.rejects(eng.manualMergeBody('a', { targetId: 'b' }), /network blip/);
    assert.equal(eng._test.getMergeTpSnapshots().pending.size, 0, 'no stale pending snapshots');
    assert.equal(eng._test.getFlags().mergeInProgress, false, 'lock released');
  });

  it('#1358 a roll-up that throws after both cancels unregisters the snapshots, so a later TP fill is not routed to the merge-snapshot branch', async () => {
    const eng = makeEngine({
      bodies: [makeBody('a', 50000, 0.01, 'tp-a'), makeBody('b', 51000, 0.01, 'tp-b')],
      adapter: {
        getOrderFills: async () => [{
          tradeId: 'trade-1358', orderId: 'tp-a', side: 'SELL', price: '50500', size: '0.01',
          totalCommission: '0.01', rebate: '0', liquidityIndicator: 'MAKER', tradeTime: new Date().toISOString(),
        }],
      },
    });
    const celestialHierarchy = require('../src/celestial-hierarchy');
    const originalMergeBodies = celestialHierarchy.mergeBodies;
    let sawRegistered = false;
    celestialHierarchy.mergeBodies = () => {
      // Both snapshots are live while the roll-up is mid-flight...
      sawRegistered = eng._test.getMergeTpSnapshots().pending.size === 2;
      throw new Error('roll-up blew up');
    };
    try {
      await assert.rejects(eng.manualMergeBody('a', { targetId: 'b' }), /roll-up blew up/);
    } finally {
      celestialHierarchy.mergeBodies = originalMergeBodies;
    }
    assert.equal(sawRegistered, true, 'Race-3 snapshots were registered before the throw');

    // ...and neither pending nor completed holds them after the failure.
    const snaps = eng._test.getMergeTpSnapshots();
    assert.equal(snaps.pending.size, 0, 'no stale pending snapshots');
    assert.equal(snaps.completed.size, 0, 'failed roll-up never retains snapshots as completed');
    assert.equal(eng._test.getFlags().mergeInProgress, false, 'lock released');

    // A later fill on the source TP id must not hit the merge-snapshot branch
    // (which would deduct from / mutate the still-live source body).
    await eng._test.handleOrderFill({ orderId: 'tp-a', side: 'sell', status: 'FILLED', filledSize: 0.01 });
    const after = eng._test.getMergeTpSnapshots();
    assert.equal(after.pending.size, 0);
    assert.equal(after.completed.size, 0);
    const live = eng._getPositionState().celestialBodies.find(b => b.id === 'a');
    assert.ok(live, 'source body untouched by the unrelated fill');
    assert.equal(live.assetQty, 0.01, 'merge-snapshot deduction did not run');
  });

  it('two genuinely concurrent manualMergeBody calls: exactly one succeeds, the other is rejected busy', async () => {
    // Unlike the flag-driven tests above (which pre-set mergeInProgress before
    // calling), this fires two REAL overlapping calls via Promise.all and holds
    // the first deep inside its critical section (past the synchronous
    // check-then-set, into the awaited cancelBodyTpOrder call) before letting
    // the second one run — proving the lock acquisition itself serializes
    // concurrent callers, not just that a pre-set flag is honored.
    const gate = deferred();
    // A single successful merge cancels BOTH bodies' existing TPs (source and
    // target) before placing one new consolidated TP — so 2 calls is the
    // expected count for exactly one merge. A leaked lock letting the busy
    // call also enter the critical section would show up as a THIRD (or
    // more) call, not as a change in the success/busy outcome below, since
    // both calls race the same gate once opened.
    let cancelCalls = 0;
    const eng = makeEngine({
      bodies: [makeBody('a', 50000, 0.01, 'tp-a'), makeBody('b', 51000, 0.01, 'tp-b')],
      executor: {
        cancelBodyTpOrder: async () => {
          cancelCalls++;
          await gate.promise; // hold call 1 inside the lock until we release it below
          return { cancelled: true };
        },
      },
    });

    const call1 = eng.manualMergeBody('a', { targetId: 'b' });
    await tick(); // let call1 run past its synchronous check-then-set and into cancelBodyTpOrder
    const call2 = eng.manualMergeBody('a', { targetId: 'b' }); // fires while call1 genuinely holds the lock

    gate.resolve();
    const [r1, r2] = await Promise.all([call1, call2]);

    const succeeded = [r1, r2].filter((r) => r.success);
    const busy = [r1, r2].filter((r) => !r.success);
    assert.equal(succeeded.length, 1, `exactly one concurrent merge should succeed, got: ${JSON.stringify([r1, r2])}`);
    assert.equal(busy.length, 1);
    assert.match(busy[0].message, /in progress/i);
    assert.equal(cancelCalls, 2, 'the busy call never entered the critical section — only the one successful merge\'s two TP cancels ran');

    // Consistent final state: exactly one merged body, not a corrupted double-merge.
    const bodies = eng._getPositionState().celestialBodies;
    assert.equal(bodies.length, 1, 'source folded into target exactly once');
  });
});

// ---------------------------------------------------------------------------
// Full merge through manualMergeBody (target selection end-to-end)
// ---------------------------------------------------------------------------

describe('#196 _mergeBodyImpl — successful merge folds source into target', () => {
  it('links hundreds of merged buys with one durable ledger write', async () => {
    const source = makeBody('batch-source', 50000, 0.01, 'tp-batch-source');
    const target = makeBody('batch-target', 51000, 0.02, 'tp-batch-target');
    target.buyOrders = Array.from({ length: 495 }, (_, i) => ({ orderId: `batch-buy-${i}` }));
    const eng = makeEngine({ bodies: [source, target] });
    const ledger = eng.getFillLedger();
    const buys = [...source.buyOrders, ...target.buyOrders];
    for (const { orderId } of buys) {
      ledger.ingestFill({ tradeId: orderId, orderId, side: 'buy', price: '50000', size: '0.00001' }, { skipPersist: true });
    }
    ledger.persist();
    const writes = ledger._test.getWriteCount();
    const result = await eng.manualMergeBody(source.id, { targetId: target.id });
    assert.equal(result.success, true);
    assert.equal(ledger._test.getWriteCount(), writes + 1, 'whole roll-up flushes links once');
    for (const { orderId } of buys) {
      const fill = ledger.getFillsForOrder(orderId)[0];
      assert.equal(fill.sellOrderId, target.tpOrderId);
      assert.equal(fill.bodyId, target.id);
    }
  });

  it('removes the source body and combines qty/cost into the target', async () => {
    const eng = makeEngine({
      bodies: [makeBody('src', 50000, 0.01, 'tp-src'), makeBody('tgt', 51000, 0.02, 'tp-tgt')],
    });
    const r = await eng.manualMergeBody('src', { targetId: 'tgt' });
    assert.equal(r.success, true, `merge should succeed: ${r.message}`);

    const bodies = eng._getPositionState().celestialBodies;
    assert.equal(bodies.length, 1, 'source body removed, one merged body remains');
    const merged = bodies[0];
    assert.ok(Math.abs(merged.assetQty - 0.03) < 1e-9, `merged qty 0.03, got ${merged.assetQty}`);
    assert.ok(Math.abs(merged.costBasis - (0.01 * 50000 + 0.02 * 51000)) < 1e-6, 'cost basis summed');
    assert.ok(merged.tpOrderId, 'merged body has a fresh TP order');
  });

  it('prunes the removed source body dust log entry', async () => {
    const eng = makeEngine({
      bodies: [makeBody('dust-source', 50000, 0.01, 'tp-dust-source'), makeBody('tgt-dust', 51000, 0.02, 'tp-tgt-dust')],
    });
    eng._test.setDustWaitLoggedQtyForTest('dust-source', 0.00009);
    const r = await eng.manualMergeBody('dust-source', { targetId: 'tgt-dust' });
    assert.equal(r.success, true, `merge should succeed: ${r.message}`);
    assert.equal(eng._test.getDustWaitLoggedQty().has('dust-source'), false);
  });
});

// ---------------------------------------------------------------------------
// handleOrderFill — waits for an in-flight merge (the other #196 direction)
// ---------------------------------------------------------------------------

describe('#196 handleOrderFill — defers to an in-flight merge', () => {
  it('blocks while mergeInProgress is set, then proceeds once it clears', async () => {
    // getOrderFills throwing is our "proceeded past the wait" sentinel: it is the
    // first thing handleOrderFillImpl does, AFTER the merge-wait loop. While the
    // merge lock is held the loop spins and never reaches it.
    let getOrderFillsCalls = 0;
    const eng = makeEngine({
      adapter: {
        getOrderFills: async () => { getOrderFillsCalls++; throw new Error('SENTINEL_PROCEEDED'); },
      },
    });
    eng._test.setMergeInProgress(true);

    let settled = false;
    const fillPromise = eng._test
      .handleOrderFill({ orderId: 'fill-1', side: 'buy', filledSize: 0 })
      .then(() => { settled = true; })
      .catch(() => { settled = true; });

    // Give the wait loop several iterations (it polls every 25ms).
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(settled, false, 'fill must not proceed while the merge lock is held');
    assert.equal(getOrderFillsCalls, 0, 'fill must not touch the ledger path while merge runs');
    assert.equal(eng._test.getFlags().fillInProgress, 1, 'fill counted as in-flight (gates the consolidator)');

    // Release the merge lock — the fill should now proceed (and hit the sentinel).
    eng._test.setMergeInProgress(false);
    await fillPromise;
    assert.equal(settled, true, 'fill proceeds once the merge lock clears');
    assert.equal(getOrderFillsCalls, 1, 'fill reached the ledger path exactly once');
    assert.equal(eng._test.getFlags().fillInProgress, 0, 'in-flight counter decremented in finally');
  });
});

// ---------------------------------------------------------------------------
// merge-snapshot sell fill — retain live TP until cancellation is confirmed
// ---------------------------------------------------------------------------

const runMergeSnapshotCancelFailure = async (cancelFailure) => {
  let cancelCalls = 0;
  let placementCalls = 0;
  const trackedOrders = new Set(['tp-source', 'tp-target']);
  const logs = [];

  const eng = makeEngine({
    bodies: [
      makeBody('source', 50000, 0.01, 'tp-source'),
      makeBody('target', 51000, 0.02, 'tp-target'),
    ],
    adapter: {
      getOrder: async () => ({ filledSize: 0, status: 'OPEN' }),
      getOrderFills: async (orderId) => orderId === 'tp-target' ? [{
        tradeId: 'merge-snapshot-sell',
        orderId,
        side: 'sell',
        price: '51000',
        size: '0.005',
        totalCommission: '0',
        rebate: '0',
        tradeTime: new Date().toISOString(),
      }] : [],
    },
    executor: {
      cancelBodyTpOrder: async (_bodyId, orderId) => {
        cancelCalls += 1;
        if (cancelCalls <= 2) {
          trackedOrders.delete(orderId);
          return { cancelled: true };
        }
        return cancelFailure();
      },
      placeBodyTpOrder: async () => {
        placementCalls += 1;
        const orderId = `tp-replacement-${placementCalls}`;
        trackedOrders.add(orderId);
        return { success: true, orderId };
      },
      removeBodyTracking: (orderId) => trackedOrders.delete(orderId),
    },
  });

  const merged = await eng.manualMergeBody('source', { targetId: 'target' });
  assert.equal(merged.success, true, `setup merge should succeed: ${merged.message}`);
  assert.equal(placementCalls, 1, 'setup merge places one TP on the merged body');

  const original = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...args) => { logs.push(args.join(' ')); };
  console.warn = (...args) => { logs.push(args.join(' ')); };
  console.error = (...args) => { logs.push(args.join(' ')); };
  try {
    await eng._test.handleOrderFill({
      orderId: 'tp-target',
      side: 'sell',
      filledSize: 0.005,
      averageFilledPrice: 51000,
    });
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }

  const liveBody = eng._getPositionState().celestialBodies.find((body) => body.id === 'target');
  assert.ok(liveBody, 'the merged target remains live after deducting the stale fill');
  assert.equal(cancelCalls, 3, 'the handler attempts to cancel the merged body TP once');
  assert.equal(placementCalls, 1, 'no replacement TP is placed after cancellation failure');
  assert.equal(liveBody.tpOrderId, 'tp-replacement-1', 'the live TP identity remains on the body');
  assert.ok(trackedOrders.has('tp-replacement-1'), 'executor tracking retains the live TP');

  return logs;
};

describe('merge-snapshot sell fill — failed live TP cancellation', () => {
  it('retains the live TP when cancellation rejects', async () => {
    const logs = await runMergeSnapshotCancelFailure(async () => {
      throw new Error('exchange unavailable');
    });

    const failure = logs.find((line) => line.includes('keeping the existing TP identity'));
    assert.ok(failure, 'rejected cancellation emits an operator-visible failure');
    assert.match(failure, /"bodyId":"target"/);
    assert.match(failure, /"orderId":"tp-replacement-1"/);
    assert.match(failure, /"cancellationOutcome":"rejected"/);
  });

  it('retains the live TP when cancellation is unconfirmed', async () => {
    const logs = await runMergeSnapshotCancelFailure(async () => ({ cancelled: false, filled: false }));

    const failure = logs.find((line) => line.includes('keeping the existing TP identity'));
    assert.ok(failure, 'unconfirmed cancellation emits an operator-visible failure');
    assert.match(failure, /"bodyId":"target"/);
    assert.match(failure, /"orderId":"tp-replacement-1"/);
    assert.match(failure, /"cancellationOutcome":"unconfirmed"/);
  });
});

// ---------------------------------------------------------------------------
// reconcile tick — Promise.allSettled lock-release
// ---------------------------------------------------------------------------

describe('#196 reconcileTick — holds the lock until every dispatched chain settles', () => {
  it('keeps reconcileInProgress true until the slowest pending chain resolves', async () => {
    const recoveryDeferred = deferred();
    const eng = makeEngine({
      bodies: [], // no body TP polling; pending = checkPendingOrderFills + recovery.reconcile
      executor: { checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }) },
      recovery: { reconcile: () => recoveryDeferred.promise.then(() => ({ updated: false })) },
    });
    eng._getPositionState().activeTpOrderId = null; // skip the legacy-TP getOrder chain

    eng._test.reconcileTick();
    assert.equal(eng._test.getFlags().reconcileInProgress, true, 'lock taken synchronously');

    // Flush microtasks: checkPendingOrderFills has resolved, but recovery is still
    // pending, so the allSettled finally must NOT have released the lock yet.
    await tick();
    await tick();
    assert.equal(eng._test.getFlags().reconcileInProgress, true, 'lock held while a chain is still pending');

    // Resolve the slow chain; the lock releases on the next allSettled microtask.
    recoveryDeferred.resolve();
    await tick();
    await tick();
    assert.equal(eng._test.getFlags().reconcileInProgress, false, 'lock released after all chains settle');
  });

  it('skips the tick (no double-entry) when a merge is in progress', async () => {
    let recoveryCalls = 0;
    const eng = makeEngine({
      bodies: [],
      recovery: { reconcile: async () => { recoveryCalls++; return { updated: false }; } },
    });
    eng._test.setMergeInProgress(true);
    eng._test.reconcileTick();
    await tick();
    assert.equal(recoveryCalls, 0, 'reconcile must defer while a merge holds the lock');
    assert.equal(eng._test.getFlags().reconcileInProgress, false, 'no lock taken on a skipped tick');
  });
});

// #316: cancellation uncertainty must not detach a still-live sell.
describe('#316 partial sell terminal reconciliation', () => {
  for (const throws of [false, true]) {
    it(`retains body and tracking on ${throws ? 'timeout' : 'refusal'}, including retry`, async () => {
      const body = makeBody('cancel-unknown', 50000, 0.01, 'tp-unknown');
      body.assetOnOrder = 0.009;
      const before = structuredClone(body);
      let removed = 0;
      let placed = 0;
      let ingested = 0;
      const eng = makeEngine({ bodies: [body], adapter: {
        cancelOrder: async () => { if (throws) throw new Error('timeout'); return { success: false }; },
        getOrder: async () => ({ status: 'PARTIALLY_FILLED', filledSize: 0.003 }),
        getOrderFills: async () => { ingested++; return []; },
      }, executor: {
        removeBodyTracking: () => { removed++; },
        placeBodyTpOrder: async () => { placed++; return { success: true }; },
      } });
      for (let n = 0; n < 2; n++) {
        await assert.rejects(eng._test.handleOrderFill({ orderId: 'tp-unknown', side: 'sell', isPartialFill: true, filledSize: 0.003 }), /cancellation unresolved/);
      }
      assert.deepEqual(body, before);
      assert.equal(removed, 0);
      assert.equal(placed, 0);
      assert.equal(ingested, 0);
    });
  }

  // An unresolved cancellation makes handleOrderFill throw. Offline recovery
  // walks EVERY body, so that throw must not abort the pass and starve the
  // bodies behind it — the reconcile loop retries the failed one on its tick.
  it('contains an unresolved partial so offline recovery still reaches later bodies', async () => {
    const stuck = makeBody('offline-stuck', 50000, 0.01, 'tp-stuck');
    const later = makeBody('offline-later', 50000, 0.01, 'tp-later');
    const removed = [];
    let snapshotCalls = 0;
    const eng = makeEngine({ bodies: [stuck, later], adapter: {
      // Call 1 is the snapshot checkOfflineOrderFills builds the loop from —
      // neither TP is listed, so both bodies enter offline recovery. Later
      // calls come from cancelPartialFillOrder and fail, which is what leaves
      // the stuck body's cancellation unresolved.
      getOpenOrders: async () => {
        if (snapshotCalls++ === 0) return [];
        throw new Error('open-order lookup unavailable');
      },
      getOrder: async (orderId) => (orderId === 'tp-stuck'
        // Terminal WITH partials → routed through handleOrderFill, which throws.
        ? { status: 'EXPIRED', filledSize: 0.003, averageFilledPrice: 51000 }
        // Terminal WITHOUT partials → tracking cleared for re-placement.
        : { status: 'EXPIRED', filledSize: 0 }),
      cancelOrder: async () => ({ success: false }),
      getOrderFills: async () => [],
    }, executor: {
      getPendingEntries: () => new Map(),
      removeBodyTracking: (id) => { removed.push(id); },
    } });

    await eng._test.checkOfflineOrderFills();

    // The stuck body kept its TP identity for reconciliation...
    assert.equal(stuck.tpOrderId, 'tp-stuck');
    assert.equal(removed.includes('tp-stuck'), false);
    // ...and the body BEHIND it was still recovered.
    assert.equal(later.tpOrderId, null);
    assert.deepEqual(removed, ['tp-later']);
  });

  for (const terminal of ['CANCELLED', 'FILLED']) {
    it(`accounts final ${terminal} fills once after an incomplete response`, async () => {
      const body = makeBody(`terminal-${terminal}`, 50000, 0.01, `tp-${terminal}`);
      body.assetOnOrder = 0.009;
      const filledSize = terminal === 'FILLED' ? 0.009 : 0.003;
      let complete = false;
      let placed = 0;
      const eng = makeEngine({ bodies: [body, makeBody('other', 50000, 0.01, 'tp-other')], adapter: {
        cancelOrder: async () => ({ success: false }),
        getOrder: async () => ({ status: terminal, filledSize, averageFilledPrice: 51000 }),
        getOpenOrders: async () => [],
        getOrderFills: async () => complete ? [{ tradeId: `fill-${terminal}`, orderId: body.tpOrderId || `tp-${terminal}`, side: 'SELL', size: filledSize, price: 51000, tradeTime: new Date().toISOString() }] : [],
      }, executor: {
        placeBodyTpOrder: async () => { placed++; return { success: true, orderId: 'replacement' }; },
      } });
      const event = { orderId: `tp-${terminal}`, side: 'sell', isPartialFill: true, filledSize: 0.001 };
      await assert.rejects(eng._test.handleOrderFill(event), /final fills incomplete/);
      assert.equal(body.assetQty, 0.01);
      complete = true;
      // Keep exchange fill identity fixed after the body is reprotected.
      eng._test.setAdapter(makeAdapter({
        cancelOrder: async () => ({ success: false }),
        getOrder: async () => ({ status: terminal, filledSize, averageFilledPrice: 51000 }),
        getOpenOrders: async () => [],
        getOrderFills: async () => [{ tradeId: `fill-${terminal}`, orderId: event.orderId, side: 'SELL', size: filledSize, price: 51000, tradeTime: new Date().toISOString() }],
      }));
      await eng._test.handleOrderFill(event);
      const after = structuredClone(eng._getPositionState());
      await eng._test.handleOrderFill(event);
      assert.deepEqual(eng._getPositionState(), after);
      assert.equal(placed, terminal === 'CANCELLED' ? 1 : 0);
      if (terminal === 'CANCELLED') assert.equal(body.assetQty, 0.007);
      else assert.equal(after.celestialBodies.some(b => b.id === body.id), false);
    });
  }
});

// ---------------------------------------------------------------------------
// #368: _mergeBodyImpl must not treat cancelled:true as "nothing sold" — a
// body TP can execute a tranche WHILE its cancel is in flight. Mirrors the
// #227 buy-merge precedent: classify the cancel outcome, book the executed
// tranche via handleOrderFillImpl immediately (reusing the merge-snapshot
// path so the still-live body is deducted and re-armed with a right-sized
// TP), and abort the roll-up instead of folding stale qty/cost into the
// merge target.
// ---------------------------------------------------------------------------

describe('#368 _mergeBodyImpl — execution-bearing cancellation during roll-up', () => {
  it('books the sold tranche and aborts when the SOURCE TP fires during cancel', async () => {
    const calls = [];
    let getOrderSrcCalls = 0;
    const source = makeBody('src', 50000, 0.01, 'tp-src');
    const target = makeBody('tgt', 51000, 0.02, 'tp-tgt');
    let cancelCalls = 0;
    let placeCalls = 0;

    const eng = makeEngine({
      bodies: [source, target],
      adapter: {
        getOrder: async (orderId) => {
          calls.push(`status:${orderId}`);
          if (orderId === 'tp-src') {
            getOrderSrcCalls++;
            // Pre-check sees it clean; the terminal-confirm call (inside
            // cancelPartialFillOrder) sees the partial that filled mid-cancel.
            return getOrderSrcCalls === 1
              ? { filledSize: 0, status: 'OPEN' }
              : { status: 'CANCELLED', filledSize: 0.004, averageFilledPrice: 50500, totalFees: 0.02 };
          }
          return { filledSize: 0, status: 'OPEN' }; // target pre-check: clean
        },
        getOpenOrders: async () => { calls.push('open-orders'); return []; },
        cancelOrder: async () => { calls.push('cancel-order:tp-src'); },
        getOrderFills: async (orderId) => {
          calls.push(`fills:${orderId}`);
          assert.equal(orderId, 'tp-src', 'only the executed source TP needs its fills fetched');
          return [{
            tradeId: 'tp-src-t1',
            orderId: 'tp-src',
            side: 'sell',
            price: '50500',
            size: '0.004',
            totalCommission: '0.02',
            rebate: '0',
            liquidityIndicator: 'MAKER',
            tradeTime: new Date().toISOString(),
          }];
        },
      },
      executor: {
        cancelBodyTpOrder: async (bodyId, orderId) => {
          calls.push(`cancel:${orderId}`);
          cancelCalls++;
          assert.equal(bodyId, 'src', 'source is cancelled first');
          return { cancelled: true, filled: false, filledSize: 0.004, filledValue: 202, averageFilledPrice: 50500, totalFees: 0.02 };
        },
        placeBodyTpOrder: async () => { calls.push('place'); placeCalls++; return { success: true, orderId: `tp-new-${placeCalls}` }; },
      },
    });

    const result = await eng.manualMergeBody('src', { targetId: 'tgt' });

    assert.equal(result.success, false, 'roll-up must abort, not merge stale source qty into target');
    assert.match(result.message, /Source TP filled during cancel/);
    assert.equal(cancelCalls, 1, 'target TP is never touched once the source race is detected');

    const bodies = eng._getPositionState().celestialBodies;
    assert.equal(bodies.length, 2, 'both bodies remain — no merge happened');

    const liveSource = bodies.find(b => b.id === 'src');
    assert.ok(liveSource, 'source body survives, deducted rather than merged');
    assert.ok(Math.abs(liveSource.assetQty - 0.006) < 1e-9, `0.01 - 0.004 sold = 0.006 remaining, got ${liveSource.assetQty}`);
    assert.equal(liveSource.costBasis, 300, '0.004/0.01 of 500 cost basis (202) deducted, 500-202=298... prorated by sold ratio');
    assert.ok(liveSource.tpOrderId && liveSource.tpOrderId !== 'tp-src', 'a fresh, correctly-sized TP was re-armed on the deducted source');

    const liveTarget = bodies.find(b => b.id === 'tgt');
    assert.equal(liveTarget.tpOrderId, 'tp-tgt', 'target TP is completely untouched');
    assert.equal(liveTarget.assetQty, 0.02, 'target qty untouched');

    assert.equal(eng._test.getMergeTpSnapshots().pending.size, 0, 'no dangling pending snapshot after abort');
    assert.equal(eng._test.getMergeTpSnapshots().completed.has('tp-src'), false, 'the booked snapshot is consumed, not left around');

    const ledger = JSON.parse(fs.readFileSync(path.join(JUNK_DIR, 'fill-ledger.json'), 'utf8'));
    const sell = ledger.find(fill => fill.orderId === 'tp-src');
    assert.ok(sell, 'the executed tranche was booked to the fill ledger');
    assert.equal(sell.size, 0.004);
    assert.equal(sell.fee, 0.02);

    // Issue #617: the source body is still LIVE (liveSource survives with 0.006
    // held) — the unsold remainder must NOT also be booked as zero-cost reserves,
    // or realizedAssetPnL double-counts it (once as reserves, once still inside
    // the live body's assetQty, and again when the body's replacement TP fills).
    assert.equal(sell.bodyHoldbackAsset, 0, 'no reserves booked — the remainder stays in the live source body');
    assert.equal(sell.partialFill, true, 'annotated as a partial fill, same as the normal body-TP partial path');
    assert.equal(eng._getPositionState().celestialState.bodiesCompleted, 0, 'the source body is still open — this sell did not complete a cycle');
    // getDerivedRealizedPnL sums bodyHoldbackAsset across every sell in this
    // (shared, cross-test) ledger, so a bare positionState check would be
    // coupled to other its' fixtures. The bodyHoldbackAsset===0 row check
    // above is the definitive per-sell assertion for this fix; this fill's
    // own contribution to realizedAssetPnL is exactly that value: 0.
  });

  it('restores the source TP and books the sold tranche when the TARGET TP fires during cancel', async () => {
    const calls = [];
    let getOrderTgtCalls = 0;
    const source = makeBody('src2', 50000, 0.01, 'tp-src2');
    const target = makeBody('tgt2', 51000, 0.02, 'tp-tgt2');
    let placeCalls = 0;
    const cancelledOrders = [];

    const eng = makeEngine({
      bodies: [source, target],
      adapter: {
        getOrder: async (orderId) => {
          calls.push(`status:${orderId}`);
          if (orderId === 'tp-tgt2') {
            getOrderTgtCalls++;
            return getOrderTgtCalls === 1
              ? { filledSize: 0, status: 'OPEN' }
              : { status: 'CANCELLED', filledSize: 0.006, averageFilledPrice: 51500, totalFees: 0.03 };
          }
          return { filledSize: 0, status: 'OPEN' }; // source pre-check: clean
        },
        getOpenOrders: async () => { calls.push('open-orders'); return []; },
        cancelOrder: async () => { calls.push('cancel-order:tp-tgt2'); },
        getOrderFills: async (orderId) => {
          calls.push(`fills:${orderId}`);
          assert.equal(orderId, 'tp-tgt2', 'only the executed target TP needs its fills fetched');
          return [{
            tradeId: 'tp-tgt2-t1',
            orderId: 'tp-tgt2',
            side: 'sell',
            price: '51500',
            size: '0.006',
            totalCommission: '0.03',
            rebate: '0',
            liquidityIndicator: 'MAKER',
            tradeTime: new Date().toISOString(),
          }];
        },
      },
      executor: {
        cancelBodyTpOrder: async (bodyId, orderId) => {
          calls.push(`cancel:${orderId}`);
          cancelledOrders.push(orderId);
          if (orderId === 'tp-src2') return { cancelled: true }; // source cancels clean
          return { cancelled: true, filled: false, filledSize: 0.006, filledValue: 309, averageFilledPrice: 51500, totalFees: 0.03 };
        },
        placeBodyTpOrder: async () => { calls.push('place'); placeCalls++; return { success: true, orderId: `tp-new-${placeCalls}` }; },
      },
    });

    const result = await eng.manualMergeBody('src2', { targetId: 'tgt2' });

    assert.equal(result.success, false, 'roll-up must abort, not merge stale target qty');
    assert.match(result.message, /Target TP filled during cancel/);
    assert.deepEqual(cancelledOrders, ['tp-src2', 'tp-tgt2'], 'source cancels cleanly before the target race is hit');

    const bodies = eng._getPositionState().celestialBodies;
    assert.equal(bodies.length, 2, 'both bodies remain — no merge happened');

    const liveSource = bodies.find(b => b.id === 'src2');
    assert.ok(liveSource.tpOrderId, 'source TP was restored after its clean cancel, since the roll-up aborted');
    assert.notEqual(liveSource.tpOrderId, 'tp-src2', 'restored source TP is a fresh order, not the cancelled identity');
    assert.equal(liveSource.assetQty, 0.01, 'source qty untouched');

    const liveTarget = bodies.find(b => b.id === 'tgt2');
    assert.ok(Math.abs(liveTarget.assetQty - 0.014) < 1e-9, `0.02 - 0.006 sold = 0.014 remaining, got ${liveTarget.assetQty}`);
    assert.ok(liveTarget.tpOrderId && liveTarget.tpOrderId !== 'tp-tgt2', 'a fresh, correctly-sized TP was re-armed on the deducted target');

    assert.equal(eng._test.getMergeTpSnapshots().pending.size, 0, 'no dangling pending snapshot after abort');

    const ledger = JSON.parse(fs.readFileSync(path.join(JUNK_DIR, 'fill-ledger.json'), 'utf8'));
    const sell = ledger.find(fill => fill.orderId === 'tp-tgt2');
    assert.ok(sell, 'the executed target tranche was booked to the fill ledger');
    assert.equal(sell.size, 0.006);

    // Issue #617: the target body is still LIVE (liveTarget survives with 0.014
    // held) — same zero-cost-reserves guard as the source-race case above.
    assert.equal(sell.bodyHoldbackAsset, 0, 'no reserves booked — the remainder stays in the live target body');
    assert.equal(sell.partialFill, true, 'annotated as a partial fill, same as the normal body-TP partial path');
    assert.equal(eng._getPositionState().celestialState.bodiesCompleted, 0, 'the target body is still open — this sell did not complete a cycle');
    // See the source-race test above for why realizedAssetPnL itself isn't
    // asserted directly against 0 here (shared cross-test ledger).
  });

  it('fully consuming the source body during cancel removes it with no TP re-armed', async () => {
    const source = makeBody('src3', 50000, 0.01, 'tp-src3');
    const target = makeBody('tgt3', 51000, 0.02, 'tp-tgt3');
    let getOrderSrcCalls = 0;
    let placeCalls = 0;

    const eng = makeEngine({
      bodies: [source, target],
      adapter: {
        getOrder: async (orderId) => {
          if (orderId === 'tp-src3') {
            getOrderSrcCalls++;
            return getOrderSrcCalls === 1
              ? { filledSize: 0, status: 'OPEN' }
              // The whole body's qty (0.01) executed before the cancel landed.
              : { status: 'CANCELLED', filledSize: 0.01, averageFilledPrice: 50500, totalFees: 0.05 };
          }
          return { filledSize: 0, status: 'OPEN' };
        },
        getOpenOrders: async () => [],
        cancelOrder: async () => {},
        getOrderFills: async () => [{
          tradeId: 'tp-src3-t1',
          orderId: 'tp-src3',
          side: 'sell',
          price: '50500',
          size: '0.01',
          totalCommission: '0.05',
          rebate: '0',
          liquidityIndicator: 'MAKER',
          tradeTime: new Date().toISOString(),
        }],
      },
      executor: {
        cancelBodyTpOrder: async () => ({ cancelled: true, filled: false, filledSize: 0.01, filledValue: 505, averageFilledPrice: 50500, totalFees: 0.05 }),
        placeBodyTpOrder: async () => { placeCalls++; return { success: true, orderId: `tp-new-${placeCalls}` }; },
      },
    });

    const result = await eng.manualMergeBody('src3', { targetId: 'tgt3' });

    assert.equal(result.success, false, 'roll-up aborts on the fully-consumed source');
    const bodies = eng._getPositionState().celestialBodies;
    // Issue #718: a sale that closes the body removes it, like the normal
    // full-fill path — no zero-qty ghost left that never re-arms.
    assert.equal(bodies.find(b => b.id === 'src3'), undefined, 'the drained source body is removed');
    assert.equal(bodies.length, 1, 'only the untouched target remains');
    assert.equal(placeCalls, 0, 'placeBodyTpOrder is never called for a fully-consumed body');

    // Issue #669 (review finding on #617): a sale that fully drains the body
    // IS a completed cycle.
    assert.equal(eng._getPositionState().celestialState.bodiesCompleted, 1, 'a sale that fully drains the body is counted as completed');
  });
});

// ---------------------------------------------------------------------------
// Issue #718: a COMPLETE merge-snapshot TP fill must close the whole snapshot
// body — the holdback it books as reserves must not also stay in the live body
// ---------------------------------------------------------------------------

describe('#718 merge-snapshot complete fill during a roll-up cancel', () => {
  it('removes the whole snapshot body so bodies + reserves match the ledger net position', async () => {
    const celestialHierarchy = require('../src/celestial-hierarchy');
    const PAIR = '__test718__';
    const raw = (side, orderId, tradeId, size, price) => ({
      tradeId, orderId, side, price: String(price), size: String(size),
      totalCommission: '0', rebate: '0', liquidityIndicator: side === 'buy' ? 'TAKER' : 'MAKER',
      tradeTime: new Date().toISOString(),
    });
    const body = (id, orderId, qty, price, tpOrderId) => ({
      ...celestialHierarchy.createNewBody({ assetQty: qty, costBasis: qty * price, avgPrice: price }, orderId),
      id, tier: 'ASTEROID', tpOrderId, tpPrice: price * 1.01, assetOnOrder: qty,
    });

    let srcStatusCalls = 0;
    let placeCalls = 0;
    const eng = createRegimeEngine('coinbase', PAIR, { dryRun: false, productId: PAIR }, {});
    engines.push(eng);
    eng._test.setRunning(true);
    eng._test.setProductDetails(PRODUCT_DETAILS);
    eng._test.setAdapter(makeAdapter({
      getOrder: async (orderId) => {
        if (orderId === 'tp-src718' && ++srcStatusCalls > 1) {
          return { status: 'CANCELLED', filledSize: 0.0099, averageFilledPrice: 50500, totalFees: 0 };
        }
        return { filledSize: 0, status: 'OPEN' };
      },
      getOpenOrders: async () => [],
      cancelOrder: async () => {},
      getOrderFills: async (orderId) => (orderId === 'tp-src718' ? [raw('sell', 'tp-src718', 'tp-src718-t1', 0.0099, 50500)] : []),
    }));
    eng._test.setOrderExecutor(makeExecutor({
      // The source TP executed its full planned size (0.0099 of a 0.01 body;
      // 0.0001 is designed holdback) before the roll-up's cancel landed.
      cancelBodyTpOrder: async () => ({ cancelled: true, filled: false, filledSize: 0.0099, filledValue: 499.95, averageFilledPrice: 50500, totalFees: 0 }),
      placeBodyTpOrder: async () => { placeCalls++; return { success: true, orderId: `tp-718-${placeCalls}` }; },
    }));

    const ledger = eng.getFillLedger();
    ledger.startNewCycle();
    ledger.ingestFill(raw('buy', 'buy-src718', 'buy-src718-t1', 0.01, 50000));
    ledger.ingestFill(raw('buy', 'buy-tgt718', 'buy-tgt718-t1', 0.02, 51000));
    ledger.annotateFillsByOrderId('buy-src718', { sellOrderId: 'tp-src718' });
    ledger.annotateFillsByOrderId('buy-tgt718', { sellOrderId: 'tp-tgt718' });

    const source = body('src718', 'buy-src718', 0.01, 50000, 'tp-src718');
    source.assetOnOrder = 0.0099;
    const target = body('tgt718', 'buy-tgt718', 0.02, 51000, 'tp-tgt718');
    target.assetOnOrder = 0.0198;
    const pos = eng._getPositionState();
    pos.celestialBodies = [source, target];
    pos.totalAsset = 0.03;

    const result = await eng.manualMergeBody('src718', { targetId: 'tgt718' });
    assert.equal(result.success, false, 'the roll-up aborts once the source TP is found executed');
    assert.match(result.message, /Source TP filled during cancel/);

    // Before #718 the source body kept the 0.0001 holdback AND booked it as
    // reserves, and a fresh TP re-listed it for sale.
    assert.equal(pos.celestialBodies.find(b => b.id === 'src718'), undefined, 'the closed source body is removed');
    assert.equal(placeCalls, 0, 'no TP re-lists the holdback');
    assert.deepEqual(pos.celestialBodies.map(b => b.id), ['tgt718'], 'the target is untouched');
    assert.equal(pos.celestialState.bodiesCompleted, 1);

    const sell = ledger.getFillsForOrder('tp-src718')[0];
    assert.ok(Math.abs(sell.bodyHoldbackAsset - 0.0001) < 1e-9, 'the holdback is booked as reserves');
    assert.deepEqual(ledger.getBuyOrderConsumption('buy-src718').consumedBy, { 'tp-src718': 0.01 },
      'the snapshot buy is consumed in full: sold + booked holdback');

    const derived = ledger.getDerivedRealizedPnL();
    const inBodies = pos.celestialBodies.reduce((sum, b) => sum + b.assetQty, 0);
    assert.ok(Math.abs(derived.realizedAssetPnL - 0.0001) < 1e-9);
    assert.ok(Math.abs((inBodies + derived.realizedAssetPnL) - derived.ledgerNetAsset) < 1e-9,
      `bodies ${inBodies} + reserves ${derived.realizedAssetPnL} must equal the ledger net ${derived.ledgerNetAsset}`);
    assert.ok(Math.abs(derived.heldOpenAssetQty - inBodies) < 1e-9, 'held open inventory matches the bodies');
    const bodyCost = pos.celestialBodies.reduce((sum, b) => sum + b.costBasis, 0);
    assert.ok(Math.abs(derived.heldOpenBuyCostBasis - bodyCost) < 0.01, 'held cost matches the bodies');
  });
});

// ---------------------------------------------------------------------------
// ensureTakeProfitPlaced — the TP safety net yields to in-flight mutations
// ---------------------------------------------------------------------------

// Incident 2026-11-21 (Coinbase BTC-USDC): a roll-up cancelled the source
// body's TP and cleared its tpOrderId, and while the merge awaited the target
// leg the metrics tick's safety net saw a body with no TP and placed one. The
// merge then removed the source body, leaving that TP owned by no body.
describe('ensureTakeProfitPlaced — yields while a merge, reconcile or fill is mutating the position', () => {
  const placedFor = [];
  const recordingExecutor = (over = {}) => ({
    placeBodyTpOrder: async (_qty, _price, bodyId) => {
      placedFor.push(bodyId);
      return { success: true, orderId: `tp-race-${placedFor.length}` };
    },
    ...over,
  });
  beforeEach(() => { placedFor.length = 0; });

  it('places no TP for the roll-up source while the merge holds its lock, and only the merged body gets one', async () => {
    const targetCancel = deferred();
    const targetCancelStarted = deferred();
    const eng = makeEngine({
      bodies: [makeBody('race-src', 50000, 0.01, 'tp-race-src'), makeBody('race-tgt', 51000, 0.02, 'tp-race-tgt')],
      executor: recordingExecutor({
        cancelBodyTpOrder: async (bodyId) => {
          if (bodyId === 'race-tgt') {
            targetCancelStarted.resolve();
            await targetCancel.promise;
          }
          return { cancelled: true, filled: false, filledSize: 0 };
        },
      }),
    });

    const merge = eng.manualMergeBody('race-src', { targetId: 'race-tgt' });
    await targetCancelStarted.promise;
    const src = eng._getPositionState().celestialBodies.find(b => b.id === 'race-src');
    assert.equal(src.tpOrderId, null, 'the source TP is already cancelled — the incident window');

    await eng._test.ensureTakeProfitPlaced();
    assert.deepEqual(placedFor, [], 'the safety net must not place a TP while the merge is in progress');

    targetCancel.resolve();
    const result = await merge;
    assert.equal(result.success, true, result.message);
    assert.deepEqual(placedFor, ['race-tgt'], 'the merge re-places the merged body\'s TP inside its lock');

    await eng._test.ensureTakeProfitPlaced();
    assert.deepEqual(placedFor, ['race-tgt'], 'nothing is left without a TP');
  });

  for (const [label, set] of [
    ['merge', (eng, v) => eng._test.setMergeInProgress(v)],
    ['reconcile', (eng, v) => eng._test.setReconcileInProgress(v)],
    ['fill', (eng, v) => eng._test.setFillInProgress(v ? 1 : 0)],
  ]) {
    it(`skips while a ${label} is in progress and places the missing TP on the next tick after it ends`, async () => {
      const eng = makeEngine({
        bodies: [makeBody(`no-tp-${label}`, 50000, 0.01, null)],
        executor: recordingExecutor(),
      });
      set(eng, true);
      await eng._test.ensureTakeProfitPlaced();
      assert.deepEqual(placedFor, [], `no TP placement while the ${label} is in progress`);

      set(eng, false);
      await eng._test.ensureTakeProfitPlaced();
      assert.deepEqual(placedFor, [`no-tp-${label}`]);
    });
  }
});

// The entry guard alone is not enough: the safety net's pass awaits each body's
// placement, and a merge can start inside one of those awaits.
describe('TP safety net and roll-ups across awaits (review round 1)', () => {
  const placedFor = [];
  beforeEach(() => { placedFor.length = 0; });

  /** Executor whose TP placement for `heldBody` waits on a gate. */
  const gatedExecutor = (heldBody, gate, started, over = {}) => ({
    placeBodyTpOrder: async (_qty, _price, bodyId) => {
      if (bodyId === heldBody) {
        started.resolve();
        await gate.promise;
      }
      placedFor.push(bodyId);
      return { success: true, orderId: `tp-await-${bodyId}-${placedFor.length}` };
    },
    ...over,
  });

  it('a merge that starts while the pass awaits body A, and is still running when A returns, gets no TP for its source', async () => {
    const gateA = deferred();
    const startedA = deferred();
    const targetCancel = deferred();
    const targetCancelStarted = deferred();
    const eng = makeEngine({
      bodies: [makeBody('await-a', 49000, 0.01, null), makeBody('await-src', 50000, 0.01, 'tp-await-src'), makeBody('await-tgt', 51000, 0.02, 'tp-await-tgt')],
      executor: gatedExecutor('await-a', gateA, startedA, {
        cancelBodyTpOrder: async (bodyId) => {
          if (bodyId === 'await-tgt') {
            targetCancelStarted.resolve();
            await targetCancel.promise;
          }
          return { cancelled: true, filled: false, filledSize: 0 };
        },
      }),
    });

    const pass = eng._test.ensureTakeProfitPlaced();
    await startedA.promise;
    const merge = eng.manualMergeBody('await-src', { targetId: 'await-tgt' });
    await targetCancelStarted.promise; // the source TP is cancelled, tpOrderId cleared

    gateA.resolve();
    await pass;
    assert.deepEqual(placedFor, ['await-a'], 'the pass stops once a merge is mutating the position');

    targetCancel.resolve();
    assert.equal((await merge).success, true);
    assert.deepEqual(placedFor, ['await-a', 'await-tgt'], 'only the merged body gets a TP');
  });

  it('a body the merge removed while the pass awaited another body is skipped, not given a TP', async () => {
    const gateA = deferred();
    const startedA = deferred();
    const eng = makeEngine({
      bodies: [makeBody('gone-a', 49000, 0.01, null), makeBody('gone-src', 50000, 0.01, null), makeBody('gone-tgt', 51000, 0.02, 'tp-gone-tgt')],
      executor: gatedExecutor('gone-a', gateA, startedA),
    });

    const pass = eng._test.ensureTakeProfitPlaced();
    await startedA.promise;
    const merge = await eng.manualMergeBody('gone-src', { targetId: 'gone-tgt' });
    assert.equal(merge.success, true, merge.message);
    assert.deepEqual(placedFor, ['gone-tgt'], 'the merge placed the merged TP');

    gateA.resolve();
    await pass;
    assert.deepEqual(placedFor, ['gone-tgt', 'gone-a'], 'the removed source is never given a TP');
  });

  it('a roll-up is refused while a TP placement for its source or target is in flight', async () => {
    for (const held of ['busy-src', 'busy-tgt']) {
      placedFor.length = 0;
      const gate = deferred();
      const started = deferred();
      const src = makeBody('busy-src', 50000, 0.01, held === 'busy-src' ? null : 'tp-busy-src');
      const tgt = makeBody('busy-tgt', 51000, 0.02, held === 'busy-tgt' ? null : 'tp-busy-tgt');
      const eng = makeEngine({ bodies: [src, tgt], executor: gatedExecutor(held, gate, started) });

      const pass = eng._test.ensureTakeProfitPlaced();
      await started.promise;
      const result = await eng.manualMergeBody('busy-src', { targetId: 'busy-tgt' });
      assert.equal(result.success, false, `${held}: merge must be refused`);
      assert.match(result.message, /TP placement .*in flight/);
      assert.equal(eng._getPositionState().celestialBodies.length, 2, 'nothing merged');

      gate.resolve();
      await pass;
      assert.deepEqual(placedFor, [held]);
    }
  });
});

describe('TP safety net — long deferral warning (review round 1, M5)', () => {
  it('warns once the safety net has been deferred by a mutation for 10 minutes, rate-limited, and resets when it runs again', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (line) => warnings.push(String(line));
    try {
      const eng = makeEngine({ bodies: [makeBody('deferred', 50000, 0.01, null)] });
      eng._test.setReconcileInProgress(true);
      const tick = async (advanceMs) => { t.mock.timers.tick(advanceMs); await eng._test.ensureTakeProfitPlaced(); };
      const deferralWarnings = () => warnings.filter(w => w.includes('TP safety net deferred'));

      await tick(0);
      await tick(9 * 60_000);
      assert.equal(deferralWarnings().length, 0, 'under 10 minutes: no warning');
      await tick(60_000);
      assert.equal(deferralWarnings().length, 1, 'at 10 minutes: one warning');
      assert.match(deferralWarnings()[0], /reconcile/);
      await tick(60_000);
      await tick(5 * 60_000);
      assert.equal(deferralWarnings().length, 1, 'rate-limited');
      await tick(4 * 60_000);
      assert.equal(deferralWarnings().length, 2, 'repeats every 10 minutes while still deferred');

      eng._test.setReconcileInProgress(false);
      await tick(60_000); // runs (places the TP), which resets the clock
      eng._test.setReconcileInProgress(true);
      eng._getPositionState().celestialBodies[0].tpOrderId = null;
      await tick(60_000);
      await tick(9 * 60_000);
      assert.equal(deferralWarnings().length, 2, 'a fresh deferral starts its own 10 minutes');
    } finally {
      console.warn = originalWarn;
    }
  });
});

// The orphan gate (review round 5): an entry blocks only its candidate
// bodies — no TP placement, no TP cancel-for-replace, no merge or reprice for
// them — and every other body in the fund runs normally. A zero-candidate
// entry blocks nothing. Candidate bodies that already have a TP keep it.
describe('the orphan gate blocks only its candidate bodies (review round 5, item 1)', () => {
  const gate = (eng, matchedBodyIds, orderId = 'orphan-gated-1') => {
    const pos = eng._getPositionState();
    pos.orphanGate = { orders: { ...(pos.orphanGate?.orders || {}), [orderId]: { matchedBodyIds, maxExecuted: 0, reason: 'cancel unconfirmed', since: Date.now() } } };
  };

  it('placeBodyTp refuses a candidate body, places for every other body, and a zero-candidate entry blocks nothing', async () => {
    const placed = [];
    const cancelled = [];
    const eng = makeEngine({
      bodies: [makeBody('cand-none', 50000, 0.01, null), makeBody('free-none', 50500, 0.01, null), makeBody('cand-has', 51000, 0.01, 'tp-cand-has')],
      executor: {
        placeBodyTpOrder: async (_q, _p, bodyId) => { placed.push(bodyId); return { success: true, orderId: `tp-${bodyId}` }; },
        cancelBodyTpOrder: async (bodyId) => { cancelled.push(bodyId); return { cancelled: true }; },
      },
    });
    gate(eng, ['cand-none', 'cand-has']);
    gate(eng, [], 'orphan-zero');
    const [cand, free, candHas] = eng._getPositionState().celestialBodies;
    assert.equal(await eng._test.placeBodyTp(cand), false);
    await eng._test.ensureTakeProfitPlaced();
    assert.deepEqual(placed, ['free-none'], 'the non-candidate body gets its TP');
    assert.deepEqual(cancelled, [], 'existing TPs are untouched');
    assert.equal(cand.tpOrderId, null);
    assert.equal(free.tpOrderId, 'tp-free-none');
    assert.equal(candHas.tpOrderId, 'tp-cand-has');
  });

  it('a manual roll-up is refused when its source or target is a candidate, and runs when neither is', async () => {
    const eng = makeEngine({
      bodies: [makeBody('roll-src', 50000, 0.01, 'tp-roll-src'), makeBody('roll-tgt', 51000, 0.02, 'tp-roll-tgt'), makeBody('roll-cand', 52000, 0.02, null)],
    });
    gate(eng, ['roll-cand']);
    for (const [src, tgt] of [['roll-cand', 'roll-tgt'], ['roll-src', 'roll-cand']]) {
      const refused = await eng.manualMergeBody(src, { targetId: tgt });
      assert.equal(refused.success, false);
      assert.match(refused.message, /orphan gate/i);
      assert.match(refused.message, /oll-cand/);
    }
    assert.equal(eng._getPositionState().celestialBodies.length, 3, 'nothing was merged');
    const merged = await eng.manualMergeBody('roll-src', { targetId: 'roll-tgt' });
    assert.equal(merged.success, true, merged.message);
    assert.equal(eng._getPositionState().celestialBodies.length, 2);
  });

  it('Collapse All is refused while any body is a candidate, and runs when only zero-candidate entries exist', async () => {
    const eng = makeEngine({
      bodies: [makeBody('col-a', 50000, 0.01, 'tp-col-a'), makeBody('col-b', 51000, 0.02, null), makeBody('col-c', 52000, 0.02, 'tp-col-c')],
    });
    gate(eng, ['col-b']);
    const refused = await eng.rollupAllBodies();
    assert.equal(refused.success, false);
    assert.match(refused.message, /orphan gate/i);
    assert.equal(eng._getPositionState().celestialBodies.length, 3);

    const free = makeEngine({ bodies: [makeBody('col-d', 50000, 0.01, 'tp-col-d'), makeBody('col-e', 51000, 0.02, 'tp-col-e')] });
    gate(free, []);
    const collapsed = await free.rollupAllBodies();
    assert.equal(collapsed.success, true, collapsed.message);
  });

  it('dust consolidation never picks a candidate dust body or a candidate target, without a failure cooldown', async () => {
    const eng = makeEngine({
      bodies: [makeBody('dust-cand', 50000, 0.00005, null), makeBody('dust-tgt', 50001, 0.02, null)],
    });
    gate(eng, ['dust-cand']);
    await eng._test.consolidateDustBodies();
    assert.equal(eng._getPositionState().celestialBodies.length, 2);
    assert.equal(eng._test.getFlags().dustMergeRetryAfter, 0, 'skipped, not a failure cooldown');

    const other = makeEngine({
      bodies: [makeBody('dust-free', 50000, 0.00005, null), makeBody('near-cand', 50001, 0.02, null), makeBody('far-free', 60000, 0.02, null)],
    });
    gate(other, ['near-cand']);
    await other._test.consolidateDustBodies();
    const bodies = other._getPositionState().celestialBodies;
    assert.ok(bodies.some(b => b.id === 'near-cand' && Math.abs(b.assetQty - 0.02) < 1e-12), 'the candidate target was not grown');
    assert.ok(!bodies.some(b => b.id === 'dust-free'), 'the dust merged into the non-candidate body instead');
  });

  it('setBodyTpPercent / setBodyTpPrice refuse a candidate body up front with a message naming the gate — its TP is never cancelled', async () => {
    const cancelled = [];
    const eng = makeEngine({
      bodies: [makeBody('edit-cand', 50000, 0.01, 'tp-edit-cand'), makeBody('edit-free', 50000, 0.01, 'tp-edit-free')],
      executor: { cancelBodyTpOrder: async (bodyId) => { cancelled.push(bodyId); return { cancelled: true }; } },
    });
    gate(eng, ['edit-cand']);
    for (const result of [await eng.setBodyTpPercent('edit-cand', 3), await eng.setBodyTpPrice('edit-cand', 52000)]) {
      assert.equal(result.success, false);
      assert.match(result.message, /orphan gate/i);
      assert.match(result.message, /orphan-g/);
    }
    assert.deepEqual(cancelled, []);
    assert.equal(eng._getPositionState().celestialBodies[0].tpOrderId, 'tp-edit-cand');
    const free = await eng.setBodyTpPercent('edit-free', 3);
    assert.equal(free.success, true, free.message);
    assert.deepEqual(cancelled, ['edit-free']);
  });

  it('extendBody refuses a candidate body before cancelling its TP', async () => {
    const cancelled = [];
    const eng = makeEngine({
      bodies: [makeBody('ext-cand', 50000, 0.01, 'tp-ext-cand')],
      executor: { cancelBodyTpOrder: async (bodyId) => { cancelled.push(bodyId); return { cancelled: true }; } },
    });
    gate(eng, ['ext-cand']);
    const result = await eng.extendBody('ext-cand', { assetQty: 0.02, costBasis: 1000, avgPrice: 50000 }, 'buy-ext-new');
    assert.equal(result.success, false);
    assert.match(result.error, /orphan gate/i);
    assert.deepEqual(cancelled, []);
    assert.equal(eng._getPositionState().celestialBodies[0].assetQty, 0.01);
  });

  it('a buy fill never merges into a candidate body: it merges into a non-candidate, or becomes its own body', async () => {
    const buy = (orderId) => [{ tradeId: `${orderId}-t1`, orderId, side: 'buy', price: '50000', size: '0.01', totalCommission: '0', rebate: '0', tradeTime: new Date().toISOString() }];
    const cancelled = [];
    // Budget full: findMergeTarget must merge into the body whose TP is closest.
    const executor = { getPendingCounts: () => ({ total: 1_000_000 }), cancelBodyTpOrder: async (bodyId) => { cancelled.push(bodyId); return { cancelled: true }; } };
    const eng = makeEngine({
      bodies: [makeBody('buy-cand', 50000, 0.01, 'tp-buy-cand'), makeBody('buy-free', 60000, 0.01, 'tp-buy-free')],
      adapter: { getOrderFills: async (orderId) => buy(orderId) },
      executor,
    });
    gate(eng, ['buy-cand']);
    await eng._test.handleOrderFill({ orderId: 'buy-gated-1', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 });
    const bodies = eng._getPositionState().celestialBodies;
    assert.equal(bodies.find(b => b.id === 'buy-cand').assetQty, 0.01, 'the candidate was not grown');
    assert.ok(Math.abs(bodies.find(b => b.id === 'buy-free').assetQty - 0.02) < 1e-9, 'merged into the non-candidate');
    assert.deepEqual(cancelled, ['buy-free']);

    const solo = makeEngine({
      bodies: [makeBody('solo-cand', 50000, 0.01, 'tp-solo-cand')],
      adapter: { getOrderFills: async (orderId) => buy(orderId) },
      executor: { ...executor, cancelBodyTpOrder: async (bodyId) => { cancelled.push(bodyId); return { cancelled: true }; } },
    });
    gate(solo, ['solo-cand']);
    await solo._test.handleOrderFill({ orderId: 'buy-gated-2', side: 'buy', filledSize: 0.01, averageFilledPrice: 50000 });
    assert.equal(solo._getPositionState().celestialBodies.length, 2, 'its own body');
    assert.deepEqual(cancelled, ['buy-free'], 'the candidate\'s TP was never cancelled');
  });

  it('reconcile never cancels a candidate body\'s TP for a stale size or needsTpReprice', async () => {
    const cancelled = [];
    const cand = { ...makeBody('rec-cand', 50000, 0.01, 'tp-rec-cand'), assetOnOrder: 0.001, needsTpReprice: true };
    const eng = makeEngine({
      bodies: [cand],
      executor: { cancelBodyTpOrder: async (bodyId) => { cancelled.push(bodyId); return { cancelled: true }; } },
    });
    gate(eng, ['rec-cand']);
    await Promise.all(eng._test.reconcileBodyTps());
    assert.deepEqual(cancelled, []);
    assert.equal(cand.tpOrderId, 'tp-rec-cand');
  });

  it('a partial fill on a candidate body\'s TP is not frozen (no cancel, no re-place); the TP keeps working until it is terminal', async () => {
    const adapterCancels = [];
    const cand = makeBody('part-cand', 50000, 0.01, 'tp-part-cand');
    const eng = makeEngine({
      bodies: [cand],
      adapter: { cancelOrder: async (orderId) => { adapterCancels.push(orderId); return { success: true }; } },
      executor: { cancelBodyTpOrder: async (bodyId) => { adapterCancels.push(bodyId); return { cancelled: true }; } },
    });
    gate(eng, ['part-cand']);
    await eng._test.handleOrderFill({ orderId: 'tp-part-cand', side: 'sell', status: 'PARTIALLY_FILLED', filledSize: 0.002, isPartialFill: true });
    assert.deepEqual(adapterCancels, []);
    assert.equal(cand.tpOrderId, 'tp-part-cand');
    assert.equal(cand.assetQty, 0.01);
  });
});
