const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { LIFECYCLE, closeDrainedEmptyPosition } = require('../src/regime-state-store');
const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');
const { IPC_CHANNELS } = require('../src/ipc/ipc-protocol');

describe('closeDrainedEmptyPosition (issue #1131)', () => {
  it('closes a draining position with no asset and no bodies', () => {
    const position = { lifecycle: LIFECYCLE.DRAINING, totalAsset: 0, celestialBodies: [], cyclesCompleted: 7 };
    assert.equal(closeDrainedEmptyPosition(position, 1234), true);
    assert.equal(position.lifecycle, LIFECYCLE.CLOSED);
    assert.equal(position.lifecycleChangedAt, 1234);
    assert.equal(position.lifecycleClosedCycle, 7);
  });

  it('leaves a draining position with bodies or asset untouched', () => {
    for (const extra of [{ celestialBodies: [{}] }, { totalAsset: 0.5 }]) {
      const position = { lifecycle: LIFECYCLE.DRAINING, ...extra };
      assert.equal(closeDrainedEmptyPosition(position), false);
      assert.equal(position.lifecycle, LIFECYCLE.DRAINING);
      assert.equal(position.lifecycleChangedAt, undefined);
    }
  });

  it('ignores non-draining and missing positions', () => {
    assert.equal(closeDrainedEmptyPosition(null), false);
    const active = { lifecycle: LIFECYCLE.ACTIVE, totalAsset: 0 };
    assert.equal(closeDrainedEmptyPosition(active), false);
    assert.equal(active.lifecycle, LIFECYCLE.ACTIVE);
  });
});

describe('regime:status runtime behavior', () => {
  const makeStatusHandler = ({ engine, startup, state, stateError } = {}) => {
    const handlers = new Map();
    const writes = [];
    const deps = {
      regimeEngines: new Map(engine ? [['coinbase:BTC-USD', engine]] : []),
      resolvePair: (_exchange, pair) => pair,
      fundKey: (exchange, pair) => `${exchange}:${pair}`,
      fundLabel: () => 'test fund',
      logger: () => ({ info() {}, error() {} }),
      getStartStatus: () => startup,
      loadRegimeStateSafe: () => ({ state, error: stateError }),
      getMarketDataService: () => null,
      closeDrainedEmptyPosition,
      LIFECYCLE,
      saveFundRegimeState: (...args) => writes.push(['state', ...args]),
      saveRegimeRunningFlag: (...args) => writes.push(['running', ...args]),
    };
    registerRegimeIpcHandlers({ onRequest: (channel, handler) => handlers.set(channel, handler) }, deps);
    return { read: () => handlers.get(IPC_CHANNELS.REGIME_STATUS)({}, 'coinbase', 'BTC-USD'), writes };
  };

  it('persists a drained empty stopped fund before clearing its running flag', async () => {
    const state = { position: { lifecycle: LIFECYCLE.DRAINING, totalAsset: 0, celestialBodies: [] } };
    const { read, writes } = makeStatusHandler({ state });
    const result = await read();
    assert.deepEqual(writes.map(([kind]) => kind), ['state', 'running']);
    assert.equal(writes[0][3].position.lifecycle, LIFECYCLE.CLOSED);
    assert.deepEqual(writes[1].slice(1), ['coinbase', 'BTC-USD', false]);
    assert.equal(result.success, true);
    assert.equal(result.running, false);
    assert.ok(result.status);
  });

  it('does not write stopped non-empty or active funds', async () => {
    for (const position of [
      { lifecycle: LIFECYCLE.DRAINING, totalAsset: 0.5, celestialBodies: [] },
      { lifecycle: LIFECYCLE.DRAINING, totalAsset: 0, celestialBodies: [{}] },
      { lifecycle: LIFECYCLE.ACTIVE, totalAsset: 0, celestialBodies: [] },
    ]) {
      const { read, writes } = makeStatusHandler({ state: { position } });
      const result = await read();
      assert.equal(result.success, true);
      assert.deepEqual(writes, []);
    }
  });

  it('returns corrupt-state details without writing', async () => {
    const startup = { state: 'stopped' };
    const { read, writes } = makeStatusHandler({ state: null, stateError: 'corrupt state', startup });
    assert.deepEqual(await read(), {
      success: false, exchange: 'coinbase', pair: 'BTC-USD', running: false,
      status: null, error: 'corrupt state', startup,
    });
    assert.deepEqual(writes, []);
  });

  it('computes running from engine presence and startup state', async () => {
    for (const [startup, running] of [[undefined, true], [{ state: 'running' }, true], [{ state: 'starting' }, false]]) {
      const engine = { getStatus: () => ({ healthy: true }) };
      const { read } = makeStatusHandler({ engine, startup });
      assert.deepEqual(await read(), {
        success: true, exchange: 'coinbase', pair: 'BTC-USD', running,
        status: { healthy: true }, startup,
      });
    }
  });
});
