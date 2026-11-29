// @ts-check
const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { consolidatePendingOrders } = require('../src/order-manager');
const fundPaths = require('../src/fund-paths');
const placementIntents = require('../src/placement-intent-storage');

const baseConfig = () => ({ productId: 'BTC-USD' });

const order = (id, qty, price) => ({ orderId: id, sellQuantity: qty, sellPrice: price });

const OPEN = Object.freeze({ status: 'OPEN', completionPercentage: 0, filledSize: 0 });
const CANCELLED = Object.freeze({ status: 'CANCELLED', completionPercentage: 0, filledSize: 0 });

/**
 * Exchange order book where every sell rests untouched until cancelled.
 * `afterCancel` overrides what one order reports once its cancel is accepted.
 */
const makeBook = ({ afterCancel = {}, onCancel = () => {} } = {}) => {
  const cancelled = new Set();
  return {
    getOrder: async (orderId) => {
      if (!cancelled.has(orderId)) return OPEN;
      return orderId in afterCancel ? afterCancel[orderId] : CANCELLED;
    },
    cancelOrder: async (orderId) => { cancelled.add(orderId); onCancel(orderId); return { success: true }; },
  };
};

/**
 * Build an adapter whose sells are all eligible and cancel cleanly.
 * placeLimitSell behaviour is supplied per-test so we can model a failing
 * consolidated place.
 */
const makeAdapter = ({ placeLimitSell, onCall = () => {} }) => ({
  ...makeBook({ onCancel: (orderId) => onCall({ method: 'cancel', orderId }) }),
  placeLimitSell,
});

describe('consolidatePendingOrders — naked-position recovery (issue #149)', () => {
  it('re-places the original sells when the consolidated order fails to place', async () => {
    const calls = [];
    const orders = [order('a', 0.1, 2400), order('b', 0.2, 2500)];

    const adapter = makeAdapter({
      onCall: (c) => calls.push(c),
      placeLimitSell: async (productId, qty, price) => {
        calls.push({ method: 'place', qty, price });
        // The single consolidated place (full size 0.3) is rejected; the
        // per-order restore places (0.1 and 0.2) succeed.
        if (qty > 0.25) {
          return { success: false, errorMessage: 'post only would cross' };
        }
        return { success: true, orderId: `restored-${qty}` };
      },
    });

    const result = await consolidatePendingOrders(baseConfig(), orders, adapter);

    assert.equal(result.success, false);
    assert.match(result.error, /post only would cross/);
    // Both cancelled orders were re-placed so the position is never left naked.
    // The result maps each cancelled exchange ID to its new ID so the caller can
    // re-point tracked state.
    assert.deepEqual(result.restoredOrders, [
      { oldOrderId: 'a', newOrderId: 'restored-0.1' },
      { oldOrderId: 'b', newOrderId: 'restored-0.2' },
    ]);
    assert.deepEqual(result.failedRestoreOrderIds, []);

    // The consolidated place was attempted before any restore place.
    const placeCalls = calls.filter(c => c.method === 'place');
    assert.equal(placeCalls.length, 3, 'one consolidated attempt + two restores');
    assert.ok(placeCalls[0].qty > 0.25, 'first place is the full consolidated size');
  });

  it('reports orders it could NOT restore so the caller can alert', async () => {
    const orders = [order('a', 0.1, 2400), order('b', 0.2, 2500)];

    const adapter = makeAdapter({
      placeLimitSell: async (productId, qty) => {
        if (qty > 0.25) return { success: false, errorMessage: 'rejected' };
        // Only the 0.1 restore succeeds; the 0.2 restore also fails.
        if (qty === 0.1) return { success: true, orderId: 'restored-a' };
        return { success: false, errorMessage: 'still rejected' };
      },
    });

    const result = await consolidatePendingOrders(baseConfig(), orders, adapter);

    assert.equal(result.success, false);
    assert.deepEqual(result.restoredOrders, [{ oldOrderId: 'a', newOrderId: 'restored-a' }]);
    assert.deepEqual(result.failedRestoreOrderIds, ['b']);
  });

  it('does not run recovery on the happy path', async () => {
    const orders = [order('a', 0.1, 2400), order('b', 0.2, 2600)];
    let placeCount = 0;

    const adapter = makeAdapter({
      placeLimitSell: async () => { placeCount += 1; return { success: true, orderId: 'consolidated-1' }; },
    });

    const result = await consolidatePendingOrders(baseConfig(), orders, adapter);

    assert.equal(result.success, true);
    assert.equal(result.newOrderId, 'consolidated-1');
    assert.equal(placeCount, 1, 'exactly one place — no restores');
    assert.equal(result.restoredOrders, undefined);
  });
});

/**
 * Adapter that reports an order as eligible (0% filled) at the up-front check but
 * filled on the post-cancel re-fetch, modelling a fill that lands in the gap
 * between the eligibility check and the cancel. `filledIds` maps orderId →
 * completionPercentage seen AFTER its cancel.
 */
const makeGapFillAdapter = ({ filledIds, placeLimitSell, onPlace = () => {} }) => ({
  ...makeBook({
    afterCancel: Object.fromEntries(Object.entries(filledIds)
      .map(([id, completionPercentage]) => [id, { completionPercentage, status: 'FILLED' }])),
  }),
  placeLimitSell: placeLimitSell || (async (productId, qty, price) => {
    onPlace({ qty, price });
    return { success: true, orderId: 'consolidated-1' };
  }),
});

