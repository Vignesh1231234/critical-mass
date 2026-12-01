// @ts-check
const { describe, it, mock, afterEach, after } = require('node:test');
const { createIsolatedDataDir } = require('./test-data-dir');
const { useVirtualClock } = require('./virtual-clock');

// Placement intents are persisted per fund. Without this root the BTC-USDC
// executors below read and rewrite the live fund's placement-intents.json.
const isolatedData = createIsolatedDataDir('cm-order-executor-test');
after(() => isolatedData.cleanup());
const assert = require('node:assert/strict');

const { createOrderExecutor } = require('../src/order-executor');

// Minimal config and adapter scaffolding. Only the surface area exercised
// by these tests is filled in; everything else defaults harmlessly.
const baseConfig = () => ({
  orderStaleMs: 60_000,
  cancelRateLimitMs: 0,
});

/**
 * Build an adapter whose getOrder() returns the supplied status. Other
 * methods are stubs that throw to flag accidental real-API calls.
 */
const makeAdapter = (getOrderResult) => ({
  getOrder: async () => getOrderResult,
  cancelOrder: async () => { throw new Error('cancelOrder should not be called'); },
  placeLimitBuy: async () => { throw new Error('placeLimitBuy should not be called'); },
  placeLimitSell: async () => { throw new Error('placeLimitSell should not be called'); },
  getOrderFills: async () => [],
});

describe('partial fill callback ownership', () => {
  it('retries an unchanged partial after incomplete booking or a callback failure', async () => {
    for (const failure of ['incomplete', 'rejection', 'throw']) {
      let calls = 0;
      const adapter = makeAdapter({ status: 'PARTIALLY_FILLED', side: 'BUY', filledSize: 0.01 });
      const exec = createOrderExecutor('coinbase', baseConfig(), adapter, 'BTC-USDC', {
        onFillDetected: () => {
          if (++calls > 1) return;
          if (failure === 'incomplete') return Promise.resolve(false);
          if (failure === 'rejection') return Promise.reject(new Error('booking failed'));
          throw new Error('booking failed');
        },
      });
      exec.restorePendingOrder('partial-retry', { type: 'entry', placedAt: Date.now() });
      try {
        await exec.checkPendingOrderFills();
        await new Promise(setImmediate); // Flush the asynchronous callback outcome.
        await exec.checkPendingOrderFills();
        await new Promise(setImmediate);
        await exec.checkPendingOrderFills();
        assert.equal(calls, 2, `${failure}: retry once, then keep a successful unchanged partial deduplicated`);
      } finally {
        exec.clearTimers();
      }
    }
  });

  it('does not let an older failed booking clear a newer successful partial detection', async () => {
    let rejectOlder;
    const olderBooking = new Promise((resolve, reject) => { rejectOlder = reject; });
    let calls = 0;
    let status = { status: 'PARTIALLY_FILLED', side: 'BUY', filledSize: 0.01 };
    const adapter = { getOrder: async () => status };
    const exec = createOrderExecutor('coinbase', baseConfig(), adapter, 'BTC-USDC', {
      onFillDetected: () => ++calls === 1 ? olderBooking : Promise.resolve(),
    });
    exec.restorePendingOrder('partial-overlap', { type: 'entry', placedAt: Date.now() });
    try {
      await exec.checkPendingOrderFills();
      status = { ...status, filledSize: 0.02 };
      await exec.checkPendingOrderFills();
      rejectOlder(new Error('older booking failed'));
      await new Promise(setImmediate);
      await exec.checkPendingOrderFills();
      assert.equal(calls, 2, 'the newer cumulative detection remains deduplicated');
    } finally {
      exec.clearTimers();
    }
  });

  it('preserves known execution size when an incomplete partial is followed by an under-reporting cancel', async () => {
    let status = { status: 'PARTIALLY_FILLED', side: 'BUY', filledSize: 0.01 };
    const fills = [];
    const cancellations = [];
    const exec = createOrderExecutor('coinbase', baseConfig(), { getOrder: async () => status }, 'BTC-USDC', {
      onFillDetected: (_id, fill) => { fills.push(fill); return Promise.resolve(false); },
      onEntryCancelled: (_id, info) => cancellations.push(info),
    });
    exec.restorePendingOrder('partial-cancel', { type: 'entry', placedAt: Date.now() });
    try {
      await exec.checkPendingOrderFills();
      await new Promise(setImmediate);
      status = { ...status, filledSize: 0.005 };
      await exec.checkPendingOrderFills();
      assert.equal(fills.length, 1, 'a stale partial must not lower the known cumulative size');
      status = { status: 'CANCELLED', side: 'BUY', filledSize: 0 };
      await exec.checkPendingOrderFills();
      await new Promise(setImmediate);
      assert.deepEqual(cancellations, [{ filledSize: 0.01 }], 'persisted tracking must retain the known partial');
      assert.equal(fills.length, 2, 'terminal booking must still run');
      assert.equal(fills[1].filledSize, 0.01, 'terminal booking uses known execution evidence');
      assert.equal(exec.getPendingCounts().total, 0);
    } finally {
      exec.clearTimers();
    }
  });
});

describe('checkPendingOrderFills — CANCELLED with partial fills', () => {
  it('does not leak an unhandled rejection when onFillDetected throws', async () => {
    const unhandled = [];
    const onUnhandled = (err) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    try {
      const adapter = makeAdapter({ status: 'CANCELLED', filledSize: 0.05, completionPercentage: 50, side: 'SELL' });
      const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
        onFillDetected: () => Promise.reject(new Error('boom')),
      });
      exec.restorePendingOrder('order-throw', {
        type: 'body_tp', price: 2400, size: 0.1, sizeUsdc: 240, placedAt: Date.now(),
      });
      const result = await exec.checkPendingOrderFills();
      assert.equal(result.cancelled, 1);
      await new Promise(r => setTimeout(r, 20));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('routes partial fills through onFillDetected before clearing', async () => {
    // Models the leak pattern: a TP order cancels (externally or via Gemini
    // heartbeat timeout) with some of its size already filled. Without the
    // catch-up call, those fills are silently dropped from the ledger.
    const captured = [];
    const adapter = makeAdapter({ status: 'CANCELLED', filledSize: 0.05, completionPercentage: 50, side: 'SELL' });
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    exec.restorePendingOrder('order-abc', {
      type: 'body_tp',
      price: 2400,
      size: 0.1,
      sizeUsdc: 240,
      placedAt: Date.now(),
    });

    const result = await exec.checkPendingOrderFills();

    assert.equal(result.cancelled, 1);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].orderId, 'order-abc');
    assert.equal(captured[0].status.isPartialFill, true);
    assert.equal(captured[0].status.filledSize, 0.05);
    assert.ok(captured[0].status.placedAt > 0, 'placedAt should be propagated');
  });

  it('reports polled>0 when a status round-trip succeeds, and polled=0 when getOrder fails (issue #110 M6)', async () => {
    // The engine gates healthMonitor.recordOrderUpdate() on result.polled so a
    // dead order-status REST path can't masquerade as a live order feed.
    const okAdapter = makeAdapter({ status: 'OPEN', filledSize: 0, completionPercentage: 0, side: 'SELL' });
    const okExec = createOrderExecutor('gemini', baseConfig(), okAdapter, 'ETH-USD', {});
    okExec.restorePendingOrder('o1', { type: 'body_tp', price: 2400, size: 0.1, sizeUsdc: 240, placedAt: Date.now() });
    const okResult = await okExec.checkPendingOrderFills();
    assert.equal(okResult.polled, 1, 'a successful getOrder counts as a poll');

    // getOrder rejects → swallowed to null → no successful poll → polled=0
    const deadAdapter = {
      getOrder: async () => { throw new Error('REST down'); },
      cancelOrder: async () => { throw new Error('nope'); },
      placeLimitBuy: async () => { throw new Error('nope'); },
      placeLimitSell: async () => { throw new Error('nope'); },
      getOrderFills: async () => [],
    };
    const deadExec = createOrderExecutor('gemini', baseConfig(), deadAdapter, 'ETH-USD', {});
    deadExec.restorePendingOrder('o2', { type: 'body_tp', price: 2400, size: 0.1, sizeUsdc: 240, placedAt: Date.now() });
    const deadResult = await deadExec.checkPendingOrderFills();
    assert.equal(deadResult.polled, 0, 'a fully-failing order feed must report zero successful polls');

    // No pending orders → zero round-trips → polled=0
    const emptyExec = createOrderExecutor('gemini', baseConfig(), okAdapter, 'ETH-USD', {});
    const emptyResult = await emptyExec.checkPendingOrderFills();
    assert.equal(emptyResult.polled, 0, 'no pending orders means no liveness signal');
  });

  it('skips onFillDetected when filledSize is zero', async () => {
    // Cancellation with no fills is the common case — clean cancel, no
    // ledger work needed. Don't fire onFillDetected to avoid spurious
    // processing.
    const captured = [];
    const adapter = makeAdapter({ status: 'CANCELLED', filledSize: 0, completionPercentage: 0, side: 'SELL' });
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    exec.restorePendingOrder('order-empty', {
      type: 'body_tp',
      price: 2400,
      size: 0.1,
      sizeUsdc: 240,
      placedAt: Date.now(),
    });

    const result = await exec.checkPendingOrderFills();

    assert.equal(result.cancelled, 1);
    assert.equal(captured.length, 0);
  });

  it('uses partialFillTracker high-water mark when status filledSize is missing', async () => {
    // Some adapters can transition straight from PARTIALLY_FILLED to CANCELLED
    // and the cancel-status response may not carry the cumulative filledSize.
    // The executor's partialFillTracker has the last-known size from a prior
    // PARTIALLY_FILLED poll — use it as the fallback so partials aren't lost.
    const captured = [];
    let callCount = 0;
    const adapter = {
      getOrder: async () => {
        callCount++;
        // First poll: partial. Second poll: cancelled with no filledSize.
        return callCount === 1
          ? { status: 'PARTIALLY_FILLED', filledSize: 0.03, completionPercentage: 30, side: 'SELL' }
          : { status: 'CANCELLED', filledSize: 0, completionPercentage: 0, side: 'SELL' };
      },
    };
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    exec.restorePendingOrder('order-tracker', {
      type: 'body_tp',
      price: 2400,
      size: 0.1,
      sizeUsdc: 240,
      placedAt: Date.now(),
    });

    await exec.checkPendingOrderFills(); // first poll → partial, sets tracker
    assert.equal(captured.length, 1, 'first poll fires partial-fill callback');
    assert.equal(captured[0].status.isPartialFill, true);
    assert.equal(captured[0].status.filledSize, 0.03);

    await exec.checkPendingOrderFills(); // second poll → cancelled, should catch up using tracker
    assert.equal(captured.length, 2, 'second poll fires catch-up partial-fill callback');
    assert.equal(captured[1].status.isPartialFill, true);
    assert.equal(captured[1].status.filledSize, 0.03, 'falls back to tracker value');
  });

  // The two tests below used to exercise this exact routing (handleCancelledOrder)
  // through the now-deleted refreshStaleOrders sweep, using a stale 'entry'/BUY
  // order instead of a 'body_tp'/SELL one. handleCancelledOrder is shared code —
  // checkPendingOrderFills is now the only production path that reaches it for an
  // externally-cancelled order — so they are ported here rather than dropped
  // (issue #678 Fix step 2: preserve the partial-fill routing behavior on the live
  // polling path).
  it('routes partial fills through onFillDetected before clearing (entry/BUY order)', async () => {
    const captured = [];
    const adapter = makeAdapter({ status: 'CANCELLED', filledSize: 0.04, completionPercentage: 40, side: 'BUY' });
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    exec.restorePendingOrder('order-stale', {
      type: 'entry',
      price: 2300,
      size: 0.1,
      sizeUsdc: 230,
      placedAt: Date.now() - 10 * 60_000,
    });

    const result = await exec.checkPendingOrderFills();

    assert.equal(result.cancelled, 1);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].orderId, 'order-stale');
    assert.equal(captured[0].status.isPartialFill, true);
    assert.equal(captured[0].status.filledSize, 0.04);
  });

  it('skips onFillDetected when filledSize is zero (entry/BUY order)', async () => {
    const captured = [];
    const adapter = makeAdapter({ status: 'CANCELLED', filledSize: 0, completionPercentage: 0, side: 'BUY' });
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    exec.restorePendingOrder('order-clean', {
      type: 'entry',
      price: 2300,
      size: 0.1,
      sizeUsdc: 230,
      placedAt: Date.now() - 10 * 60_000,
    });

    const result = await exec.checkPendingOrderFills();

    assert.equal(result.cancelled, 1);
    assert.equal(captured.length, 0);
  });

  it('treats EXPIRED the same as CANCELLED (issue #673 follow-up, codex review)', async () => {
    // checkPendingOrderFills used to match only the literal 'CANCELLED'
    // string, not shared-utils' full CANCELLED/CANCELED/EXPIRED/FAILED set
    // (isCancelledStatus) that the rest of the codebase already treats as
    // terminal-off-book. Gemini normalizes any off-book, not-explicitly-
    // cancelled order to EXPIRED — an order restored into tracking via
    // restorePendingOrder() (e.g. regime-engine.js's reconcile orphan sweep
    // re-arming a failed catch-up) would come back EXPIRED and never be
    // revisited by this loop, since none of the three branches matched.
    const captured = [];
    const adapter = makeAdapter({ status: 'EXPIRED', filledSize: 0.02, completionPercentage: 20, side: 'BUY' });
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    exec.restorePendingOrder('order-expired', {
      type: 'entry',
      price: 2300,
      size: 0.1,
      sizeUsdc: 230,
      placedAt: Date.now(),
    });

    const result = await exec.checkPendingOrderFills();

    assert.equal(result.cancelled, 1, 'EXPIRED must count as a cancel, same as CANCELLED');
    assert.equal(captured.length, 1, 'the partial fill on an EXPIRED order must still be routed through onFillDetected');
    assert.equal(captured[0].status.filledSize, 0.02);
    assert.equal(exec.getPendingCounts().entries, 0, 'the order must be dropped from tracking, not left polled forever');
  });

  it('passes filledSize to onEntryCancelled so a consumer can defer purging a fill-bearing cancel (issue #673 follow-up, codex review)', async () => {
    // regime-engine.js's onEntryCancelled handler must be able to tell a
    // genuinely empty cancel (safe to purge its saved bookkeeping
    // immediately) apart from one that is about to be routed through
    // onFillDetected (whose outcome — success or an exhausted #679 retry —
    // isn't known yet). Purging eagerly for the latter would orphan a real
    // fill with nothing left to rediscover it.
    const entryCancelledCalls = [];
    const adapter = makeAdapter({ status: 'CANCELLED', filledSize: 0.03, completionPercentage: 30, side: 'BUY' });
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
      onFillDetected: () => {},
      onEntryCancelled: (orderId, info) => entryCancelledCalls.push({ orderId, filledSize: info?.filledSize }),
    });
    exec.restorePendingOrder('order-cancel-partial', {
      type: 'entry',
      price: 2300,
      size: 0.1,
      sizeUsdc: 230,
      placedAt: Date.now(),
    });

    await exec.checkPendingOrderFills();

    assert.deepEqual(entryCancelledCalls, [{ orderId: 'order-cancel-partial', filledSize: 0.03 }]);
  });
});

