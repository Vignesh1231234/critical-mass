// @ts-check
// issue #472 — durable pending-placement intents.
//
// An order POST whose outcome we never learn (ambiguous response we cannot
// reconcile, or a crash between dispatch and response) used to leave either a
// plain `{success:false}` — the shape every caller reads as "safe to re-place
// next cycle" — or no record at all, because entry tracking starts only on
// success. Either way the next engine tick committed the same capital a second
// time against an order that may already be resting live on the exchange.
//
// These tests pin the durable half of the fix with no live exchange access:
// the intent is on disk BEFORE the request leaves the process, a persistence
// failure stops the submission, the record blocks every later placement for the
// fund (including after a restart), only a DEFINITIVE outcome clears it, and an
// operator adopt/discard is exactly-once.

const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fundPaths = require('../src/fund-paths');
const placementIntents = require('../src/placement-intent-storage');
const { placeSellOrderWithRetry } = require('../src/order-manager');
const { placeWithUnknownReconcile } = require('../src/placement-reconcile');
const { createOrderExecutor } = require('../src/order-executor');

const EXCHANGE = 'coinbase';
const PAIR = 'BTC-USDC';
const PRODUCT = 'BTC-USDC';

let tmpRoot;

/** Point every fund data path at a throwaway directory. */
beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'placement-intents-'));
  mock.method(fundPaths, 'getExchangeDataDir', () => path.join(tmpRoot, EXCHANGE));
});

afterEach(() => {
  mock.restoreAll();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const intentsFile = () => placementIntents.getPlacementIntentsFile(EXCHANGE, PAIR);
const readIntents = () => placementIntents.loadPlacementIntents(EXCHANGE, PAIR);

/** The ambiguous-placement error shape every adapter throws (see #427). */
const unknownError = (clientOrderId) => Object.assign(new Error('socket hang up'), {
  status: 'unknown',
  unknownOutcome: true,
  clientOrderId,
});

const scope = (action = 'entry_bid', side = 'buy') => ({
  intent: { exchange: EXCHANGE, pair: PAIR, action, side, price: 100, size: 0.5, sizeUsdc: 50 },
});

/** Rewrite every persisted intent so it looks like another process wrote it. */
const simulateRestart = () => {
  const intents = readIntents().map(i => ({ ...i, instanceId: 'a-process-that-died' }));
  placementIntents.savePlacementIntents(intents, EXCHANGE, PAIR);
};

describe('placement intent store', () => {
  it('persists an intent as dispatching, owned by this process', () => {
    const intent = placementIntents.recordPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action: 'entry_bid', side: 'buy', price: 100, size: 0.5 });

    assert.ok(fs.existsSync(intentsFile()), 'the intent file exists immediately');
    const [persisted] = readIntents();
    assert.equal(persisted.id, intent.id);
    assert.equal(persisted.status, placementIntents.PLACEMENT_INTENT_STATUS.DISPATCHING);
    assert.equal(persisted.instanceId, placementIntents.PROCESS_INSTANCE_ID);
    assert.equal(persisted.action, 'entry_bid');
  });

  it('does not block on this process\'s own in-flight dispatch', () => {
    placementIntents.recordPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action: 'take_profit', side: 'sell' });
    assert.deepEqual(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR), [],
      'a concurrent placement in the same process must not be blocked by an in-flight sibling');
  });

  it('blocks on a dispatching intent left behind by a dead process (restart)', () => {
    placementIntents.recordPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action: 'entry_bid', side: 'buy' });
    simulateRestart();

    const blocking = placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR);
    assert.equal(blocking.length, 1);
    assert.equal(blocking[0].status, placementIntents.PLACEMENT_INTENT_STATUS.DISPATCHING);
  });

  it('blocks on an unresolved intent regardless of which process wrote it', () => {
    const intent = placementIntents.recordPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action: 'entry_bid', side: 'buy' });
    placementIntents.markPlacementIntentUnresolved(EXCHANGE, PAIR, intent.id, { clientOrderId: 'coid-1', reason: 'lookup failed' });

    const blocking = placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR);
    assert.equal(blocking.length, 1);
    assert.equal(blocking[0].clientOrderId, 'coid-1');
  });

  it('resolves exactly once — a second resolve is a no-op', () => {
    const intent = placementIntents.recordPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action: 'entry_bid', side: 'buy' });

    assert.equal(placementIntents.resolvePlacementIntent(EXCHANGE, PAIR, intent.id)?.id, intent.id);
    assert.equal(placementIntents.resolvePlacementIntent(EXCHANGE, PAIR, intent.id), null,
      'whoever removes the row owns the recovery; a duplicate call must find nothing');
    assert.deepEqual(readIntents(), []);
  });

  it('scopes intents per fund — one fund never blocks another', () => {
    placementIntents.recordPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action: 'entry_bid', side: 'buy' });
    simulateRestart();

    assert.equal(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR).length, 1);
    assert.deepEqual(placementIntents.getBlockingPlacementIntents(EXCHANGE, 'ETH-USDC'), []);
  });

  it('fails closed on a corrupt intent file instead of reading it as empty', () => {
    fs.mkdirSync(path.dirname(intentsFile()), { recursive: true });
    fs.writeFileSync(intentsFile(), '{ not json');

    assert.throws(() => readIntents(), /corrupted or unreadable/);
    const blocking = placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR);
    assert.equal(blocking.length, 1, 'an unreadable file must block placements, never wave them through');
    assert.equal(blocking[0].id, 'unreadable-intent-file');
  });

  it('annotates unresolved intents for the operator with a recovery instruction', () => {
    const withId = placementIntents.recordPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action: 'entry_bid', side: 'buy', size: 0.5, price: 100 });
    placementIntents.markPlacementIntentUnresolved(EXCHANGE, PAIR, withId.id, { clientOrderId: 'coid-7', reason: 'lookup failed' });
    const noId = placementIntents.recordPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action: 'take_profit', side: 'sell', size: 0.4, price: 120 });

    const described = placementIntents.describePlacementIntents(EXCHANGE, PAIR);
    const unresolved = described.find(i => i.id === withId.id);
    const dispatching = described.find(i => i.id === noId.id);

    assert.equal(unresolved.needsAttention, true);
    assert.match(unresolved.recoveryHint, /coid-7/);
    assert.equal(dispatching.needsAttention, false, 'a freshly dispatched placement is reported but not flagged');
    assert.match(dispatching.recoveryHint, /No client order id/);
  });

  it('flags a crash-leftover dispatch for the operator immediately, not after a grace period', () => {
    placementIntents.recordPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action: 'entry_bid', side: 'buy' });
    simulateRestart();

    // A crash-and-restart can complete in under a second, so an age-based rule
    // would wave through exactly the case that matters.
    const [described] = placementIntents.describePlacementIntents(EXCHANGE, PAIR);
    assert.equal(described.needsAttention, true);
    assert.ok(described.ageMs < 60_000, 'flagged well inside any plausible grace period');
  });
});