describe('consolidatePendingOrders — gap-fill double-sell guard (issue #150)', () => {
  it('excludes an order that fills during its cancel from the consolidated total', async () => {
    const orders = [order('a', 0.1, 2400), order('b', 0.2, 2500), order('c', 0.3, 2600)];
    const places = [];

    // Order 'b' fully fills in the gap between the check and the cancel.
    const adapter = makeGapFillAdapter({
      filledIds: { b: 100 },
      onPlace: (p) => places.push(p),
    });

    const result = await consolidatePendingOrders(baseConfig(), orders, adapter);

    assert.equal(result.success, true);
    // Consolidated total is 0.1 + 0.3 = 0.4 — 'b' (0.2) is excluded, not re-sold.
    assert.equal(places.length, 1);
    assert.ok(Math.abs(places[0].qty - 0.4) < 1e-9, `expected 0.4, got ${places[0].qty}`);
    assert.deepEqual(result.cancelledOrderIds, ['a', 'c']);
    assert.deepEqual(result.filledDuringCancelOrderIds, ['b']);
    assert.equal(result.consolidatedCount, 2);
  });

  // A partial fill in the cancel window excludes the WHOLE order (not just the
  // filled fraction): folding the unfilled remainder into the consolidated order
  // would mis-attribute the order's full cost basis to it. The freed remainder is
  // re-covered by the engine's normal reconciliation.
  it('treats a partial fill during the cancel as gap-filled and excludes it', async () => {
    const orders = [order('a', 0.1, 2400), order('b', 0.2, 2500)];
    const places = [];

    const adapter = {
      // partial fill — status absent, only completionPercentage
      ...makeBook({ afterCancel: { a: { completionPercentage: 40 } } }),
      placeLimitSell: async (productId, qty, price) => {
        places.push({ qty, price });
        return { success: true, orderId: 'consolidated-1' };
      },
    };

    const result = await consolidatePendingOrders(baseConfig(), orders, adapter);

    assert.equal(result.success, true);
    assert.ok(Math.abs(places[0].qty - 0.2) < 1e-9, `expected 0.2, got ${places[0].qty}`);
    assert.deepEqual(result.cancelledOrderIds, ['b']);
    assert.deepEqual(result.filledDuringCancelOrderIds, ['a']);
  });

  it('excludes an order whose post-cancel re-fetch is indeterminate (null)', async () => {
    const orders = [order('a', 0.1, 2400), order('b', 0.2, 2500)];
    const places = [];

    // 'a' returns null on its post-cancel re-fetch (not-found / adapter returns
    // nothing). It must be excluded — not re-sold — and must not throw.
    const adapter = {
      ...makeBook({ afterCancel: { a: null } }),
      placeLimitSell: async (productId, qty) => { places.push(qty); return { success: true, orderId: 'consolidated-1' }; },
    };

    const result = await consolidatePendingOrders(baseConfig(), orders, adapter);

    assert.equal(result.success, true);
    assert.ok(Math.abs(places[0] - 0.2) < 1e-9, `expected 0.2, got ${places[0]}`);
    assert.deepEqual(result.cancelledOrderIds, ['b']);
    assert.deepEqual(result.filledDuringCancelOrderIds, ['a']);
  });

  it('places no consolidated order when every eligible order fills during cancel', async () => {
    const orders = [order('a', 0.1, 2400), order('b', 0.2, 2500)];
    let placeCount = 0;

    const adapter = makeGapFillAdapter({
      filledIds: { a: 100, b: 100 },
      placeLimitSell: async () => { placeCount += 1; return { success: true, orderId: 'x' }; },
    });

    const result = await consolidatePendingOrders(baseConfig(), orders, adapter);

    assert.equal(result.success, true);
    assert.equal(result.newOrderId, null);
    assert.equal(result.consolidatedAsset, 0);
    assert.equal(placeCount, 0, 'no asset held — nothing placed');
    assert.deepEqual(result.filledDuringCancelOrderIds, ['a', 'b']);
  });

  it('recovery re-places only confirmed-cancelled orders, not gap-filled ones', async () => {
    const orders = [order('a', 0.1, 2400), order('b', 0.2, 2500), order('c', 0.3, 2600)];
    const restorePlaces = [];

    // 'b' gap-fills; the consolidated place (0.4) fails, so recovery re-places the
    // confirmed-cancelled 'a' and 'c' only.
    const adapter = makeGapFillAdapter({
      filledIds: { b: 100 },
      placeLimitSell: async (productId, qty) => {
        if (qty > 0.35) return { success: false, errorMessage: 'rejected' };
        restorePlaces.push(qty);
        return { success: true, orderId: `restored-${qty}` };
      },
    });

    const result = await consolidatePendingOrders(baseConfig(), orders, adapter);

    assert.equal(result.success, false);
    assert.deepEqual(result.restoredOrders, [
      { oldOrderId: 'a', newOrderId: 'restored-0.1' },
      { oldOrderId: 'c', newOrderId: 'restored-0.3' },
    ]);
    assert.deepEqual(result.failedRestoreOrderIds, []);
    assert.deepEqual(result.filledDuringCancelOrderIds, ['b']);
    // 'b' (the gap-filled order) is never re-placed.
    assert.ok(!restorePlaces.includes(0.2), 'gap-filled order must not be re-placed');
  });
});

