// @ts-check
/**
 * Engine-side fencing of a DCA-to-Regime import (issue #2100).
 *
 * `regime:convert-dca` (preview:false) rewrites fill-ledger.json,
 * regime-state.json and state.json for a stopped fund. That fund's standalone
 * market-data-service keeps its own in-memory fill ledger and rewrites the
 * whole file on its next fill, so it must be fenced and joined before the
 * import, and replaced by a fresh consumer (which loads the post-import files)
 * afterwards. A regime:start must not overlap the import either.
 *
 * These drive the real registerRegimeIpcHandlers / registerEngineLifecycleHandlers
 * handlers through a fake registrar; only their collaborators (and the
 * dca-converter entrypoints) are faked.
 */
const { describe, it, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');

const dcaConverter = require('../src/dca-converter');
const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');
const { registerEngineLifecycleHandlers } = require('../src/engine-lifecycle-handlers');
const { createMarketDataRegistry } = require('../src/market-data-registry');
const { fundKey, fundLabel, readBooleanFlag } = require('../src/shared-utils');
const { LIFECYCLE } = require('../src/regime-state-store');
const { deferred } = require('./helpers/deferred');

const EXCHANGE = 'coinbase';
const PAIR = 'BTC-USD';
const CONVERT = 'regime:convert-dca';

const silentLogger = () => ({ info: () => {}, warn: () => {}, error: () => {} });
const flush = () => new Promise((resolve) => setImmediate(resolve));

const createFakeRegistry = () => {
  const handlers = new Map();
  return { onRequest: (channel, handler) => handlers.set(channel, handler), handlers };
};

/**
 * Register the real regime IPC handlers with fake collaborators that log
 * every side effect, in order, into `calls`.
 */
const createHarness = ({ fence = async () => ({ drained: true }), start = async () => ({ success: true }), isStartInFlight = () => false, isDcaImportPending = () => false, convertingFunds = new Set(), regimeEngines = new Map() } = {}) => {
  const calls = [];
  const fenceTimeouts = [];
  const registry = createFakeRegistry();
  registerRegimeIpcHandlers(registry, {
    regimeEngines, resolvePair: (_exchange, pair) => pair, fundKey, fundLabel, logger: silentLogger,
    readBooleanFlag,
    invalidateStandaloneLedger: () => calls.push('invalidate'),
    fenceMarketDataService: (exchange, pair, timeoutMs) => {
      calls.push('fence');
      fenceTimeouts.push(timeoutMs);
      return fence(exchange, pair, timeoutMs);
    },
    startMarketDataService: (exchange, pair) => {
      calls.push('start-standalone');
      return start(exchange, pair);
    },
    wireMarketDataCallbacks: () => calls.push('wire'),
    isStartInFlight, isDcaImportPending, convertingFunds,
  });
  mock.method(dcaConverter, 'executeConversion', () => {
    calls.push('executeConversion');
    return { success: true, summary: { pendingOrders: 1 } };
  });
  mock.method(dcaConverter, 'mergeToRegime', () => {
    calls.push('mergeToRegime');
    return { success: true, summary: { pendingOrders: 2 } };
  });
  mock.method(dcaConverter, 'previewConversion', () => {
    calls.push('previewConversion');
    return { summary: {} };
  });
  return { convert: registry.handlers.get(CONVERT), calls, fenceTimeouts, convertingFunds };
};

describe('regime:convert-dca standalone fill-consumer fencing (issue #2100)', () => {
  afterEach(() => mock.restoreAll());

  for (const merge of [false, true]) {
    const entry = merge ? 'mergeToRegime' : 'executeConversion';
    it(`fences the consumer before ${entry} and restarts + rewires a fresh one after`, async () => {
      const h = createHarness();

      const result = await h.convert({ preview: false, merge }, EXCHANGE, PAIR);
      await flush();

      assert.equal(result.success, true);
      assert.equal(result.preview, false);
      assert.deepEqual(h.calls, ['fence', 'invalidate', entry, 'invalidate', 'start-standalone', 'wire']);
      assert.equal(h.convertingFunds.size, 0, 'the fund claim is released');
    });
  }

  it('refuses with a retryable error and imports nothing when the fence cannot drain', async () => {
    const h = createHarness({ fence: async () => ({ drained: false }) });

    const result = await h.convert({ preview: false }, EXCHANGE, PAIR);
    await flush();

    assert.equal(result.success, false);
    assert.equal(result.retryable, true);
    assert.match(result.error, /still finishing in-flight work/);
    // No second consumer may start while the old one's work can still persist.
    assert.deepEqual(h.calls, ['fence']);
    assert.equal(h.convertingFunds.size, 0);
  });

  it('restarts the consumer after an import abort that left no journal', async () => {
    const h = createHarness();
    mock.method(dcaConverter, 'executeConversion', () => {
      h.calls.push('executeConversion');
      throw new Error('staging aborted');
    });

    const result = await h.convert({ preview: false }, EXCHANGE, PAIR);
    await flush();

    assert.deepEqual(result, { success: false, exchange: EXCHANGE, pair: PAIR, error: 'staging aborted', recoveryPending: false });
    assert.deepEqual(h.calls, ['fence', 'invalidate', 'executeConversion', 'invalidate', 'start-standalone', 'wire']);
  });

  it('keeps the consumer stopped while an interrupted publication is recoverable, then restarts after recovery', async () => {
    let journalPresent = false;
    const h = createHarness({ isDcaImportPending: () => journalPresent });
    mock.method(dcaConverter, 'executeConversion', () => {
      h.calls.push('executeConversion');
      if (journalPresent) {
        journalPresent = false;
        return { success: true };
      }
      journalPresent = true;
      const err = /** @type {Error & {recoveryPending?: boolean}} */ (new Error('publish interrupted'));
      err.recoveryPending = true;
      throw err;
    });

    const result = await h.convert({ preview: false }, EXCHANGE, PAIR);
    await flush();

    assert.deepEqual(result, { success: false, exchange: EXCHANGE, pair: PAIR, error: 'publish interrupted', recoveryPending: true });
    assert.deepEqual(h.calls, ['fence', 'invalidate', 'executeConversion', 'invalidate']);
    assert.equal(h.convertingFunds.size, 0, 'the fund can be recovered by a retry');

    const retried = await h.convert({ preview: false }, EXCHANGE, PAIR);
    await flush();

    assert.equal(retried.success, true);
    assert.deepEqual(h.calls.slice(4), ['fence', 'invalidate', 'executeConversion', 'invalidate', 'start-standalone', 'wire']);
  });

  it('keeps the consumer stopped when published files still have a journal', async () => {
    const h = createHarness({ isDcaImportPending: () => true });

    const result = await h.convert({ preview: false }, EXCHANGE, PAIR);
    await flush();

    assert.equal(result.success, true);
    assert.deepEqual(h.calls, ['fence', 'invalidate', 'executeConversion', 'invalidate']);
  });

  it('does not wire callbacks for a consumer that failed to start', async () => {
    const h = createHarness({ start: async () => ({ success: false, error: 'No API credentials' }) });

    const result = await h.convert({ preview: false }, EXCHANGE, PAIR);
    await flush();

    assert.equal(result.success, true);
    assert.deepEqual(h.calls.slice(-2), ['invalidate', 'start-standalone']);
  });

  it('replies once the import is done without waiting for the new consumer to finish starting', async () => {
    const h = createHarness({ start: () => new Promise(() => {}) });

    const result = await h.convert({ preview: false }, EXCHANGE, PAIR);

    assert.equal(result.success, true);
    assert.ok(h.calls.includes('start-standalone'));
  });

  it('keeps preview read-only: no fence and no consumer restart', async () => {
    const h = createHarness();

    for (const payload of [{}, { preview: true }, { preview: true, merge: true }]) {
      const result = await h.convert(payload, EXCHANGE, PAIR);
      assert.equal(result.success, true);
      assert.equal(result.preview, true);
    }
    await flush();

    assert.deepEqual(h.calls, ['previewConversion', 'previewConversion', 'previewConversion']);
  });

  describe('gateway deadline', () => {
    it('bounds the fence by the remaining deadline', async () => {
      const h = createHarness();

      await h.convert({ preview: false, deadlineAt: Date.now() + 5_000 }, EXCHANGE, PAIR);

      const [timeoutMs] = h.fenceTimeouts;
      assert.ok(timeoutMs > 0 && timeoutMs <= 5_000, `fence timeout ${timeoutMs}`);
    });

    it('caps the fence at the handover bound without a deadline', async () => {
      const h = createHarness();

      await h.convert({ preview: false }, EXCHANGE, PAIR);

      assert.deepEqual(h.fenceTimeouts, [30_000]);
    });

    it('refuses an import whose deadline already passed without touching the consumer', async () => {
      const h = createHarness();

      const result = await h.convert({ preview: false, deadlineAt: Date.now() - 1 }, EXCHANGE, PAIR);
      await flush();

      assert.equal(result.success, false);
      assert.equal(result.retryable, true);
      assert.deepEqual(h.calls, []);
    });

    it('writes nothing when the deadline passes during the fence, and restores the consumer', async () => {
      const h = createHarness({
        fence: async () => {
          await new Promise((resolve) => setTimeout(resolve, 30));
          return { drained: true };
        },
      });

      const result = await h.convert({ preview: false, deadlineAt: Date.now() + 10 }, EXCHANGE, PAIR);
      await flush();

      assert.equal(result.success, false);
      assert.match(result.error, /gateway deadline — nothing was changed/);
      assert.deepEqual(h.calls, ['fence', 'invalidate', 'start-standalone', 'wire']);
    });

    for (const deadlineAt of ['soon', null, Number.NaN, Infinity]) {
      it(`rejects a non-finite deadlineAt (${String(deadlineAt)}) before fencing`, async () => {
        const h = createHarness();

        const result = await h.convert({ preview: false, deadlineAt }, EXCHANGE, PAIR);

        assert.equal(result.success, false);
        assert.match(result.error, /deadlineAt must be a finite/);
        assert.deepEqual(h.calls, []);
      });
    }
  });

  describe('concurrency', () => {
    it('refuses while a regime engine owns the fund', async () => {
      const h = createHarness({ regimeEngines: new Map([[fundKey(EXCHANGE, PAIR), {}]]) });

      const result = await h.convert({ preview: false }, EXCHANGE, PAIR);

      assert.equal(result.success, false);
      assert.match(result.error, /Regime engine is running/);
      assert.deepEqual(h.calls, []);
    });

    it('refuses while a start attempt is in flight', async () => {
      const h = createHarness({ isStartInFlight: () => true });

      const result = await h.convert({ preview: false }, EXCHANGE, PAIR);

      assert.equal(result.success, false);
      assert.equal(result.retryable, true);
      assert.match(result.error, /starting/);
      assert.deepEqual(h.calls, []);
    });

    it('refuses a second import of the same fund while the first is fencing', async () => {
      const gate = deferred();
      const h = createHarness({ fence: () => gate.promise.then(() => ({ drained: true })) });

      const first = h.convert({ preview: false }, EXCHANGE, PAIR);
      const second = await h.convert({ preview: false }, EXCHANGE, PAIR);
      gate.resolve();

      assert.equal(second.success, false);
      assert.match(second.error, /already running/);
      assert.equal((await first).success, true);
      assert.equal(h.calls.filter((c) => c === 'executeConversion').length, 1);
    });
  });
});

/**
 * Both registrations share one convertingFunds set and the lifecycle's
 * isStartInFlight, exactly as engines/exchange-engine.js wires them.
 */
const createEngineProcess = ({ fence }) => {
  const calls = [];
  const regimeEngines = new Map();
  const convertingFunds = new Set();
  const registry = createFakeRegistry();
  const startMarketDataService = async () => { calls.push('start-standalone'); return { success: true }; };
  const fenceMarketDataService = (exchange, pair, timeoutMs) => { calls.push('fence'); return fence(exchange, pair, timeoutMs); };
  const lifecycle = registerEngineLifecycleHandlers(registry, {
    regimeEngines, resolvePair: (_exchange, pair) => pair, fundKey, fundLabel, logger: silentLogger,
    getFundConfig: () => ({}), getAdapter: () => ({ hasValidKeys: () => true }),
    loadFundRegimeState: () => ({ position: { lifecycle: LIFECYCLE.ACTIVE } }), LIFECYCLE,
    createRegimeEngine: () => {
      calls.push('createRegimeEngine');
      return { start: async () => ({ success: true }), stop: async () => ({}), getStatus: () => ({ isRunning: true }) };
    },
    createEngineCallbacks: () => ({}),
    startMarketDataService, fenceMarketDataService,
    wireMarketDataCallbacks: () => {}, invalidateStandaloneLedger: () => {}, saveRegimeRunningFlag: () => {},
    isConverting: (exchange, pair) => convertingFunds.has(fundKey(exchange, pair)),
  });
  registerRegimeIpcHandlers(registry, {
    regimeEngines, resolvePair: (_exchange, pair) => pair, fundKey, fundLabel, logger: silentLogger,
    readBooleanFlag, invalidateStandaloneLedger: () => {},
    fenceMarketDataService, startMarketDataService, wireMarketDataCallbacks: () => {},
    isStartInFlight: lifecycle.isStartInFlight, isDcaImportPending: () => false, convertingFunds,
  });
  mock.method(dcaConverter, 'executeConversion', () => { calls.push('executeConversion'); return { success: true }; });
  return { calls, regimeEngines, start: registry.handlers.get('regime:start'), convert: registry.handlers.get(CONVERT) };
};

describe('regime:convert-dca vs regime:start (issue #2100)', () => {
  afterEach(() => mock.restoreAll());

  it('refuses a start that arrives while an import is fencing, before it fences or builds anything', async () => {
    const gate = deferred();
    const p = createEngineProcess({ fence: () => gate.promise.then(() => ({ drained: true })) });

    const importing = p.convert({ preview: false }, EXCHANGE, PAIR);
    const started = await p.start({}, EXCHANGE, PAIR);

    assert.equal(started.success, false);
    assert.equal(started.retryable, true);
    assert.match(started.error, /DCA import is in progress/);
    assert.deepEqual(p.calls, ['fence'], 'the start neither fenced nor restored a consumer');

    gate.resolve();
    assert.equal((await importing).success, true);
    await flush();
    assert.deepEqual(p.calls, ['fence', 'executeConversion', 'start-standalone']);

    // Once the import has handed off, a start takes the fund normally.
    const retried = await p.start({}, EXCHANGE, PAIR);
    assert.equal(retried.success, true);
    assert.deepEqual(p.calls.slice(3), ['fence', 'createRegimeEngine']);
  });

  it('refuses an import while a start attempt is still in flight', async () => {
    const gate = deferred();
    const p = createEngineProcess({ fence: () => gate.promise.then(() => ({ drained: true })) });

    const starting = p.start({}, EXCHANGE, PAIR);
    await flush();
    const converted = await p.convert({ preview: false }, EXCHANGE, PAIR);

    assert.equal(converted.success, false);
    assert.match(converted.error, /starting/);
    assert.ok(!p.calls.includes('executeConversion'));

    gate.resolve();
    assert.equal((await starting).success, true);
  });
});

describe('regime:convert-dca with the real market-data registry (issue #2100)', () => {
  afterEach(() => mock.restoreAll());

  it('retires the pre-import consumer before the import and loads a fresh one after it', async () => {
    const events = [];
    let disk = 'pre-import ledger';
    let created = 0;
    const createMarketDataService = () => {
      const id = ++created;
      let snapshot = null;
      return {
        start: async () => { snapshot = disk; events.push(`service ${id} loaded ${snapshot}`); return { success: true }; },
        stop: () => events.push(`service ${id} stopped`),
        whenIdle: async () => {},
        snapshot: () => snapshot,
      };
    };
    const registry = createMarketDataRegistry({ createMarketDataService, isSupported: () => true, serviceKey: fundKey });
    await registry.startMarketDataService(EXCHANGE, PAIR);

    const regime = createFakeRegistry();
    registerRegimeIpcHandlers(regime, {
      regimeEngines: new Map(), resolvePair: (_exchange, pair) => pair, fundKey, fundLabel, logger: silentLogger,
      readBooleanFlag, invalidateStandaloneLedger: () => {},
      fenceMarketDataService: registry.fenceMarketDataService,
      startMarketDataService: registry.startMarketDataService,
      wireMarketDataCallbacks: () => {},
      isStartInFlight: () => false, isDcaImportPending: () => false, convertingFunds: new Set(),
    });
    mock.method(dcaConverter, 'executeConversion', () => {
      events.push('import');
      disk = 'post-import ledger';
      return { success: true };
    });

    const result = await regime.handlers.get(CONVERT)({ preview: false }, EXCHANGE, PAIR);
    await flush();

    assert.equal(result.success, true);
    assert.deepEqual(events, [
      'service 1 loaded pre-import ledger',
      'service 1 stopped',
      'import',
      'service 2 loaded post-import ledger',
    ]);
    assert.equal(registry.getMarketDataService(EXCHANGE, PAIR).snapshot(), 'post-import ledger');
  });
});
