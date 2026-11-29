// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { placeFibonacciSellOrder, checkFibonacciSellFill } = require('../src/order-manager');
const { creditFibPartialSell, settleFibCancelledSell, getFibCycleSold, updateAfterFibSellOrder, updateAfterFibSellFill, settleFibSellAndCarryUncoveredBuys, updateAfterFibBuy, getFibonacciCycleInfo, migrateState } = require('../src/dca-state');
const { getFibonacciSellQuantity, createInitialFibState } = require('../src/fibonacci-utils');

// ---------------------------------------------------------------------------
// issue #200 — Fibonacci sell-consolidation state machine
//   Bug A: the alreadyFilled path drops the just-executed buy from cycle
//          accounting (updateAfterFibSellFill's excess-detection re-seed
//          handles this generically — see the "top-of-cycle path" describe
//          block below, which covers both call sites uniformly).
//   Bug B: a partially-filled previous sell is left live / re-sold from
//          reserves (placeFibonacciSellOrder now inspects filledSize, cancels
//          the remainder, credits the executed portion, and shrinks the new
//          consolidated sell by the already-sold quantity).
// ---------------------------------------------------------------------------

const baseConfig = () => ({
  productId: 'ETH-USD',
  holdbackPercent: 15,
  sellMarkupPercent: 5,
});

/**
 * Build a fake adapter. getOrder/cancelOrder/getOrderFillSummary behaviour is
 * supplied per-test so we can model Gemini and Coinbase status shapes; the
 * placeLimitSell / getCurrentPrice defaults just let the new order land.
 */
const makeAdapter = ({ getOrder, cancelOrder, getOrderFillSummary, currentPrice = 1000, calls = [] }) => ({
  getOrder: async (orderId) => { calls.push({ method: 'getOrder', orderId }); return getOrder(orderId); },
  cancelOrder: async (orderId) => { calls.push({ method: 'cancelOrder', orderId }); return cancelOrder(orderId); },
  getOrderFillSummary: async (orderId) => { calls.push({ method: 'getOrderFillSummary', orderId }); return getOrderFillSummary(orderId); },
  getCurrentPrice: async () => currentPrice,
  placeLimitSell: async (productId, qty, price) => {
    calls.push({ method: 'placeLimitSell', qty, price });
    return { success: true, orderId: `new-sell-${qty.toFixed(8)}`, baseSize: qty, limitPrice: price };
  },
});

/**
 * getOrder stub for a live sell that gets cancelled: serves `pre` until the
 * adapter's cancelOrder has been called (tracked through the shared `calls`
 * log), then each entry of `post` in turn (the last one repeats). Models the
 * post-cancel status read (issue #1889).
 */
const cancelAware = (calls, pre, ...post) => () => {
  const cancelIndex = calls.findIndex(c => c.method === 'cancelOrder');
  if (cancelIndex < 0) return pre;
  const postReads = calls.slice(cancelIndex).filter(c => c.method === 'getOrder').length;
  return post[Math.min(postReads, post.length) - 1];
};
const noFees = () => ({ totalFees: 0, totalRebates: 0, netFees: 0 });

// ===========================================================================
// placeFibonacciSellOrder — prev-sell dispatch (Bug B)
// ===========================================================================
describe('placeFibonacciSellOrder — fully-filled previous sell (alreadyFilled)', () => {
  it('Gemini FILLED status returns alreadyFilled and places no new order', async () => {
    const calls = [];
    const adapter = makeAdapter({
      calls,
      getOrder: () => ({ status: 'FILLED', filledSize: 1.0, filledValue: 2000, averageFilledPrice: 2000 }),
      cancelOrder: () => ({ success: true }),
      getOrderFillSummary: () => ({ totalFees: 0, totalRebates: 0, netFees: 0 }),
    });

    const result = await placeFibonacciSellOrder(baseConfig(), 1.05, 1900, 'prev-1', adapter);

    assert.equal(result.alreadyFilled, true);
    assert.equal(result.sellOrder, null);
    assert.ok(!calls.some(c => c.method === 'cancelOrder'), 'must not cancel a fully-filled order');
    assert.ok(!calls.some(c => c.method === 'placeLimitSell'), 'must not place a new order');
  });

  it('Coinbase FILLED status returns alreadyFilled', async () => {
    const calls = [];
    const adapter = makeAdapter({
      calls,
      getOrder: () => ({ status: 'FILLED', filledSize: 1.0, filledValue: 2000, averageFilledPrice: 2000 }),
      cancelOrder: () => ({ success: true }),
      getOrderFillSummary: () => ({ totalFees: 0, totalRebates: 0, netFees: 0 }),
    });

    const result = await placeFibonacciSellOrder(baseConfig(), 1.05, 1900, 'prev-cb', adapter);
    assert.equal(result.alreadyFilled, true);
  });
});

