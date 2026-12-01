// @ts-check
// Fund-level orphan gate (review round 3): one gate instead of per-body holds.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createOrphanGate, ESCALATION_INTERVAL_MS } = require('../src/orphan-gate');

const notFound = () => Object.assign(new Error('order o-gone not found'), { orderNotFound: true });

const make = (positionState = {}) => {
  let clock = 1_000;
  const logs = [];
  const gate = createOrphanGate({
    positionState, exchange: 'coinbase', productId: 'BTC-USDC', baseCurrency: 'BTC', now: () => clock,
    logger: { info: (m) => logs.push(['info', m]), warn: (m) => logs.push(['warn', m]) },
  });
  return { gate, positionState, logs, advance: (ms) => { clock += ms; } };
};
// Escalations only (closing the gate also warns, once per order).
const warnings = (logs) => logs.filter(([l, m]) => l === 'warn' && m.includes('🚨')).map(([, m]) => m);

describe('orphan gate', () => {
  it('is open when empty and persists each order as its own entry, never overwriting another', () => {
    const { gate, positionState } = make();
    assert.equal(gate.isClosed(), false);
    gate.add('o-1', { matchedBodyIds: ['b-1'], reason: 'cancel unconfirmed' });
    gate.add('o-2', { matchedBodyIds: ['b-1'], reason: 'cancel unconfirmed' });
    assert.equal(gate.isClosed(), true);
    assert.deepEqual(Object.keys(positionState.orphanGate.orders).sort(), ['o-1', 'o-2']);
    assert.deepEqual(positionState.orphanGate.orders['o-1'], { matchedBodyIds: ['b-1'], maxExecuted: 0, reason: 'cancel unconfirmed', since: 1_000 });
    gate.remove('o-1', 'cancelled');
    assert.equal(gate.isClosed(), true, 'the gate opens only when empty');
    gate.remove('o-2', 'cancelled');
    assert.equal(gate.isClosed(), false);
    assert.equal('orphanGate' in positionState, false);
  });

  it('re-adding an order unions its candidate bodies and keeps the executed high-water mark', () => {
    const { gate } = make();
    gate.add('o-1', { matchedBodyIds: ['b-1'], executed: 0.003, reason: 'r1' });
    gate.add('o-1', { matchedBodyIds: ['b-2'], executed: 0.001, reason: 'r2' });
    const [entry] = gate.entries();
    assert.deepEqual(entry.matchedBodyIds, ['b-1', 'b-2']);
    assert.equal(entry.maxExecuted, 0.003);
  });

  it('isCandidate names the bodies other entries may be selling; a sentinel covers every body', () => {
    const { gate } = make();
    gate.add('o-1', { matchedBodyIds: ['b-1'], reason: 'r' });
    assert.equal(gate.isCandidate('b-1', 'o-2'), true);
    assert.equal(gate.isCandidate('b-1', 'o-1'), false, 'an order is not blocked by its own entry');
    assert.equal(gate.isCandidate('b-9', 'o-2'), false);
    const sentinel = gate.addUnknown('rectification failed');
    assert.equal(gate.isCandidate('b-9', 'o-2'), true);
    gate.clearUnknown();
    assert.equal(gate.get(sentinel), null);
  });

  it('migrates legacy per-body tpHolds into gate entries', () => {
    const positionState = { tpHolds: { 'b-1': { orderId: 'o-1', reason: 'orphan cancel unresolved', since: 5 }, 'b-2': { orderId: 'o-1', reason: 'r', since: 7 }, 'b-3': { orderId: null, reason: 'r', since: 9 } } };
    const { gate } = make(positionState);
    gate.migrateLegacyHolds();
    assert.equal('tpHolds' in positionState, false);
    assert.deepEqual(gate.get('o-1').matchedBodyIds, ['b-1', 'b-2']);
    assert.equal(gate.entries().filter(e => gate.isUnknown(e.orderId)).length, 1, 'an unknown-order hold becomes a sentinel');
  });

  it('recheck removes an entry only when the order is terminal and nothing ever executed', async () => {
    const { gate } = make();
    gate.add('o-cancelled', { reason: 'r' });
    gate.add('o-open', { reason: 'r' });
    gate.add('o-executed', { matchedBodyIds: ['b-1'], reason: 'r' });
    await gate.recheck({
      getOrder: async (id) => ({
        'o-cancelled': { status: 'CANCELLED', filledSize: 0 },
        'o-open': { status: 'OPEN', filledSize: 0 },
        'o-executed': { status: 'CANCELLED', filledSize: 0.002 },
      })[id],
      getOpenOrders: async () => [],
    });
    assert.deepEqual(gate.entries().map(e => e.orderId).sort(), ['o-executed', 'o-open']);
    assert.equal(gate.get('o-executed').maxExecuted, 0.002);
  });

  it('a zero-candidate entry is released once terminal even though it executed (its sale reduced no body), with a warning naming the quantity', async () => {
    const { gate, logs } = make();
    gate.add('o-zero', { matchedBodyIds: [], executed: 0.002, reason: 'cancel not confirmed' });
    await gate.recheck({ getOrder: async () => ({ status: 'PARTIALLY_FILLED', filledSize: 0.003 }), getOpenOrders: async () => [] });
    assert.equal(gate.isClosed(), true, 'still live: still gated');
    assert.equal(gate.get('o-zero').maxExecuted, 0.003);
    await gate.recheck({ getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.003 }), getOpenOrders: async () => [] });
    assert.equal(gate.isClosed(), false);
    assert.ok(logs.some(([l, m]) => l === 'warn' && m.includes('0.003 BTC executed') && m.includes('no body')), JSON.stringify(logs));
  });

  it('maxExecuted never decreases when a later response omits the filled size', async () => {
    const { gate } = make();
    gate.add('o-1', { matchedBodyIds: ['b-1'], executed: 0.002, reason: 'r' });
    await gate.recheck({ getOrder: async () => ({ status: 'CANCELLED' }), getOpenOrders: async () => [] });
    assert.equal(gate.get('o-1').maxExecuted, 0.002, 'still gated: it executed');
  });

  it('an executed entry stays and escalates at most hourly, naming the order, quantity and candidate bodies', async () => {
    const { gate, logs, advance } = make();
    gate.add('o-exec-123', { matchedBodyIds: ['body-aaaaaaaa'], executed: 0.002, reason: 'r' });
    const recheck = () => gate.recheck({ getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.002 }), getOpenOrders: async () => [] });
    await recheck();
    assert.equal(gate.isClosed(), true, 'an executed entry with a candidate body never auto-releases');
    advance(ESCALATION_INTERVAL_MS - 1);
    await recheck();
    assert.equal(warnings(logs).length, 1);
    advance(1);
    await recheck();
    assert.equal(warnings(logs).length, 2);
    assert.match(warnings(logs)[0], /o-exec-1/);
    assert.match(warnings(logs)[0], /0\.002 BTC executed/);
    assert.match(warnings(logs)[0], /aaaaaaaa/);
  });

  it('a definite not-found that is also absent from open orders on two consecutive checks escalates, without releasing', async () => {
    const { gate, logs } = make();
    gate.add('o-gone', { reason: 'r' });
    const recheck = () => gate.recheck({ getOrder: async () => { throw notFound(); }, getOpenOrders: async () => [] });
    await recheck();
    assert.equal(warnings(logs).length, 0, 'one check is not enough');
    await recheck();
    assert.equal(warnings(logs).length, 1);
    assert.match(warnings(logs)[0], /not found/);
    assert.equal(gate.isClosed(), true, 'never released silently');
  });

  it('not-found while still listed open, or a transient lookup failure, resets nothing and escalates nothing', async () => {
    const { gate, logs } = make();
    gate.add('o-1', { reason: 'r' });
    await gate.recheck({ getOrder: async () => { throw notFound(); }, getOpenOrders: async () => [{ orderId: 'o-1' }] });
    await gate.recheck({ getOrder: async () => { throw new Error('timeout'); }, getOpenOrders: async () => [] });
    await gate.recheck({ getOrder: async () => { throw notFound(); }, getOpenOrders: async () => [] });
    assert.equal(warnings(logs).length, 0, 'the absent streak restarted after the order was listed open');
    assert.equal(gate.isClosed(), true);
  });

  it('recheck skips sentinels and orders the caller excludes', async () => {
    const { gate } = make();
    gate.addUnknown('rectification failed');
    gate.add('o-open-at-startup', { reason: 'r' });
    let lookups = 0;
    await gate.recheck({ getOrder: async () => { lookups++; return { status: 'CANCELLED', filledSize: 0 }; }, getOpenOrders: async () => [], skip: (e) => e.orderId === 'o-open-at-startup' });
    assert.equal(lookups, 0);
    assert.equal(gate.entries().length, 2);
  });
});