describe('ladder placement halts on an unresolved rung', () => {
  it('stops the ladder instead of reporting the rung as an ordinary failure', async () => {
    const placed = [];
    const adapter = {
      name: EXCHANGE,
      placeLimitBuy: async (_product, qty, price) => {
        placed.push(price);
        if (placed.length === 1) return { success: true, orderId: 'rung-1' };
        // No findOrderByClientOrderId on this adapter — unreconcilable.
        throw unknownError('coid-rung-2');
      },
      getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
    };
    const executor = createOrderExecutor(EXCHANGE, {}, adapter, PRODUCT, {}, PAIR);

    const result = await executor.placeLadderOrders([
      { index: 0, price: 100, sizeUsdc: 50, assetQty: 0.5 },
      { index: 1, price: 99, sizeUsdc: 50, assetQty: 0.5 },
      { index: 2, price: 98, sizeUsdc: 50, assetQty: 0.5 },
    ]);

    assert.equal(result.pending, true, 'a thrown reconcile must not be folded into a clean failure');
    assert.equal(result.orders.length, 1);
    assert.equal(placed.length, 2, 'the ladder stops at the unresolved rung — later rungs are never submitted');
    assert.equal(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR).length, 1);
  });
});

describe('placeWithUnknownReconcile — intent is durable before dispatch', () => {
  it('persists the intent BEFORE the placement leaves the process', async () => {
    let intentsAtDispatch = null;
    const adapter = { name: EXCHANGE };

    const result = await placeWithUnknownReconcile(adapter, PRODUCT, async () => {
      intentsAtDispatch = readIntents();
      return { success: true, orderId: 'ok-1' };
    }, scope());

    assert.equal(result.success, true);
    assert.equal(intentsAtDispatch.length, 1, 'a crash in the dispatch window must find a record already on disk');
    assert.equal(intentsAtDispatch[0].action, 'entry_bid');
    assert.deepEqual(readIntents(), [], 'a definitive success clears the intent');
  });

  it('does not submit the order when the intent cannot be persisted', async () => {
    let submitted = 0;
    mock.method(fs, 'writeFileSync', () => { throw new Error('ENOSPC: no space left on device'); });

    const result = await placeWithUnknownReconcile({ name: EXCHANGE }, PRODUCT, async () => {
      submitted++;
      return { success: true, orderId: 'must-not-happen' };
    }, scope());

    assert.equal(submitted, 0, 'an order dispatched with no durable record is the exact failure this guards');
    assert.equal(result.success, false);
    assert.equal(result.intentPersistenceFailed, true);
  });

  it('clears the intent on a definitive exchange rejection', async () => {
    const rejection = Object.assign(new Error('INVALID_PRICE'), { status: 'error' });

    await assert.rejects(
      () => placeWithUnknownReconcile({ name: EXCHANGE }, PRODUCT, async () => { throw rejection; }, scope()),
      /INVALID_PRICE/,
    );
    assert.deepEqual(readIntents(), [], 'the exchange never took the order — the fund must not stay blocked');
  });

  it('clears the intent when the exchange positively never received the order', async () => {
    const adapter = { name: EXCHANGE, findOrderByClientOrderId: async () => null };

    const result = await placeWithUnknownReconcile(adapter, PRODUCT, async () => { throw unknownError('coid-absent'); }, {
      ...scope(), retryDelaysMs: [],
    });

    assert.equal(result.success, false);
    assert.notEqual(result.pending, true, 'a positive not-found is definitive, not pending');
    assert.deepEqual(readIntents(), []);
  });

  it('clears the intent when an ambiguous placement is reconciled and adopted', async () => {
    let submissions = 0;
    const adapter = {
      name: EXCHANGE,
      findOrderByClientOrderId: async () => ({ orderId: 'real-1', status: 'OPEN' }),
    };

    const result = await placeWithUnknownReconcile(adapter, PRODUCT, async () => {
      submissions++;
      throw unknownError('coid-live');
    }, { ...scope(), retryDelaysMs: [] });

    assert.equal(submissions, 1, 'the placement thunk is never re-invoked');
    assert.equal(result.success, true);
    assert.equal(result.reconciled, true);
    assert.deepEqual(readIntents(), [], 'adoption is a definitive outcome');
  });
});