describe('placeFibonacciSellOrder — partially-filled previous sell (Bug B)', () => {
  it('Gemini PARTIALLY_FILLED: cancels remainder, credits executed portion, shrinks new sell', async () => {
    const calls = [];
    const config = baseConfig();
    // Prev cycle sell for 1.0 ETH, 40% executed (0.4 ETH) at 2000, still live.
    const adapter = makeAdapter({
      calls,
      getOrder: cancelAware(calls,
        { status: 'PARTIALLY_FILLED', filledSize: 0.4, filledValue: 800, averageFilledPrice: 2000 },
        { status: 'CANCELLED', filledSize: 0.4, filledValue: 800, averageFilledPrice: 2000 }),
      cancelOrder: () => ({ success: true }),
      getOrderFillSummary: () => ({ totalFees: 1.6, totalRebates: 0.2, netFees: 1.4 }),
    });

    const cumulativeAsset = 1.05;
    const result = await placeFibonacciSellOrder(config, cumulativeAsset, 1900, 'prev-partial', adapter);

    // Remainder cancelled
    assert.ok(calls.some(c => c.method === 'cancelOrder' && c.orderId === 'prev-partial'));
    assert.equal(result.alreadyFilled, false);

    // New sell sized from full-cycle target MINUS already-sold 0.4
    const target = getFibonacciSellQuantity(cumulativeAsset, config.holdbackPercent);
    assert.ok(Math.abs(result.sellQuantity - (target - 0.4)) < 1e-9, `sell qty should exclude already-sold portion (got ${result.sellQuantity})`);

    // Holdback still a fraction of the FULL cumulative (design intent)
    assert.ok(Math.abs(result.holdbackAsset - cumulativeAsset * 0.15) < 1e-9);

    // Executed-portion fill details returned for the caller to book
    assert.ok(result.prevFill, 'prevFill must be returned');
    assert.equal(result.prevFill.filledSize, 0.4);
    assert.equal(result.prevFill.fillValue, 800);
    assert.ok(Math.abs(result.prevFill.netProceeds - (800 - 1.4)) < 1e-9);
  });

  it('Coinbase OPEN with filled_size>0 is treated as partial (not a clean cancel-and-replace)', async () => {
    const calls = [];
    const config = baseConfig();
    // Coinbase labels a live partial as OPEN with a non-zero filled_size.
    const adapter = makeAdapter({
      calls,
      getOrder: cancelAware(calls,
        { status: 'OPEN', filledSize: 0.4, filledValue: 820, averageFilledPrice: 2050 },
        { status: 'CANCELLED', filledSize: 0.4, filledValue: 820, averageFilledPrice: 2050 }),
      cancelOrder: () => ({ success: true }),
      getOrderFillSummary: () => ({ totalFees: 2.0, totalRebates: 0, netFees: 2.0 }),
    });

    const cumulativeAsset = 1.05;
    const result = await placeFibonacciSellOrder(config, cumulativeAsset, 1900, 'cb-partial', adapter);

    assert.equal(result.alreadyFilled, false);
    assert.ok(result.prevFill, 'Coinbase partial must also produce prevFill');
    assert.equal(result.prevFill.filledSize, 0.4);

    const target = getFibonacciSellQuantity(cumulativeAsset, config.holdbackPercent);
    assert.ok(Math.abs(result.sellQuantity - (target - 0.4)) < 1e-9, 'new sell is not oversized (no dip into reserves)');
  });

  it('partial where cancel is refused (filled between check and cancel) routes through fill path', async () => {
    const calls = [];
    const adapter = makeAdapter({
      calls,
      getOrder: () => ({ status: 'PARTIALLY_FILLED', filledSize: 0.4, filledValue: 800, averageFilledPrice: 2000 }),
      cancelOrder: () => ({ success: false }), // filled in the race
      getOrderFillSummary: () => ({ totalFees: 0, totalRebates: 0, netFees: 0 }),
    });

    const result = await placeFibonacciSellOrder(baseConfig(), 1.05, 1900, 'raced', adapter);

    assert.equal(result.alreadyFilled, true, 'refused cancel must route through the fill path');
    assert.ok(!calls.some(c => c.method === 'placeLimitSell'), 'no new order placed when treated as filled');
  });
});

describe('placeFibonacciSellOrder — fully-open previous sell (cancel and replace)', () => {
  it('OPEN with zero fills cancels and places a full consolidated sell', async () => {
    const calls = [];
    const config = baseConfig();
    const adapter = makeAdapter({
      calls,
      getOrder: cancelAware(calls,
        { status: 'OPEN', filledSize: 0, filledValue: 0, averageFilledPrice: 0 },
        { status: 'CANCELLED', filledSize: 0, filledValue: 0, averageFilledPrice: 0 }),
      cancelOrder: () => ({ success: true }),
      getOrderFillSummary: () => ({ totalFees: 0, totalRebates: 0, netFees: 0 }),
    });

    const cumulativeAsset = 1.05;
    const result = await placeFibonacciSellOrder(config, cumulativeAsset, 1900, 'open-1', adapter);

    assert.ok(calls.some(c => c.method === 'cancelOrder'));
    assert.equal(result.alreadyFilled, false);
    assert.equal(result.prevFill, null);
    const target = getFibonacciSellQuantity(cumulativeAsset, config.holdbackPercent);
    assert.ok(Math.abs(result.sellQuantity - target) < 1e-9, 'full consolidated size when nothing was executed');
  });

  it('a terminal (CANCELLED) prev order with a residual fill is not re-cancelled — credits it and shrinks the new sell (issue #1887)', async () => {
    const calls = [];
    const config = baseConfig();
    const adapter = makeAdapter({
      calls,
      getOrder: () => ({ status: 'CANCELLED', filledSize: 0.1, filledValue: 200, averageFilledPrice: 2000 }),
      cancelOrder: () => ({ success: true }),
      getOrderFillSummary: () => ({ totalFees: 0.3, totalRebates: 0, netFees: 0.3 }),
    });

    const cumulativeAsset = 1.05;
    const result = await placeFibonacciSellOrder(config, cumulativeAsset, 1900, 'cancelled-1', adapter);

    assert.ok(!calls.some(c => c.method === 'cancelOrder'), 'must not cancel a terminal order');
    assert.equal(result.alreadyFilled, false);
    assert.ok(result.prevFill, 'the executed portion is handed back for crediting');
    assert.equal(result.prevFill.orderId, 'cancelled-1');
    assert.equal(result.prevFill.filledSize, 0.1);
    assert.equal(result.prevFill.cancelled, true);
    assert.ok(Math.abs(result.prevFill.netProceeds - (200 - 0.3)) < 1e-9);
    const target = getFibonacciSellQuantity(cumulativeAsset, config.holdbackPercent);
    assert.ok(Math.abs(result.sellQuantity - (target - 0.1)) < 1e-9, 'the executed 0.1 is not offered again');
    assert.ok(Math.abs(result.holdbackAsset - cumulativeAsset * 0.15) < 1e-9, 'holdback stays a fraction of the full cycle');
  });

  it('an EXPIRED 2-unit cycle sell that executed 0.4 is replaced by 1.6, not 2 (issue #1887)', async () => {
    const calls = [];
    const config = { ...baseConfig(), holdbackPercent: 0 };
    const adapter = makeAdapter({
      calls,
      getOrder: () => ({ status: 'EXPIRED', filledSize: 0.4, filledValue: 42, averageFilledPrice: 105 }),
      cancelOrder: () => ({ success: true }),
      getOrderFillSummary: () => ({ totalFees: 0.1, totalRebates: 0, netFees: 0.1 }),
    });

    const result = await placeFibonacciSellOrder(config, 2, 100, 'expired-1', adapter);

    const placed = calls.filter(c => c.method === 'placeLimitSell');
    assert.equal(placed.length, 1);
    assert.ok(Math.abs(placed[0].qty - 1.6) < 1e-9, `replacement submitted ${placed[0].qty}`);
    assert.ok(Math.abs(result.prevFill.netProceeds - 41.9) < 1e-9);
  });

  it('a zero-fill terminal prev order places the full remaining sell and credits nothing', async () => {
    const calls = [];
    const config = baseConfig();
    const adapter = makeAdapter({
      calls,
      getOrder: () => ({ status: 'CANCELLED', filledSize: 0, filledValue: 0, averageFilledPrice: 0 }),
      cancelOrder: () => ({ success: true }),
      getOrderFillSummary: () => ({ totalFees: 0, totalRebates: 0, netFees: 0 }),
    });

    const result = await placeFibonacciSellOrder(config, 1.05, 1900, 'cancelled-0', adapter);

    assert.ok(!calls.some(c => c.method === 'cancelOrder'));
    assert.ok(!calls.some(c => c.method === 'getOrderFillSummary'), 'no money moved, so no fee lookup');
    assert.equal(result.prevFill, null);
    assert.ok(Math.abs(result.sellQuantity - getFibonacciSellQuantity(1.05, config.holdbackPercent)) < 1e-9);
  });

  it('an UNKNOWN prev status keeps the order owned: no cancel, no credit, no replacement', async () => {
    const calls = [];
    const adapter = makeAdapter({
      calls,
      getOrder: () => ({ status: 'UNKNOWN', filledSize: 0.3, filledValue: 600, averageFilledPrice: 2000 }),
      cancelOrder: () => ({ success: true }),
      getOrderFillSummary: () => ({ totalFees: 0, totalRebates: 0, netFees: 0 }),
    });

    await assert.rejects(() => placeFibonacciSellOrder(baseConfig(), 1.05, 1900, 'unknown-1', adapter), /unconfirmed status UNKNOWN/);

    assert.ok(!calls.some(c => c.method === 'cancelOrder'));
    assert.ok(!calls.some(c => c.method === 'placeLimitSell'), 'a possibly-live order is never doubled');
    assert.ok(!calls.some(c => c.method === 'getOrderFillSummary'));
  });

  it('subtracts asset the cycle already sold through earlier partials from every replacement', async () => {
    const calls = [];
    const config = baseConfig();
    const adapter = makeAdapter({
      calls,
      getOrder: cancelAware(calls,
        { status: 'OPEN', filledSize: 0, filledValue: 0, averageFilledPrice: 0 },
        { status: 'CANCELLED', filledSize: 0, filledValue: 0, averageFilledPrice: 0 }),
      cancelOrder: () => ({ success: true }),
      getOrderFillSummary: () => ({ totalFees: 0, totalRebates: 0, netFees: 0 }),
    });

    const result = await placeFibonacciSellOrder(config, 2, 1900, 'open-2', adapter, null, { soldAsset: 0.4, creditedSellOrderIds: ['old-partial'] });

    const target = getFibonacciSellQuantity(2, config.holdbackPercent);
    assert.ok(Math.abs(result.sellQuantity - (target - 0.4)) < 1e-9);
    assert.equal(result.prevFill, null);
  });

  it('a redelivered terminal prev order that was already credited is not subtracted or credited again', async () => {
    const calls = [];
    const config = baseConfig();
    const adapter = makeAdapter({
      calls,
      getOrder: () => ({ status: 'CANCELLED', filledSize: 0.4, filledValue: 800, averageFilledPrice: 2000 }),
      cancelOrder: () => ({ success: true }),
      getOrderFillSummary: () => ({ totalFees: 0, totalRebates: 0, netFees: 0 }),
    });

    const result = await placeFibonacciSellOrder(config, 2, 1900, 'done-1', adapter, null, { soldAsset: 0.4, creditedSellOrderIds: ['done-1'] });

    const target = getFibonacciSellQuantity(2, config.holdbackPercent);
    assert.ok(Math.abs(result.sellQuantity - (target - 0.4)) < 1e-9, 'the 0.4 is subtracted exactly once');
    assert.equal(result.prevFill, null, 'nothing new to credit');
  });

  it('OPEN cancel refused (filled in race) routes through fill path', async () => {
    const calls = [];
    const adapter = makeAdapter({
      calls,
      getOrder: () => ({ status: 'OPEN', filledSize: 0, filledValue: 0, averageFilledPrice: 0 }),
      cancelOrder: () => ({ success: false }),
      getOrderFillSummary: () => ({ totalFees: 0, totalRebates: 0, netFees: 0 }),
    });

    const result = await placeFibonacciSellOrder(baseConfig(), 1.05, 1900, 'open-raced', adapter);
    assert.equal(result.alreadyFilled, true);
    assert.ok(!calls.some(c => c.method === 'placeLimitSell'));
  });
});