describe('cancelAllEntries — refused-cancel fill handling (issue #209 A)', () => {
  const restoreEntry = (exec, orderId, placedAt = Date.now()) =>
    exec.restorePendingOrder(orderId, { type: 'entry', price: 2300, size: 0.1, sizeUsdc: 230, placedAt });

  it('routes a fill through onFillDetected and does NOT count a refused cancel as cancelled', async () => {
    // Exchange refuses the cancel (resolves {success:false}) because the order
    // already filled. Without inspecting result.value.success the old code
    // counted this as cancelled and dropped tracking, so the polling backstop
    // never saw the fill (invisible asset on Gemini).
    const captured = [];
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'FILLED', completionPercentage: 100, filledSize: 0.1, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    restoreEntry(exec, 'entry-filled');

    const cancelled = await exec.cancelAllEntries();

    assert.equal(cancelled, 0, 'a filled order is not a cancel');
    assert.equal(captured.length, 1, 'the fill is routed through onFillDetected');
    assert.equal(captured[0].orderId, 'entry-filled');
    assert.ok(captured[0].status.placedAt > 0, 'placedAt propagated for fill-time');
    assert.equal(exec.getPendingCounts().entries, 0, 'order dropped from tracking after fill routed');
  });

  it('keeps a still-OPEN order tracked when the cancel is refused (does not silently delete)', async () => {
    // Refused cancel but the order is still live on the exchange. The old code
    // deleted it anyway; now we keep it so checkPendingOrderFills can still
    // catch a later fill.
    const captured = [];
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'OPEN', completionPercentage: 0, filledSize: 0, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    restoreEntry(exec, 'entry-open');

    const cancelled = await exec.cancelAllEntries();

    assert.equal(cancelled, 0);
    assert.equal(captured.length, 0);
    assert.equal(exec.getPendingCounts().entries, 1, 'still-open order remains tracked for the polling backstop');
  });

  it('routes partial fills when a refused cancel resolves to EXPIRED, and counts it cancelled', async () => {
    const captured = [];
    const entryCancelled = [];
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'EXPIRED', completionPercentage: 20, filledSize: 0.02, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
      onEntryCancelled: (orderId) => entryCancelled.push(orderId),
    });
    restoreEntry(exec, 'entry-partial');

    const cancelled = await exec.cancelAllEntries();

    assert.equal(cancelled, 1, 'a genuine CANCELLED counts as cancelled');
    assert.equal(captured.length, 1, 'partial fill routed before dropping tracking');
    assert.equal(captured[0].status.filledSize, 0.02);
    assert.equal(captured[0].status.isPartialFill, true);
    assert.deepEqual(entryCancelled, ['entry-partial'], 'entry-cancel callback fires');
    assert.equal(exec.getPendingCounts().entries, 0);
  });

  for (const observed of ['OPEN', 'PENDING_CANCEL', null, 'lookup error']) {
    it(`keeps an acknowledged cancel tracked after ${observed} and books its eventual fill`, async () => {
      let settled = false;
      const captured = [];
      const adapter = {
        cancelOrder: async () => ({ success: true }),
        getOrder: async () => {
          if (settled) return { status: 'EXPIRED', side: 'BUY', filledSize: 0.02 };
          if (observed === 'lookup error') throw new Error('temporary outage');
          return observed ? { status: observed, filledSize: 0 } : null;
        },
      };
      const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
        onFillDetected: (id, status) => captured.push([id, status.filledSize]),
      });
      restoreEntry(exec, 'eventual-cancel');
      assert.equal(await exec.cancelAllEntries(), 0);
      assert.equal(exec.getPendingCounts().entries, 1);
      settled = true;
      await exec.checkPendingOrderFills();
      assert.deepEqual(captured, [['eventual-cancel', 0.02]]);
      assert.equal(exec.getPendingCounts().entries, 0);
      exec.clearTimers();
    });
  }

  for (const route of ['poll', 'refused cancel']) {
    it(`contains a rejected full-fill callback and processes the next order during ${route}`, async () => {
      const handled = [];
      const adapter = {
        cancelOrder: async () => ({ success: false }),
        getOrder: async () => ({ status: 'FILLED', filledSize: 0.1, side: 'BUY' }),
      };
      const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
        onFillDetected: async (id) => {
          await new Promise(setImmediate);
          if (id === 'first') throw new Error('failed booking');
          handled.push(id);
        },
      });
      restoreEntry(exec, 'first');
      restoreEntry(exec, 'second');
      if (route === 'poll') await exec.checkPendingOrderFills();
      else await exec.cancelAllEntries();
      assert.deepEqual(handled, ['second']);
      exec.clearTimers();
    });
  }

  it('routes a partial fill through onFillDetected when a SUCCESSFUL cancel carries a fill (issue #674 Fix step 1 / PR #712 follow-up)', async () => {
    // The exchange acknowledges the cancel ({success:true}) — the `!refused`
    // path — but a rung partially filled in the race window right before the
    // cancel took. No adapter's cancelOrder response carries filledSize, so
    // this can only be discovered via a follow-up getOrder call; the old code
    // never made one and just deleted the order, silently losing the fill.
    const captured = [];
    const entryCancelled = [];
    const adapter = {
      cancelOrder: async () => ({ success: true }),
      getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.004, filledValue: 9.2, averageFilledPrice: 2300, totalFees: 0.01, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
      onEntryCancelled: (orderId) => entryCancelled.push(orderId),
    });
    restoreEntry(exec, 'entry-success-partial');

    const cancelled = await exec.cancelAllEntries();

    assert.equal(cancelled, 1, 'a successful cancel with a partial fill still counts as cancelled');
    assert.equal(captured.length, 1, 'the fill is routed through onFillDetected exactly once');
    assert.equal(captured[0].orderId, 'entry-success-partial');
    assert.equal(captured[0].status.isPartialFill, true);
    assert.equal(captured[0].status.filledSize, 0.004);
    assert.deepEqual(entryCancelled, ['entry-success-partial'], 'entry-cancel callback fires via the shared handler');
    assert.equal(exec.getPendingCounts().entries, 0, 'order dropped from tracking after the fill was routed');
  });

  it('routes a fill through onFillDetected when a SUCCESSFUL cancel is followed by a FILLED getOrder (rare eventual-consistency full fill)', async () => {
    // The exchange acks the cancel as successful, but a subsequent getOrder
    // check reports the order fully FILLED (eventual-consistency race). This
    // must be counted as a fill, not mislabeled "cancelled with a partial".
    const captured = [];
    const entryCancelled = [];
    const adapter = {
      cancelOrder: async () => ({ success: true }),
      getOrder: async () => ({ status: 'FILLED', completionPercentage: 100, filledSize: 0.1, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
      onEntryCancelled: (orderId) => entryCancelled.push(orderId),
    });
    restoreEntry(exec, 'entry-success-full');

    const cancelled = await exec.cancelAllEntries();

    assert.equal(cancelled, 0, 'a full fill discovered after a successful cancel ack is not a cancel');
    assert.equal(captured.length, 1, 'the fill is routed through onFillDetected');
    assert.equal(captured[0].orderId, 'entry-success-full');
    assert.equal(captured[0].status.status, 'FILLED');
    assert.equal(captured[0].status.filledSize, 0.1);
    assert.equal(captured[0].status.isPartialFill, undefined, 'a full fill is not flagged as partial');
    assert.deepEqual(entryCancelled, [], 'onEntryCancelled must NOT fire for a genuine fill');
    assert.equal(exec.getPendingCounts().entries, 0);
  });

  it('falls back to the partialFillTracker high-water mark when a SUCCESSFUL cancel\'s getOrder response omits filledSize (issue #674 self-review finding)', async () => {
    // Gemini can jump PARTIALLY_FILLED -> CANCELLED with the cancel-status
    // response omitting the cumulative filledSize (documented elsewhere in
    // this file for safeCancelOrder/handleCancelledOrder). The `!refused`
    // branch must route through handleCancelledOrder itself (not gate on
    // cancelledStatus.filledSize up front) so its existing partialFillTracker
    // fallback still applies here too.
    let phase = 'seed';
    const adapter = {
      cancelOrder: async () => ({ success: true }),
      getOrder: async () => phase === 'seed'
        ? { status: 'PARTIALLY_FILLED', filledSize: 0.006, completionPercentage: 60, side: 'BUY' }
        : { status: 'CANCELLED', filledSize: 0, side: 'BUY' },
    };
    const captured = [];
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });

    // Seed partialFillTracker via a partial-fill poll.
    restoreEntry(exec, 'entry-tracker-fallback');
    await exec.checkPendingOrderFills();
    assert.equal(captured.length, 1, 'seed poll fires the partial-fill callback');

    // Re-track the same order and cancel it successfully; the terminal
    // getOrder response reports filledSize 0, but the tracker still has 0.006.
    restoreEntry(exec, 'entry-tracker-fallback');
    phase = 'verify';
    const cancelled = await exec.cancelAllEntries();

    assert.equal(cancelled, 1);
    assert.equal(captured.length, 2, 'the tracked high-water mark is routed through onFillDetected on cancel');
    assert.equal(captured[1].status.filledSize, 0.006, 'falls back to the tracked value, not the terminal response\'s 0');
    assert.equal(captured[1].status.isPartialFill, true);
  });

  it('handles a thrown cancel by checking the order rather than blindly deleting', async () => {
    // A rejected cancel promise where the order turns out to have filled must
    // still route the fill.
    const captured = [];
    const adapter = {
      cancelOrder: async () => { throw new Error('network blip'); },
      getOrder: async () => ({ status: 'FILLED', completionPercentage: 100, filledSize: 0.1, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    restoreEntry(exec, 'entry-threw');

    const cancelled = await exec.cancelAllEntries();

    assert.equal(cancelled, 0);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].orderId, 'entry-threw');
    assert.equal(exec.getPendingCounts().entries, 0);
  });

  it('cancels only reactive entries — ladder rungs and TPs stay resting and tracked (issue #1028)', async () => {
    // The flash-move sweep reuses this primitive; the ladder exemption and
    // TP safety depend on its type filter.
    const cancelledIds = [];
    const adapter = {
      cancelOrder: async (orderId) => { cancelledIds.push(orderId); return { success: true }; },
      getOrder: async () => ({ status: 'CANCELLED', filledSize: 0, side: 'BUY' }),
    };
    const exec = createOrderExecutor('coinbase', baseConfig(), adapter, 'BTC-USDC', {});
    const placedAt = Date.now();
    exec.restorePendingOrder('e-1', { type: 'entry', price: 100, size: 1, sizeUsdc: 100, placedAt });
    exec.restorePendingOrder('l-1', { type: 'ladder_entry', price: 99, size: 1, sizeUsdc: 99, placedAt });
    exec.restorePendingOrder('tp-1', { type: 'body_tp', price: 110, size: 1, sizeUsdc: 110, placedAt });
    exec.restorePendingOrder('tp-2', { type: 'take_profit', price: 111, size: 1, sizeUsdc: 111, placedAt });

    assert.equal(await exec.cancelAllEntries(), 1);
    assert.deepEqual(cancelledIds, ['e-1']);
    assert.deepEqual(exec.getPendingOrdersList().map(o => o.orderId).sort(), ['l-1', 'tp-1', 'tp-2']);
  });
});