describe('consolidatePendingOrders — terminal cancellation and executed size (issue #2097)', () => {
  const noWait = { cancelPoll: { maxAttempts: 3, delayMs: 0 } };
  const abc = () => [order('a', 1, 100), order('b', 2, 250), order('c', 1, 200)];

  /** Book where `b` walks through `afterCancel` once cancelled (last entry repeats). */
  const slowCancelAdapter = (afterCancel) => {
    const calls = { cancels: [], reads: 0, places: [] };
    const book = makeBook({ onCancel: (orderId) => calls.cancels.push(orderId) });
    return {
      calls,
      adapter: {
        ...book,
        getOrder: async (orderId) => {
          if (orderId !== 'b' || !calls.cancels.includes('b')) return book.getOrder(orderId);
          calls.reads += 1;
          return afterCancel[Math.min(calls.reads, afterCancel.length) - 1];
        },
        placeLimitSell: async (productId, qty) => {
          calls.places.push(qty);
          return { success: true, orderId: `placed-${calls.places.length}` };
        },
      },
    };
  };

  for (const status of ['OPEN', 'PENDING', 'UNKNOWN', 'PARTIALLY_FILLED', 'CANCEL_QUEUED']) {
    it(`aborts when an acknowledged cancel stays ${status}, restoring only the confirmed prefix`, async () => {
      const { adapter, calls } = slowCancelAdapter([{ ...OPEN, status }]);

      const result = await consolidatePendingOrders(baseConfig(), abc(), adapter, null, noWait);

      assert.deepEqual(result, {
        success: false,
        error: `Failed to confirm cancellation of order b: status is still ${status}`,
        cancelledOrderIds: ['a'], skippedOrderIds: [], filledDuringCancelOrderIds: [],
        restoredOrders: [{ oldOrderId: 'a', newOrderId: 'placed-1' }],
        failedRestoreOrderIds: [], unresolvedRestoreOrderIds: [], unresolvedRestores: [],
      });
      assert.deepEqual(calls.places, [1], 'only the confirmed sell is re-placed; no consolidated order');
      assert.deepEqual(calls.cancels, ['a', 'b'], 'never re-cancelled; later sells untouched');
      assert.equal(calls.reads, 1 + noWait.cancelPoll.maxAttempts, 'the status check is bounded');
    });
  }

  for (const status of ['CANCELLED', 'REJECTED']) {
    it(`consolidates once a lagging cancel settles to ${status}, without re-cancelling`, async () => {
      const { adapter, calls } = slowCancelAdapter([OPEN, { ...OPEN, status: 'UNKNOWN' }, { ...CANCELLED, status }]);

      const result = await consolidatePendingOrders(baseConfig(), abc(), adapter, null, noWait);

      assert.equal(result.success, true);
      assert.deepEqual(result.cancelledOrderIds, ['a', 'b', 'c']);
      assert.deepEqual(calls.places, [4]);
      assert.deepEqual(calls.cancels, ['a', 'b', 'c']);
      assert.equal(calls.reads, 3);
    });
  }

  for (const status of ['CANCELLED', 'OPEN']) {
    it(`excludes a sell reporting ${status} with filledSize but 0% completion after cancel`, async () => {
      const { adapter, calls } = slowCancelAdapter([{ status, completionPercentage: 0, filledSize: 0.05 }]);

      const result = await consolidatePendingOrders(baseConfig(), abc(), adapter, null, noWait);

      assert.equal(result.success, true);
      assert.deepEqual(result.filledDuringCancelOrderIds, ['b']);
      assert.deepEqual(result.cancelledOrderIds, ['a', 'c']);
      assert.deepEqual(calls.places, [2], 'the executed sell is neither re-sold nor restored');
      assert.equal(calls.reads, 1);
    });
  }

  it('skips every sell that is not confirmed live and untouched, without cancelling it', async () => {
    const preCancel = {
      sized: { ...OPEN, filledSize: 0.05 },
      percent: { ...OPEN, completionPercentage: 5 },
      filled: { ...OPEN, status: 'FILLED' },
      cancelled: CANCELLED,
      expired: { ...OPEN, status: 'EXPIRED' },
      failed: { ...OPEN, status: 'FAILED' },
      unknown: { ...OPEN, status: 'UNKNOWN' },
      missing: null,
      live: OPEN,
      pending: { ...OPEN, status: 'PENDING' },
    };
    const book = makeBook();
    const cancels = [];
    const places = [];
    const adapter = {
      getOrder: async (orderId) => (cancels.includes(orderId) ? book.getOrder(orderId) : preCancel[orderId]),
      cancelOrder: async (orderId) => { cancels.push(orderId); return book.cancelOrder(orderId); },
      placeLimitSell: async (productId, qty) => { places.push(qty); return { success: true, orderId: 'merged' }; },
    };

    const result = await consolidatePendingOrders(
      baseConfig(), Object.keys(preCancel).map(id => order(id, 1, 100)), adapter, null, noWait,
    );

    assert.deepEqual(result.skippedOrderIds,
      ['sized', 'percent', 'filled', 'cancelled', 'expired', 'failed', 'unknown', 'missing']);
    assert.deepEqual(cancels, ['live', 'pending']);
    assert.deepEqual(places, [2]);
  });
});

/** A strict exchange script pins both call order and the absence of later calls. */
const scriptedAdapter = (steps) => {
  let cursor = 0;
  const adapter = Object.fromEntries(['getOrder', 'cancelOrder', 'placeLimitSell'].map(method => [
    method,
    async (...args) => {
      const step = steps[cursor++];
      assert.ok(step, `Unexpected ${method} call`);
      assert.deepEqual([method, ...args], step.call);
      if (step.error) throw step.error;
      return step.result;
    },
  ]));
  return { adapter, assertComplete: () => assert.equal(cursor, steps.length) };
};
const getStep = (id, result = OPEN) => ({ call: ['getOrder', id], result });
const cancelledStep = (id) => getStep(id, CANCELLED);
const cancelStep = (id) => ({ call: ['cancelOrder', id], result: { success: true } });
const placeStep = (qty, price, result) => ({ call: ['placeLimitSell', 'BTC-USD', qty, price], result });

