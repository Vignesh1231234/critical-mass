// @ts-check
// Orphan gate store. Review round 3 made it fund-level; round 5 narrows what
// an entry blocks to its own candidate bodies, and lets it heal itself.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createOrphanGate, ESCALATION_INTERVAL_MS, CANCEL_RETRY_EVERY_RECHECKS } = require('../src/orphan-gate');

const notFound = () => Object.assign(new Error('order o-gone not found'), { orderNotFound: true });
/** A complete open-orders listing. */
const listing = (...orderIds) => orderIds.map(orderId => ({ orderId }));
/** A truncated open-orders listing (the adapters' non-enumerable flag). */
const truncated = (...orderIds) => Object.defineProperty(listing(...orderIds), 'incomplete', { value: true });

const make = (positionState = {}) => {
  let clock = 1_000;
  const logs = [];
  const gate = createOrphanGate({
    positionState, exchange: 'coinbase', productId: 'BTC-USDC', baseCurrency: 'BTC', now: () => clock,
    logger: { info: (m) => logs.push(['info', m]), warn: (m) => logs.push(['warn', m]) },
  });
  return { gate, positionState, logs, advance: (ms) => { clock += ms; } };
};
// Escalations only (adding an entry also warns, once per order).
const warnings = (logs) => logs.filter(([l, m]) => l === 'warn' && m.includes('🚨')).map(([, m]) => m);