describe('getPendingCounts — ladder_entry visibility (issue #107 M5)', () => {
  const adapter = makeAdapter({ status: 'OPEN' });

  it('counts ladder_entry orders separately from entry orders', () => {
    const exec = createOrderExecutor('coinbase', baseConfig(), adapter, 'BTC-USDC', {});
    exec.restorePendingOrder('e-1', { type: 'entry', price: 100, size: 1, sizeUsdc: 100, placedAt: Date.now() });
    exec.restorePendingOrder('l-1', { type: 'ladder_entry', price: 99, size: 1, sizeUsdc: 99, placedAt: Date.now() });
    exec.restorePendingOrder('l-2', { type: 'ladder_entry', price: 98, size: 1, sizeUsdc: 98, placedAt: Date.now() });
    exec.restorePendingOrder('tp-1', { type: 'body_tp', price: 110, size: 1, sizeUsdc: 110, placedAt: Date.now() });

    const counts = exec.getPendingCounts();
    assert.equal(counts.entries, 1);
    assert.equal(counts.ladderEntries, 2, 'ladder rungs must be counted so reactive entries can detect them');
    assert.equal(counts.bodies, 1);
    assert.equal(counts.total, 4);
  });

  it('reports zero ladderEntries when only reactive entries rest', () => {
    const exec = createOrderExecutor('coinbase', baseConfig(), adapter, 'BTC-USDC', {});
    exec.restorePendingOrder('e-1', { type: 'entry', price: 100, size: 1, sizeUsdc: 100, placedAt: Date.now() });
    const counts = exec.getPendingCounts();
    assert.equal(counts.entries, 1);
    assert.equal(counts.ladderEntries, 0);
  });
});

describe('safeCancelOrder — surfaces cancelled-with-partials filledSize (issue #227)', () => {
  // safeCancelOrder is internal; exercise it via cancelBodyTpOrder / cancelTpOrder.
  // The `cancelOrder` returns {success:false} + `getOrder` reporting a terminal
  // CANCELLED status takes the fast reject-path branch (no poll timers).
  const makeCancelAdapter = (getOrderResult) => ({
    cancelOrder: async () => ({ success: false }),
    getOrder: async () => getOrderResult,
    placeLimitBuy: async () => { throw new Error('placeLimitBuy should not be called'); },
    placeLimitSell: async () => { throw new Error('placeLimitSell should not be called'); },
    getOrderFills: async () => [],
  });

  it('cancelBodyTpOrder surfaces the partial sold qty on a cancelled-with-partials TP', async () => {
    const adapter = makeCancelAdapter({ status: 'CANCELLED', filledSize: 0.003, side: 'SELL' });
    const exec = createOrderExecutor('coinbase', baseConfig(), adapter, 'BTC-USDC', {});
    exec.restoreBodyTpOrder('body-1', 'tp-1', 0.01, 51000);

    const result = await exec.cancelBodyTpOrder('body-1', 'tp-1');

    assert.equal(result.cancelled, true, 'a partially-filled-then-cancelled order still reports cancelled');
    assert.equal(result.filled, false);
    assert.equal(result.filledSize, 0.003, 'the sold quantity is surfaced directly');
  });

  for (const [status, expected] of [
    ['CANCELLED', { cancelled: true, filled: false, filledSize: 0.003, filledValue: 153, averageFilledPrice: 51000, totalFees: 0.02 }],
    ['FILLED', { cancelled: false, filled: true, filledSize: 0.003 }],
    ['OPEN', { cancelled: false, filled: false, filledSize: 0 }],
  ]) {
    it(`preserves the exact ${status} result and body-specific tracking`, async (t) => {
      // OPEN is refused, never settles and exhausts safeCancelOrder's 1s retry sleeps: run them virtually.
      const clock = useVirtualClock(t);
      const captured = [];
      const adapter = makeCancelAdapter({ status, filledSize: 0.003, filledValue: 153, averageFilledPrice: 51000, totalFees: 0.02, side: 'SELL' });
      const exec = createOrderExecutor('coinbase', baseConfig(), adapter, 'BTC-USDC', {
        onFillDetected: (id) => captured.push(id),
      });
      exec.restoreBodyTpOrder('body-shape', 'tp-shape', 0.01, 51000);
      assert.deepEqual(await clock.run(exec.cancelBodyTpOrder('body-shape')), expected);
      assert.equal(exec.isBodyTpOrder('tp-shape'), status === 'OPEN');
      assert.equal(exec.getPendingOrdersList().some(o => o.orderId === 'tp-shape'), status !== 'CANCELLED');
      if (status !== 'OPEN') {
        assert.deepEqual(await clock.run(exec.cancelBodyTpOrder('body-shape')), { cancelled: true, filled: false, filledSize: 0 });
        await exec.checkPendingOrderFills();
        assert.deepEqual(captured, status === 'FILLED' ? ['tp-shape'] : []);
      }
    });
  }

  it('cancelBodyTpOrder reports filledSize 0 on a clean cancel (guard is specific)', async () => {
    const adapter = makeCancelAdapter({ status: 'CANCELLED', filledSize: 0, side: 'SELL' });
    const exec = createOrderExecutor('coinbase', baseConfig(), adapter, 'BTC-USDC', {});
    exec.restoreBodyTpOrder('body-2', 'tp-2', 0.01, 51000);

    const result = await exec.cancelBodyTpOrder('body-2', 'tp-2');

    assert.equal(result.cancelled, true);
    assert.equal(result.filledSize, 0, 'a clean cancel surfaces no partial');
  });

  it('cancelBodyTpOrder falls back to the partialFillTracker high-water mark', async () => {
    // Gemini can jump PARTIALLY_FILLED → CANCELLED with the cancel-status
    // response omitting the cumulative filledSize. A prior fill-check poll set
    // the tracker; safeCancelOrder must fall back to it.
    let call = 0;
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => {
        call++;
        // First call: the fill-check poll observes a partial (seeds the tracker).
        // Second call: the cancel's status read reports CANCELLED with no size.
        return call === 1
          ? { status: 'PARTIALLY_FILLED', filledSize: 0.004, completionPercentage: 40, side: 'SELL' }
          : { status: 'CANCELLED', filledSize: 0, side: 'SELL' };
      },
      placeLimitBuy: async () => { throw new Error('nope'); },
      placeLimitSell: async () => { throw new Error('nope'); },
      getOrderFills: async () => [],
    };
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {});
    exec.restoreBodyTpOrder('body-3', 'tp-3', 0.02, 2400);

    await exec.checkPendingOrderFills(); // seeds partialFillTracker via the partial poll
    const result = await exec.cancelBodyTpOrder('body-3', 'tp-3');

    assert.equal(result.cancelled, true);
    assert.equal(result.filledSize, 0.004, 'falls back to the tracked high-water mark when status omits it');
  });

  const withImmediateTimeouts = async (run) => {
    const originalSetTimeout = global.setTimeout;
    global.setTimeout = (callback) => {
      queueMicrotask(callback);
      return 0;
    };
    try {
      return await run();
    } finally {
      global.setTimeout = originalSetTimeout;
    }
  };

  for (const status of ['CANCELLED', 'canceled', 'EXPIRED', 'failed']) {
    for (const acknowledged of [false, true]) {
      it(`resolves ${status} after ${acknowledged ? 'an acknowledged' : 'a refused'} cancel`, async () => {
        await withImmediateTimeouts(async () => {
          let getOrderCalls = 0;
          let cancelCalls = 0;
          const adapter = {
            cancelOrder: async () => { cancelCalls++; return { success: acknowledged }; },
            getOrder: async () => {
              getOrderCalls++;
              return {
                status,
                filledSize: 0.003,
                filledValue: 153,
                averageFilledPrice: 51000,
                totalFees: 0.02,
                side: 'SELL',
              };
            },
          };
          const exec = createOrderExecutor('coinbase', baseConfig(), adapter, 'BTC-USDC', {});
          exec.restoreBodyTpOrder('body-terminal', 'tp-terminal', 0.01, 51000);

          assert.deepEqual(await exec.cancelBodyTpOrder('body-terminal'), {
            cancelled: true,
            filled: false,
            filledSize: 0.003,
            filledValue: 153,
            averageFilledPrice: 51000,
            totalFees: 0.02,
          });
          assert.equal(exec.isBodyTpOrder('tp-terminal'), false);
          assert.equal(getOrderCalls, 1, 'terminal status should resolve on its first read');
          assert.equal(cancelCalls, 1, 'terminal status should avoid another cancel attempt');
        });
      });
    }
  }

  for (const status of ['CANCELED', 'EXPIRED', 'FAILED']) {
    for (const acknowledged of [false, true]) {
      it(`resolves zero-fill ${status} after ${acknowledged ? 'an acknowledged' : 'a refused'} cancel`, async () => {
        await withImmediateTimeouts(async () => {
          let getOrderCalls = 0;
          const adapter = {
            cancelOrder: async () => ({ success: acknowledged }),
            getOrder: async () => {
              getOrderCalls++;
              return { status, filledSize: 0, side: 'SELL' };
            },
          };
          const exec = createOrderExecutor('coinbase', baseConfig(), adapter, 'BTC-USDC', {});
          exec.restoreBodyTpOrder('body-zero', 'tp-zero', 0.01, 51000);

          assert.deepEqual(await exec.cancelBodyTpOrder('body-zero'), {
            cancelled: true,
            filled: false,
            filledSize: 0,
            filledValue: 0,
            averageFilledPrice: 0,
            totalFees: 0,
          });
          assert.equal(getOrderCalls, 1, 'terminal status should resolve on its first read');
        });
      });
    }
  }

  for (const acknowledged of [false, true]) {
    it(`keeps filled classification ahead of cancellation for ${acknowledged ? 'acknowledged' : 'refused'} cancels`, async () => {
      await withImmediateTimeouts(async () => {
        const adapter = {
          cancelOrder: async () => ({ success: acknowledged }),
          getOrder: async () => ({ status: 'EXPIRED', completionPercentage: 100, filledSize: 0.01, side: 'SELL' }),
        };
        const exec = createOrderExecutor('coinbase', baseConfig(), adapter, 'BTC-USDC', {});
        exec.restoreBodyTpOrder('body-filled', 'tp-filled', 0.01, 51000);

        assert.deepEqual(await exec.cancelBodyTpOrder('body-filled'), {
          cancelled: false,
          filled: true,
          filledSize: 0.01,
        });
        assert.equal(exec.getPendingOrdersList().some(order => order.orderId === 'tp-filled'), true);
      });
    });
  }

  for (const acknowledged of [false, true]) {
    it(`retains tracking for unresolved status after ${acknowledged ? 'acknowledged' : 'refused'} cancel`, async () => {
      await withImmediateTimeouts(async () => {
        const adapter = {
          cancelOrder: async () => ({ success: acknowledged }),
          getOrder: async () => ({ status: 'PENDING_CANCEL', filledSize: 0, side: 'SELL' }),
        };
        const exec = createOrderExecutor('coinbase', baseConfig(), adapter, 'BTC-USDC', {});
        exec.restoreBodyTpOrder('body-live', 'tp-live', 0.01, 51000);

        assert.deepEqual(await exec.cancelBodyTpOrder('body-live'), {
          cancelled: false,
          filled: false,
          filledSize: 0,
        });
        assert.equal(exec.isBodyTpOrder('tp-live'), true);
      });
    });
  }

  for (const statusResult of [
    { label: 'OPEN', value: { status: 'OPEN', filledSize: 0, side: 'SELL' } },
    { label: 'unknown', value: { status: 'MYSTERY', filledSize: 0, side: 'SELL' } },
    { label: 'missing', value: null },
    { label: 'failed read', error: new Error('status unavailable') },
  ]) {
    it(`keeps the order tracked after an acknowledged cancel with ${statusResult.label} status`, async () => {
      await withImmediateTimeouts(async () => {
        let getOrderCalls = 0;
        const adapter = {
          cancelOrder: async () => ({ success: true }),
          getOrder: async () => {
            getOrderCalls++;
            if (statusResult.error) throw statusResult.error;
            return statusResult.value;
          },
        };
        const exec = createOrderExecutor('coinbase', baseConfig(), adapter, 'BTC-USDC', {});
        exec.restoreBodyTpOrder('body-unknown', 'tp-unknown', 0.01, 51000);

        assert.deepEqual(await exec.cancelBodyTpOrder('body-unknown'), {
          cancelled: false,
          filled: false,
          filledSize: 0,
        });
        assert.equal(getOrderCalls, 6, 'unresolved status should exhaust the bounded verification reads');
        assert.equal(exec.getPendingOrdersList().some(order => order.orderId === 'tp-unknown'), true);
      });
    });
  }

  it('agrees with polling when the same zero-fill EXPIRED order is already off-book', async () => {
    const status = { status: 'EXPIRED', filledSize: 0, completionPercentage: 0, side: 'SELL' };
    const cancelExec = createOrderExecutor('coinbase', baseConfig(), {
      cancelOrder: async () => ({ success: true }),
      getOrder: async () => status,
    }, 'BTC-USDC', {});
    cancelExec.restoreBodyTpOrder('body-agreement', 'tp-agreement', 0.01, 51000);
    assert.deepEqual(await withImmediateTimeouts(() => cancelExec.cancelBodyTpOrder('body-agreement')), {
      cancelled: true,
      filled: false,
      filledSize: 0,
      filledValue: 0,
      averageFilledPrice: 0,
      totalFees: 0,
    });

    const pollExec = createOrderExecutor('coinbase', baseConfig(), { getOrder: async () => status }, 'BTC-USDC', {});
    pollExec.restorePendingOrder('tp-agreement', { type: 'body_tp', price: 51000, size: 0.01, sizeUsdc: 510, placedAt: Date.now() });
    const polled = await pollExec.checkPendingOrderFills();
    assert.equal(polled.cancelled, 1);
    assert.equal(pollExec.getPendingOrdersList().some(order => order.orderId === 'tp-agreement'), false);
  });
});