// ===========================================================================
// issue #1889 — executions that land while the cancel is in flight
// ===========================================================================
describe('placeFibonacciSellOrder — execution during cancellation (issue #1889)', () => {
  const OPEN0 = { status: 'OPEN', filledSize: 0, filledValue: 0, averageFilledPrice: 0 };
  const config2 = () => ({ ...baseConfig(), holdbackPercent: 0 });
  const placed = (calls) => calls.filter(c => c.method === 'placeLimitSell');

  it('0 -> positive: a fill that lands during cancel of a zero-fill sell is credited and shrinks the replacement', async () => {
    const calls = [];
    const adapter = makeAdapter({
      calls,
      getOrder: cancelAware(calls, OPEN0, { status: 'CANCELLED', filledSize: 0.3, filledValue: 31.5, averageFilledPrice: 105 }),
      cancelOrder: () => ({ success: true }),
      getOrderFillSummary: () => ({ totalFees: 0.1, totalRebates: 0, netFees: 0.1 }),
    });

    const result = await placeFibonacciSellOrder(config2(), 2, 100, 'zero-then-fill', adapter);

    assert.equal(result.alreadyFilled, false);
    assert.equal(result.prevFill.filledSize, 0.3);
    assert.equal(result.prevFill.fillValue, 31.5);
    assert.ok(Math.abs(result.prevFill.netProceeds - 31.4) < 1e-9);
    assert.equal(placed(calls).length, 1);
    assert.ok(Math.abs(placed(calls)[0].qty - 1.7) < 1e-9, `replacement submitted ${placed(calls)[0].qty}`);
  });

  it('positive -> larger: the confirmed final execution, not the pre-cancel read, is credited and sized, once', async () => {
    const calls = [];
    const adapter = makeAdapter({
      calls,
      getOrder: cancelAware(calls,
        { status: 'PARTIALLY_FILLED', filledSize: 0.2, filledValue: 21, averageFilledPrice: 105 },
        { status: 'CANCELLED', filledSize: 0.5, filledValue: 52.5, averageFilledPrice: 105 }),
      cancelOrder: () => ({ success: true }),
      getOrderFillSummary: () => ({ totalFees: 0.2, totalRebates: 0, netFees: 0.2 }),
    });

    const result = await placeFibonacciSellOrder(config2(), 2, 100, 'partial-then-more', adapter);

    assert.equal(result.prevFill.filledSize, 0.5);
    assert.equal(result.prevFill.fillValue, 52.5);
    assert.ok(Math.abs(result.prevFill.netProceeds - 52.3) < 1e-9);
    assert.equal(placed(calls).length, 1);
    assert.ok(Math.abs(placed(calls)[0].qty - 1.5) < 1e-9, `replacement submitted ${placed(calls)[0].qty}`);
    assert.equal(calls.filter(c => c.method === 'cancelOrder').length, 1);
  });

  it('a redelivered final snapshot already credited to the cycle is not subtracted or handed back twice', async () => {
    const calls = [];
    const adapter = makeAdapter({
      calls,
      getOrder: cancelAware(calls,
        { status: 'PARTIALLY_FILLED', filledSize: 0.2, filledValue: 21, averageFilledPrice: 105 },
        { status: 'CANCELLED', filledSize: 0.5, filledValue: 52.5, averageFilledPrice: 105 }),
      cancelOrder: () => ({ success: true }),
      getOrderFillSummary: noFees,
    });

    const result = await placeFibonacciSellOrder(config2(), 2, 100, 'credited-1', adapter, null, { soldAsset: 0.5, creditedSellOrderIds: ['credited-1'] });

    assert.equal(result.prevFill, null);
    assert.ok(Math.abs(placed(calls)[0].qty - 1.5) < 1e-9, 'the 0.5 is subtracted exactly once');
  });

  it('full execution during cancel of a zero-fill sell routes to the completed-cycle path without a replacement', async () => {
    const calls = [];
    const adapter = makeAdapter({
      calls,
      getOrder: cancelAware(calls, OPEN0, { status: 'FILLED', filledSize: 2, filledValue: 210, averageFilledPrice: 105 }),
      cancelOrder: () => ({ success: true }),
      getOrderFillSummary: noFees,
    });

    const result = await placeFibonacciSellOrder(config2(), 2, 100, 'zero-then-full', adapter);

    assert.equal(result.alreadyFilled, true);
    assert.equal(result.sellOrder, null);
    assert.equal(placed(calls).length, 0, 'a fully-sold cycle is never sold again');
  });

  it('full execution during cancel of a partial sell routes to the completed-cycle path without a replacement', async () => {
    const calls = [];
    const adapter = makeAdapter({
      calls,
      getOrder: cancelAware(calls,
        { status: 'PARTIALLY_FILLED', filledSize: 0.2, filledValue: 21, averageFilledPrice: 105 },
        { status: 'FILLED', filledSize: 2, filledValue: 210, averageFilledPrice: 105 }),
      cancelOrder: () => ({ success: true }),
      getOrderFillSummary: noFees,
    });

    const result = await placeFibonacciSellOrder(config2(), 2, 100, 'partial-then-full', adapter);

    assert.equal(result.alreadyFilled, true);
    assert.equal(placed(calls).length, 0);
  });

  for (const [label, pre] of [
    ['zero-fill', OPEN0],
    ['partial', { status: 'PARTIALLY_FILLED', filledSize: 0.2, filledValue: 21, averageFilledPrice: 105 }],
  ]) {
    for (const post of ['OPEN', 'PENDING', 'PARTIALLY_FILLED', 'UNKNOWN']) {
      it(`asynchronous cancel of a ${label} sell still reading ${post} keeps the old identity: no credit, no replacement`, async () => {
        const calls = [];
        const adapter = makeAdapter({
          calls,
          getOrder: cancelAware(calls, pre, { status: post, filledSize: 0.2, filledValue: 21, averageFilledPrice: 105 }),
          cancelOrder: () => ({ success: true }),
          getOrderFillSummary: noFees,
        });

        await assert.rejects(
          () => placeFibonacciSellOrder(config2(), 2, 100, 'async-cancel', adapter),
          /not confirmed terminal/
        );

        assert.equal(placed(calls).length, 0, 'an order that may still execute is never replaced');
        assert.ok(!calls.some(c => c.method === 'getOrderFillSummary'), 'nothing is credited from an unconfirmed snapshot');
      });
    }

    it(`a failed post-cancel read of a ${label} sell propagates and submits no replacement`, async () => {
      const calls = [];
      const adapter = makeAdapter({
        calls,
        getOrder: (...args) => {
          const out = cancelAware(calls, pre, null)(...args);
          if (out === null) throw new Error('exchange unavailable');
          return out;
        },
        cancelOrder: () => ({ success: true }),
        getOrderFillSummary: noFees,
      });

      await assert.rejects(() => placeFibonacciSellOrder(config2(), 2, 100, 'read-fails', adapter), /exchange unavailable/);
      assert.equal(placed(calls).length, 0);
    });
  }

  it('an ambiguous cancel response still submits nothing and defers to the fill check', async () => {
    const calls = [];
    const adapter = makeAdapter({
      calls,
      getOrder: () => OPEN0,
      cancelOrder: () => ({ success: undefined }),
      getOrderFillSummary: noFees,
    });

    const result = await placeFibonacciSellOrder(config2(), 2, 100, 'ambiguous-cancel', adapter);
    assert.equal(result.alreadyFilled, true);
    assert.equal(placed(calls).length, 0);
  });
});