describe('consolidatePendingOrders — ordered public contracts', () => {
  it('aborts after a rejected cancel by restoring the confirmed prefix, never the rejected order', async () => {
    const orders = [order('skip', 1, 90), order('a', 1, 100), order('gap', 1, 150), order('b', 2, 250), order('c', 1, 300)];
    const script = scriptedAdapter([
      getStep('skip', { ...OPEN, completionPercentage: 10 }), ...['a', 'gap', 'b', 'c'].map(id => getStep(id)),
      cancelStep('a'), cancelledStep('a'),
      cancelStep('gap'), getStep('gap', { completionPercentage: 100, status: 'FILLED' }),
      { call: ['cancelOrder', 'b'], result: { success: false } },
      placeStep(1, 100, { success: true, orderId: 'restored-a' }),
    ]);
    assert.deepEqual(await consolidatePendingOrders(baseConfig(), orders, script.adapter), {
      success: false, error: 'Failed to cancel order b', cancelledOrderIds: ['a'], skippedOrderIds: ['skip'],
      filledDuringCancelOrderIds: ['gap'],
      restoredOrders: [{ oldOrderId: 'a', newOrderId: 'restored-a' }],
      failedRestoreOrderIds: [],
      unresolvedRestoreOrderIds: [],
      unresolvedRestores: [],
    });
    script.assertComplete();
  });

  for (const { name, orders, steps, expected } of [
    { name: 'too few input orders', orders: [order('a', 1, 100)], steps: [],
      expected: { success: false, error: 'At least 2 pending orders required for consolidation' } },
    { name: 'too few real orders', orders: [order('dry-run-a', 1, 100), order('b', 1, 100)], steps: [],
      expected: { success: false, error: 'Only 1 real orders after filtering dry-run orders' } },
    { name: 'too few unfilled orders', orders: [order('dry-run-a', 1, 100), order('a', 1, 100), order('b', 1, 100), order('c', 1, 100)],
      steps: [getStep('a', { ...OPEN, completionPercentage: 5 }), getStep('b'), getStep('c', { ...OPEN, completionPercentage: 100 })],
      expected: { success: false, error: 'Only 1 eligible orders after filtering partial fills', skippedOrderIds: ['a', 'c'] } },
  ]) {
    it(`returns the exact eligibility result for ${name} without cancelling`, async () => {
      const script = scriptedAdapter(steps);
      assert.deepEqual(await consolidatePendingOrders(baseConfig(), orders, script.adapter), expected);
      script.assertComplete();
    });
  }

  it('excludes FILLED at zero percent and undefined responses while preserving weighted placement', async () => {
    const orders = [order('a', 1, 100), order('filled', 9, 999), order('missing', 8, 888), order('b', 2, 250)];
    const script = scriptedAdapter([
      ...orders.map(o => getStep(o.orderId)),
      cancelStep('a'), cancelledStep('a'),
      cancelStep('filled'), getStep('filled', { completionPercentage: 0, status: 'FILLED' }),
      cancelStep('missing'), { call: ['getOrder', 'missing'], result: undefined },
      cancelStep('b'), cancelledStep('b'),
      placeStep(3, 200, { success: true, orderId: 'merged' }),
    ]);
    assert.deepEqual(await consolidatePendingOrders(baseConfig(), orders, script.adapter), {
      success: true, newOrderId: 'merged', consolidatedPrice: 200, consolidatedAsset: 3, consolidatedCount: 2,
      skippedOrderIds: [], cancelledOrderIds: ['a', 'b'], filledDuringCancelOrderIds: ['filled', 'missing'],
    });
    script.assertComplete();
  });

  it('returns the exact all-excluded result without placing anything', async () => {
    const script = scriptedAdapter([
      getStep('a'), getStep('b'), cancelStep('a'),
      getStep('a', { completionPercentage: 0, status: 'FILLED' }),
      cancelStep('b'), { call: ['getOrder', 'b'], result: undefined },
    ]);
    assert.deepEqual(await consolidatePendingOrders(baseConfig(), [order('a', 1, 100), order('b', 2, 250)], script.adapter), {
      success: true, newOrderId: null, consolidatedPrice: 0, consolidatedAsset: 0, consolidatedCount: 0,
      skippedOrderIds: [], cancelledOrderIds: [], filledDuringCancelOrderIds: ['a', 'b'],
    });
    script.assertComplete();
  });

  it('restores only confirmed orders in order and returns the exact recovery envelope', async () => {
    const orders = [order('a', 1, 100), order('gap', 9, 900), order('b', 2, 250), order('c', 1, 200)];
    const script = scriptedAdapter([
      ...orders.map(o => getStep(o.orderId)),
      cancelStep('a'), cancelledStep('a'), cancelStep('gap'), getStep('gap', { completionPercentage: 20 }),
      cancelStep('b'), cancelledStep('b'), cancelStep('c'), cancelledStep('c'),
      placeStep(4, 200, { success: false, errorMessage: 'rejected' }),
      placeStep(1, 100, { success: true, orderId: 'restored-a' }),
      placeStep(2, 250, { success: false, errorMessage: 'restore rejected' }),
      placeStep(1, 200, { success: true, orderId: 'restored-c' }),
    ]);
    assert.deepEqual(await consolidatePendingOrders(baseConfig(), orders, script.adapter), {
      success: false, error: 'Failed to place consolidated order: rejected',
      cancelledOrderIds: ['a', 'b', 'c'], skippedOrderIds: [], filledDuringCancelOrderIds: ['gap'],
      restoredOrders: [{ oldOrderId: 'a', newOrderId: 'restored-a' }, { oldOrderId: 'c', newOrderId: 'restored-c' }],
      failedRestoreOrderIds: ['b'],
      unresolvedRestoreOrderIds: [],
      unresolvedRestores: [],
    });
    script.assertComplete();
  });

  for (const phase of ['cancel', 're-fetch']) {
    it(`a ${phase} exception returns a failure and restores the earlier confirmed sells without re-placing the uncertain one`, async () => {
      const error = new Error(`${phase} unavailable`);
      const steps = [getStep('a'), getStep('b'), getStep('c'), cancelStep('a'), cancelledStep('a')];
      if (phase === 'cancel') steps.push({ call: ['cancelOrder', 'b'], error });
      if (phase === 're-fetch') steps.push(cancelStep('b'), { call: ['getOrder', 'b'], error });
      steps.push(placeStep(1, 100, { success: true, orderId: 'restored-a' }));
      const script = scriptedAdapter(steps);
      const message = phase === 'cancel'
        ? 'Failed to cancel order b: cancel unavailable'
        : 'Failed to confirm cancellation of order b: re-fetch unavailable';
      assert.deepEqual(await consolidatePendingOrders(baseConfig(), [order('a', 1, 100), order('b', 2, 250), order('c', 1, 200)], script.adapter), {
        success: false, error: message, cancelledOrderIds: ['a'], skippedOrderIds: [], filledDuringCancelOrderIds: [],
        restoredOrders: [{ oldOrderId: 'a', newOrderId: 'restored-a' }],
        failedRestoreOrderIds: [],
        unresolvedRestoreOrderIds: [],
        unresolvedRestores: [],
      });
      script.assertComplete();
    });
  }

  it('restores the prefix even when the aborting cancel rejects with a nullish value', async () => {
    const script = scriptedAdapter([
      getStep('a'), getStep('b'), cancelStep('a'), cancelledStep('a'),
      placeStep(1, 100, { success: true, orderId: 'restored-a' }),
    ]);
    const adapter = { ...script.adapter, cancelOrder: async (id) => {
      if (id === 'b') throw undefined; // eslint-disable-line no-throw-literal
      return script.adapter.cancelOrder(id);
    } };
    const result = await consolidatePendingOrders(baseConfig(), [order('a', 1, 100), order('b', 2, 250)], adapter);
    assert.equal(result.error, 'Failed to cancel order b: undefined');
    assert.deepEqual(result.restoredOrders, [{ oldOrderId: 'a', newOrderId: 'restored-a' }]);
  });

  it('reports restore failures for the aborted prefix and places nothing when the first cancel fails', async () => {
    const failing = scriptedAdapter([
      getStep('a'), getStep('b'), getStep('c'), cancelStep('a'), cancelledStep('a'), cancelStep('b'), cancelledStep('b'),
      { call: ['cancelOrder', 'c'], result: { success: false } },
      placeStep(1, 100, { success: false, errorMessage: 'rejected' }),
      placeStep(2, 250, { success: true, orderId: 'restored-b' }),
    ]);
    const orders = [order('a', 1, 100), order('b', 2, 250), order('c', 1, 200)];
    const result = await consolidatePendingOrders(baseConfig(), orders, failing.adapter);
    assert.equal(result.error, 'Failed to cancel order c');
    assert.deepEqual(result.cancelledOrderIds, ['a', 'b']);
    assert.deepEqual(result.restoredOrders, [{ oldOrderId: 'b', newOrderId: 'restored-b' }]);
    assert.deepEqual(result.failedRestoreOrderIds, ['a']);
    failing.assertComplete();

    const first = scriptedAdapter([getStep('a'), getStep('b'), { call: ['cancelOrder', 'a'], result: { success: false } }]);
    assert.deepEqual(await consolidatePendingOrders(baseConfig(), orders.slice(0, 2), first.adapter), {
      success: false, error: 'Failed to cancel order a', cancelledOrderIds: [], skippedOrderIds: [], filledDuringCancelOrderIds: [],
      restoredOrders: [], failedRestoreOrderIds: [], unresolvedRestoreOrderIds: [], unresolvedRestores: [],
    });
    first.assertComplete();
  });
});