// ---------------------------------------------------------------------------
// #710 — a post-acceptance intent-cleanup failure must not masquerade as a
// placement failure. `clearIntent()` is pure local housekeeping (a disk
// write) that runs AFTER the exchange-side outcome is already known; if that
// write throws (disk full, permission error), the caller must still get the
// real outcome it already has, not an unrelated disk-write exception.
// ---------------------------------------------------------------------------
describe('placeWithUnknownReconcile — a post-outcome intent-cleanup failure never masks the real result (issue #710)', () => {
  it('still returns the successful placement when clearing the intent afterward fails', async () => {
    const originalWriteFileSync = fs.writeFileSync.bind(fs);
    let writeCalls = 0;
    // Call 1 is the pre-dispatch recordPlacementIntent write — let it succeed
    // normally so the placement can actually be attempted. Every write after
    // that (i.e. the post-success clearIntent -> resolvePlacementIntent ->
    // savePlacementIntents write) simulates a disk failure.
    mock.method(fs, 'writeFileSync', (...args) => {
      writeCalls += 1;
      if (writeCalls === 1) return originalWriteFileSync(...args);
      throw new Error('ENOSPC: no space left on device');
    });

    const result = await placeWithUnknownReconcile({ name: EXCHANGE }, PRODUCT, async () => (
      { success: true, orderId: 'ok-710' }
    ), scope());

    assert.equal(result.success, true, 'a housekeeping write failure must not swallow a genuine placement success');
    assert.equal(result.orderId, 'ok-710');
    const [stale] = readIntents();
    assert.ok(stale, 'the intent stays on disk (stale) while clearing it keeps failing');
    assert.equal(stale.action, 'entry_bid');
  });

  it('still rethrows the real rejection error when clearing the intent afterward fails', async () => {
    const originalWriteFileSync = fs.writeFileSync.bind(fs);
    let writeCalls = 0;
    mock.method(fs, 'writeFileSync', (...args) => {
      writeCalls += 1;
      if (writeCalls === 1) return originalWriteFileSync(...args);
      throw new Error('ENOSPC: no space left on device');
    });
    const rejection = Object.assign(new Error('INVALID_PRICE'), { status: 'error' });

    await assert.rejects(
      () => placeWithUnknownReconcile({ name: EXCHANGE }, PRODUCT, async () => { throw rejection; }, scope()),
      /INVALID_PRICE/,
      'the genuine rejection error must surface, not a housekeeping disk error',
    );
  });

  it('still returns the adopted order when clearing the intent afterward fails (reconciled adoption)', async () => {
    const originalWriteFileSync = fs.writeFileSync.bind(fs);
    let writeCalls = 0;
    mock.method(fs, 'writeFileSync', (...args) => {
      writeCalls += 1;
      if (writeCalls === 1) return originalWriteFileSync(...args);
      throw new Error('ENOSPC: no space left on device');
    });
    const adapter = {
      name: EXCHANGE,
      findOrderByClientOrderId: async () => ({ orderId: 'real-710', status: 'OPEN' }),
    };

    const result = await placeWithUnknownReconcile(adapter, PRODUCT, async () => {
      throw unknownError('coid-710-adopt');
    }, { ...scope(), retryDelaysMs: [] });

    assert.equal(result.success, true, 'a housekeeping write failure must not swallow a reconciled adoption');
    assert.equal(result.reconciled, true);
    assert.equal(result.orderId, 'real-710');
    const [stale] = readIntents();
    assert.ok(stale, 'the intent stays on disk (stale) while clearing it keeps failing');
  });

  it('still returns the definitive not-found failure when clearing the intent afterward fails (reconciled not-found)', async () => {
    const originalWriteFileSync = fs.writeFileSync.bind(fs);
    let writeCalls = 0;
    mock.method(fs, 'writeFileSync', (...args) => {
      writeCalls += 1;
      if (writeCalls === 1) return originalWriteFileSync(...args);
      throw new Error('ENOSPC: no space left on device');
    });
    const adapter = { name: EXCHANGE, findOrderByClientOrderId: async () => null };

    const result = await placeWithUnknownReconcile(adapter, PRODUCT, async () => {
      throw unknownError('coid-710-notfound');
    }, { ...scope(), retryDelaysMs: [] });

    assert.equal(result.success, false, 'a positive not-found is still a definitive (non-throwing) failure');
    assert.notEqual(result.pending, true, 'a positive not-found is definitive, not pending, even when clearing the intent afterward fails');
    const [stale] = readIntents();
    assert.ok(stale, 'the intent stays on disk (stale) while clearing it keeps failing');
  });
});