// ===========================================================================
// dca-state helpers (Bug A re-seed + Bug B partial credit)
//
// The Bug A re-seed itself is covered by the "updateAfterFibSellFill (Bug A,
// top-of-cycle path)" describe block below — it re-seeds excess generically
// (any buy folded into cumulative after the last successful consolidation
// snapshot, not just a single named buy), which is what both the in-cycle
// and top-of-cycle call sites actually rely on in production.
// ===========================================================================

describe('updateAfterFibSellFill (Bug A, top-of-cycle path) — re-seed excess from a stale-order fill', () => {
  it('re-seeds a later buy that never got re-consolidated into the sell that just filled', () => {
    // interval 1: buy_1, then a consolidated sell is placed and snapshots
    // fibSellOrderCovered* at buy_1's totals.
    const state = { ...createInitialFibState(), usdcFundSize: 5000, outstandingOrdersAsset: 0, outstandingOrdersUSDC: 0, assetReserves: 0 };
    const config = {};
    const buy1 = { assetAmount: 0.5, usdcAmount: 1000, netFees: 2 };
    updateAfterFibBuy(state, buy1, config);
    const sellOrder1 = { orderId: 'sell-1', limitPrice: 2200 };
    updateAfterFibSellOrder(state, sellOrder1, 0.4, 0.1);

    // interval 2: buy_2 folds into cumulative, but the retry to re-consolidate
    // the sell (placeFibonacciSellOrder) throws — state.fibActiveSellOrderId
    // and fibSellOrderCovered* are left pointing at the buy_1-only snapshot.
    const buy2 = { assetAmount: 0.3, usdcAmount: 600, netFees: 1 };
    updateAfterFibBuy(state, buy2, config);

    assert.equal(state.fibCumulativeAsset, 0.8, 'cumulative folds both buys');
    assert.equal(state.fibSellOrderCoveredAsset, 0.5, 'covered snapshot still only reflects buy_1');

    // interval 3 (top-of-cycle check): the STALE sell_1 (sized only for
    // buy_1) fills. It must not wipe out buy_2's uncovered contribution.
    const fibFill = { filledSize: 0.4, fillValue: 880, fees: 0, rebates: 0, netFees: 0, netProceeds: 880 };
    updateAfterFibSellFill(state, fibFill);

    assert.ok(Math.abs(state.fibCumulativeAsset - 0.3) < 1e-9, 'buy_2 survives as the seed of the fresh cycle, not dropped');
    assert.ok(Math.abs(state.fibCumulativeCost - 601) < 1e-9, "buy_2's cost basis (usdcAmount + netFees) is preserved");
    assert.equal(state.fibPosition, 1, 'one uncovered buy accumulated → next buy is Fibonacci position 1');
    assert.ok(state.fibCycleStartTime, 'a fresh cycle start time is stamped');
  });

  it('is a no-op reset when the fill fully covers current cumulative (normal path)', () => {
    const state = { ...createInitialFibState(), usdcFundSize: 5000, outstandingOrdersAsset: 0, outstandingOrdersUSDC: 0, assetReserves: 0 };
    const config = {};
    const buy1 = { assetAmount: 0.5, usdcAmount: 1000, netFees: 2 };
    updateAfterFibBuy(state, buy1, config);
    const sellOrder1 = { orderId: 'sell-1', limitPrice: 2200 };
    updateAfterFibSellOrder(state, sellOrder1, 0.4, 0.1);

    // No further buys — the sell that fills fully covers current cumulative.
    const fibFill = { filledSize: 0.4, fillValue: 880, fees: 0, rebates: 0, netFees: 0, netProceeds: 880 };
    updateAfterFibSellFill(state, fibFill);

    assert.equal(state.fibCumulativeAsset, 0, 'cycle fully resets when nothing was left uncovered');
    assert.equal(state.fibCumulativeCost, 0);
    assert.equal(state.fibPosition, 0);
  });

  it('treats a pre-migration state with no coverage snapshot as fully covered (no spurious re-seed)', () => {
    // A state persisted before fibSellOrderCovered* existed has the field
    // missing entirely (undefined), not 0 — must not be treated as "nothing
    // covered", or the first fill after upgrading mid-cycle would wrongly
    // re-seed its whole current cumulative as spurious excess.
    const state = {
      fibCumulativeAsset: 0.8,
      fibCumulativeCost: 1600,
      fibPosition: 2,
      fibPendingHoldback: 0.1,
      outstandingOrdersAsset: 0.4,
      outstandingOrdersUSDC: 880,
      usdcFundSize: 5000,
      assetReserves: 0,
      // fibSellOrderCoveredAsset/Cost/Position intentionally absent
    };
    const fibFill = { filledSize: 0.4, fillValue: 880, fees: 0, rebates: 0, netFees: 0, netProceeds: 880 };
    updateAfterFibSellFill(state, fibFill);

    assert.equal(state.fibCumulativeAsset, 0, 'no snapshot → treated as fully covered, cycle resets cleanly');
    assert.equal(state.fibCumulativeCost, 0);
    assert.equal(state.fibPosition, 0);
  });
});

