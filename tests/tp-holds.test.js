// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createTpHolds, EXECUTED_WARN_INTERVAL_MS } = require('../src/tp-holds');

const make = () => {
  let clock = 1_000;
  const logs = [];
  const positionState = {};
  const holds = createTpHolds({
    positionState, exchange: 'coinbase', productId: 'BTC-USDC', baseCurrency: 'BTC', now: () => clock,
    logger: { info: (m) => logs.push(['info', m]), warn: (m) => logs.push(['warn', m]) },
  });
  return { holds, positionState, logs, advance: (ms) => { clock += ms; } };
};
const bodies = (...ids) => ids.map(id => ({ id, tpOrderId: null }));

describe('tp-holds', () => {
  it('stores holds on positionState (persisted with live state) and releases them', () => {
    const { holds, positionState } = make();
    holds.hold('body-aaaaaaaa', 'orphan-1', 'orphan cancel unresolved');
    assert.deepEqual(positionState.tpHolds, { 'body-aaaaaaaa': { orderId: 'orphan-1', reason: 'orphan cancel unresolved', since: 1_000 } });
    assert.equal(holds.has('body-aaaaaaaa'), true);
    holds.releaseOrder('orphan-1', 'cancelled');
    assert.equal(holds.has('body-aaaaaaaa'), false);
    assert.equal('tpHolds' in positionState, false, 'no empty object left behind');
  });

  it('recheck releases a terminal unfilled order, an order a body now owns, and a vanished body; keeps live and unknown', async () => {
    const { holds } = make();
    holds.hold('b-cancelled', 'o-cancelled', 'r');
    holds.hold('b-open', 'o-open', 'r');
    holds.hold('b-unknown', 'o-unknown', 'r');
    holds.hold('b-owned', 'o-owned', 'r');
    holds.hold('b-gone', 'o-gone', 'r');
    const live = [...bodies('b-cancelled', 'b-open', 'b-unknown'), { id: 'b-owned', tpOrderId: 'o-owned' }];
    await holds.recheck({
      bodies: live,
      getOrderStatus: async (id) => ({
        'o-cancelled': { status: 'CANCELLED', filledSize: 0 },
        'o-open': { status: 'OPEN', filledSize: 0 },
        'o-unknown': null,
      })[id],
    });
    assert.deepEqual(holds.list().map(h => h.bodyId).sort(), ['b-open', 'b-unknown']);
  });

  it('an executed held order keeps the hold and warns at most once an hour', async () => {
    const { holds, logs, advance } = make();
    holds.hold('b-exec', 'o-exec', 'r');
    const recheck = () => holds.recheck({ bodies: bodies('b-exec'), getOrderStatus: async () => ({ status: 'CANCELLED', filledSize: 0.002 }) });
    await recheck();
    advance(EXECUTED_WARN_INTERVAL_MS - 1);
    await recheck();
    assert.equal(logs.filter(([l]) => l === 'warn').length, 1);
    advance(1);
    await recheck();
    assert.equal(logs.filter(([l]) => l === 'warn').length, 2);
    assert.equal(holds.has('b-exec'), true);
    assert.match(logs.find(([l]) => l === 'warn')[1], /0\.002 BTC executed/);
  });

  it('a lookup that throws is treated as unknown', async () => {
    const { holds } = make();
    holds.hold('b1', 'o1', 'r');
    await holds.recheck({ bodies: bodies('b1'), getOrderStatus: async () => { throw new Error('down'); } });
    assert.equal(holds.has('b1'), true);
  });
});