describe('placeWithUnknownReconcile — a failed post-outcome cleanup is retried once the disk recovers', () => {
  /** Let the pre-dispatch intent write through, then fail writes until `heal()`. */
  const failWritesAfterFirst = () => {
    const originalWriteFileSync = fs.writeFileSync.bind(fs);
    let writeCalls = 0;
    let healed = false;
    mock.method(fs, 'writeFileSync', (...args) => {
      writeCalls += 1;
      if (writeCalls === 1 || healed) return originalWriteFileSync(...args);
      throw new Error('ENOSPC: no space left on device');
    });
    return { heal: () => { healed = true; } };
  };

  it('removes a rejected placement\'s intent on the next blocking check, before a restart can strand it', async () => {
    const disk = failWritesAfterFirst();
    const rejection = Object.assign(new Error('InsufficientFunds'), { status: 'error' });

    await assert.rejects(
      () => placeWithUnknownReconcile({ name: EXCHANGE }, PRODUCT, async () => { throw rejection; }, scope()),
      /InsufficientFunds/,
    );
    assert.equal(readIntents().length, 1, 'the clear failed, so the row is still on disk');

    assert.equal(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR).length, 0, 'still our own dispatch, so not blocking');
    assert.equal(readIntents().length, 1, 'removal stays queued while writes keep failing');

    disk.heal();
    assert.equal(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR).length, 0);
    assert.equal(readIntents().length, 0, 'the deferred removal lands once the disk accepts writes');

    simulateRestart();
    assert.equal(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR).length, 0, 'nothing is left for a restarted process to block on');
  });

  it('removes an accepted placement\'s intent once the disk recovers', async () => {
    const disk = failWritesAfterFirst();

    const result = await placeWithUnknownReconcile({ name: EXCHANGE }, PRODUCT, async () => (
      { success: true, orderId: 'ok-deferred' }
    ), scope());
    assert.equal(result.success, true);
    assert.equal(readIntents().length, 1);

    disk.heal();
    placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR);
    assert.equal(readIntents().length, 0);
  });
});