describe('creditFibPartialSell (Bug B) — book executed portion without resetting cycle', () => {
  it('credits net proceeds to the fund and does not reset the cycle or credit reserves', () => {
    const state = {
      usdcFundSize: 1000,
      outstandingOrdersAsset: 0.9,
      outstandingOrdersUSDC: 1800,
      assetReserves: 0.2,
      fibCumulativeCost: 2000,
      fibCumulativeAsset: 1.05,
      fibPosition: 4,
      fibPendingHoldback: 0.15,
      totalFees: 5,
      totalRebates: 1,
      netFees: 4,
    };
    const prevFill = { filledSize: 0.4, fillValue: 800, fees: 1.6, rebates: 0.2, netFees: 1.4, netProceeds: 798.6 };

    creditFibPartialSell(state, prevFill);

    assert.ok(Math.abs(state.usdcFundSize - (1000 + 798.6)) < 1e-9, 'net proceeds credited to fund');
    assert.ok(Math.abs(state.outstandingOrdersAsset - 0.5) < 1e-9);
    assert.ok(Math.abs(state.outstandingOrdersUSDC - 1000) < 1e-9);
    // Cycle must continue: cumulative + position untouched, reserves NOT credited
    assert.equal(state.fibCumulativeAsset, 1.05, 'cycle cumulative untouched (cycle continues)');
    assert.equal(state.fibPosition, 4, 'cycle position untouched');
    assert.equal(state.assetReserves, 0.2, 'holdback reserves NOT credited on a partial');
    // Fees accumulated
    assert.ok(Math.abs(state.netFees - (4 + 1.4)) < 1e-9);
    assert.ok(Math.abs(state.totalFees - (5 + 1.6)) < 1e-9);
  });

  it('credits each sell once and accumulates what the cycle sold (issue #1887)', () => {
    const state = { ...createInitialFibState(), usdcFundSize: 1000, outstandingOrdersAsset: 0.9, outstandingOrdersUSDC: 1800, fibCumulativeAsset: 2, fibPosition: 3 };
    const fill = { orderId: 'p-1', filledSize: 0.4, fillValue: 800, fees: 1, rebates: 0, netFees: 1, netProceeds: 799 };

    creditFibPartialSell(state, fill);
    creditFibPartialSell(state, fill);

    assert.ok(Math.abs(state.usdcFundSize - 1799) < 1e-9, 'a redelivered credit is a no-op');
    assert.equal(state.netFees, 1);
    assert.deepEqual(getFibCycleSold(state), { soldAsset: 0.4, creditedSellOrderIds: ['p-1'] });

    creditFibPartialSell(state, { ...fill, orderId: 'p-2', filledSize: 0.2, fillValue: 400, netFees: 0, fees: 0, netProceeds: 400 });
    assert.ok(Math.abs(state.fibCycleSoldAsset - 0.6) < 1e-12);
    assert.deepEqual(state.fibCreditedSellOrderIds, ['p-1', 'p-2']);
  });
});