// ---------------------------------------------------------------------------
// #676 — a throw from the consolidated placement or a per-order restore must
// not escape consolidatePendingOrders uncaught: the confirmed-cancelled
// originals are already gone by this point, so an uncaught throw here used to
// skip the recovery path (executeConsolidation never got a result to run
// applyConsolidationRecovery/saveState against) and leave those orders
// tracked as 'pending' forever while potentially naked on the exchange.
// ---------------------------------------------------------------------------
describe('consolidatePendingOrders — placement-throw recovery (issue #676)', () => {
  it('a definitive (non-ambiguous) restore-placement throw does not abort the remaining restores', async () => {
    const restoreError = new Error('restore unavailable');
    const orders = [order('a', 1, 100), order('b', 2, 250), order('c', 1, 200)];
    const steps = [
      getStep('a'), getStep('b'), getStep('c'),
      cancelStep('a'), cancelledStep('a'), cancelStep('b'), cancelledStep('b'), cancelStep('c'), cancelledStep('c'),
      placeStep(4, 200, { success: false, errorMessage: 'rejected' }),
      placeStep(1, 100, { success: true, orderId: 'restored-a' }),
      { call: ['placeLimitSell', 'BTC-USD', 2, 250], error: restoreError },
      placeStep(1, 200, { success: true, orderId: 'restored-c' }),
    ];
    const script = scriptedAdapter(steps);

    const result = await consolidatePendingOrders(baseConfig(), orders, script.adapter);

    assert.deepEqual(result, {
      success: false,
      error: 'Failed to place consolidated order: rejected',
      cancelledOrderIds: ['a', 'b', 'c'],
      skippedOrderIds: [],
      filledDuringCancelOrderIds: [],
      restoredOrders: [
        { oldOrderId: 'a', newOrderId: 'restored-a' },
        { oldOrderId: 'c', newOrderId: 'restored-c' },
      ],
      failedRestoreOrderIds: ['b'],
      unresolvedRestoreOrderIds: [],
      unresolvedRestores: [],
    });
    script.assertComplete();
  });

  it('(a) reconciles an ambiguous consolidated-placement outcome by adopting the live order — no restore', async () => {
    const orders = [order('a', 1, 100), order('b', 2, 250)];
    let placeCalls = 0;
    let lookupCalls = 0;
    const adapter = {
      ...makeBook(),
      placeLimitSell: async () => {
        placeCalls += 1;
        throw Object.assign(new Error('unknown order outcome'), {
          status: 'unknown',
          unknownOutcome: true,
          clientOrderId: 'coid-consolidate-1',
        });
      },
      findOrderByClientOrderId: async (clientOrderId) => {
        lookupCalls += 1;
        assert.equal(clientOrderId, 'coid-consolidate-1');
        return { orderId: 'live-consolidated-1', status: 'OPEN' };
      },
    };

    const result = await consolidatePendingOrders(baseConfig(), orders, adapter);

    assert.equal(placeCalls, 1, 'must NOT re-place a possibly-executed order');
    assert.equal(lookupCalls, 1, 'reconciled exactly once by client_order_id');
    assert.equal(result.success, true);
    assert.equal(result.newOrderId, 'live-consolidated-1', 'adopted the reconciled exchange order id');
    assert.equal(result.restoredOrders, undefined, 'no restore attempted on a reconciled success');
  });

  it('(b) a definitive (non-ambiguous) consolidated-placement throw resolves with restore results and does not reject', async () => {
    const orders = [order('a', 1, 100), order('b', 2, 250)];
    const httpError = Object.assign(new Error('503 Service Unavailable'), { status: 503 });
    const restorePlaces = [];
    const adapter = {
      ...makeBook(),
      placeLimitSell: async (productId, qty, price) => {
        if (qty > 2.5) throw httpError; // the consolidated place (3.0)
        restorePlaces.push({ qty, price });
        return { success: true, orderId: `restored-${qty}` };
      },
    };

    // A rejection here would fail the test on its own (this `it` callback is
    // awaited by the runner) — the explicit assertions below are the real check.
    const result = await consolidatePendingOrders(baseConfig(), orders, adapter);

    assert.equal(result.success, false);
    assert.match(result.error, /503 Service Unavailable/);
    assert.deepEqual(result.cancelledOrderIds, ['a', 'b']);
    assert.deepEqual(result.restoredOrders, [
      { oldOrderId: 'a', newOrderId: 'restored-1' },
      { oldOrderId: 'b', newOrderId: 'restored-2' },
    ]);
    assert.deepEqual(result.failedRestoreOrderIds, []);
    assert.deepEqual(result.unresolvedRestoreOrderIds, []);
  });

  it('does NOT restore the originals when the consolidated outcome is unknown and unresolvable (may already be live)', async () => {
    const orders = [order('a', 1, 100), order('b', 2, 250)];
    let restoreAttempts = 0;
    const adapter = {
      ...makeBook(),
      placeLimitSell: async (productId, qty) => {
        if (qty === 3) {
          throw Object.assign(new Error('unknown order outcome'), {
            status: 'unknown',
            unknownOutcome: true,
            clientOrderId: undefined, // no id to reconcile by — genuinely unresolvable
          });
        }
        restoreAttempts += 1;
        return { success: true, orderId: 'should-not-be-called' };
      },
    };

    const result = await consolidatePendingOrders(baseConfig(), orders, adapter);

    assert.equal(result.success, false);
    assert.equal(result.pending, true);
    assert.equal(restoreAttempts, 0, 'must not re-place over a possibly-live consolidated order');
    assert.deepEqual(result.cancelledOrderIds, ['a', 'b']);
    assert.deepEqual(result.restoredOrders, []);
    // Unresolved, NOT a definitive failure — no restore was ever attempted
    // because the consolidated order itself might already be live (#676 review
    // round 2: this must be reported distinctly from failedRestoreOrderIds so
    // an operator is never misled into manually re-placing over a live order).
    assert.deepEqual(result.failedRestoreOrderIds, []);
    assert.deepEqual(result.unresolvedRestoreOrderIds, ['a', 'b']);
  });
});