describe('order-executor placement paths — unknown-outcome reconciliation (issue #226 follow-up)', () => {
  // Coinbase throws this exact shape when a placement POST network-errors
  // after possibly reaching the exchange (src/adapters/coinbase/api.js).
  const unknownError = (clientOrderId) =>
    Object.assign(new Error('unknown order outcome'), { status: 'unknown', unknownOutcome: true, clientOrderId });

  const configFor = (over = {}) => ({
    entryOffsetBps: 10,
    entryMaxRetries: 3,
    tpUpdateThresholdPct: 0.5,
    orderStaleMs: 30000,
    cancelRateLimitMs: 0,
    maxOpenOrders: 20,
    ...over,
  });

  it('placeEntryBid adopts a reconciled order instead of retrying into a double-place', async (t) => {
    const clock = useVirtualClock(t); // placeEntryBid's fixed 750ms post-place verify delay
    let placeCalls = 0;
    const adapter = {
      placeLimitBuy: async () => { placeCalls++; throw unknownError('coid-entry-1'); },
      findOrderByClientOrderId: async () => ({ orderId: 'real-entry-1', status: 'OPEN' }),
      getOrder: async () => ({ status: 'OPEN', filledSize: 0 }), // immediate-cancel verify check
    };
    const exec = createOrderExecutor('coinbase', configFor(), adapter, 'BTC-USDC');

    const result = await clock.run(exec.placeEntryBid(1000, 100_000, 100_010));

    assert.equal(placeCalls, 1, 'must NOT re-place a possibly-executed entry bid');
    assert.equal(result.success, true);
    assert.equal(result.orderId, 'real-entry-1');
  });

  it('retries an expired empty bid with a fresh timer and settles its replacement on expiry', async (t) => {
    const clock = useVirtualClock(t);
    const cancelled = [];
    let placements = 0;
    let staleChecks = 0;
    let replacementExpired = false;
    const exec = createOrderExecutor('gemini', configFor(), {
      placeLimitBuy: async () => ({ success: true, orderId: `bid-${++placements}` }),
      getOrder: async id => ({ status: id === 'bid-1' || replacementExpired ? 'EXPIRED' : 'OPEN', filledSize: 0 }),
      getBidAsk: async () => ({ bid: 100, ask: 101 }),
    }, 'TEST-USD', {
      withStaleCheckFence: async run => { staleChecks++; await run(); },
      onEntryCancelled: id => cancelled.push(id),
    });
    const result = await clock.run(exec.placeEntryBid(50, 100, 101, 0, null, 2_000));
    assert.equal(result.orderId, 'bid-2');
    assert.deepEqual(exec.getPendingOrdersList().map(o => o.orderId), ['bid-2']);
    replacementExpired = true;
    await clock.advance(2_000);
    assert.equal(staleChecks, 1, 'only the replacement timer fires');
    assert.deepEqual(cancelled, ['bid-2']);
    assert.equal(exec.getPendingCounts().entries, 0);
    exec.clearTimers();
  });

  it('rejects empty expired ladder rungs and keeps executed rungs for booking', async (t) => {
    const clock = useVirtualClock(t);
    let placed = 0;
    let verifyingPlacement = true;
    const captured = [];
    const exec = createOrderExecutor('gemini', configFor(), {
      placeLimitBuy: async () => ({ success: true, orderId: `rung-${++placed}` }),
      getOrder: async id => ({ status: 'EXPIRED', side: 'buy', filledSize: id === 'rung-2' && verifyingPlacement ? 0.001 : 0 }),
    }, 'TEST-USD', { onFillDetected: (id, status) => captured.push([id, status.filledSize]) });
    const levels = [0, 1].map(index => ({ index, price: 100 - index, sizeUsdc: 10, assetQty: 0.1 }));
    const result = await clock.run(exec.placeLadderOrders(levels));
    assert.equal(result.failedCount, 1);
    assert.deepEqual(result.orders.map(o => o.orderId), ['rung-2']);
    assert.deepEqual(exec.getPendingOrdersList().map(o => o.orderId), ['rung-2']);
    verifyingPlacement = false;
    await exec.checkPendingOrderFills();
    assert.deepEqual(captured, [['rung-2', 0.001]]);
  });

  it('placeEntryBid rejects an invalid bid/ask before touching the exchange (#1336)', async () => {
    let placeCalls = 0;
    const adapter = { placeLimitBuy: async () => { placeCalls++; return { orderId: 'x' }; } };
    const exec = createOrderExecutor('coinbase', configFor(), adapter, 'BTC-USDC');
    for (const [bid, ask] of [[0, 0], [100, 0], [0, 100], [NaN, 100], [101, 100]]) {
      const result = await exec.placeEntryBid(1000, bid, ask);
      assert.equal(result.success, false);
      assert.equal(result.errorMessage, 'invalid bid/ask');
    }
    assert.equal(placeCalls, 0);
  });

  it('placeTakeProfitOrder adopts a reconciled order', async () => {
    let placeCalls = 0;
    const adapter = {
      placeLimitSell: async () => { placeCalls++; throw unknownError('coid-tp-1'); },
      findOrderByClientOrderId: async () => ({ orderId: 'real-tp-1', status: 'OPEN' }),
    };
    const exec = createOrderExecutor('coinbase', configFor(), adapter, 'BTC-USDC');

    const result = await exec.placeTakeProfitOrder(0.01, 105000, { forceUpdate: true });

    assert.equal(placeCalls, 1);
    assert.equal(result.success, true);
    assert.equal(result.orderId, 'real-tp-1');
  });

  it('placeBodyTpOrder adopts a reconciled order', async () => {
    let placeCalls = 0;
    const adapter = {
      placeLimitSell: async () => { placeCalls++; throw unknownError('coid-body-1'); },
      findOrderByClientOrderId: async () => ({ orderId: 'real-body-1', status: 'OPEN' }),
    };
    const exec = createOrderExecutor('coinbase', configFor(), adapter, 'BTC-USDC');

    const handedOff = [];
    const result = await exec.placeBodyTpOrder(0.01, 55000, 'body-x', undefined, {
      onAccepted: ({ orderId }) => { handedOff.push(orderId); },
    });

    assert.equal(placeCalls, 1);
    assert.equal(result.success, true);
    assert.equal(result.orderId, 'real-body-1');
    assert.deepEqual(handedOff, ['real-body-1'], 'the adopted order is handed to its body before the intent is released');
  });

  it('placeLadderOrders adopts a reconciled order for a ladder level', async () => {
    let placeCalls = 0;
    const adapter = {
      placeLimitBuy: async () => { placeCalls++; throw unknownError('coid-ladder-1'); },
      findOrderByClientOrderId: async () => ({ orderId: 'real-ladder-1', status: 'OPEN' }),
      getOrder: async () => ({ status: 'OPEN' }), // ladder's own immediate-cancel verify check
    };
    const exec = createOrderExecutor('coinbase', configFor(), adapter, 'BTC-USDC');

    const { orders, failedCount } = await exec.placeLadderOrders([
      { index: 0, price: 90000, sizeUsdc: 900, assetQty: 0.01 },
    ]);

    assert.equal(placeCalls, 1);
    assert.equal(failedCount, 0, 'a reconciled placement must not count as a failed ladder level');
    assert.equal(orders.length, 1);
    assert.equal(orders[0].orderId, 'real-ladder-1');
  });

  it('a genuinely-failed (non-reconcilable) unknown placement is reported as a clean failure, not blindly retried', async (t) => {
    const clock = useVirtualClock(t); // the reconcile lookup retries on its production delays
    let placeCalls = 0;
    const adapter = {
      placeLimitSell: async () => { placeCalls++; throw unknownError('coid-tp-2'); },
      findOrderByClientOrderId: async () => null, // never landed on the exchange
    };
    const exec = createOrderExecutor('coinbase', configFor(), adapter, 'BTC-USDC');

    const result = await clock.run(exec.placeTakeProfitOrder(0.01, 105000, { forceUpdate: true }));

    assert.equal(placeCalls, 1, 'placement attempted exactly once, never blind-retried');
    assert.equal(result.success, false);
  });
});