describe('placeWithUnknownReconcile — unreconcilable outcomes stay pending', () => {
  it('holds the intent pending when there is no way to reconcile', async () => {
    // No findOrderByClientOrderId — the adapter cannot look the order up at all.
    const result = await placeWithUnknownReconcile({ name: EXCHANGE }, PRODUCT, async () => { throw unknownError('coid-2'); }, scope());

    assert.equal(result.success, false);
    assert.equal(result.pending, true, 'must NOT be an ordinary failure — that shape means "safe to re-place"');

    const [persisted] = readIntents();
    assert.equal(persisted.status, placementIntents.PLACEMENT_INTENT_STATUS.UNRESOLVED);
    assert.equal(persisted.clientOrderId, 'coid-2');
  });

  it('holds the intent pending when the reconcile lookup itself fails', async () => {
    const adapter = {
      name: EXCHANGE,
      findOrderByClientOrderId: async () => { throw new Error('429 rate limited'); },
    };

    const result = await placeWithUnknownReconcile(adapter, PRODUCT, async () => { throw unknownError('coid-3'); }, {
      ...scope(), retryDelaysMs: [],
    });

    assert.equal(result.pending, true, '"we could not check" is never "it isn\'t there"');
    assert.equal(readIntents()[0].status, placementIntents.PLACEMENT_INTENT_STATUS.UNRESOLVED);
  });

  it('refuses every later placement on the fund while an intent is unresolved', async () => {
    await placeWithUnknownReconcile({ name: EXCHANGE }, PRODUCT, async () => { throw unknownError('coid-4'); }, scope());

    // Second tick: a different action on the same fund must also be refused —
    // the unknown order may be holding this fund's capital either way.
    let submitted = 0;
    const retry = await placeWithUnknownReconcile({ name: EXCHANGE }, PRODUCT, async () => {
      submitted++;
      return { success: true, orderId: 'second-order' };
    }, scope('take_profit', 'sell'));

    assert.equal(submitted, 0, 'repeated ticks must not submit a replacement');
    assert.equal(retry.success, false);
    assert.equal(retry.pending, true);
    assert.ok(retry.blockedByIntentId, 'the refusal names the intent that must be reconciled');
    assert.equal(readIntents().length, 1, 'a refused placement adds no second intent row');
  });

  it('keeps refusing after a restart (the guard lives on disk, not in memory)', async () => {
    let submitted = 0;
    await placeWithUnknownReconcile({ name: EXCHANGE }, PRODUCT, async () => {
      submitted++;
      throw unknownError('coid-5');
    }, scope());
    assert.equal(submitted, 1);

    simulateRestart();

    const afterRestart = await placeWithUnknownReconcile({ name: EXCHANGE }, PRODUCT, async () => {
      submitted++;
      return { success: true, orderId: 'post-restart' };
    }, scope());

    assert.equal(submitted, 1, 'a restarted process must not re-place against an unresolved intent');
    assert.equal(afterRestart.pending, true);
  });

  it('a crash inside the dispatch window blocks the restarted process', async () => {
    // Simulate the crash: the intent is written, the POST goes out, and the
    // process dies before any response is processed.
    placementIntents.recordPlacementIntent({ exchange: EXCHANGE, pair: PAIR, action: 'entry_bid', side: 'buy', price: 100, size: 0.5 });
    simulateRestart();

    let submitted = 0;
    const result = await placeWithUnknownReconcile({ name: EXCHANGE }, PRODUCT, async () => {
      submitted++;
      return { success: true, orderId: 'would-double-spend' };
    }, scope());

    assert.equal(submitted, 0);
    assert.equal(result.pending, true);
  });

  it('resumes placing once the intent is resolved', async () => {
    await placeWithUnknownReconcile({ name: EXCHANGE }, PRODUCT, async () => { throw unknownError('coid-6'); }, scope());
    const [blocked] = readIntents();
    placementIntents.resolvePlacementIntent(EXCHANGE, PAIR, blocked.id);

    const result = await placeWithUnknownReconcile({ name: EXCHANGE }, PRODUCT, async () => ({ success: true, orderId: 'resumed-1' }), scope());
    assert.equal(result.success, true);
    assert.equal(result.orderId, 'resumed-1');
  });

  it('leaves unscoped placements (no fund) on the legacy path', async () => {
    const result = await placeWithUnknownReconcile({ name: EXCHANGE }, PRODUCT, async () => ({ success: true, orderId: 'unscoped' }));
    assert.equal(result.orderId, 'unscoped');
    assert.equal(fs.existsSync(intentsFile()), false, 'no fund scope, no intent file');
  });
});