// ---------------------------------------------------------------------------
// #676 review follow-up — a fund that already has an unresolved placement
// intent (from an earlier ambiguous DCA buy, Fibonacci sell, etc.) must refuse
// consolidation BEFORE cancelling anything. Checking the guard only inside the
// consolidated placeWithUnknownReconcile call (i.e. after
// cancelOrdersForConsolidation already ran) cancels every healthy sell first,
// then refuses the consolidated placement for a reason that has nothing to do
// with those sells, and recovery wrongly marks them sell_failed/naked.
// ---------------------------------------------------------------------------
describe('consolidatePendingOrders — refuses to cancel while a placement intent is already blocking (issue #676 follow-up)', () => {
  const EXCHANGE = 'coinbase';
  const PAIR = 'BTC-USD';
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'consolidate-blocking-intent-'));
    mock.method(fundPaths, 'getExchangeDataDir', () => path.join(tmpRoot, EXCHANGE));
  });

  afterEach(() => {
    mock.restoreAll();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('refuses without cancelling any order when the fund already has a blocking intent', async () => {
    const recorded = placementIntents.recordPlacementIntent({
      exchange: EXCHANGE, pair: PAIR, action: 'dca_buy', side: 'buy', price: 100, size: 0.5, sizeUsdc: 50,
    });
    // A freshly recorded intent is only "dispatching" and owned by THIS process,
    // which is deliberately non-blocking (a placement this same process has in
    // flight right now) — mark it unresolved to model the real blocking case: an
    // earlier ambiguous placement no one has reconciled yet.
    const blocking = placementIntents.markPlacementIntentUnresolved(EXCHANGE, PAIR, recorded.id, { reason: 'ambiguous outcome' });

    const orders = [order('a', 0.1, 2400), order('b', 0.2, 2500)];
    let cancelCalls = 0;
    let placeCalls = 0;
    const adapter = {
      // The up-front partial-fill check (read-only) is harmless and still runs —
      // the guard must be checked before any MUTATING call (cancel/place).
      getOrder: async () => OPEN,
      cancelOrder: async () => { cancelCalls += 1; return { success: true }; },
      placeLimitSell: async () => { placeCalls += 1; return { success: true, orderId: 'should-not-place' }; },
    };

    const result = await consolidatePendingOrders(baseConfig(), orders, adapter, { exchange: EXCHANGE, pair: PAIR });

    assert.equal(cancelCalls, 0, 'must not cancel any resting sell while a blocking intent exists');
    assert.equal(placeCalls, 0, 'must not place anything while a blocking intent exists');
    assert.equal(result.success, false);
    assert.equal(result.pending, true);
    assert.match(result.error, new RegExp(blocking.id));
    assert.equal(result.cancelledOrderIds, undefined, 'nothing was cancelled');
  });

  it('proceeds normally once no blocking intent exists (no scope regression)', async () => {
    const orders = [order('a', 0.1, 2400), order('b', 0.2, 2500)];
    const adapter = {
      ...makeBook(),
      placeLimitSell: async () => ({ success: true, orderId: 'consolidated-1' }),
    };

    const result = await consolidatePendingOrders(baseConfig(), orders, adapter, { exchange: EXCHANGE, pair: PAIR });

    assert.equal(result.success, true);
    assert.equal(result.newOrderId, 'consolidated-1');
  });
});