describe('scheduleStaleOrderTimeout — per-order adaptive stale timeout (issue #678)', () => {
  // Ported from the now-deleted refreshStaleOrders' equivalent test (issue
  // #678 Fix step 2): the per-order staleMs override must still take
  // precedence over the global regime-adjusted timeout on the LIVE path —
  // scheduleStaleOrderTimeout, scheduled once per order by placeEntryBid —
  // now that refreshStaleOrders (a redundant, never-called sweep of the same
  // logic) is gone.
  it('honors order.staleMs over the global regime-adjusted timeout', async (t) => {
    const clock = useVirtualClock(t);
    const cancelled = [];
    const cancelledIds = new Set();
    let placeCalls = 0;
    // Returning {success:false} from cancelOrder takes safeCancelOrder's
    // zero-delay refused-cancel branch, which reads getOrder once more
    // immediately and sees CANCELLED once cancelOrder has recorded the id —
    // same trick the original test used to avoid a real multi-second retry
    // sleep.
    const adapter = {
      placeLimitBuy: async () => ({ success: true, orderId: placeCalls++ === 0 ? 'adaptive-entry' : 'default-entry' }),
      cancelOrder: async (orderId) => { cancelledIds.add(orderId); cancelled.push(orderId); return { success: false }; },
      getOrder: async (orderId) => cancelledIds.has(orderId)
        ? { status: 'CANCELLED', filledSize: 0, completionPercentage: 0 }
        : { status: 'OPEN', filledSize: 0, completionPercentage: 0 },
      getOrderFills: async () => [],
      getBidAsk: async () => ({ bid: 30000, ask: 30010 }),
    };
    const exec = createOrderExecutor('coinbase', {
      entryOffsetBps: 10,
      entryMaxRetries: 3,
      orderStaleMs: 60_000, // unused — staleMs is passed per-call below
      cancelRateLimitMs: 0,
    }, adapter, 'ZZZ-TEST-678-adaptive', {});

    // A deep bid with a long per-order timeout — must NOT go stale within
    // this test's window. staleMs must exceed placeEntryBid's own fixed
    // 750ms immediate-cancel-verify delay for BOTH orders, or the stale
    // timer can race that verify's own getOrder call and be misread as an
    // immediate post-only rejection (a real, but unrelated, production edge
    // case — not what this test targets).
    const adaptive = await clock.run(exec.placeEntryBid(1000, 30000, 30010, 0, null, 3000));
    assert.equal(adaptive.success, true);
    // A tight bid with a short (but still >750ms) per-order timeout.
    const short = await clock.run(exec.placeEntryBid(1000, 30000, 30010, 0, null, 900));
    assert.equal(short.success, true);

    // Both placeEntryBid calls together already waited ~1500ms (750ms verify
    // each) since the short order was placed at the ~750ms mark — wait past
    // its 900ms stale window (and the zero-delay refused-cancel round trip)
    // without approaching the long order's 3000ms window.
    await clock.advance(500);

    assert.deepStrictEqual(cancelled, ['default-entry'], 'only the short-staleMs order is cancelled');
    assert.equal(exec.getPendingCounts().entries, 1, 'the long-staleMs order stays resting');

    exec.clearTimers();
  });
});

describe('scheduleStaleOrderTimeout — refused cancel during stale check (issue #674)', () => {
  // scheduleStaleOrderTimeout is internal (scheduled by placeEntryBid); it is
  // exercised here through the public placeEntryBid entry point with a short
  // per-order staleMs, using a real (short) timer — same approach as the
  // issue's own reproduction script.
  it('routes a fill through onFillDetected — not onEntryCancelled — when the stale-timeout cancel is refused because the order already filled', async (t) => {
    const clock = useVirtualClock(t);
    let getOrderCalls = 0;
    const filledStatus = {
      status: 'FILLED', filledSize: 0.01, completionPercentage: 100,
      side: 'BUY', filledValue: 300, averageFilledPrice: 30000, totalFees: 0.5,
    };
    const adapter = {
      placeLimitBuy: async () => ({ success: true, orderId: 'stale-entry-1' }),
      // Cancel is refused — the canonical reason (per #209 A) is that the
      // order already filled.
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => {
        getOrderCalls++;
        // First read is the stale-timeout's own snapshot (still resting).
        // Every read after that (safeCancelOrder's refused-cancel check, and
        // placeEntryBid's own immediate-cancel verify at +750ms) sees the fill.
        return getOrderCalls === 1
          ? { status: 'OPEN', filledSize: 0, completionPercentage: 0 }
          : filledStatus;
      },
      getOrderFills: async () => [],
      getBidAsk: async () => ({ bid: 30000, ask: 30010 }),
    };

    const captured = [];
    const entryCancelled = [];
    const exec = createOrderExecutor('coinbase', {
      entryOffsetBps: 10,
      entryMaxRetries: 3,
      orderStaleMs: 60_000, // unused — staleMs is passed per-call below
      cancelRateLimitMs: 0,
    }, adapter, 'ZZZ-TEST-674', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
      onEntryCancelled: (orderId) => entryCancelled.push(orderId),
    });

    const staleMs = 60; // short stale window; the virtual clock passes it during the 750ms verify
    const result = await clock.run(exec.placeEntryBid(1000, 30000, 30010, 0, null, staleMs));
    assert.equal(result.success, true);

    // placeEntryBid's own fixed 750ms immediate-cancel verify delay is well
    // past the 60ms stale timeout, so by the time it resolves the stale-timer
    // callback (refused cancel → filled) has already run to completion.
    assert.equal(captured.length, 1, 'the fill is routed through onFillDetected');
    assert.equal(captured[0].orderId, 'stale-entry-1');
    assert.equal(captured[0].status.side, 'buy');
    assert.equal(captured[0].status.filledSize, 0.01);
    assert.ok(captured[0].status.placedAt > 0, 'placedAt propagated for fill-time');
    assert.deepEqual(entryCancelled, [], 'a filled order is not an entry-cancellation');
    assert.equal(exec.getPendingCounts().entries, 0, 'order dropped from tracking after the fill was routed');

    exec.clearTimers();
  });

  it('keeps the order tracked when the stale-timeout cancel is neither filled nor cancelled (ack\'d but never settled)', async (t) => {
    const clock = useVirtualClock(t);
    // cancelOrder is refused and getOrder never converges to a terminal
    // state — safeCancelOrder exhausts its ack-retry budget and returns
    // {cancelled:false, filled:false}. The old raw-cancel code would have
    // dropped the order from tracking unconditionally; it must now stay
    // tracked for the polling backstop instead.
    const adapter = {
      placeLimitBuy: async () => ({ success: true, orderId: 'stale-entry-unresolved' }),
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'OPEN', filledSize: 0, completionPercentage: 0 }),
      getOrderFills: async () => [],
      getBidAsk: async () => ({ bid: 30000, ask: 30010 }),
    };

    const captured = [];
    const entryCancelled = [];
    const exec = createOrderExecutor('coinbase', {
      entryOffsetBps: 10,
      entryMaxRetries: 3,
      orderStaleMs: 60_000,
      cancelRateLimitMs: 0,
    }, adapter, 'ZZZ-TEST-674-3', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
      onEntryCancelled: (orderId) => entryCancelled.push(orderId),
    });

    const staleMs = 60;
    const result = await clock.run(exec.placeEntryBid(1000, 30000, 30010, 0, null, staleMs));
    assert.equal(result.success, true);

    // safeCancelOrder's refused-cancel path retries maxAckRetries(=2) times
    // with a 1s sleep between attempts before giving up — wait past that,
    // on top of the 750ms placeEntryBid already waited.
    await clock.advance(2500);

    assert.equal(captured.length, 0, 'no fill to route');
    assert.deepEqual(entryCancelled, [], 'not a confirmed cancellation either');
    assert.equal(exec.getPendingCounts().entries, 1, 'order stays tracked for the polling backstop');

    exec.clearTimers();
  });

  it('clears the partialFillTracker entry on a refused-because-filled cancel, not just pendingOrders (issue #674 codex review finding, ported to the live path by issue #678)', async (t) => {
    const clock = useVirtualClock(t);
    // Ported from the now-deleted refreshStaleOrders' equivalent test (issue
    // #678 Fix step 2) onto scheduleStaleOrderTimeout, the only live path
    // left that reaches this branch. Reuse the SAME orderId across two
    // unrelated episodes to detect a leak: seed partialFillTracker via a
    // PARTIALLY_FILLED poll, let the refused-cancel-because-filled branch
    // run (which must clear the tracker as well as pendingOrders), then
    // restore a fresh order under the same id and confirm a later clean
    // cancel does NOT fall back to the stale high-water mark from the first
    // episode.
    const orderId = 'order-tracker-reuse-678';
    const captured = [];
    const adapter = {
      placeLimitBuy: async () => ({ success: true, orderId }),
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'PARTIALLY_FILLED', filledSize: 0.05, completionPercentage: 50, side: 'BUY' }), // phase 'seed' default
      getOrderFills: async () => [],
      getBidAsk: async () => ({ bid: 30000, ask: 30010 }),
    };
    const exec = createOrderExecutor('coinbase', {
      entryOffsetBps: 10,
      entryMaxRetries: 3,
      orderStaleMs: 60_000,
      cancelRateLimitMs: 0,
    }, adapter, 'ZZZ-TEST-678-tracker', {
      onFillDetected: (orderId2, status) => captured.push({ orderId: orderId2, status }),
    });

    // 1. Seed the tracker with a partial-fill poll.
    exec.restorePendingOrder(orderId, { type: 'entry', price: 2300, size: 0.1, sizeUsdc: 230, placedAt: Date.now() });
    await exec.checkPendingOrderFills();
    assert.equal(captured.length, 1, 'seed poll fires the partial-fill callback');

    // 2. Refused-cancel-because-filled via a real short-staleMs timer: first
    // read OPEN (the stale-timeout's own snapshot), then FILLED (every read
    // after — safeCancelOrder's refused-cancel check, and placeEntryBid's own
    // 750ms immediate-cancel verify) — lands in scheduleStaleOrderTimeout's
    // cancelResult.filled branch, which must also clear partialFillTracker.
    let getOrderCallsInPhase = 0;
    adapter.getOrder = async () => {
      getOrderCallsInPhase++;
      return getOrderCallsInPhase === 1
        ? { status: 'OPEN', filledSize: 0, completionPercentage: 0, side: 'BUY' }
        : { status: 'FILLED', filledSize: 0.1, completionPercentage: 100, side: 'BUY', filledValue: 230, averageFilledPrice: 2300, totalFees: 0.05 };
    };
    const result = await clock.run(exec.placeEntryBid(1000, 30000, 30010, 0, null, 60));
    assert.equal(result.success, true);
    assert.equal(captured.length, 2, 'the refused-because-filled cancel also fires onFillDetected');

    // 3. Restore a FRESH order under the same id and force a clean cancel
    // with filledSize 0 — if the tracker leaked the 0.05 from step 1, this
    // would incorrectly report a partial fill.
    exec.restorePendingOrder(orderId, { type: 'entry', price: 2300, size: 0.1, sizeUsdc: 230, placedAt: Date.now() });
    adapter.getOrder = async () => ({ status: 'CANCELLED', filledSize: 0, side: 'BUY' });
    await exec.checkPendingOrderFills();

    assert.equal(captured.length, 2, 'no stale partialFillTracker leak — the clean cancel must not fire onFillDetected a third time');

    exec.clearTimers();
  });
});