describe('settleFibCancelledSell (issue #1887) — terminal sell without completion', () => {
  const cycleState = () => ({
    ...createInitialFibState(),
    usdcFundSize: 1000,
    assetReserves: 0.2,
    outstandingOrdersAsset: 1.7,
    outstandingOrdersUSDC: 3400,
    fibCumulativeAsset: 2,
    fibCumulativeCost: 3800,
    fibPosition: 3,
    fibCycleStartTime: 123,
    fibPendingHoldback: 0.3,
    fibActiveSellOrderId: 'active-1',
    fibSellOrderCoveredAsset: 2,
    fibSellOrderCoveredCost: 3800,
    fibSellOrderCoveredPosition: 3,
    totalFees: 0,
    totalRebates: 0,
    netFees: 0,
  });

  it('credits the executed portion, clears the resting identity, and keeps the cycle and its holdback', () => {
    const state = cycleState();
    settleFibCancelledSell(state, { orderId: 'active-1', filledSize: 0.4, fillValue: 840, fees: 1, rebates: 0, netFees: 1, netProceeds: 839, cancelled: true });

    assert.ok(Math.abs(state.usdcFundSize - 1839) < 1e-9);
    assert.equal(state.fibActiveSellOrderId, null, 'nothing rests any more');
    assert.equal(state.outstandingOrdersAsset, 0);
    assert.equal(state.outstandingOrdersUSDC, 0);
    assert.equal(state.fibCycleSoldAsset, 0.4);
    // Cycle continues: no reset, no holdback realization.
    assert.equal(state.fibCumulativeAsset, 2);
    assert.equal(state.fibCumulativeCost, 3800);
    assert.equal(state.fibPosition, 3);
    assert.equal(state.fibCycleStartTime, 123);
    assert.equal(state.fibPendingHoldback, 0.3);
    assert.equal(state.assetReserves, 0.2);
  });

  it('a zero-fill terminal sell credits nothing but still clears the resting identity', () => {
    const state = cycleState();
    settleFibCancelledSell(state, { orderId: 'active-1', filledSize: 0, fillValue: 0, fees: 0, rebates: 0, netFees: 0, netProceeds: 0, cancelled: true });

    assert.equal(state.usdcFundSize, 1000);
    assert.equal(state.fibCycleSoldAsset, 0);
    assert.deepEqual(state.fibCreditedSellOrderIds, []);
    assert.equal(state.fibActiveSellOrderId, null);
    assert.equal(state.fibPosition, 3);
  });

  it('the completing sell realizes the holdback and resets what the cycle sold', () => {
    const state = cycleState();
    settleFibCancelledSell(state, { orderId: 'active-1', filledSize: 0.4, fillValue: 840, fees: 0, rebates: 0, netFees: 0, netProceeds: 840, cancelled: true });
    updateAfterFibSellOrder(state, { orderId: 'replacement-1', limitPrice: 2100 }, 1.3, 0.3);
    assert.ok(Math.abs(state.outstandingOrdersAsset - 1.3) < 1e-12);

    settleFibSellAndCarryUncoveredBuys(state, { orderId: 'replacement-1', filledSize: 1.3, fillValue: 2730, fees: 0, rebates: 0, netFees: 0, netProceeds: 2730 });

    assert.ok(Math.abs(state.usdcFundSize - (1000 + 840 + 2730)) < 1e-9);
    assert.ok(Math.abs(state.assetReserves - 0.5) < 1e-12, 'holdback realized once, at completion');
    assert.equal(state.fibCycleSoldAsset, 0);
    assert.deepEqual(state.fibCreditedSellOrderIds, []);
    assert.equal(state.fibPosition, 0);
  });
});

describe('checkFibonacciSellFill (issue #1887) — terminal outcomes', () => {
  const adapterFor = (order, calls = []) => ({
    getOrder: async () => order,
    getOrderFillSummary: async (orderId) => { calls.push(orderId); return { totalFees: 0.2, totalRebates: 0, netFees: 0.2 }; },
  });

  it('reports a cancelled partial with its executed portion, flagged as not complete', async () => {
    const fill = await checkFibonacciSellFill('s-1', adapterFor({ status: 'CANCELLED', filledSize: 0.4, filledValue: 42, averageFilledPrice: 105 }));
    assert.equal(fill.cancelled, true);
    assert.equal(fill.filledSize, 0.4);
    assert.ok(Math.abs(fill.netProceeds - 41.8) < 1e-9);
  });

  it('reports a zero-fill expiry without a fee lookup', async () => {
    const calls = [];
    const fill = await checkFibonacciSellFill('s-2', adapterFor({ status: 'EXPIRED', filledSize: 0, filledValue: 0 }, calls));
    assert.equal(fill.cancelled, true);
    assert.equal(fill.filledSize, 0);
    assert.deepEqual(calls, []);
  });

  it('a full fill is not flagged cancelled; live and UNKNOWN orders report nothing', async () => {
    const filled = await checkFibonacciSellFill('s-3', adapterFor({ status: 'FILLED', filledSize: 1, filledValue: 100 }));
    assert.equal(filled.cancelled, false);
    assert.equal(await checkFibonacciSellFill('s-4', adapterFor({ status: 'OPEN', filledSize: 0.4 })), null);
    assert.equal(await checkFibonacciSellFill('s-5', adapterFor({ status: 'PARTIALLY_FILLED', filledSize: 0.4 })), null);
    assert.equal(await checkFibonacciSellFill('s-6', adapterFor({ status: 'UNKNOWN', filledSize: 0.4 })), null);
  });
});

describe('completed Fibonacci sell carry contract', () => {
  const cases = [
    { name: 'multiple uncovered buys', asset: 0.75, cost: 1503, position: 3, covered: [0.5, 1000, 1], carry: [0.25, 503, 2] },
    { name: 'fully covered', asset: 0.5, cost: 1000, position: 1, covered: [0.5, 1000, 1] },
    { name: 'absent asset coverage ignores other snapshot fields', asset: 0.5, cost: 1000, position: 1, covered: [undefined, 0, 0] },
    { name: 'explicit zero coverage carries all buys', asset: 0.5, cost: 1000, position: 1, covered: [0, 0, 0], carry: [0.5, 1000, 1] },
    { name: 'below dust threshold', asset: 0.5e-8, cost: 2, position: 2, covered: [0, 0, 0] },
    { name: 'equal to dust threshold', asset: 1e-8, cost: 2, position: 2, covered: [0, 0, 0] },
    { name: 'above dust threshold with minimum position', asset: 2e-8, cost: 2, position: 0, covered: [0, 0, 0], carry: [2e-8, 2, 1] },
    { name: 'incomplete snapshot preserves NaN arithmetic', asset: 0.5, cost: 1000, position: 1, covered: [0, undefined, undefined], carry: [0.5, NaN, NaN] },
  ];
  for (const scenario of cases) {
    it(scenario.name, (t) => {
      const state = {
        ...createInitialFibState(),
        fibCumulativeAsset: scenario.asset,
        fibCumulativeCost: scenario.cost,
        fibPosition: scenario.position,
        fibCycleStartTime: 123,
        fibActiveSellOrderId: 'completed-sell',
        fibPendingHoldback: 0.125,
        fibSellOrderCoveredAsset: scenario.covered[0],
        fibSellOrderCoveredCost: scenario.covered[1],
        fibSellOrderCoveredPosition: scenario.covered[2],
        usdcFundSize: 5000,
        totalAllocated: 1500,
        totalIntervalsRun: 3,
        lastRunId: 'prior-interval',
        lastRunTimestamp: 100,
        totalFees: 5,
        totalRebates: 1,
        netFees: 4,
        assetReserves: 0.25,
        outstandingOrdersAsset: 0.5,
        outstandingOrdersUSDC: 80,
      };
      const before = { ...state };
      const now = t.mock.method(Date, 'now', () => {
        assert.equal(state.fibActiveSellOrderId, null, 'clock read follows reset');
        assert.equal(state.fibCumulativeAsset, 0);
        return 456;
      });
      const result = updateAfterFibSellFill(state, {
        filledSize: 0.375, fillValue: 100, fees: 3, rebates: 1, netFees: 2, netProceeds: 0,
      });
      assert.equal(result, state);
      assert.deepEqual(state, {
        ...before,
        ...createInitialFibState(),
        usdcFundSize: 5098,
        totalFees: 8,
        totalRebates: 2,
        netFees: 6,
        assetReserves: 0.375,
        outstandingOrdersAsset: 0.125,
        outstandingOrdersUSDC: 0,
        ...(scenario.carry ? {
          fibCumulativeAsset: scenario.carry[0],
          fibCumulativeCost: scenario.carry[1],
          fibPosition: scenario.carry[2],
          fibCycleStartTime: 456,
        } : {}),
      });
      assert.equal(now.mock.callCount(), scenario.carry ? 1 : 0);
    });
  }
});