// ---------------------------------------------------------------------------
// #676 review round 2 — a per-order restore with an ambiguous, unreconcilable
// outcome must be reported as UNRESOLVED, not lumped into failedRestoreOrderIds
// as though it were a definitive rejection. Once that happens, the fund's
// durable placement intent also blocks every later restore attempt in the SAME
// batch, and those must land as unresolved too (never reaching the exchange),
// not as false "restore rejected" failures.
// ---------------------------------------------------------------------------
describe('restoreCancelledSellOrders — distinguishes unresolved restores from definitive failures (issue #676 follow-up)', () => {
  const EXCHANGE = 'coinbase';
  const PAIR = 'BTC-USD';
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'consolidate-unresolved-restore-'));
    mock.method(fundPaths, 'getExchangeDataDir', () => path.join(tmpRoot, EXCHANGE));
  });

  afterEach(() => {
    mock.restoreAll();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('routes an unreconcilable restore, and every later restore it blocks, into unresolvedRestoreOrderIds', async () => {
    const orders = [order('a', 0.1, 2400), order('b', 0.2, 2500), order('c', 0.3, 2600)];
    let placeCalls = 0;
    const adapter = {
      ...makeBook(),
      placeLimitSell: async (productId, qty) => {
        placeCalls += 1;
        // The consolidated place (0.6) is rejected outright — a definitive
        // failure, triggering the restore loop below.
        if (qty > 0.5) return { success: false, errorMessage: 'rejected' };
        // Restore 'a' (0.1) succeeds.
        if (Math.abs(qty - 0.1) < 1e-9) return { success: true, orderId: 'restored-a' };
        // Restore 'b' (0.2) is ambiguous and unreconcilable (no client_order_id).
        if (Math.abs(qty - 0.2) < 1e-9) {
          throw Object.assign(new Error('unknown order outcome'), {
            status: 'unknown', unknownOutcome: true, clientOrderId: undefined,
          });
        }
        // Restore 'c' (0.3) should never actually reach the exchange — the
        // fund's placement intent (recorded by 'b's unresolved attempt) must
        // refuse it before dispatch.
        return { success: true, orderId: 'should-not-be-called' };
      },
    };

    const result = await consolidatePendingOrders(baseConfig(), orders, adapter, { exchange: EXCHANGE, pair: PAIR });

    assert.equal(result.success, false);
    assert.deepEqual(result.restoredOrders, [{ oldOrderId: 'a', newOrderId: 'restored-a' }]);
    assert.deepEqual(result.failedRestoreOrderIds, [], 'neither b nor c is a DEFINITIVE failure');
    assert.deepEqual(result.unresolvedRestoreOrderIds, ['b', 'c']);
    // 3 placeLimitSell calls total: the consolidated place, restore-a, and
    // restore-b's ambiguous attempt — restore-c must never dispatch.
    assert.equal(placeCalls, 3, 'restore-c must be refused before reaching the exchange');
  });
});

// ---------------------------------------------------------------------------
// #676 review round 3 — a blocking intent that appears mid-flight (recorded by
// ANOTHER process between round-1's up-front check and this call's own
// consolidated placeWithUnknownReconcile dispatch) means the consolidated
// order was refused BEFORE ever reaching the exchange (placeWithUnknownReconcile
// sets blockedByIntentId, never __unknownError) — nothing is live from this
// attempt, unlike a genuinely ambiguous post-dispatch outcome. That case must
// still attempt to restore the originals (safe — nothing was submitted),
// rather than being treated identically to "may already be live, don't touch
// it". A pre-dispatch block also blocks the restore attempts themselves via
// the same guard, so they correctly land as unresolved (not falsely "failed"
// or falsely "restored") rather than reaching the exchange at all.
// ---------------------------------------------------------------------------
describe('consolidatePendingOrders — a pre-dispatch block (mid-flight, from elsewhere) is not treated as "may be live" (issue #676 follow-up)', () => {
  const EXCHANGE = 'coinbase';
  const PAIR = 'BTC-USD';
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'consolidate-mid-flight-block-'));
    mock.method(fundPaths, 'getExchangeDataDir', () => path.join(tmpRoot, EXCHANGE));
  });

  afterEach(() => {
    mock.restoreAll();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('attempts to restore (rather than skipping restore outright) when refused pre-dispatch, and never dispatches anything to the exchange', async () => {
    const orders = [order('a', 0.1, 2400), order('b', 0.2, 2500)];
    let placeCalls = 0;
    const book = makeBook();
    const adapter = {
      getOrder: book.getOrder,
      // Simulate ANOTHER process recording a blocking intent on this exact
      // fund the moment cancellation starts — after round-1's own up-front
      // check already passed clean.
      cancelOrder: async (orderId) => {
        if (orderId === 'a') {
          const recorded = placementIntents.recordPlacementIntent({
            exchange: EXCHANGE, pair: PAIR, action: 'entry_bid', side: 'buy', price: 100, size: 0.5, sizeUsdc: 50,
          });
          placementIntents.markPlacementIntentUnresolved(EXCHANGE, PAIR, recorded.id, { reason: 'mid-flight race' });
        }
        return book.cancelOrder(orderId);
      },
      placeLimitSell: async () => { placeCalls += 1; return { success: true, orderId: 'should-never-dispatch' }; },
    };

    const result = await consolidatePendingOrders(baseConfig(), orders, adapter, { exchange: EXCHANGE, pair: PAIR });

    assert.equal(placeCalls, 0, 'neither the consolidated placement nor any restore may reach the exchange while blocked');
    assert.equal(result.success, false);
    assert.equal(result.pending, undefined, 'falls through to the ordinary failure/restore path, not the "may be live" early return');
    assert.deepEqual(result.restoredOrders, []);
    assert.deepEqual(result.failedRestoreOrderIds, [], 'a pre-dispatch block on the restore itself is unresolved, not a definitive failure');
    assert.deepEqual(result.unresolvedRestoreOrderIds, ['a', 'b']);
  });
});