describe('cancelAllLadderOrders — partial fill during a successful cancel (issue #674)', () => {
  const restoreLadder = (exec, orderId, ladderIndex = 0) =>
    exec.restorePendingOrder(orderId, {
      type: 'ladder_entry', price: 51000 - ladderIndex * 100, size: 0.01, sizeUsdc: 510,
      ladderIndex, placedAt: Date.now(),
    });

  it('routes a partial fill through onFillDetected when the cancel is honored with filledSize > 0', async () => {
    // A ladder rung cancels cleanly (the exchange honors it), but part of it
    // filled in the race window before the cancel took. The old code checked
    // only `result.cancelled` and dropped tracking with a bare delete,
    // silently losing that bought asset (no body, no TP).
    // cancelOrder resolves {success:false} (the refused-cancel fast path
    // safeCancelOrder takes without any polling delay) with getOrder already
    // reporting the terminal CANCELLED-with-partial state — the same shape a
    // genuinely-honored cancel resolves to once safeCancelOrder verifies it.
    const captured = [];
    const entryCancelled = [];
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.004, filledValue: 204, averageFilledPrice: 51000, totalFees: 0.01, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
      onEntryCancelled: (orderId) => entryCancelled.push(orderId),
    });
    restoreLadder(exec, 'ladder-partial');

    const result = await exec.cancelAllLadderOrders();

    assert.equal(result.cancelled, 1, 'a genuine cancel still counts as cancelled');
    assert.equal(result.partialFills, 1, 'the partial fill is reported back to the caller');
    assert.deepEqual(result.partialFillOrderIds, ['ladder-partial'], 'which rung filled mid-cancel (issue #711)');
    assert.ok(Math.abs(result.partialFillsCost - 204.01) < 1e-9, 'quote spent = filledValue + fees, for rebuildLadder\'s balance clamp (issue #711)');
    assert.equal(result.remainingTracked, 0);
    assert.equal(captured.length, 1, 'partial fill routed through onFillDetected before dropping tracking');
    assert.equal(captured[0].orderId, 'ladder-partial');
    assert.equal(captured[0].status.isPartialFill, true);
    assert.equal(captured[0].status.filledSize, 0.004);
    assert.equal(captured[0].status.side, 'buy');
    assert.deepEqual(entryCancelled, ['ladder-partial'], 'entry-cancel callback still fires for the ladder rung');
  });

  it('skips onFillDetected on a clean cancel with zero fill (guard is specific)', async () => {
    const captured = [];
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'CANCELLED', filledSize: 0, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    restoreLadder(exec, 'ladder-clean');

    const result = await exec.cancelAllLadderOrders();

    assert.equal(result.cancelled, 1);
    assert.equal(result.partialFills, 0);
    assert.deepEqual(result.partialFillOrderIds, []);
    assert.equal(result.partialFillsCost, 0);
    assert.deepEqual(result.unbookedFills, []);
    assert.equal(captured.length, 0);
  });

  it('awaits the fill callback before returning, so a synchronous caller (resetCycle) never resets state ahead of it (issue #674 review finding)', async () => {
    // resetCycle/rebuildLadder/cancelLadder all `await cancelAllLadderOrders()`
    // and then immediately reset cycle-scoped state (and, in the real engine,
    // call fillLedger.startNewCycle()). If the partial-fill callback were
    // fire-and-forget, that reset could race ahead of the fill actually being
    // booked, silently attributing it to the wrong cycle. Simulate a slow
    // (but eventually completing) onFillDetected and assert
    // cancelAllLadderOrders does not resolve until it has.
    let onFillDetectedResolved = false;
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.004, filledValue: 204, averageFilledPrice: 51000, totalFees: 0.01, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
      onFillDetected: async () => {
        await new Promise(r => setTimeout(r, 50));
        onFillDetectedResolved = true;
      },
    });
    restoreLadder(exec, 'ladder-await-check');

    const result = await exec.cancelAllLadderOrders();

    assert.equal(onFillDetectedResolved, true, 'cancelAllLadderOrders must not resolve before the async fill callback completes');
    assert.equal(result.partialFills, 1);
  });

  it('reports the unbooked spend of a rung that filled completely during the cancel (issue #711)', async () => {
    // A FILLED rung is left tracked for polling to book, so no body carries
    // its cost yet — rebuildLadder has to reserve it from the return value.
    const captured = [];
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'FILLED', filledSize: 0.01, filledValue: 510, averageFilledPrice: 51000, totalFees: 0.5, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
      onFillDetected: (orderId, status) => captured.push({ orderId, status }),
    });
    restoreLadder(exec, 'ladder-full');

    const result = await exec.cancelAllLadderOrders();

    assert.equal(result.cancelled, 0);
    assert.equal(result.partialFills, 0);
    assert.equal(result.partialFillsCost, 0, 'nothing was booked during the sweep');
    assert.equal(result.unbookedFills.length, 1);
    assert.equal(result.unbookedFills[0].orderId, 'ladder-full');
    assert.ok(Math.abs(result.unbookedFills[0].cost - 510.5) < 1e-9, `unbooked spend = filledValue + fees, got ${result.unbookedFills[0].cost}`);
    assert.equal(result.unbookedFills[0].filledSize, 0.01);
    assert.ok(Math.abs(result.unbookedFills[0].unitCost - 51050) < 1e-6, `per-unit bound = max(avg, limit) + fee/unit, got ${result.unbookedFills[0].unitCost}`);
    assert.equal(result.remainingTracked, 1, 'left tracked for polling to book');
    assert.equal(captured.length, 0);
    exec.clearTimers();
  });

  it('costs only the part of a cancel-time fill not already booked as a polled partial (issue #711)', async () => {
    // Polling already saw (and booked) 0.004 of this rung; the cancel reports
    // the cumulative 0.006. Only the new 0.002 tranche is spend the caller's
    // balance/allocation snapshots have not seen.
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'PARTIALLY_FILLED', filledSize: 0.004, filledValue: 204, averageFilledPrice: 51000, totalFees: 0, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', { onFillDetected: async () => {} });
    restoreLadder(exec, 'ladder-prorate');
    await exec.checkPendingOrderFills();
    adapter.getOrder = async () => ({ status: 'CANCELLED', filledSize: 0.006, filledValue: 306, averageFilledPrice: 51000, totalFees: 0.6, side: 'BUY' });

    const result = await exec.cancelAllLadderOrders();

    assert.equal(result.partialFills, 1);
    assert.ok(Math.abs(result.partialFillsCost - 306.6 / 3) < 1e-9, `only the unbooked third, got ${result.partialFillsCost}`);
    exec.clearTimers();
  });

  it('keeps an in-flight polled partial in the sweep cost and returns a deployed-cap reservation', async () => {
    let releaseBooking;
    const booking = new Promise(resolve => { releaseBooking = resolve; });
    let recordedSize = 0;
    let callbackStarted = false;
    let status = { status: 'PARTIALLY_FILLED', filledSize: 0.004, filledValue: 204, averageFilledPrice: 51000, totalFees: 0.01, side: 'BUY' };
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => status,
    };
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
      getRecordedSizeForOrder: () => recordedSize,
      onFillDetected: (_orderId, fillStatus) => {
        if (fillStatus.status === 'PARTIALLY_FILLED') {
          callbackStarted = true;
          return booking;
        }
      },
    });
    restoreLadder(exec, 'ladder-inflight-partial');

    await exec.checkPendingOrderFills();
    assert.equal(callbackStarted, true, 'the partial booking callback has started but is not committed');
    status = { status: 'CANCELLED', filledSize: 0.004, filledValue: 204, averageFilledPrice: 51000, totalFees: 0.01, side: 'BUY' };

    const result = await exec.cancelAllLadderOrders();

    assert.ok(Math.abs(result.partialFillsCost - 204.01) < 1e-9, 'the poller high-water mark is not treated as booked');
    assert.deepEqual(result.partialFillReservations, [{ orderId: 'ladder-inflight-partial', filledSize: 0.004, unitCost: 51002.5 }]);
    releaseBooking();
    exec.clearTimers();
  });

  it('never costs the new tranche below the rung\'s limit price when the earlier one filled cheaper (issue #711)', async () => {
    // Earlier 0.004 filled at 50000 ($200); the remaining 0.002 at the 51000
    // limit ($102). Size-prorating the cumulative $302 would say $100.67.
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'PARTIALLY_FILLED', filledSize: 0.004, filledValue: 200, averageFilledPrice: 50000, totalFees: 0, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', { onFillDetected: async () => {} });
    restoreLadder(exec, 'ladder-cheap-first'); // limit 51000
    await exec.checkPendingOrderFills();
    adapter.getOrder = async () => ({ status: 'FILLED', filledSize: 0.006, filledValue: 302, averageFilledPrice: 50333.33, totalFees: 0, side: 'BUY' });

    const result = await exec.cancelAllLadderOrders();

    assert.equal(result.unbookedFills.length, 1);
    assert.ok(Math.abs(result.unbookedFills[0].cost - 102) < 1e-9, `bounded by 0.002 @ the 51000 limit, got ${result.unbookedFills[0].cost}`);
    assert.equal(result.unbookedFills[0].unitCost, 51000, 'the limit price bounds the per-unit cost too');
    exec.clearTimers();
  });

  it('drops tracking BEFORE awaiting a slow fill callback, not after (issue #674 codex review finding)', async () => {
    // handleCancelledOrder is now awaitable so cancelAllLadderOrders can wait
    // for the fill to fully book, but that must not delay when the order
    // leaves pendingOrders: a concurrent sweep (another checkPendingOrderFills
    // pass, or a second stale timer) reads pendingOrders synchronously, and
    // if the order were still tracked while a slow fill/TP-placement callback
    // is in flight, that concurrent pass could rediscover the same
    // "cancelled" order and re-run this same booking a second time. Assert
    // the order is already gone from pendingOrders WHILE the callback is
    // still running, not only after it resolves.
    let trackedDuringCallback = null;
    const adapter = {
      cancelOrder: async () => ({ success: false }),
      getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.004, filledValue: 204, averageFilledPrice: 51000, totalFees: 0.01, side: 'BUY' }),
    };
    const exec = createOrderExecutor('gemini', baseConfig(), adapter, 'ETH-USD', {
      onFillDetected: async () => {
        // Sample pendingOrders state from INSIDE the callback — this runs
        // while cancelAllLadderOrders' await is still pending.
        trackedDuringCallback = exec.getPendingCounts().ladderEntries;
        await new Promise(r => setTimeout(r, 20));
      },
    });
    restoreLadder(exec, 'ladder-drop-before-await');

    await exec.cancelAllLadderOrders();

    assert.equal(trackedDuringCallback, 0, 'order must already be untracked while the fill callback is still in flight');
  });
});