describe('operator adoption is exactly once', () => {
  const executorFor = () => createOrderExecutor(EXCHANGE, {}, { name: EXCHANGE }, PRODUCT, {}, PAIR);

  it('adopts an entry order into pending tracking, then refuses to adopt it twice', () => {
    const executor = executorFor();
    const intent = { action: 'entry_bid', price: 100, size: 0.5, sizeUsdc: 50, createdAt: 1000 };

    const first = executor.adoptPlacement({ orderId: 'adopted-1' }, intent);
    assert.equal(first.tracked, true);
    assert.equal(executor.getPendingCounts().entries, 1);

    const second = executor.adoptPlacement({ orderId: 'adopted-1' }, intent);
    assert.equal(second.tracked, false, 'a duplicate adoption would double-count the fill');
    assert.equal(executor.getPendingCounts().entries, 1);
  });

  describe('adopted entry stale window', () => {
    const adoptWith = (config, intent) => {
      const delays = [];
      mock.method(global, 'setTimeout', (fn, ms) => { delays.push(ms); return { unref() {}, ref() {} }; });
      mock.method(global, 'clearTimeout', () => {});
      try {
        const executor = createOrderExecutor(EXCHANGE, config, { name: EXCHANGE }, PRODUCT, {}, PAIR);
        executor.adoptPlacement({ orderId: 'adopted-stale' }, { action: 'entry_bid', price: 100, size: 0.5, sizeUsdc: 50, createdAt: Date.now(), ...intent });
        return delays;
      } finally {
        mock.restoreAll();
      }
    };

    it('re-arms with the adaptive staleMs carried on the intent, not the floor', () => {
      const delays = adoptWith({ orderStaleMs: 60_000, maxIntervalMs: 600_000 }, { staleMs: 300_000 });
      assert.equal(delays.length, 1);
      assert.ok(delays[0] > 290_000 && delays[0] <= 300_000, `expected ~300s window, got ${delays[0]}`);
    });

    it('falls back to max(orderStaleMs, maxIntervalMs) for an intent without staleMs', () => {
      const delays = adoptWith({ orderStaleMs: 60_000, maxIntervalMs: 600_000 }, {});
      assert.equal(delays.length, 1);
      assert.ok(delays[0] > 590_000 && delays[0] <= 600_000, `expected ~600s window, got ${delays[0]}`);
    });
  });

  it('adopts a body TP through the same tracking a normal placement uses', () => {
    const executor = executorFor();
    const result = executor.adoptPlacement({ orderId: 'tp-9' }, { action: 'body_tp', bodyId: 'body-1', price: 120, size: 0.4 });

    assert.equal(result.tracked, true);
    assert.equal(executor.isBodyTpOrder('tp-9'), true);
    assert.equal(executor._test.getBodyByTpOrderId('tp-9')?.bodyId, 'body-1');
  });

  it('refuses to track an intent whose action maps to no order type', () => {
    const executor = executorFor();
    const result = executor.adoptPlacement({ orderId: 'x-1' }, { action: 'dca_buy' });
    assert.equal(result.tracked, false);
    assert.equal(executor.getPendingCounts().entries, 0);
  });
});

describe('DCA operator reconcile', () => {
  const dcaScope = () => ({ intent: { exchange: EXCHANGE, action: 'dca_buy', side: 'buy', sizeUsdc: 25 } });

  // dca-engine resolves its fund by the exchange's default pair, which in a
  // fresh tmp dir is 'default'.
  const dcaIntents = () => placementIntents.loadPlacementIntents(EXCHANGE);

  it('discards an intent the operator has verified, unblocking the cycle', async () => {
    const dcaEngine = require('../src/dca-engine');
    await placeWithUnknownReconcile({ name: EXCHANGE }, PRODUCT, async () => { throw unknownError('coid-dca'); }, dcaScope());
    const [intent] = dcaIntents();
    assert.equal(intent.status, placementIntents.PLACEMENT_INTENT_STATUS.UNRESOLVED);

    const result = await dcaEngine.reconcilePlacementIntent(EXCHANGE, undefined, intent.id, 'discard');
    assert.equal(result.success, true);
    assert.deepEqual(dcaIntents(), []);

    const again = await dcaEngine.reconcilePlacementIntent(EXCHANGE, undefined, intent.id, 'discard');
    assert.equal(again.success, false, 'a double-clicked discard must not report a second success');
  });

  it('rejects an unknown reconcile action', async () => {
    const dcaEngine = require('../src/dca-engine');
    const result = await dcaEngine.reconcilePlacementIntent(EXCHANGE, undefined, 'whatever', 'delete-everything');
    assert.equal(result.success, false);
    assert.match(result.error, /Unknown reconcile action/);
  });
});