describe('consolidatePendingOrders — unresolved-write failure keeps the sells held (issue #2096)', () => {
  let tmpRoot;
  const EXCHANGE = 'coinbase';
  const PAIR = 'BTC-USD';

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'consolidate-2096-'));
    mock.method(fundPaths, 'getExchangeDataDir', () => path.join(tmpRoot, EXCHANGE));
  });

  afterEach(() => {
    mock.restoreAll();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('does not restore cancelled sells when the consolidated placement is ambiguous and its unresolved write fails', async () => {
    const originalWriteFileSync = fs.writeFileSync.bind(fs);
    let writeCalls = 0;
    mock.method(fs, 'writeFileSync', (...args) => {
      writeCalls += 1;
      if (writeCalls === 1) return originalWriteFileSync(...args);
      throw new Error('ENOSPC: no space left on device');
    });

    const orders = [order('a', 0.1, 2400), order('b', 0.2, 2500)];
    const placeCalls = [];
    const cancelled = new Set();
    const adapter = {
      // Each sell rests live until cancelled, then reports a terminal cancel.
      getOrder: async (orderId) => ({ status: cancelled.has(orderId) ? 'CANCELLED' : 'OPEN', completionPercentage: 0, filledSize: 0 }),
      cancelOrder: async (orderId) => { cancelled.add(orderId); return { success: true, orderId }; },
      placeLimitSell: async (productId, qty) => {
        placeCalls.push(qty);
        throw Object.assign(new Error('socket hang up'), { status: 'unknown', unknownOutcome: true, clientOrderId: 'coid-consolidated' });
      },
    };

    const result = await consolidatePendingOrders(baseConfig(), orders, adapter, { exchange: EXCHANGE, pair: PAIR });

    assert.equal(placeCalls.length, 1, 'only the consolidated placement may be attempted; no restore sells');
    assert.equal(result.pending, true, 'an ambiguous consolidated sell must return the pending early-exit');
    assert.equal(result.success, false);
  });
});

// ---------------------------------------------------------------------------
// issue #2098 — accepted sells are handed to their owner before the dispatch
// intent clears, and unresolved identity travels per affected order.
// ---------------------------------------------------------------------------
describe('consolidatePendingOrders — ownership handoff and unresolved identity (issue #2098)', () => {
  const EXCHANGE = 'coinbase';
  const PAIR = 'BTC-USD';
  const SCOPE = { exchange: EXCHANGE, pair: PAIR };
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'consolidate-2098-'));
    mock.method(fundPaths, 'getExchangeDataDir', () => path.join(tmpRoot, EXCHANGE));
  });

  afterEach(() => {
    mock.restoreAll();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const intents = () => placementIntents.loadPlacementIntents(EXCHANGE, PAIR);

  it('runs the consolidated handoff while the intent is on disk, with the reconciled order id', async () => {
    const seen = [];
    const adapter = {
      ...makeBook(),
      placeLimitSell: async () => {
        throw Object.assign(new Error('socket hang up'), { unknownOutcome: true, clientOrderId: 'coid' });
      },
      findOrderByClientOrderId: async () => ({ orderId: 'adopted', status: 'OPEN', filledSize: 0 }),
    };

    const result = await consolidatePendingOrders(baseConfig(), [order('a', 1, 100), order('b', 3, 200)], adapter, SCOPE, {
      onConsolidatedAccepted: (accepted) => seen.push({ accepted, intents: intents().length }),
    });

    assert.equal(result.newOrderId, 'adopted');
    assert.deepEqual(seen, [{
      accepted: { newOrderId: 'adopted', consolidatedPrice: 175, consolidatedAsset: 4, cancelledOrderIds: ['a', 'b'] },
      intents: 1,
    }]);
    assert.deepEqual(intents(), []);
  });

  it('keeps the old id when the restore handoff re-points the order object', async () => {
    const orders = [order('a', 1, 100), order('b', 2, 200)];
    const adapter = {
      ...makeBook(),
      placeLimitSell: async (_productId, qty) => (qty > 2
        ? { success: false, errorMessage: 'rejected' }
        : { success: true, orderId: `restored-${qty}` }),
    };

    const result = await consolidatePendingOrders(baseConfig(), orders, adapter, SCOPE, {
      onRestoreAccepted: ({ oldOrderId, newOrderId }) => {
        orders.find(o => o.orderId === oldOrderId).orderId = newOrderId;
      },
    });

    assert.deepEqual(result.restoredOrders, [
      { oldOrderId: 'a', newOrderId: 'restored-1' },
      { oldOrderId: 'b', newOrderId: 'restored-2' },
    ]);
    assert.deepEqual(result.unresolvedRestores, []);
  });

  it('reports the dispatched intent for an unresolved restore and only the blocker for later orders', async () => {
    const adapter = {
      ...makeBook(),
      placeLimitSell: async (_productId, qty) => {
        if (qty > 2) return { success: false, errorMessage: 'rejected' };
        throw Object.assign(new Error('socket hang up'), { unknownOutcome: true });
      },
    };

    const result = await consolidatePendingOrders(baseConfig(), [order('a', 1, 100), order('b', 2, 200)], adapter, SCOPE);

    const [intent] = intents();
    assert.ok(intent.clientOrderId);
    assert.deepEqual(result.unresolvedRestores, [
      { orderId: 'a', intentId: intent.id, clientOrderId: intent.clientOrderId },
      { orderId: 'b', blockedByIntentId: intent.id },
    ]);
  });

  it('names the accepted sell on every consolidated order when its handoff throws', async () => {
    const adapter = {
      ...makeBook(),
      placeLimitSell: async () => ({ success: true, orderId: 'accepted' }),
    };

    const result = await consolidatePendingOrders(baseConfig(), [order('a', 1, 100), order('b', 2, 200)], adapter, SCOPE, {
      onConsolidatedAccepted: () => { throw new Error('ENOSPC'); },
    });

    const [intent] = intents();
    assert.equal(intent.orderId, 'accepted');
    assert.ok(intent.clientOrderId);
    assert.equal(result.pending, true);
    assert.deepEqual(result.unresolvedRestores, ['a', 'b'].map((orderId) => (
      { orderId, intentId: intent.id, clientOrderId: intent.clientOrderId, acceptedOrderId: 'accepted' }
    )));
  });
});