it('keeps the legacy settlement export as the same function', () => {
  assert.equal(updateAfterFibSellFill, settleFibSellAndCarryUncoveredBuys);
});

// ===========================================================================
// issue #1890 — every partial sale in a cycle shrinks every later replacement,
// across intervals and JSON save/reload
// ===========================================================================
describe('Fibonacci replacements across intervals (issue #1890)', () => {
  /**
   * A scripted order book: placed sells rest OPEN until a test executes part
   * (or all) of them; cancel leaves the executed portion on a CANCELLED order.
   */
  const makeBook = () => {
    const orders = new Map();
    let seq = 0;
    const adapter = {
      getOrder: async (orderId) => ({ ...orders.get(orderId) }),
      cancelOrder: async (orderId) => {
        orders.get(orderId).status = 'CANCELLED';
        return { success: true };
      },
      getOrderFillSummary: async () => noFees(),
      getCurrentPrice: async () => 100,
      placeLimitSell: async (productId, qty, price) => {
        const orderId = `sell-${++seq}`;
        orders.set(orderId, { status: 'OPEN', filledSize: 0, filledValue: 0, averageFilledPrice: 0, qty });
        return { success: true, orderId, baseSize: qty, limitPrice: price };
      },
    };
    const execute = (orderId, size, price = 105) => {
      const order = orders.get(orderId);
      order.filledSize += size;
      order.filledValue += size * price;
      order.averageFilledPrice = price;
      if (Math.abs(order.filledSize - order.qty) < 1e-12) order.status = 'FILLED';
    };
    return { adapter, execute, orders };
  };

  /** One interval's buy-then-consolidate, in the engine's order (dca-engine bookAndCoverBuy). */
  const buyAndConsolidate = async (state, config, adapter, assetAmount, price = 100) => {
    updateAfterFibBuy(state, { orderId: `buy-${state.fibPosition || 0}`, assetAmount, usdcAmount: assetAmount * price, price }, config, 'run');
    const cycleInfo = getFibonacciCycleInfo(state);
    const result = await placeFibonacciSellOrder(config, cycleInfo.cumulativeAsset, cycleInfo.avgCostBasis, state.fibActiveSellOrderId, adapter, null, getFibCycleSold(state));
    assert.equal(result.alreadyFilled, false);
    if (result.prevFill) creditFibPartialSell(state, result.prevFill);
    updateAfterFibSellOrder(state, result.sellOrder, result.sellQuantity, result.holdbackAsset);
    return result.sellQuantity;
  };

  /** Save and reload the way state storage does: JSON round trip, then migrateState. */
  const saveAndReload = (state) => migrateState(JSON.parse(JSON.stringify(state)));

  const freshState = () => ({
    usdcFundSize: 10000, totalAllocated: 0, totalIntervalsRun: 0, assetReserves: 0,
    outstandingOrdersAsset: 0, outstandingOrdersUSDC: 0, totalFees: 0, totalRebates: 0, netFees: 0,
    ...createInitialFibState(),
  });
  const close = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-9, `${message}: ${actual} != ${expected}`);
  const zeroHoldback = () => ({ ...baseConfig(), holdbackPercent: 0 });

  it('three buys and two replacements sell 1, 1.5, then 2.5 — not 3 — after a save/reload', async () => {
    const config = zeroHoldback();
    const { adapter, execute } = makeBook();
    let state = freshState();

    close(await buyAndConsolidate(state, config, adapter, 1), 1, 'first sell');
    execute(state.fibActiveSellOrderId, 0.5);
    close(await buyAndConsolidate(state, config, adapter, 1), 1.5, 'first replacement');
    close(state.usdcFundSize, 10000 - 200 + 52.5, 'partial proceeds credited once');

    state = saveAndReload(state);
    close(await buyAndConsolidate(state, config, adapter, 1), 2.5, 'second replacement');
    close(state.fibCumulativeAsset, 3, 'gross cycle buys stay intact');
    close(state.outstandingOrdersAsset, 2.5, 'outstanding is the unsold remainder');
    close(state.fibCycleSoldAsset, 0.5, 'cycle sold');
    close(state.usdcFundSize, 10000 - 300 + 52.5, 'no second credit');
  });

  it('subtracts every partial exactly once across reloads and a second partial replacement, then settles the holdback', async () => {
    const config = { ...baseConfig(), holdbackPercent: 10 };
    const { adapter, execute } = makeBook();
    let state = freshState();

    close(await buyAndConsolidate(state, config, adapter, 1), 0.9, 'first sell');
    execute(state.fibActiveSellOrderId, 0.5);
    state = saveAndReload(state);
    close(await buyAndConsolidate(state, config, adapter, 1), 1.8 - 0.5, 'first replacement');

    state = saveAndReload(state);
    execute(state.fibActiveSellOrderId, 0.7);
    close(await buyAndConsolidate(state, config, adapter, 1), 2.7 - 1.2, 'second (partial) replacement');
    state = saveAndReload(state);
    close(await buyAndConsolidate(state, config, adapter, 1), 3.6 - 1.2, 'third replacement');
    close(state.fibPendingHoldback, 0.4, 'holdback stays on the full cycle allocation');
    close(state.fibCycleSoldAsset, 1.2, 'cycle sold');
    assert.equal(state.assetReserves, 0, 'holdback is not realized by partials');

    state = saveAndReload(state);
    const finalSellId = state.fibActiveSellOrderId;
    execute(finalSellId, 2.4);
    const fill = await checkFibonacciSellFill(finalSellId, adapter);
    settleFibSellAndCarryUncoveredBuys(state, fill);
    close(state.assetReserves, 0.4, 'holdback credited on final settlement');
    close(0.5 + 0.7 + fill.filledSize, 3.6, 'the cycle sold its target exactly once');
    close(state.usdcFundSize, 10000 - 400 + 3.6 * 105, 'all proceeds credited once');
    assert.equal(state.fibCycleSoldAsset, 0);
    assert.equal(state.fibCumulativeAsset, 0);
    close(state.outstandingOrdersAsset, 0, 'nothing outstanding');
  });

  it('a no-partial replacement still re-covers the whole cycle', async () => {
    const config = { ...baseConfig(), holdbackPercent: 10 };
    const { adapter } = makeBook();
    let state = freshState();
    await buyAndConsolidate(state, config, adapter, 1);
    state = saveAndReload(state);
    close(await buyAndConsolidate(state, config, adapter, 1), 1.8, 'replacement');
    assert.equal(state.fibCycleSoldAsset, 0);
  });

  describe('a cycle saved before fibCycleSoldAsset existed', () => {
    /**
     * Strip the cycle-wide sold fields, as a pre-#1887 save would have. The
     * states below have one replacement after the partial, which the legacy
     * engine sized exactly as the current one does (it subtracted the partial
     * of the sell it replaced), so they match what a legacy save held.
     */
    const asLegacy = (state) => {
      const legacy = JSON.parse(JSON.stringify(state));
      delete legacy.fibCycleSoldAsset;
      delete legacy.fibCreditedSellOrderIds;
      return legacy;
    };

    for (const holdbackPercent of [0, 10]) {
      it(`recovers the earlier partial sale from its coverage (holdback ${holdbackPercent}%)`, async () => {
        const config = { ...baseConfig(), holdbackPercent };
        const { adapter, execute } = makeBook();
        let state = freshState();
        await buyAndConsolidate(state, config, adapter, 1);
        execute(state.fibActiveSellOrderId, 0.5);
        await buyAndConsolidate(state, config, adapter, 1);

        state = migrateState(asLegacy(state));
        close(state.fibCycleSoldAsset, 0.5, 'recovered sold');
        const keep = 1 - holdbackPercent / 100;
        close(await buyAndConsolidate(state, config, adapter, 1), 3 * keep - 0.5, 'replacement');
      });
    }

    it('keeps a live partial of the current sell counted once', async () => {
      const config = zeroHoldback();
      const { adapter, execute } = makeBook();
      let state = freshState();
      await buyAndConsolidate(state, config, adapter, 1);
      execute(state.fibActiveSellOrderId, 0.5);
      await buyAndConsolidate(state, config, adapter, 1);
      execute(state.fibActiveSellOrderId, 0.25);

      state = migrateState(asLegacy(state));
      close(state.fibCycleSoldAsset, 0.5, 'only the credited partial is recovered');
      close(await buyAndConsolidate(state, config, adapter, 1), 3 - 0.75, 'replacement');
      close(state.fibCycleSoldAsset, 0.75, 'both partials, once each');
    });

    it('reads nothing sold without an active sell, without a coverage snapshot, or with only dust', () => {
      assert.equal(migrateState({ fibCumulativeAsset: 1, fibActiveSellOrderId: null, outstandingOrdersAsset: 0 }).fibCycleSoldAsset, undefined);
      assert.equal(migrateState({ fibCumulativeAsset: 1, fibActiveSellOrderId: 's', outstandingOrdersAsset: 1 }).fibCycleSoldAsset, 0);
      assert.equal(migrateState({ fibActiveSellOrderId: 's', fibSellOrderCoveredAsset: 2, fibPendingHoldback: 0.2, outstandingOrdersAsset: 1.8 + 1e-9 }).fibCycleSoldAsset, 0);
      assert.equal(migrateState({ fibActiveSellOrderId: 's', fibSellOrderCoveredAsset: 2, fibPendingHoldback: 0, outstandingOrdersAsset: 2.5 }).fibCycleSoldAsset, 0);
      assert.equal(migrateState({ fibActiveSellOrderId: 's', fibSellOrderCoveredAsset: 2, fibCycleSoldAsset: 0.1, outstandingOrdersAsset: 1 }).fibCycleSoldAsset, 0.1, 'a tracked value is never re-derived');
    });
  });
});