// ---------------------------------------------------------------------------
// issue #963 — accepted-order handoff. The dispatch intent is released only
// after the owner has durably taken the accepted order; a handoff failure keeps
// it blocking and is reported as pending, never as a rejection.
// ---------------------------------------------------------------------------
describe('placeWithUnknownReconcile accepted-order handoff (issue #963)', () => {
  const accepted = async () => ({ success: true, orderId: 'ord-1', clientOrderId: 'coid-1' });

  it('runs the handoff while the intent is still on disk, then clears it', async () => {
    let intentsDuringHandoff = null;
    const result = await placeWithUnknownReconcile({ name: EXCHANGE }, PRODUCT, accepted, {
      ...scope('dca_buy'),
      onAccepted: (placement) => {
        assert.equal(placement.orderId, 'ord-1');
        intentsDuringHandoff = readIntents().length;
      },
    });

    assert.equal(result.success, true);
    assert.equal(intentsDuringHandoff, 1, 'no window where the accepted order has neither record');
    assert.deepEqual(readIntents(), []);
  });

  it('keeps the intent blocking and returns pending when the handoff fails', async () => {
    const result = await placeWithUnknownReconcile({ name: EXCHANGE }, PRODUCT, accepted, {
      ...scope('dca_buy'),
      onAccepted: () => { throw new Error('disk full'); },
    });

    assert.equal(result.success, false);
    assert.equal(result.pending, true, 'an accepted order is never reported as a rejection');
    assert.equal(result.handoffFailed, true);
    assert.equal(result.orderId, 'ord-1');
    const [row] = readIntents();
    assert.equal(row.status, 'unresolved');
    assert.equal(row.orderId, 'ord-1');
    assert.equal(row.clientOrderId, 'coid-1');
    assert.equal(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR).length, 1);
  });

  it('hands off a reconciled adoption the same way', async () => {
    const handedOff = [];
    const adapter = {
      name: EXCHANGE,
      findOrderByClientOrderId: async () => ({ orderId: 'adopted-1', status: 'OPEN' }),
    };
    const result = await placeWithUnknownReconcile(adapter, PRODUCT, async () => { throw unknownError('coid-9'); }, {
      ...scope('dca_buy'),
      retryDelaysMs: [],
      onAccepted: (placement) => { handedOff.push(placement.orderId); },
    });

    assert.equal(result.success, true);
    assert.equal(result.reconciled, true);
    assert.deepEqual(handedOff, ['adopted-1']);
    assert.deepEqual(readIntents(), []);
  });

  it('does not hand off a clean rejection', async () => {
    let called = false;
    const result = await placeWithUnknownReconcile({ name: EXCHANGE }, PRODUCT, async () => ({ success: false, errorMessage: 'INSUFFICIENT_FUND' }), {
      ...scope('dca_buy'),
      onAccepted: () => { called = true; },
    });
    assert.equal(result.success, false);
    assert.equal(called, false);
    assert.deepEqual(readIntents(), []);
  });
});

// ---------------------------------------------------------------------------
// issue #1886 — placeSellOrderWithRetry forwards the accepted-order handoff, so
// a fixed-DCA sell's owner is saved before its intent is released. The handoff
// always sees the requested size/price, including for a reconciled adoption.
// ---------------------------------------------------------------------------
describe('placeSellOrderWithRetry accepted-sell handoff (issue #1886)', () => {
  const sellConfig = { productId: PRODUCT, sellMarkupPercent: 5, holdbackPercent: 10 };
  const buyDetails = { orderId: 'buy-1', assetAmount: 1, price: 100 };
  const fund = { exchange: EXCHANGE, pair: PAIR };

  /** @param {(size: number, price: number) => Promise<Object>} placeLimitSell */
  const sellAdapter = (placeLimitSell, extra = {}) => {
    const calls = [];
    return {
      calls,
      adapter: {
        name: EXCHANGE,
        getCurrentPrice: async () => 100,
        placeLimitSell: async (_productId, size, price) => {
          calls.push({ size, price });
          return placeLimitSell(size, price);
        },
        ...extra,
      },
    };
  };

  it('hands an ordinary acceptance to its owner while the intent is on disk, then clears it', async () => {
    const { adapter } = sellAdapter(async (size, price) => ({ success: true, orderId: 'sell-1', clientOrderId: 'coid-1', baseSize: size, limitPrice: price }));
    const seen = [];
    const result = await placeSellOrderWithRetry(sellConfig, buyDetails, adapter, 3, fund, {
      onAccepted: (sellOrder) => { seen.push({ orderId: sellOrder.orderId, limitPrice: sellOrder.limitPrice, intents: readIntents().length }); },
    });

    assert.equal(result.orderId, 'sell-1');
    assert.deepEqual(seen, [{ orderId: 'sell-1', limitPrice: 105, intents: 1 }]);
    assert.deepEqual(readIntents(), []);
  });

  it('hands a reconciled adoption off with the requested size and price', async () => {
    const { adapter } = sellAdapter(async () => { throw unknownError('coid-sell'); }, {
      findOrderByClientOrderId: async () => ({ orderId: 'adopted-sell', status: 'OPEN' }),
    });
    const seen = [];
    const result = await placeSellOrderWithRetry(sellConfig, buyDetails, adapter, 3, fund, {
      onAccepted: (sellOrder) => { seen.push({ ...sellOrder }); },
    });

    assert.equal(result.reconciled, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].orderId, 'adopted-sell');
    assert.ok(Math.abs(seen[0].baseSize - 0.9) < 1e-12, 'size known before the owner records it');
    assert.equal(seen[0].limitPrice, 105);
    assert.deepEqual(readIntents(), []);
  });

  it('a failed handoff keeps the intent blocking and never retries the accepted sell', async () => {
    const { adapter, calls } = sellAdapter(async (size, price) => ({ success: true, orderId: 'sell-1', clientOrderId: 'coid-1', baseSize: size, limitPrice: price }));

    await assert.rejects(
      () => placeSellOrderWithRetry(sellConfig, buyDetails, adapter, 3, fund, {
        onAccepted: () => { throw new Error('ENOSPC'); },
      }),
      (err) => {
        assert.equal(err.handoffFailed, true);
        assert.equal(err.placementPending, true);
        assert.equal(err.orderId, 'sell-1');
        assert.ok(err.intentId);
        return true;
      },
    );
    assert.equal(calls.length, 1, 'no second sell after an accepted one');
    const [row] = readIntents();
    assert.equal(row.status, 'unresolved');
    assert.equal(row.orderId, 'sell-1');
    assert.equal(placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR).length, 1);
  });
});