describe('orphan gate', () => {
  it('persists each order as its own entry, never overwriting another, and drops the key when empty', () => {
    const { gate, positionState } = make();
    gate.add('o-1', { matchedBodyIds: ['b-1'], reason: 'cancel unconfirmed' });
    gate.add('o-2', { matchedBodyIds: ['b-1'], reason: 'cancel unconfirmed' });
    assert.deepEqual(Object.keys(positionState.orphanGate.orders).sort(), ['o-1', 'o-2']);
    assert.deepEqual(positionState.orphanGate.orders['o-1'], { matchedBodyIds: ['b-1'], maxExecuted: 0, reason: 'cancel unconfirmed', since: 1_000 });
    gate.remove('o-1', 'cancelled');
    assert.equal(gate.blocks('b-1'), true, 'o-2 still names b-1');
    gate.remove('o-2', 'cancelled');
    assert.equal(gate.blocks('b-1'), false);
    assert.equal('orphanGate' in positionState, false);
  });

  it('an entry blocks only its own candidate bodies; a zero-candidate entry blocks nothing', () => {
    const { gate } = make();
    gate.add('o-zero', { matchedBodyIds: [], reason: 'sized for no body' });
    assert.equal(gate.blocks('b-1'), false);
    assert.equal(gate.hasBlockingEntries(), false, 'zero-candidate entries only retry and log');
    gate.add('o-1', { matchedBodyIds: ['b-1', 'b-2'], reason: 'r' });
    assert.equal(gate.blocks('b-1'), true);
    assert.equal(gate.blocks('b-2'), true);
    assert.equal(gate.blocks('b-3'), false, 'every other body runs normally');
    assert.equal(gate.hasBlockingEntries(), true);
    assert.match(gate.describeFor('b-1'), /o-1/);
    assert.doesNotMatch(gate.describeFor('b-1'), /o-zero/);
  });

  it('a sentinel always counts as blocking for the legacy (no-bodies) path, even when it names no body', () => {
    const { gate, logs } = make();
    gate.addUnknown('rectification failed', []);
    assert.equal(gate.blocks('b-1'), false);
    assert.equal(gate.hasBlockingEntries(), true, 'the legacy core position may be what the unclassified orphan sells');
    assert.ok(!logs.some(([, m]) => m.includes('sized for no body')), 'the sentinel is not described as zero-candidate');
  });

  it('re-adding an order unions its candidate bodies and keeps the executed high-water mark', () => {
    const { gate } = make();
    gate.add('o-1', { matchedBodyIds: ['b-1'], executed: 0.003, reason: 'r1' });
    gate.add('o-1', { matchedBodyIds: ['b-2'], executed: 0.001, reason: 'r2' });
    const [entry] = gate.entries();
    assert.deepEqual(entry.matchedBodyIds, ['b-1', 'b-2']);
    assert.equal(entry.maxExecuted, 0.003);
  });

  it('isCandidate names the bodies other real entries may be selling, and ignores the sentinel', () => {
    const { gate } = make();
    gate.add('o-1', { matchedBodyIds: ['b-1'], reason: 'r' });
    assert.equal(gate.isCandidate('b-1', 'o-2'), true);
    assert.equal(gate.isCandidate('b-1', 'o-1'), false, 'an order is not blocked by its own entry');
    assert.equal(gate.isCandidate('b-9', 'o-2'), false);
    gate.addUnknown('rectification failed', ['b-9']);
    assert.equal(gate.isCandidate('b-9', 'o-2'), false, 'the pass that re-plans the sentinel is not blocked by it');
  });

  it('the sentinel blocks only the bodies it names; a second failure widens the same sentinel; removeUnknown drops it', () => {
    const { gate } = make();
    const id = gate.addUnknown('rectification failed', ['b-1']);
    assert.match(id, /^unknown:/);
    assert.equal(gate.blocks('b-1'), true);
    assert.equal(gate.blocks('b-2'), false);
    assert.equal(gate.addUnknown('rectification failed again', ['b-2']), id);
    assert.equal(gate.entries().length, 1);
    assert.deepEqual(gate.get(id).matchedBodyIds, ['b-1', 'b-2']);
    gate.removeUnknown('re-planned');
    assert.equal(gate.entries().length, 0);
  });

  it('recheck releases a terminal, never-executed entry only once a complete listing confirms it is not open', async () => {
    const { gate } = make();
    gate.add('o-1', { matchedBodyIds: ['b-1'], reason: 'r' });
    const recheck = (openOrders) => gate.recheck({ getOrder: async () => ({ status: 'CANCELLED', filledSize: 0 }), getOpenOrders: async () => openOrders });
    await recheck(truncated());
    assert.ok(gate.get('o-1'), 'a truncated listing cannot prove the order is gone');
    await recheck(listing('o-1'));
    assert.ok(gate.get('o-1'), 'still listed open: a false terminal read (Coinbase), not released');
    await gate.recheck({ getOrder: async () => ({ status: 'CANCELLED', filledSize: 0 }), getOpenOrders: async () => { throw new Error('timeout'); } });
    assert.ok(gate.get('o-1'), 'no listing: not released');
    await recheck(listing());
    assert.equal(gate.get('o-1'), null);
  });

  it('recheck keeps open and executed-with-candidate entries', async () => {
    const { gate } = make();
    gate.add('o-open', { matchedBodyIds: ['b-1'], reason: 'r' });
    gate.add('o-executed', { matchedBodyIds: ['b-1'], reason: 'r' });
    await gate.recheck({
      getOrder: async (id) => ({
        'o-open': { status: 'OPEN', filledSize: 0 },
        'o-executed': { status: 'CANCELLED', filledSize: 0.002 },
      })[id],
      getOpenOrders: async () => listing('o-open'),
    });
    assert.deepEqual(gate.entries().map(e => e.orderId).sort(), ['o-executed', 'o-open']);
    assert.equal(gate.get('o-executed').maxExecuted, 0.002);
  });

  it('a zero-candidate entry is released once terminal and absent even though it executed, with a warning naming the quantity', async () => {
    const { gate, logs } = make();
    gate.add('o-zero', { matchedBodyIds: [], executed: 0.002, reason: 'cancel not confirmed' });
    await gate.recheck({ getOrder: async () => ({ status: 'PARTIALLY_FILLED', filledSize: 0.003 }), getOpenOrders: async () => listing('o-zero') });
    assert.ok(gate.get('o-zero'), 'still live: kept, so its cancel keeps being retried');
    assert.equal(gate.get('o-zero').maxExecuted, 0.003);
    await gate.recheck({ getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.003 }), getOpenOrders: async () => truncated() });
    assert.ok(gate.get('o-zero'), 'not confirmed absent');
    await gate.recheck({ getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.003 }), getOpenOrders: async () => listing() });
    assert.equal(gate.get('o-zero'), null);
    assert.ok(logs.some(([l, m]) => l === 'warn' && m.includes('0.003 BTC executed') && m.includes('no body')), JSON.stringify(logs));
  });

  it('maxExecuted never decreases when a later response omits the filled size', async () => {
    const { gate } = make();
    gate.add('o-1', { matchedBodyIds: ['b-1'], executed: 0.002, reason: 'r' });
    await gate.recheck({ getOrder: async () => ({ status: 'CANCELLED' }), getOpenOrders: async () => listing() });
    assert.equal(gate.get('o-1').maxExecuted, 0.002, 'still gated: it executed');
  });

  it('an executed entry with a candidate stays and escalates at most hourly, naming order, quantity, bodies and the manual remedy', async () => {
    const { gate, logs, advance } = make();
    gate.add('o-exec-123', { matchedBodyIds: ['body-aaaaaaaa'], executed: 0.002, reason: 'r' });
    const recheck = () => gate.recheck({ getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.002 }), getOpenOrders: async () => listing() });
    await recheck();
    assert.ok(gate.get('o-exec-123'), 'an executed entry with a candidate body never auto-releases');
    advance(ESCALATION_INTERVAL_MS - 1);
    await recheck();
    assert.equal(warnings(logs).length, 1);
    advance(1);
    await recheck();
    assert.equal(warnings(logs).length, 2);
    const [message] = warnings(logs);
    assert.match(message, /o-exec-1/);
    assert.match(message, /0\.002 BTC executed/);
    assert.match(message, /aaaaaaaa/);
    assert.match(message, /blocks only/i, 'says the rest of the fund is unaffected');
    for (const step of [/drain the gateway/i, /stop the engine/i, /assetQty/, /costBasis/, /positionState\.orphanGate/, /regime-state\.json/, /restart/i]) {
      assert.match(message, step);
    }
  });

  it('retries the cancel of a live, untracked entry every Nth recheck, and never cancels an order the fund now tracks', async () => {
    const { gate } = make();
    gate.add('o-live', { matchedBodyIds: ['b-1'], reason: 'cancel not confirmed' });
    gate.add('o-zero', { matchedBodyIds: [], reason: 'cancel not confirmed' });
    gate.add('o-tracked', { matchedBodyIds: ['b-2'], executed: 0.001, reason: 'cancel not confirmed' });
    const cancels = [];
    const recheck = () => gate.recheck({
      getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
      getOpenOrders: async () => listing('o-live', 'o-zero', 'o-tracked'),
      cancel: async (orderId) => { cancels.push(orderId); return { cancelled: false, filled: false, filledSize: 0 }; },
      isTracked: (orderId) => orderId === 'o-tracked',
    });
    for (let i = 1; i < CANCEL_RETRY_EVERY_RECHECKS; i++) await recheck();
    assert.deepEqual(cancels, [], 'backed off');
    await recheck();
    assert.deepEqual(cancels.sort(), ['o-live', 'o-zero']);
    for (let i = 0; i < CANCEL_RETRY_EVERY_RECHECKS; i++) await recheck();
    assert.equal(cancels.length, 4, 'retried again after another N rechecks');
    assert.ok(gate.get('o-tracked'), 'tracked with an executed quantity: kept, never cancelled');
  });

  it('a retried cancel that reports a fill raises maxExecuted; a confirmed cancel is released on a later recheck', async () => {
    const { gate } = make();
    gate.add('o-live', { matchedBodyIds: ['b-1'], reason: 'cancel not confirmed' });
    let state = 'OPEN';
    const recheck = () => gate.recheck({
      getOrder: async () => ({ status: state, filledSize: 0 }),
      getOpenOrders: async () => (state === 'OPEN' ? listing('o-live') : listing()),
      cancel: async () => { state = 'CANCELLED'; return { cancelled: true, filled: false, filledSize: 0 }; },
    });
    for (let i = 0; i < CANCEL_RETRY_EVERY_RECHECKS; i++) await recheck();
    assert.ok(gate.get('o-live'), 'released on the next check, not in the pass that cancelled it');
    await recheck();
    assert.equal(gate.get('o-live'), null);

    gate.add('o-sold', { matchedBodyIds: ['b-1'], reason: 'cancel not confirmed' });
    await (async () => {
      for (let i = 0; i < CANCEL_RETRY_EVERY_RECHECKS; i++) {
        await gate.recheck({
          getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
          getOpenOrders: async () => listing('o-sold'),
          cancel: async () => ({ cancelled: true, filled: false, filledSize: 0.004 }),
        });
      }
    })();
    assert.equal(gate.get('o-sold').maxExecuted, 0.004);
  });

  it('an entry whose order the fund now tracks, with nothing executed, is released', async () => {
    const { gate } = make();
    gate.add('o-1', { matchedBodyIds: ['b-1'], reason: 'r' });
    await gate.recheck({ getOrder: async () => ({ status: 'OPEN', filledSize: 0 }), getOpenOrders: async () => listing('o-1'), isTracked: () => true });
    assert.equal(gate.get('o-1'), null);
  });

  it('a definite not-found that is also absent from a complete listing on two consecutive checks escalates, without releasing', async () => {
    const { gate, logs } = make();
    gate.add('o-gone', { matchedBodyIds: ['b-1'], reason: 'r' });
    const recheck = (openOrders = listing()) => gate.recheck({ getOrder: async () => { throw notFound(); }, getOpenOrders: async () => openOrders });
    await recheck();
    assert.equal(warnings(logs).length, 0, 'one check is not enough');
    await recheck(truncated());
    assert.equal(warnings(logs).length, 0, 'a truncated listing proves nothing');
    await recheck();
    assert.equal(warnings(logs).length, 1);
    assert.match(warnings(logs)[0], /not found/);
    assert.ok(gate.get('o-gone'), 'never released silently');
  });

  it('round 6 (M2a): a not-found entry with candidates and nothing executed says no body correction is needed, only removing the entry', async () => {
    const { gate, logs } = make();
    gate.add('o-gone', { matchedBodyIds: ['body-aaaaaaaa'], reason: 'r' });
    for (let i = 0; i < 2; i++) await gate.recheck({ getOrder: async () => { throw notFound(); }, getOpenOrders: async () => listing() });
    const [message] = warnings(logs);
    assert.match(message, /no body correction is needed/i);
    assert.match(message, /step 4/i);
    assert.match(message, /position\.orphanGate/);
    assert.match(message, /UPGRADE\.md/);
  });

  it('not-found while still listed open, or a transient lookup failure, resets nothing and escalates nothing', async () => {
    const { gate, logs } = make();
    gate.add('o-1', { matchedBodyIds: ['b-1'], reason: 'r' });
    await gate.recheck({ getOrder: async () => { throw notFound(); }, getOpenOrders: async () => listing('o-1') });
    await gate.recheck({ getOrder: async () => { throw new Error('timeout'); }, getOpenOrders: async () => listing() });
    await gate.recheck({ getOrder: async () => { throw notFound(); }, getOpenOrders: async () => listing() });
    assert.equal(warnings(logs).length, 0, 'the absent streak restarted after the order was listed open');
    assert.ok(gate.get('o-1'));
  });

  it('recheck skips sentinels and orders the caller excludes', async () => {
    const { gate } = make();
    gate.addUnknown('rectification failed', []);
    gate.add('o-open-at-startup', { reason: 'r' });
    let lookups = 0;
    await gate.recheck({ getOrder: async () => { lookups++; return { status: 'CANCELLED', filledSize: 0 }; }, getOpenOrders: async () => listing(), skip: (e) => e.orderId === 'o-open-at-startup' });
    assert.equal(lookups, 0);
    assert.equal(gate.entries().length, 2);
  });
});