describe('isTrackedTpOrder — legacy core TP ownership (issue #672)', () => {
  it('is true for the active/pending take_profit and stays true after the fill settles it', async () => {
    const exec = createOrderExecutor('gemini', baseConfig(), makeAdapter({ status: 'OPEN' }), 'ETH-USD', {});
    exec.restorePendingOrder('tp-core', { type: 'take_profit', price: 2400, size: 0.1, sizeUsdc: 240, placedAt: Date.now() });
    assert.equal(exec.isTrackedTpOrder('tp-core'), true);
    exec.handleOrderFill('tp-core');
    assert.equal(exec._test.getActiveTpOrderId(), null, 'fill cleared the active TP');
    assert.equal(exec.isTrackedTpOrder('tp-core'), true, 'recently-settled take_profit still counts as the engine\'s own TP');
  });

  it('is false for foreign orders, body TPs, and entries', () => {
    const exec = createOrderExecutor('gemini', baseConfig(), makeAdapter({ status: 'OPEN' }), 'ETH-USD', {});
    exec.restorePendingOrder('body-tp', { type: 'body_tp', price: 2400, size: 0.1, sizeUsdc: 240, placedAt: Date.now() });
    exec.handleOrderFill('body-tp');
    exec.markSettled('entry-1', 'entry');
    assert.equal(exec.isTrackedTpOrder('manual-1'), false);
    assert.equal(exec.isTrackedTpOrder('body-tp'), false);
    assert.equal(exec.isTrackedTpOrder('entry-1'), false);
    assert.equal(exec.isTrackedTpOrder(null), false);
  });
});

describe('entry admission — stop/close fences pending entry dispatch (issue #1009)', () => {
  const configFor = () => ({
    entryOffsetBps: 10,
    entryMaxRetries: 3,
    orderStaleMs: 30000,
    cancelRateLimitMs: 0,
    maxOpenOrders: 20,
  });
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };
  const tick = () => new Promise((r) => setImmediate(r));

  it('placeEntryBid submits nothing when admission is already closed', async () => {
    let placeCalls = 0;
    const adapter = { placeLimitBuy: async () => { placeCalls++; return { success: true, orderId: 'x' }; } };
    const exec = createOrderExecutor('coinbase', configFor(), adapter, 'BTC-USDC');

    const result = await exec.placeEntryBid(1000, 100_000, 100_010, 0, null, null, { isAdmitted: () => false });

    assert.equal(placeCalls, 0);
    assert.equal(result.success, false);
    assert.equal(result.notAdmitted, true);
    assert.equal(exec.getPendingCounts().entries, 0);
  });

  it('a post-only retry is not dispatched once admission closes while fresh prices are fetched', async () => {
    let placeCalls = 0;
    let admitted = true;
    const prices = deferred();
    const adapter = {
      placeLimitBuy: async () => { placeCalls++; return { success: false, errorMessage: 'INVALID_LIMIT_PRICE_POST_ONLY' }; },
      getBidAsk: () => prices.promise,
    };
    const exec = createOrderExecutor('coinbase', configFor(), adapter, 'BTC-USDC');

    const pending = exec.placeEntryBid(1000, 100_000, 100_010, 0, null, null, { isAdmitted: () => admitted });
    await tick();
    assert.equal(placeCalls, 1, 'first attempt was dispatched while admitted');
    admitted = false; // stop()/close() lands during the retry's price fetch
    prices.resolve({ bid: 99_000, ask: 99_010 });
    const result = await pending;

    assert.equal(placeCalls, 1, 'the retry must not reach the exchange');
    assert.equal(result.notAdmitted, true);
  });

  it('an order already dispatched when admission closes is still tracked', async (t) => {
    const clock = useVirtualClock(t);
    let admitted = true;
    const placed = deferred();
    const adapter = {
      placeLimitBuy: () => placed.promise,
      getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
    };
    const exec = createOrderExecutor('coinbase', configFor(), adapter, 'BTC-USDC');

    const pending = exec.placeEntryBid(1000, 100_000, 100_010, 0, null, null, { isAdmitted: () => admitted });
    await tick();
    admitted = false; // closes while the exchange response is in flight
    placed.resolve({ success: true, orderId: 'accepted-1' });
    const result = await clock.run(pending);

    assert.equal(result.success, true, 'an accepted order is never discarded');
    assert.equal(result.orderId, 'accepted-1');
    assert.equal(exec.getPendingCounts().entries, 1, 'the accepted bid stays tracked for fills/reconciliation');
    exec.clearTimers();
  });

  it('placeLadderOrders stops dispatching rungs once admission closes, keeping placed rungs tracked', async () => {
    const placed = [];
    let admitted = true;
    const adapter = {
      placeLimitBuy: async (_productId, _size, price) => {
        placed.push(price);
        if (placed.length === 2) admitted = false; // stop()/close() lands between rungs
        return { success: true, orderId: `rung-${placed.length}` };
      },
      getOrder: async () => ({ status: 'OPEN' }),
    };
    const exec = createOrderExecutor('coinbase', configFor(), adapter, 'BTC-USDC');

    const result = await exec.placeLadderOrders([
      { index: 0, price: 99_000, sizeUsdc: 100, assetQty: 0.001 },
      { index: 1, price: 98_000, sizeUsdc: 100, assetQty: 0.001 },
      { index: 2, price: 97_000, sizeUsdc: 100, assetQty: 0.001 },
      { index: 3, price: 96_000, sizeUsdc: 100, assetQty: 0.001 },
    ], { isAdmitted: () => admitted });

    assert.deepEqual(placed, [99_000, 98_000], 'no rung is dispatched after admission closes');
    assert.equal(result.notAdmitted, true);
    assert.equal(result.failedCount, 0, 'unplaced rungs are not exchange failures');
    assert.deepEqual(result.orders.map((o) => o.orderId), ['rung-1', 'rung-2']);
    assert.equal(exec.getPendingCounts().ladderEntries, 2, 'rungs placed before the close stay tracked');
  });

  it('without an admission predicate, placement is unchanged', async () => {
    let placeCalls = 0;
    const adapter = {
      placeLimitBuy: async () => { placeCalls++; return { success: true, orderId: `o-${placeCalls}` }; },
      getOrder: async () => ({ status: 'OPEN' }),
    };
    const exec = createOrderExecutor('coinbase', configFor(), adapter, 'BTC-USDC');
    const result = await exec.placeLadderOrders([
      { index: 0, price: 99_000, sizeUsdc: 100, assetQty: 0.001 },
      { index: 1, price: 98_000, sizeUsdc: 100, assetQty: 0.001 },
    ]);
    assert.equal(placeCalls, 2);
    assert.equal(result.notAdmitted, undefined);
  });
});

describe('stale-timeout cancel of restored and partially filled entry bids', () => {
  // Controlled clock: setTimeout and Date are mocked so the remaining-window
  // arithmetic is exact and nothing really sleeps. setImmediate stays real and
  // is used to drain the promise chain after each tick.
  const NOW = 1_700_000_000_000;
  const drain = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };

  afterEach(() => mock.timers.reset());

  /** Adapter whose cancel is refused (zero-delay path) and whose getOrder then reports CANCELLED. */
  const makeStaleAdapter = (restingStatus, cancelledStatus = { status: 'CANCELLED', filledSize: 0, completionPercentage: 0 }) => {
    const cancelled = new Set();
    const cancelCalls = [];
    return {
      cancelCalls,
      getOrder: async (id) => (cancelled.has(id) ? cancelledStatus : restingStatus),
      cancelOrder: async (id) => { cancelled.add(id); cancelCalls.push(id); return { success: false }; },
      placeLimitBuy: async () => { throw new Error('placeLimitBuy should not be called'); },
      getOrderFills: async () => [],
    };
  };

  const restoreEntry = (exec, orderId, ageMs) => exec.restorePendingOrder(orderId, {
    type: 'entry', price: 30000, size: 0.1, sizeUsdc: 3000, placedAt: Date.now() - ageMs,
  });

  it('arms the REMAINING stale window for a restored entry and cancels it when it elapses', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
    const adapter = makeStaleAdapter({ status: 'OPEN', filledSize: 0, completionPercentage: 0, side: 'BUY' });
    const exec = createOrderExecutor('coinbase', baseConfig(), adapter, 'BTC-USDC', {});

    restoreEntry(exec, 'restored-1', 50_000); // 60s window, 50s already elapsed → 10s left

    mock.timers.tick(9_000);
    await drain();
    assert.deepEqual(adapter.cancelCalls, [], 'not cancelled before its window elapses');

    mock.timers.tick(1_000);
    await drain();
    assert.deepEqual(adapter.cancelCalls, ['restored-1'], 'cancelled once the remaining window elapsed');
    assert.equal(exec.getPendingCounts().entries, 0, 'no longer blocks new reactive entries');
    exec.clearTimers();
  });

  it('arms the remainder of the entry\'s saved adaptive staleMs, not the global window, for a restored entry', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
    const adapter = makeStaleAdapter({ status: 'OPEN', filledSize: 0, completionPercentage: 0, side: 'BUY' });
    const exec = createOrderExecutor('coinbase', baseConfig(), adapter, 'BTC-USDC', {});

    // 300s adaptive window with 50s elapsed: 250s left, well past the 60s global window.
    exec.restorePendingOrder('restored-deep', {
      type: 'entry', price: 30000, size: 0.1, sizeUsdc: 3000, placedAt: Date.now() - 50_000, staleMs: 300_000,
    });

    mock.timers.tick(100_000);
    await drain();
    assert.deepEqual(adapter.cancelCalls, [], 'the global 60s window must not cancel a deeper bid early');

    mock.timers.tick(149_000);
    await drain();
    assert.deepEqual(adapter.cancelCalls, [], 'still inside the saved window');

    mock.timers.tick(1_000);
    await drain();
    assert.deepEqual(adapter.cancelCalls, ['restored-deep'], 'cancelled when the saved window elapses');
    exec.clearTimers();
  });

  it('gives an already-overdue restored entry a short grace period instead of cancelling instantly', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
    const adapter = makeStaleAdapter({ status: 'OPEN', filledSize: 0, completionPercentage: 0, side: 'BUY' });
    const exec = createOrderExecutor('coinbase', baseConfig(), adapter, 'BTC-USDC', {});

    restoreEntry(exec, 'restored-overdue', 3 * 60 * 60_000);

    mock.timers.tick(4_000);
    await drain();
    assert.deepEqual(adapter.cancelCalls, [], 'startup gets a grace period to book offline partials');

    mock.timers.tick(1_000);
    await drain();
    assert.deepEqual(adapter.cancelCalls, ['restored-overdue']);
    exec.clearTimers();
  });

  it('does not postpone the timer when the same entry is restored again (reconcile re-arm)', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
    const adapter = makeStaleAdapter({ status: 'OPEN', filledSize: 0, completionPercentage: 0, side: 'BUY' });
    const exec = createOrderExecutor('coinbase', baseConfig(), adapter, 'BTC-USDC', {});

    restoreEntry(exec, 'restored-twice', 50_000);
    mock.timers.tick(6_000);
    restoreEntry(exec, 'restored-twice', 56_000);
    mock.timers.tick(4_000);
    await drain();

    assert.deepEqual(adapter.cancelCalls, ['restored-twice'], 'cancelled exactly once, on the original schedule');
    exec.clearTimers();
  });

  for (const [label, resting] of [
    ['PARTIALLY_FILLED', { status: 'PARTIALLY_FILLED', filledSize: 0.04, completionPercentage: 40, side: 'BUY' }],
    ['OPEN with completionPercentage > 0 (Coinbase)', { status: 'OPEN', filledSize: 0.04, completionPercentage: 40, side: 'BUY' }],
  ]) {
    it(`cancels a partially filled entry at its stale timeout and books the partial — ${label}`, async () => {
      mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
      const adapter = makeStaleAdapter(resting, { status: 'CANCELLED', filledSize: 0.04, completionPercentage: 40, side: 'BUY' });
      const captured = [];
      const exec = createOrderExecutor('coinbase', baseConfig(), adapter, 'BTC-USDC', {
        onFillDetected: (orderId, status) => captured.push({ orderId, status }),
      });

      restoreEntry(exec, 'partial-stale', 50_000);
      mock.timers.tick(10_000);
      await drain();

      assert.deepEqual(adapter.cancelCalls, ['partial-stale']);
      assert.equal(captured.length, 1, 'the filled portion is routed through onFillDetected');
      assert.equal(captured[0].status.isPartialFill, true);
      assert.equal(captured[0].status.filledSize, 0.04);
      assert.equal(exec.getPendingCounts().entries, 0, 'the resting remainder no longer blocks new entries');
      exec.clearTimers();
    });
  }
});