describe('awaitBuyOutcome (issue #963)', () => {
  const { awaitBuyOutcome } = require('../src/order-manager');
  const fees = async () => ({ totalFees: 0.1, totalRebates: 0, netFees: 0.1, fills: [] });

  it('reports a status outage as unresolved instead of throwing', async () => {
    const outcome = await awaitBuyOutcome('o1', { getOrder: async () => { throw new Error('ECONNRESET'); } }, { maxAttempts: 3, delayMs: 0 });
    assert.equal(outcome.outcome, 'unresolved');
    assert.equal(outcome.statusReadFailures, 3);
    assert.match(outcome.reason, /ECONNRESET/);
  });

  it('recovers when a later status read succeeds', async () => {
    let reads = 0;
    const adapter = {
      getOrder: async (orderId) => {
        reads += 1;
        if (reads === 1) throw new Error('503');
        return { orderId, status: 'FILLED', filledSize: 0.01, filledValue: 500, averageFilledPrice: 50000 };
      },
      getOrderFillSummary: fees,
    };
    const outcome = await awaitBuyOutcome('o2', adapter, { maxAttempts: 3, delayMs: 0 });
    assert.equal(outcome.outcome, 'filled');
    assert.equal(outcome.fill.assetAmount, 0.01);
    assert.equal(outcome.fill.actualCost, 500.1);
  });

  it('classifies a terminal zero-fill FAILED/REJECTED order as unfilled', async () => {
    for (const status of ['FAILED', 'REJECTED', 'EXPIRED']) {
      const outcome = await awaitBuyOutcome('o3', { getOrder: async () => ({ status, filledSize: 0, filledValue: 0 }) }, { maxAttempts: 2, delayMs: 0 });
      assert.deepEqual(outcome, { outcome: 'unfilled', status });
    }
  });

  it('never treats a still-open order as unfilled', async () => {
    const outcome = await awaitBuyOutcome('o4', { getOrder: async () => ({ status: 'OPEN', filledSize: 0 }) }, { maxAttempts: 2, delayMs: 0 });
    assert.equal(outcome.outcome, 'unresolved');
    assert.equal(outcome.lastStatus, 'OPEN');
  });
});

describe('placeWithUnknownReconcile — a failed unresolved-write still holds the intent in-process (issue #2096)', () => {
  it('returns a pending result instead of throwing, and keeps refusing later placements in this process', async () => {
    const originalWriteFileSync = fs.writeFileSync.bind(fs);
    let writeCalls = 0;
    let diskHealthy = false;
    // Call 1 is the pre-dispatch intent record. Every later write (the
    // markPlacementIntentUnresolved update) simulates ENOSPC until the disk
    // recovers; mock.restoreAll() would also drop the fund-path mock, so the
    // failure is toggled rather than unmocked.
    mock.method(fs, 'writeFileSync', (...args) => {
      writeCalls += 1;
      if (writeCalls === 1 || diskHealthy) return originalWriteFileSync(...args);
      throw new Error('ENOSPC: no space left on device');
    });

    let submitted = 0;
    const result = await placeWithUnknownReconcile({ name: EXCHANGE }, PRODUCT, async () => {
      submitted++;
      throw unknownError('coid-2096');
    }, scope());

    assert.equal(result.success, false);
    assert.equal(result.pending, true, 'an ambiguous outcome must not be reported as a plain failure');
    assert.equal(result.clientOrderId, 'coid-2096');

    const blocking = placementIntents.getBlockingPlacementIntents(EXCHANGE, PAIR);
    assert.equal(blocking.length, 1, 'the intent blocks this process even though its disk row could not be updated');

    diskHealthy = true;
    const retry = await placeWithUnknownReconcile({ name: EXCHANGE }, PRODUCT, async () => {
      submitted++;
      return { success: true, orderId: 'must-not-happen' };
    }, scope('take_profit', 'sell'));

    assert.equal(submitted, 1, 'no replacement may be submitted while the unresolved intent is held');
    assert.equal(retry.pending, true);
    assert.ok(retry.blockedByIntentId);
  });
});
