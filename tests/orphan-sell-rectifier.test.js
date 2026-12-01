// @ts-check
// Pure decision table for startup's untracked-sell rectification. The
// engine-level behavior (adopt / cancel / leave, ordering, retry) is covered
// by startup-orphan-orders.test.js; this pins the matching rules.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const { planUntrackedSellRectification } = require('../src/orphan-sell-rectifier');
const { createEngineClientOrderId } = require('../src/engine-client-order-id');

const EXCHANGE = 'coinbase';
const PAIR = 'BTC-USDC';
const tag = () => createEngineClientOrderId(EXCHANGE, PAIR);
const sell = (orderId, over = {}) => ({
  orderId, productId: PAIR, side: 'SELL', status: 'OPEN', size: 0.01, originalSize: 0.01,
  price: 100, filledSize: 0, createdTime: '2026-11-21T00:00:00Z', clientOrderId: tag(), ...over,
});
const body = (id, over = {}) => ({ id, assetQty: 0.011, avgPrice: 90, costBasis: 0.99, tpOrderId: null, ...over });

const plan = (orders, bodies, over = {}) => planUntrackedSellRectification({
  orders, bodies, trackedOrderIds: new Set(), exchange: EXCHANGE, pair: PAIR,
  priceIncrement: 0.01,
  sellQtyAt: () => 0.01, plannedTpPrice: () => null, ...over,
});
const ids = (orders) => orders.map(o => (o.order ?? o).orderId);