// ---------------------------------------------------------------------------
// issue #2098 — the accepted cycle sell is handed to its owner, with everything
// needed to persist it, before the placement is reported to the caller.
// ---------------------------------------------------------------------------
describe('placeFibonacciSellOrder — accepted-sell handoff (issue #2098)', () => {
  it('hands off a reconciled sell with its requested shape and the credited previous fill', async () => {
    const calls = [];
    const adapter = {
      ...makeAdapter({
        calls,
        getOrder: () => ({ status: 'CANCELLED', filledSize: 0.1, filledValue: 200, averageFilledPrice: 2000 }),
        cancelOrder: () => ({ success: true }),
        getOrderFillSummary: noFees,
      }),
      placeLimitSell: async () => { throw Object.assign(new Error('socket hang up'), { unknownOutcome: true, clientOrderId: 'coid' }); },
      findOrderByClientOrderId: async () => ({ orderId: 'adopted', status: 'OPEN', filledSize: 0 }),
    };
    const accepted = [];

    const result = await placeFibonacciSellOrder(baseConfig(), 1, 1900, 'prev', adapter, null, {}, {
      onAccepted: (handoff) => accepted.push(structuredClone(handoff)),
    });

    assert.equal(accepted.length, 1);
    const [{ sellOrder, sellQuantity, holdbackAsset, prevFill }] = accepted;
    assert.equal(sellOrder.orderId, 'adopted');
    assert.equal(sellOrder.baseSize, sellQuantity);
    assert.equal(sellOrder.limitPrice, 1900 * 1.05);
    assert.ok(Math.abs(sellQuantity - 0.75) < 1e-9);
    assert.ok(Math.abs(holdbackAsset - 0.15) < 1e-9);
    assert.equal(prevFill.orderId, 'prev');
    assert.equal(result.sellOrder.orderId, 'adopted');
  });

  it('reports a handoff failure with the accepted order id, never as a rejection', async () => {
    const adapter = makeAdapter({ getOrder: () => null, cancelOrder: () => null, getOrderFillSummary: noFees });

    await assert.rejects(
      placeFibonacciSellOrder(baseConfig(), 1, 1900, null, adapter, null, {}, { onAccepted: () => { throw new Error('ENOSPC'); } }),
      (err) => err.handoffFailed === true && /^new-sell-/.test(err.orderId),
    );
  });
});