describe('getOrder lookup failures are logged, not swallowed', () => {
  it('still treats a failing getOrder as unknown (order stays tracked) and logs a warning once per window', async () => {
    const warnings = [];
    const origWarn = console.warn;
    const origLog = console.log;
    const capture = (...args) => { warnings.push(args.map(String).join(' ')); };
    console.warn = capture;
    console.log = capture;
    try {
      const adapter = {
        getOrder: async () => { throw new Error('401 unauthorized'); },
        cancelOrder: async () => { throw new Error('should not cancel'); },
        getOrderFills: async () => [],
      };
      const exec = createOrderExecutor('coinbase', baseConfig(), adapter, 'BTC-USDC', {});
      exec.restorePendingOrder('lookup-fail-1', { type: 'entry', price: 30000, size: 0.1, sizeUsdc: 3000, placedAt: Date.now() });
      exec.restorePendingOrder('lookup-fail-2', { type: 'entry', price: 30000, size: 0.1, sizeUsdc: 3000, placedAt: Date.now() });

      const result = await exec.checkPendingOrderFills();
      await exec.checkPendingOrderFills();

      assert.equal(result.filled, 0);
      assert.equal(result.cancelled, 0);
      assert.equal(exec.getPendingCounts().entries, 2, 'null semantics unchanged: both orders stay tracked');
      const lookupLogs = warnings.filter(w => w.includes('getOrder failed') && w.includes('401 unauthorized'));
      assert.equal(lookupLogs.length, 1, 'one rate-limited warning with the error message');
      assert.ok(lookupLogs[0].includes('lookup-fail-1'), 'warning names the order id');
      exec.clearTimers();
    } finally {
      console.warn = origWarn;
      console.log = origLog;
    }
  });
});

describe('order-executor placements carry a fund-scoped client order id', () => {
  const { isEngineClientOrderId } = require('../src/engine-client-order-id');
  const { loadPlacementIntents } = require('../src/placement-intent-storage');

  const EXCHANGE = 'coinbase';
  // One fund per test: a failed placement leaves its intent blocking that fund.
  let fundSeq = 0;
  const nextPair = () => `CLIENT-ID-TEST-${++fundSeq}`;
  const configFor = (over = {}) => ({
    entryOffsetBps: 10,
    entryMaxRetries: 3,
    tpUpdateThresholdPct: 0.5,
    orderStaleMs: 30000,
    cancelRateLimitMs: 0,
    maxOpenOrders: 20,
    ...over,
  });
  const unknownError = (clientOrderId) =>
    Object.assign(new Error('unknown order outcome'), { status: 'unknown', unknownOutcome: true, clientOrderId });

  /**
   * Adapter stub that records, per placement call, the client order id sent
   * and the client order id its durable intent carried at dispatch time.
   */
  const recordingAdapter = (PAIR, respond) => {
    const sent = [];
    const place = (side) => async (_productId, _size, _price, options = {}) => {
      const dispatching = loadPlacementIntents(EXCHANGE, PAIR);
      sent.push({ side, clientOrderId: options.clientOrderId, intentClientOrderIds: dispatching.map(i => i.clientOrderId) });
      return respond(side, options, sent.length);
    };
    return {
      sent,
      adapter: {
        placeLimitBuy: place('buy'),
        placeLimitSell: place('sell'),
        getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
        getBidAsk: async () => ({ bid: 100_000, ask: 100_010 }),
      },
    };
  };

  const assertTagged = (PAIR) => (call) => {
    assert.ok(isEngineClientOrderId(call.clientOrderId, EXCHANGE, PAIR), `tagged id expected, got ${call.clientOrderId}`);
    assert.deepEqual(call.intentClientOrderIds, [call.clientOrderId], 'the durable intent carries the id that is sent');
  };

  it('entry bid, legacy TP, body TP and ladder rung each send a tagged id recorded on their intent', async (t) => {
    const clock = useVirtualClock(t); // entry bid's fixed post-place verify delay
    const PAIR = nextPair();
    const { sent, adapter } = recordingAdapter(PAIR, (side, _o, n) => ({ success: true, orderId: `${side}-${n}` }));
    const exec = createOrderExecutor(EXCHANGE, configFor(), adapter, 'BTC-USDC', {}, PAIR);

    await clock.run(exec.placeEntryBid(1000, 100_000, 100_010));
    await exec.placeTakeProfitOrder(0.01, 105_000, { forceUpdate: true });
    await exec.placeBodyTpOrder(0.01, 106_000, 'body-a');
    await clock.run(exec.placeLadderOrders([{ index: 0, price: 90_000, sizeUsdc: 900, assetQty: 0.01 }]));

    assert.equal(sent.length, 4);
    sent.forEach(assertTagged(PAIR));
    assert.equal(new Set(sent.map(c => c.clientOrderId)).size, 4, 'each logical order has its own id');
    exec.clearTimers();
  });

  it('an unknown outcome is reconciled by the same id that was sent', async () => {
    const lookups = [];
    const PAIR = nextPair();
    const { sent, adapter } = recordingAdapter(PAIR, (_side, options) => { throw unknownError(options.clientOrderId); });
    adapter.findOrderByClientOrderId = async (clientOrderId) => {
      lookups.push(clientOrderId);
      return { orderId: 'real-body-tp', status: 'OPEN', filledSize: 0 };
    };
    const exec = createOrderExecutor(EXCHANGE, configFor(), adapter, 'BTC-USDC', {}, PAIR);

    const result = await exec.placeBodyTpOrder(0.01, 106_000, 'body-b');

    assert.equal(result.success, true);
    assert.equal(sent.length, 1, 'never re-placed');
    assertTagged(PAIR)(sent[0]);
    assert.deepEqual(lookups, [sent[0].clientOrderId]);
  });

  it('the taker retry after a post-only rejection is a new order with its own tagged id', async () => {
    const PAIR = nextPair();
    const { sent, adapter } = recordingAdapter(PAIR, (_side, options) => {
      if (options.postOnly !== false) throw new Error('INVALID_LIMIT_PRICE_POST_ONLY');
      return { success: true, orderId: 'taker-tp' };
    });
    const exec = createOrderExecutor(EXCHANGE, configFor(), adapter, 'BTC-USDC', {}, PAIR);

    const result = await exec.placeTakeProfitOrder(0.01, 105_000, { forceUpdate: true });

    assert.equal(result.success, true);
    assert.equal(sent.length, 2);
    sent.forEach(assertTagged(PAIR));
    // Coinbase answers a reused client_order_id with the ORIGINAL (rejected)
    // order, so a retry after a definite reject must not reuse it.
    assert.notEqual(sent[0].clientOrderId, sent[1].clientOrderId);
  });

  it('an entry bid re-placed after a post-only rejection gets a new tagged id', async (t) => {
    const clock = useVirtualClock(t);
    const PAIR = nextPair();
    const { sent, adapter } = recordingAdapter(PAIR, (_side, _o, n) => (n === 1
      ? { success: false, errorMessage: 'INVALID_LIMIT_PRICE_POST_ONLY' }
      : { success: true, orderId: 'entry-2' }));
    const exec = createOrderExecutor(EXCHANGE, configFor(), adapter, 'BTC-USDC', {}, PAIR);

    const result = await clock.run(exec.placeEntryBid(1000, 100_000, 100_010));

    assert.equal(result.success, true);
    assert.equal(sent.length, 2);
    sent.forEach(assertTagged(PAIR));
    assert.notEqual(sent[0].clientOrderId, sent[1].clientOrderId);
    exec.clearTimers();
  });
});

describe('safeCancelOrder is exposed for untracked orders (startup orphan cancels)', () => {
  it('polls an acknowledged cancel to its terminal status and reports the executed quantity', async (t) => {
    const clock = useVirtualClock(t);
    let polls = 0;
    const adapter = {
      cancelOrder: async () => ({ success: true }),
      getOrder: async () => (++polls < 3 ? { status: 'OPEN', filledSize: 0 } : { status: 'CANCELLED', filledSize: 0.002, side: 'SELL' }),
    };
    const exec = createOrderExecutor('coinbase', baseConfig(), adapter, 'BTC-USDC', {});
    assert.equal(typeof exec.safeCancelOrder, 'function');
    const result = await clock.run(exec.safeCancelOrder('orphan-1'));
    assert.equal(result.cancelled, true);
    assert.equal(result.filledSize, 0.002);
    assert.equal(polls, 3, 'kept polling until terminal');
    assert.deepEqual(exec.getPendingOrdersList(), [], 'an untracked order is not tracked by the cancel');
  });

  it('reports unresolved when the order never reaches a terminal status', async (t) => {
    const clock = useVirtualClock(t);
    const adapter = { cancelOrder: async () => ({ success: true }), getOrder: async () => ({ status: 'OPEN', filledSize: 0 }) };
    const exec = createOrderExecutor('coinbase', baseConfig(), adapter, 'BTC-USDC', {});
    assert.deepEqual(await clock.run(exec.safeCancelOrder('orphan-2')), { cancelled: false, filled: false, filledSize: 0 });
  });
});