describe('planUntrackedSellRectification', () => {
  it('ignores buys, tracked sells and empty sells', () => {
    const result = plan([
      sell('buy', { side: 'BUY' }), sell('tracked'), sell('empty', { size: 0 }),
    ], [], { trackedOrderIds: new Set(['tracked']) });
    assert.deepEqual(result, { adopt: [], cancel: [], foreign: [], pending: [] });
  });

  it('classifies untagged and other funds\' sells as foreign; a partially filled tagged sell is adopted when its ORIGINAL size and its price match a body', () => {
    const result = plan([
      sell('untagged', { clientOrderId: crypto.randomUUID() }),
      sell('missing', { clientOrderId: undefined }),
      sell('other-fund', { clientOrderId: createEngineClientOrderId(EXCHANGE, 'ETH-USDC') }),
      sell('partial', { filledSize: 0.002, size: 0.008 }),
    ], [body('b1')], { plannedTpPrice: () => 100 });
    assert.deepEqual(ids(result.foreign), ['untagged', 'missing', 'other-fund']);
    assert.deepEqual(result.adopt.map(a => [a.order.orderId, a.body.id]), [['partial', 'b1']]);
    assert.deepEqual(result.cancel, []);
  });

  it('a partially filled tagged sell no body matches is cancelled (remainder), flagged partial', () => {
    const result = plan([sell('partial', { filledSize: 0.002, size: 0.008 })], [body('b1')], { sellQtyAt: () => 0.02 });
    assert.deepEqual(result.cancel.map(c => [c.order.orderId, c.partial, c.matchedBodies.length]), [['partial', true, 0]]);
  });

  it('every cancel names the bodies the order\'s size matched, so an unresolved cancel can hold them', () => {
    const ambiguous = plan([sell('o1')], [body('b1'), body('b2')]);
    assert.deepEqual(ambiguous.cancel.map(c => c.matchedBodies.map(b => b.id)), [['b1', 'b2']]);
    const second = plan([sell('o1', { createdTime: '1' }), sell('o2', { createdTime: '2' })], [body('b1')]);
    assert.deepEqual(second.cancel.map(c => [c.order.orderId, c.matchedBodies.map(b => b.id)]), [['o2', ['b1']]]);
  });

  it('requires the exact submitted size (float noise only), and only bodies without a TP that hold asset', () => {
    const b1 = body('b1');
    const result = plan([sell('noise', { size: 0.01 + 1e-15, originalSize: 0.01 + 1e-15 })], [
      body('has-tp', { tpOrderId: 'tp-x' }), body('empty', { assetQty: 0 }), b1,
    ]);
    assert.deepEqual(result.adopt.map(a => [a.order.orderId, a.body.id]), [['noise', 'b1']]);

    const off = plan([sell('one-increment', { size: 0.01000001, originalSize: 0.01000001 })], [b1]);
    assert.deepEqual(off.adopt, [], 'one base increment off is a different order');
    assert.deepEqual(ids(off.cancel.map(c => c.order ?? c)), ['one-increment']);
  });

  it('one-unit lots: a 2-unit orphan does not match a body whose TP would submit 1 unit', () => {
    const result = plan([sell('two-units', { size: 2, originalSize: 2 })], [body('b1', { assetQty: 1 })], { sellQtyAt: () => 1 });
    assert.deepEqual(result.adopt, []);
  });

  it('a body the sizing callback rules out (dust, unprofitable) is never adopted into', () => {
    const result = plan([sell('o1')], [body('b1')], { sellQtyAt: () => null });
    assert.deepEqual(ids(result.cancel), ['o1']);
  });

  it('when several bodies fit, adopts into the one whose planned TP price matches, else cancels', () => {
    const bodies = [body('b1'), body('b2')];
    const priced = plan([sell('o1', { price: 101 })], bodies, {
      plannedTpPrice: (b) => (b.id === 'b2' ? 101 : 105),
    });
    assert.deepEqual(priced.adopt.map(a => a.body.id), ['b2']);

    const ambiguous = plan([sell('o1', { price: 101 })], bodies, { plannedTpPrice: () => 101 });
    assert.deepEqual(ambiguous.adopt, []);
    assert.deepEqual(ids(ambiguous.cancel), ['o1']);

    const unpriced = plan([sell('o1', { price: 101 })], bodies);
    assert.deepEqual(ids(unpriced.cancel), ['o1']);
  });

  it('adopts at most one order per body — the closest in size, then in planned price — and cancels the rest', () => {
    const result = plan([
      sell('near-price-off', { price: 102 }),
      sell('near-price-on', { price: 101 }),
    ], [body('b1')], { plannedTpPrice: () => 101 });
    assert.deepEqual(result.adopt.map(a => a.order.orderId), ['near-price-on']);
    assert.deepEqual(ids(result.cancel.map(c => c.order ?? c)).sort(), ['near-price-off']);
  });

  it('sizes against the quantity the order was placed for', () => {
    const seen = [];
    plan([sell('o1', { size: 0.01, originalSize: 0.01, price: 123 })], [body('b1')], {
      sellQtyAt: (b, price) => { seen.push([b.id, price]); return 0.01; },
    });
    assert.deepEqual(seen, [['b1', 123]]);
  });

  it('a tagged order a placement intent may own is pending — neither adopted nor cancelled; untagged stays foreign', () => {
    const result = plan([sell('intent-owned'), sell('untagged', { clientOrderId: 'x' })], [body('b1')], {
      isPendingPlacement: () => true,
    });
    assert.deepEqual(ids(result.pending), ['intent-owned']);
    assert.deepEqual(ids(result.foreign), ['untagged']);
    assert.deepEqual(result.adopt, []);
    assert.deepEqual(result.cancel, []);
  });

  it('P1#4: ownership is decided across all candidate bodies first — when the price-matched owner is reserved, nothing is adopted onto another body', () => {
    const result = plan([sell('o1', { price: 101 })], [body('reserved-x'), body('free-y')], {
      plannedTpPrice: (b) => (b.id === 'reserved-x' ? 101 : 105),
      isAdoptionBlocked: (b) => b.id === 'reserved-x',
    });
    assert.deepEqual(result.adopt, [], 'never adopted onto free-y');
    assert.deepEqual(result.cancel.map(c => [c.order.orderId, c.matchedBodies.map(b => b.id)]), [['o1', ['reserved-x', 'free-y']]]);
  });

  it('P1#4: a sole size match that is ineligible is cancelled, not re-routed', () => {
    const result = plan([sell('o1')], [body('held-x')], { isAdoptionBlocked: () => true });
    assert.deepEqual(result.adopt, []);
    assert.deepEqual(ids(result.cancel), ['o1']);
  });

  it('round 5: an executed orphan is adopted only at its body\'s planned TP price; otherwise it is cancelled and flagged so its size candidates are gated', () => {
    const executed = sell('exec', { filledSize: 0.002, size: 0.008, price: 100 });
    const atPlan = plan([executed], [body('b1')], { plannedTpPrice: () => 100.004 });
    assert.deepEqual(atPlan.adopt.map(a => a.order.orderId), ['exec'], 'same price after rounding (within half a tick)');

    for (const plannedTpPrice of [() => 101, () => null]) {
      const off = plan([executed], [body('b1')], { plannedTpPrice });
      assert.deepEqual(off.adopt, []);
      assert.deepEqual(off.cancel.map(c => [c.order.orderId, c.partial, c.priceMismatch, c.matchedBodies.map(b => b.id)]), [['exec', true, true, ['b1']]]);
    }

    const unfilled = plan([sell('plain', { price: 100 })], [body('b1')], { plannedTpPrice: () => 101 });
    assert.deepEqual(unfilled.adopt.map(a => a.order.orderId), ['plain'], 'an unfilled orphan still needs only its size');
  });
});
