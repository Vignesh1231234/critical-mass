// @ts-check
/**
 * Route tests for the regime engine's operational control endpoints
 * (issue #407): lifecycle start/close/reopen, force-regime and set-body-tp
 * parameter validation, and the GET /status offline fallback.
 *
 * These mock the IPC boundary (`exchangeIPCMap[exchange].request`) rather
 * than starting a real engine, mirroring tests/regime-routes-config.test.js.
 * The offline-status tests additionally mock `buildStoppedRegimeStatus`
 * (src/regime-status.js) at the module boundary — that function's own
 * derivation logic (fill-ledger P&L re-derivation, disk-state fallback) is
 * already covered by tests/regime-status.test.js; here we only verify the
 * route wires the IPC-down branch to it correctly.
 */
const { describe, it, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { supportConfigDescriptors } = require('./helpers/config-fs-descriptors');
const path = require('path');

const configUtils = require('../src/config-utils');
const regimeStatusModule = require('../src/regime-status');
const placementIntents = require('../src/placement-intent-storage');
const { IPC_CHANNELS, IPC_ERROR_CODE } = require('../src/ipc/ipc-protocol');
const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');
const ROUTES_PATH = require.resolve('../src/routes/regime-routes');

const BASE_CONFIG_FILE = path.join(__dirname, '..', 'config.json');
const USER_CONFIG_FILE = path.join(require('../src/paths').DATA_DIR, 'config.json');

// Fund in nested form (mirrors live config); mirrors regime-routes-config.test.js.
const BASE_CONFIG = {
  exchanges: {
    cryptocom: {
      pairs: {
        CRO_USD: {
          productId: 'CRO_USD',
          enabled: true,
          dryRun: true,
          regime: { enabled: true, baseSizeUsdc: 10 },
        },
      },
    },
  },
};

const setupFsMocks = (base) => {
  let writtenData = base;
  configUtils._resetConfigCacheForTests();

  mock.method(fs, 'existsSync', (filePath) => {
    if (filePath === BASE_CONFIG_FILE) return base !== null;
    if (filePath === USER_CONFIG_FILE) return writtenData !== null;
    return false;
  });
  mock.method(fs, 'readFileSync', (filePath) => {
    if (filePath === USER_CONFIG_FILE && writtenData !== null) return JSON.stringify(writtenData);
    if (filePath === BASE_CONFIG_FILE && base !== null) return JSON.stringify(base);
    throw new Error(`ENOENT: ${filePath}`);
  });
  let mtime = 0;
  mock.method(fs, 'statSync', (filePath) => {
    if (filePath === USER_CONFIG_FILE && writtenData !== null) return { mtimeMs: ++mtime };
    if (filePath === BASE_CONFIG_FILE && base !== null) return { mtimeMs: ++mtime };
    const err = new Error(`ENOENT: ${filePath}`);
    err.code = 'ENOENT';
    throw err;
  });
  mock.method(fs, 'writeFileSync', (filePath, data) => {
    if (filePath === USER_CONFIG_FILE || String(filePath).startsWith(USER_CONFIG_FILE + '.')) {
      writtenData = JSON.parse(data);
      configUtils._resetConfigCacheForTests();
    }
  });
  mock.method(fs, 'renameSync', () => {});
  mock.method(fs, 'mkdirSync', () => {});
  supportConfigDescriptors(USER_CONFIG_FILE);
  mock.method(fs, 'rmdirSync', () => {}); // paired with the synthetic lock-directory creation
};

const createFakeApp = () => {
  const handlers = {};
  const register = (method) => (route, handler) => { handlers[`${method} ${route}`] = handler; };
  return { handlers, get: register('GET'), put: register('PUT'), post: register('POST') };
};

const createRes = () => ({
  statusCode: 200, body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
});

const invoke = async (app, key, req = {}) => {
  const res = createRes();
  await app.handlers[key]({ body: {}, params: {}, query: {}, ...req }, res);
  return res;
};

const reqFor = (body) => ({ params: { exchange: 'cryptocom' }, query: { pair: 'CRO_USD' }, body });

// Re-requires regime-routes.js with a clean module cache so it re-destructures
// `buildStoppedRegimeStatus` from src/regime-status.js at its *current*
// (possibly mocked) value. Needed because regime-routes.js destructures that
// import once at module-load time, so a mock applied after the module was
// already loaded would never be observed otherwise.
const requireFreshRoutes = () => {
  delete require.cache[ROUTES_PATH];
  return require('../src/routes/regime-routes');
};

const setupApp = (request) => {
  // Re-require BEFORE mocking fs: module loading itself goes through
  // fs.readFileSync, so it must happen while fs is still real.
  const registerRegimeRoutes = requireFreshRoutes();
  setupFsMocks(BASE_CONFIG);
  const app = createFakeApp();
  registerRegimeRoutes(app, { exchangeIPCMap: { cryptocom: { request } } });
  return app;
};

describe('GET /api/:exchange/regime/status', () => {
  afterEach(() => mock.restoreAll());

  it('passes through a live IPC status response unchanged', async () => {
    const liveStatus = { success: true, status: { isRunning: true, health: { mode: 'RUNNING' } } };
    const app = setupApp(() => Promise.resolve(liveStatus));

    const res = await invoke(app, 'GET /api/:exchange/regime/status', reqFor({}));

    assert.equal(res.statusCode, 200);
    assert.deepStrictEqual(res.body, liveStatus);
  });

  it('falls back to buildStoppedRegimeStatus (engineDown: true) when IPC connection fails', async () => {
    const offlineStatus = { isRunning: false, health: { mode: 'ENGINE_DOWN' }, position: null };
    const statusMock = mock.method(regimeStatusModule, 'buildStoppedRegimeStatus', () => offlineStatus);
    const app = setupApp(() => Promise.reject(new Error('connect ECONNREFUSED')));

    const res = await invoke(app, 'GET /api/:exchange/regime/status', reqFor({}));

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.engineDown, true);
    assert.deepStrictEqual(res.body.status, offlineStatus);
    assert.match(res.body.engineError, /ECONNREFUSED/);

    // Verify the route asked for the engine-down synthesis, not a clean stop.
    assert.equal(statusMock.mock.calls.length, 1);
    const [exchange, pair, options] = statusMock.mock.calls[0].arguments;
    assert.equal(exchange, 'cryptocom');
    assert.equal(pair, 'CRO_USD');
    assert.equal(options.mode, 'ENGINE_DOWN');
    assert.equal(options.requireExistingState, true);
  });

  it('returns 503 when IPC connection fails and there is no persisted state to synthesize from', async () => {
    mock.method(regimeStatusModule, 'buildStoppedRegimeStatus', () => null);
    const app = setupApp(() => Promise.reject(new Error('connect ECONNREFUSED')));

    const res = await invoke(app, 'GET /api/:exchange/regime/status', reqFor({}));

    assert.equal(res.statusCode, 503);
    assert.equal(res.body.success, false);
    assert.match(res.body.error, /ECONNREFUSED/);
  });

  for (const [name, error] of [
    ['typed', Object.assign(new Error('deadline exceeded'), { code: 'timeout' })],
    ['legacy', new Error('request timeout')],
  ]) {
    it(`returns 503 without synthesizing offline status on a ${name} timeout`, async () => {
      const statusMock = mock.method(regimeStatusModule, 'buildStoppedRegimeStatus', () => ({ isRunning: false }));
      const app = setupApp(() => Promise.reject(error));

      const res = await invoke(app, 'GET /api/:exchange/regime/status', reqFor({}));

      assert.equal(res.statusCode, 503);
      assert.equal(res.body.success, false);
      assert.equal(res.body.error, `Engine unavailable: ${error.message}`);
      assert.equal(res.body.engineDown, undefined);
      assert.equal(statusMock.mock.calls.length, 0);
    });
  }

  it('preserves a connected engine state error without reading offline state', async () => {
    const statusMock = mock.method(regimeStatusModule, 'buildStoppedRegimeStatus', () => ({ isRunning: false }));
    const reply = { success: false, status: null, error: 'Failed to load regime state' };
    const app = setupApp(() => Promise.resolve(reply));

    const res = await invoke(app, 'GET /api/:exchange/regime/status', reqFor({}));

    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, reply);
    assert.equal(statusMock.mock.calls.length, 0);
  });
});

describe('GET /api/:exchange/regime/chart-data', () => {
  afterEach(() => mock.restoreAll());

  const route = 'GET /api/:exchange/regime/chart-data';

  for (const code of ['transport', 'timeout']) {
    it(`returns 503 for an IPC ${code} rejection`, async () => {
      const error = Object.assign(new Error('cache request failed'), { code });
      const app = setupApp(() => Promise.reject(error));

      const res = await invoke(app, route, reqFor({}));

      assert.equal(res.statusCode, 503);
      assert.deepEqual(res.body, { success: false, error: 'Engine unavailable: cache request failed' });
    });
  }

  it('returns 500 for an engine handler error', async () => {
    const error = Object.assign(new Error('cache handler crashed'), { code: 'handler' });
    const app = setupApp(() => Promise.reject(error));

    const res = await invoke(app, route, reqFor({}));

    assert.equal(res.statusCode, 500);
    assert.equal(res.body.success, false);
    assert.doesNotMatch(res.body.error, /cache handler crashed|unavailable/i);
  });

  it('returns the engine-busy refusal unchanged with its HTTP status', async () => {
    const reply = require('../src/ipc/ipc-protocol').engineBusy();
    const app = setupApp(() => Promise.resolve(reply));

    const res = await invoke(app, route, reqFor({}));

    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, reply);
  });

  it('returns 500 for a malformed successful IPC reply', async () => {
    const app = setupApp(() => Promise.resolve({ priceHistory: [] }));

    const res = await invoke(app, route, reqFor({}));

    assert.equal(res.statusCode, 500);
    assert.equal(res.body.success, false);
  });

  it('returns chart history in the existing success envelope', async () => {
    const data = {
      priceHistory: [{ timestamp: 1000, price: 100 }],
      atrHistory: [],
      regimeHistory: [],
    };
    const request = mock.fn(async () => data);
    const app = setupApp(request);

    const res = await invoke(app, route, reqFor({}));

    assert.deepEqual(request.mock.calls.map(({ arguments: args }) => args),
      [['regime:chart-data', {}, 'cryptocom', 'CRO_USD']]);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { success: true, exchange: 'cryptocom', pair: 'CRO_USD', data });
  });
});

describe('POST /api/:exchange/regime/close', () => {
  afterEach(() => mock.restoreAll());

  it('forwards the reason to the regime:close IPC op and passes the response through', async () => {
    let seen;
    const app = setupApp((op, payload, exchange, pair) => {
      seen = { op, payload, exchange, pair };
      return Promise.resolve({ success: true, message: 'Draining — new entries blocked' });
    });

    const res = await invoke(app, 'POST /api/:exchange/regime/close', reqFor({ reason: 'operator requested' }));

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(seen.op, 'regime:close');
    assert.equal(seen.payload.reason, 'operator requested');
    assert.equal(seen.exchange, 'cryptocom');
    assert.equal(seen.pair, 'CRO_USD');
  });

  it('omits a non-string reason rather than forwarding a bad value', async () => {
    let seen;
    const app = setupApp((op, payload) => {
      seen = payload;
      return Promise.resolve({ success: true });
    });

    await invoke(app, 'POST /api/:exchange/regime/close', reqFor({ reason: 12345 }));

    assert.equal(seen.reason, undefined);
  });

  it('maps an IPC outage to a 503', async () => {
    const app = setupApp(() => Promise.reject(new Error('connect ECONNREFUSED')));

    const res = await invoke(app, 'POST /api/:exchange/regime/close', reqFor({}));

    assert.equal(res.statusCode, 503);
    assert.equal(res.body.success, false);
  });
});

describe('POST /api/:exchange/regime/reopen', () => {
  afterEach(() => mock.restoreAll());

  it('forwards to the regime:reopen IPC op with the resolved pair', async () => {
    let seen;
    const app = setupApp((op, payload, exchange, pair) => {
      seen = { op, exchange, pair };
      return Promise.resolve({ success: true, message: 'Fund reopened' });
    });

    const res = await invoke(app, 'POST /api/:exchange/regime/reopen', reqFor({}));

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(seen.op, 'regime:reopen');
    assert.equal(seen.exchange, 'cryptocom');
    assert.equal(seen.pair, 'CRO_USD');
  });

  it('maps an IPC outage to a 503', async () => {
    const app = setupApp(() => Promise.reject(new Error('connect ECONNREFUSED')));

    const res = await invoke(app, 'POST /api/:exchange/regime/reopen', reqFor({}));

    assert.equal(res.statusCode, 503);
    assert.equal(res.body.success, false);
  });
});

describe('POST /api/:exchange/regime/force-regime', () => {
  afterEach(() => mock.restoreAll());

  for (const badRegime of ['BULL', 'CRASH']) {
    it(`rejects an unknown regime (${badRegime}) with 400 and never calls IPC`, async () => {
      let ipcCalls = 0;
      const app = setupApp(() => { ipcCalls += 1; return Promise.resolve({ success: true }); });

      const res = await invoke(app, 'POST /api/:exchange/regime/force-regime', reqFor({ regime: badRegime }));

      assert.equal(res.statusCode, 400);
      assert.equal(res.body.success, false);
      assert.match(res.body.error, /Invalid regime/);
      assert.equal(ipcCalls, 0);
    });
  }

  it('rejects a missing regime with 400', async () => {
    const app = setupApp(() => Promise.resolve({ success: true }));

    const res = await invoke(app, 'POST /api/:exchange/regime/force-regime', reqFor({}));

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
  });

  it('accepts a valid regime, normalizing case, and forwards it uppercase over IPC', async () => {
    let seen;
    const app = setupApp((op, payload) => {
      seen = { op, payload };
      return Promise.resolve({ success: true, message: 'Regime forced to HARVEST' });
    });

    const res = await invoke(app, 'POST /api/:exchange/regime/force-regime', reqFor({ regime: 'harvest', reason: 'macro shift' }));

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(seen.op, 'regime:force-regime');
    assert.equal(seen.payload.regime, 'HARVEST');
    assert.equal(seen.payload.reason, 'macro shift');
  });
});

describe('Body TP and roll-up routes', () => {
  afterEach(() => mock.restoreAll());

  for (const [action, input] of [
    ['rollup-body', {}],
    ['set-body-tp', { tpPct: 12.5 }],
    ['set-body-tp-price', { limitPrice: 0.045 }],
  ]) {
    it(`rejects missing, non-string and blank body IDs on ${action} without calling IPC`, async () => {
      const app = setupApp(() => assert.fail('invalid body ID reached IPC'));

      for (const bodyId of [undefined, null, 123, {}, '   ']) {
        const res = await invoke(app, `POST /api/:exchange/regime/${action}`, reqFor({ ...input, bodyId }));

        assert.equal(res.statusCode, 400);
        assert.match(res.body.error, /bodyId is required/);
      }
    });
  }

  it('trims the roll-up body ID before forwarding to IPC', async () => {
    const request = mock.fn(async () => ({ success: true }));
    const app = setupApp(request);

    const res = await invoke(app, 'POST /api/:exchange/regime/rollup-body', reqFor({ bodyId: ' body-1 ' }));

    assert.equal(res.statusCode, 200);
    assert.deepEqual(request.mock.calls.map(call => call.arguments), [
      ['regime:rollup-body', { bodyId: 'body-1' }, 'cryptocom', 'CRO_USD', 60_000],
    ]);
  });

  const invalidNumbers = [undefined, null, 0, -5, Infinity, NaN, 'Infinity', '12.5abc', [12.5], true, '', '   '];

  for (const { action, field, invalid, valid, expected, error } of [
    {
      action: 'set-body-tp',
      field: 'tpPct',
      invalid: [...invalidNumbers, 51],
      valid: [12.5, ' 12.5 '],
      expected: 12.5,
      error: /tpPct must be a number between 0 and 50/,
    },
    {
      action: 'set-body-tp-price',
      field: 'limitPrice',
      invalid: invalidNumbers,
      valid: [0.045, ' 0.045 '],
      expected: 0.045,
      error: /limitPrice must be a positive number/,
    },
  ]) {
    const route = `POST /api/:exchange/regime/${action}`;

    it(`rejects invalid ${field} values without calling IPC`, async () => {
      const app = setupApp(() => assert.fail('invalid TP value reached IPC'));

      for (const value of invalid) {
        const res = await invoke(app, route, reqFor({ bodyId: 'body-1', [field]: value }));

        assert.equal(res.statusCode, 400);
        assert.match(res.body.error, error);
      }
    });

    it(`forwards numeric ${field} values and a 60-second timeout to IPC`, async () => {
      const request = mock.fn(async () => ({ success: true }));
      const app = setupApp(request);

      for (const value of valid) {
        const res = await invoke(app, route, reqFor({ bodyId: ' body-1 ', [field]: value }));

        assert.equal(res.statusCode, 200);
      }
      const expectedCall = [`regime:${action}`, { bodyId: 'body-1', [field]: expected }, 'cryptocom', 'CRO_USD', 60_000];
      assert.deepEqual(request.mock.calls.map(call => call.arguments), [expectedCall, expectedCall]);
    });
  }
});

// Issue #454: apply/preview/merge/createBody are read-only-vs-mutating
// selectors. A malformed value (string "false", number, array, object, null)
// must be rejected with zero IPC forwarding — not truthiness-coerced into the
// mutating branch.
const NON_BOOLEAN_FLAG_VALUES = ['false', 'true', 0, 1, [], {}, null];

describe('POST /api/:exchange/regime/recalculate', () => {
  afterEach(() => mock.restoreAll());

  for (const apply of NON_BOOLEAN_FLAG_VALUES) {
    it(`rejects a non-boolean apply (${JSON.stringify(apply)}) with 400 and never calls IPC`, async () => {
      let called = false;
      const app = setupApp(() => { called = true; return Promise.resolve({ success: true }); });

      const res = await invoke(app, 'POST /api/:exchange/regime/recalculate', reqFor({ apply }));

      assert.equal(res.statusCode, 400);
      assert.equal(res.body.success, false);
      assert.match(res.body.error, /apply must be a boolean/);
      assert.equal(called, false, 'IPC must not be reached for a rejected flag');
    });
  }

  it('defaults omitted apply to false (preview)', async () => {
    let seen;
    const app = setupApp((op, payload) => { seen = payload; return Promise.resolve({ success: true }); });

    const res = await invoke(app, 'POST /api/:exchange/regime/recalculate', reqFor({}));

    assert.equal(res.statusCode, 200);
    assert.equal(seen.apply, false);
  });

  it('forwards a literal true apply', async () => {
    let seen;
    const app = setupApp((op, payload) => { seen = payload; return Promise.resolve({ success: true }); });

    const res = await invoke(app, 'POST /api/:exchange/regime/recalculate', reqFor({ apply: true }));

    assert.equal(res.statusCode, 200);
    assert.equal(seen.apply, true);
  });
});

describe('POST /api/:exchange/regime/convert-dca', () => {
  afterEach(() => mock.restoreAll());

  for (const preview of NON_BOOLEAN_FLAG_VALUES) {
    it(`rejects a non-boolean preview (${JSON.stringify(preview)}) with 400 and never calls IPC`, async () => {
      let called = false;
      const app = setupApp(() => { called = true; return Promise.resolve({ success: true }); });

      const res = await invoke(app, 'POST /api/:exchange/regime/convert-dca', reqFor({ preview }));

      assert.equal(res.statusCode, 400);
      assert.equal(res.body.success, false);
      assert.match(res.body.error, /preview must be a boolean/);
      assert.equal(called, false);
    });
  }

  for (const merge of NON_BOOLEAN_FLAG_VALUES) {
    it(`rejects a non-boolean merge (${JSON.stringify(merge)}) with 400 and never calls IPC`, async () => {
      let called = false;
      const app = setupApp(() => { called = true; return Promise.resolve({ success: true }); });

      const res = await invoke(app, 'POST /api/:exchange/regime/convert-dca', reqFor({ preview: false, merge }));

      assert.equal(res.statusCode, 400);
      assert.equal(res.body.success, false);
      assert.match(res.body.error, /merge must be a boolean/);
      assert.equal(called, false);
    });
  }

  it('defaults omitted flags to preview=true, merge=false', async () => {
    let seen;
    const app = setupApp((op, payload) => { seen = payload; return Promise.resolve({ success: true }); });

    const res = await invoke(app, 'POST /api/:exchange/regime/convert-dca', reqFor({}));

    assert.equal(res.statusCode, 200);
    assert.equal(seen.preview, true);
    assert.equal(seen.merge, false);
  });

  it('forwards literal preview=false, merge=true', async () => {
    let seen;
    const app = setupApp((op, payload) => { seen = payload; return Promise.resolve({ success: true }); });

    const res = await invoke(app, 'POST /api/:exchange/regime/convert-dca', reqFor({ preview: false, merge: true }));

    assert.equal(res.statusCode, 200);
    assert.equal(seen.preview, false);
    assert.equal(seen.merge, true);
  });
});

// Issue #2100: an import rewrites state.json in the engine process, so the
// gateway runs it under the fund's DCA write lock; a preview takes no lock.
describe('POST /api/:exchange/regime/convert-dca gateway DCA serialization', () => {
  const dcaEngine = require('../src/dca-engine');
  const { deferred } = require('./helpers/deferred');
  const holdFundWrite = (label = 'test-dca-cycle') => {
    const gate = deferred();
    const done = dcaEngine.runFundWrite(label, 'cryptocom', 'CRO_USD', () => gate.promise);
    return { release: () => gate.resolve({ success: true }), done };
  };
  afterEach(() => mock.restoreAll());

  it('waits for an in-flight DCA write on the fund before sending the import', async () => {
    const calls = [];
    const app = setupApp((op, payload, exchange, pair, timeoutMs) => {
      calls.push({ payload, timeoutMs });
      return Promise.resolve({ success: true, preview: false });
    });
    const cycle = holdFundWrite();

    const pending = invoke(app, 'POST /api/:exchange/regime/convert-dca', reqFor({ preview: false, merge: true }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 0, 'the import is queued behind the DCA cycle');

    const releasedAt = Date.now();
    cycle.release();
    await cycle.done;
    const res = await pending;

    assert.equal(res.statusCode, 200);
    assert.equal(calls.length, 1);
    const [{ payload, timeoutMs }] = calls;
    assert.equal(payload.preview, false);
    assert.equal(payload.merge, true);
    assert.equal(timeoutMs, 50_000);
    // The engine's deadline is measured from when the lock was acquired, and
    // ends before the gateway's own IPC deadline releases the lock.
    assert.ok(payload.deadlineAt >= releasedAt + 40_000 - 1_000, `deadlineAt ${payload.deadlineAt - releasedAt}ms after release`);
    assert.ok(payload.deadlineAt <= Date.now() + 40_000);
  });

  it('holds the fund lock until the engine replies, so a DCA write cannot start mid-import', async () => {
    const reply = deferred();
    const order = [];
    const app = setupApp(() => reply.promise.then((result) => { order.push('import'); return result; }));

    const pending = invoke(app, 'POST /api/:exchange/regime/convert-dca', reqFor({ preview: false }));
    await new Promise((resolve) => setImmediate(resolve));
    const cycle = dcaEngine.runFundWrite('test-dca-cycle', 'cryptocom', 'CRO_USD', async () => { order.push('cycle'); return {}; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(order, [], 'the DCA write waits for the import');

    reply.resolve({ success: true, preview: false });
    await Promise.all([pending, cycle]);
    assert.deepEqual(order, ['import', 'cycle']);
  });

  it('keeps an IPC timeout under the lock a 503, not a domain 400', async () => {
    const { IPC_ERROR_CODE } = require('../src/ipc/ipc-protocol');
    const app = setupApp(() => Promise.reject(Object.assign(new Error('IPC request timeout: regime:convert-dca (cryptocom)'), { code: IPC_ERROR_CODE.TIMEOUT })));

    const res = await invoke(app, 'POST /api/:exchange/regime/convert-dca', reqFor({ preview: false }));

    assert.equal(res.statusCode, 503);
    assert.match(res.body.error, /Engine unavailable/);
  });

  it('answers 503 dca-busy without calling the engine when the fund queue is saturated', async () => {
    let called = false;
    const app = setupApp(() => { called = true; return Promise.resolve({ success: true }); });
    const held = Array.from({ length: dcaEngine.MAX_FUND_OPERATIONS }, () => holdFundWrite());
    let res;
    try {
      res = await invoke(app, 'POST /api/:exchange/regime/convert-dca', reqFor({ preview: false }));
    } finally {
      for (const write of held) write.release();
      await Promise.all(held.map((write) => write.done));
    }

    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, 'dca-busy');
    assert.equal(called, false);
  });

  it('runs a preview without waiting on the fund lock and sends no deadline', async () => {
    let seen;
    const app = setupApp((op, payload, exchange, pair, timeoutMs) => { seen = { payload, timeoutMs }; return Promise.resolve({ success: true, preview: true }); });
    const cycle = holdFundWrite();

    try {
      const res = await invoke(app, 'POST /api/:exchange/regime/convert-dca', reqFor({ preview: true, merge: true }));
      assert.equal(res.statusCode, 200);
      assert.deepEqual(seen.payload, { preview: true, merge: true });
      assert.equal(seen.timeoutMs, undefined);
    } finally {
      cycle.release();
      await cycle.done;
    }
  });
});

describe('POST /api/:exchange/regime/manual-trade-buy', () => {
  afterEach(() => mock.restoreAll());

  for (const createBody of NON_BOOLEAN_FLAG_VALUES) {
    it(`rejects a non-boolean createBody (${JSON.stringify(createBody)}) with 400 and never calls IPC`, async () => {
      let called = false;
      const app = setupApp(() => { called = true; return Promise.resolve({ success: true }); });

      const res = await invoke(app, 'POST /api/:exchange/regime/manual-trade-buy', reqFor({ buyOrderId: 'buy-1', createBody }));

      assert.equal(res.statusCode, 400);
      assert.equal(res.body.success, false);
      assert.match(res.body.error, /createBody must be a boolean/);
      assert.equal(called, false, 'IPC must not be reached for a rejected flag — no body/TP is created');
    });
  }

  it('defaults omitted createBody to true and forwards the order ID and note', async () => {
    let seen;
    const app = setupApp((op, payload) => { seen = payload; return Promise.resolve({ success: true }); });

    const res = await invoke(app, 'POST /api/:exchange/regime/manual-trade-buy', reqFor({ buyOrderId: 'buy-1', note: 'n' }));

    assert.equal(res.statusCode, 200);
    assert.equal(seen.buyOrderId, 'buy-1');
    assert.equal(seen.note, 'n');
    assert.equal(seen.createBody, true);
  });

  it('forwards a literal false createBody (ledger-only import)', async () => {
    let seen;
    const app = setupApp((op, payload) => { seen = payload; return Promise.resolve({ success: true }); });

    const res = await invoke(app, 'POST /api/:exchange/regime/manual-trade-buy', reqFor({ buyOrderId: 'buy-1', createBody: false }));

    assert.equal(res.statusCode, 200);
    assert.equal(seen.createBody, false);
  });
});

describe('manual-trade write payloads', () => {
  afterEach(() => mock.restoreAll());

  const sell = { sellOrderId: 'sell-1' };
  const buy = { buyOrderId: 'buy-1' };
  const pair = { ...buy, ...sell };
  const dismiss = { orderIds: ['order-1'] };
  const endpoints = [
    ['manual-trade', sell],
    ['manual-trade-buy', buy],
    ['manual-trade-pair', pair],
    ['dismiss-fills', dismiss],
  ];
  const post = (app, endpoint, body) => invoke(app, `POST /api/:exchange/regime/${endpoint}`, reqFor(body));

  it('rejects malformed bodies before IPC', async () => {
    const app = setupApp(() => assert.fail('invalid body reached IPC'));
    const check = async (endpoint, body, error) => {
      const res = await post(app, endpoint, body);
      assert.equal(res.statusCode, 400, endpoint);
      assert.equal(res.body.success, false);
      assert.match(res.body.error, error);
    };
    for (const [endpoint] of endpoints) {
      for (const body of [null, [], 'body', 1, new Date()]) {
        await check(endpoint, body, /plain object/);
      }
      await check(endpoint, undefined, endpoint === 'dismiss-fills' ? /orderIds/ : /plain object/);
    }
    for (const [endpoint, body] of endpoints.slice(0, 3)) {
      for (const note of [null, 42, {}, [], 'a'.repeat(501)]) {
        await check(endpoint, { ...body, note }, /note/);
      }
      for (const field of Object.keys(body)) {
        for (const id of [undefined, null, 123, {}, [], '', '   ']) {
          await check(endpoint, { ...body, [field]: id }, new RegExp(field));
        }
      }
    }
    for (const existingBuyOrderId of [null, 123, {}, [], '', '   ']) {
      await check('manual-trade', { ...sell, existingBuyOrderId }, /existingBuyOrderId/);
    }
    for (const recoveryBuyPrice of [0, false, true, -1, NaN, Infinity, 'Infinity', '95000abc', ' ', [95000], {}]) {
      await check('manual-trade', { ...sell, recoveryBuyPrice }, /Invalid recoveryBuyPrice/);
    }
    await check('manual-trade', { ...sell, recoveryBuyPrice: 95000, existingBuyOrderId: 'buy-1' }, /only one/);
    await check('manual-trade-pair', { ...pair, buyOrderId: ' sell-1 ' }, /must be different/);
    for (const orderIds of [undefined, 'order-1', [], ['ok', null], [123], [{}], [''], ['   '], Array(501).fill('id')]) {
      await check('dismiss-fills', { orderIds }, /orderIds/);
    }
  });

  it('forwards only normalized, route-specific fields to IPC', async () => {
    const forwarded = [];
    const app = setupApp((op, payload, exchange, fundPair) => {
      forwarded.push({ op, payload, exchange, fundPair });
      return Promise.resolve({ success: true });
    });
    const cases = [
      ['manual-trade', { sellOrderId: ' sell-1 ', recoveryBuyPrice: ' 9.5e4 ', createBody: false },
        { ...sell, recoveryBuyPrice: 95000 }],
      ['manual-trade', { ...sell, existingBuyOrderId: ' buy-1 ', recoveryBuyPrice: null },
        { ...sell, existingBuyOrderId: 'buy-1' }],
      ['manual-trade', { ...sell, recoveryBuyPrice: '', note: '' }, { ...sell, note: '' }],
      ['manual-trade-buy', { buyOrderId: ' buy-1 ', note: 'a'.repeat(500), ...sell },
        { ...buy, note: 'a'.repeat(500), createBody: true }],
      ['manual-trade-pair', { ...sell, buyOrderId: ' buy-1 ', recoveryBuyPrice: 95000 }, pair],
      ['dismiss-fills', { orderIds: [' order-1 '], ...sell }, dismiss],
    ];
    for (const [endpoint, input, payload] of cases) {
      const res = await post(app, endpoint, { ...input, extra: true });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(forwarded.pop(), { op: `regime:${endpoint}`, payload, exchange: 'cryptocom', fundPair: 'CRO_USD' });
    }
  });
});

describe('POST /api/:exchange/regime/manual-trade/:tradeId/resume', () => {
  afterEach(() => mock.restoreAll());

  it('resumes only the route trade id in the selected fund and returns its authoritative record', async () => {
    let seen;
    const result = { success: true, trade: { id: 't-1', bodyIntent: { phase: 'committed' } } };
    const app = setupApp((op, payload, exchange, pair) => {
      seen = { op, payload, exchange, pair };
      return Promise.resolve(result);
    });
    const req = reqFor({ tradeId: 'other-trade', buyOrderId: 'ignored', createBody: true });
    const res = await invoke(app, 'POST /api/:exchange/regime/manual-trade/:tradeId/resume', { ...req, params: { ...req.params, tradeId: 't-1' } });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, result);
    assert.deepEqual(seen, { op: 'regime:manual-trade-resume', payload: { tradeId: 't-1' }, exchange: 'cryptocom', pair: 'CRO_USD' });
  });

  it('rejects an invalid id before IPC and preserves recovery refusal messages', async () => {
    let calls = 0;
    const app = setupApp(() => { calls++; return Promise.resolve({ success: false, error: 'No position state; retry after repair' }); });
    const req = reqFor({});
    for (const tradeId of [undefined, '', ' ', 42]) {
      const res = await invoke(app, 'POST /api/:exchange/regime/manual-trade/:tradeId/resume', { ...req, params: { ...req.params, tradeId } });
      assert.equal(res.statusCode, 400);
      assert.match(res.body.error, /non-blank string/);
    }
    assert.equal(calls, 0);
    const res = await invoke(app, 'POST /api/:exchange/regime/manual-trade/:tradeId/resume', { ...req, params: { ...req.params, tradeId: 't-1' } });
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /retry after repair/);
  });

  it('reaches the registered IPC handler without sweeping other recovery work', async () => {
    const handlers = new Map();
    const result = { success: true, trade: { id: 't-1' } };
    const resumeBodyImport = mock.fn(async () => result);
    const createManualTradeImporter = mock.fn(() => ({
      resumeBodyImport,
      recoverPendingBodyIntents: () => assert.fail('must not resume another body import'),
      recoverPendingRecoveryIntents: () => assert.fail('must not reconcile unrelated buys'),
    }));
    registerRegimeIpcHandlers({ onRequest: (channel, handler) => handlers.set(channel, handler) }, {
      resolvePair: (_exchange, pair) => pair,
      fundKey: (exchange, pair) => `${exchange}/${pair}`,
      regimeEngines: new Map(),
      getAdapter: () => ({}),
      getActiveLedger: () => ({}),
      getManualTradeStore: () => ({}),
      getFundConfig: () => ({}),
      logger: () => ({}),
      createManualTradeImporter,
    });
    const app = setupApp((channel, ...args) => handlers.get(channel)(...args));
    const req = reqFor({});
    const res = await invoke(app, 'POST /api/:exchange/regime/manual-trade/:tradeId/resume', {
      ...req, params: { ...req.params, tradeId: 't-1' },
    });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, result);
    assert.deepEqual(resumeBodyImport.mock.calls.map((call) => call.arguments), [[{ tradeId: 't-1' }]]);
    assert.equal(createManualTradeImporter.mock.callCount(), 1);
    assert.equal(createManualTradeImporter.mock.calls[0].arguments[0].exchange, 'cryptocom');
    assert.equal(createManualTradeImporter.mock.calls[0].arguments[0].pair, 'CRO_USD');
  });
});

describe('POST /api/:exchange/regime/manual-trade/:tradeId/retry (#1034)', () => {
  afterEach(() => mock.restoreAll());

  it('forwards only the trade id and recovery fields to the retry channel', async () => {
    let seen;
    const app = setupApp((op, payload) => { seen = { op, payload }; return Promise.resolve({ success: true, placed: true }); });

    const req = reqFor({ recoveryBuyPrice: 95000, sellOrderId: 'ignored', status: 'completed' });
    const res = await invoke(app, 'POST /api/:exchange/regime/manual-trade/:tradeId/retry', { ...req, params: { ...req.params, tradeId: 't-1' } });

    assert.equal(res.statusCode, 200);
    assert.equal(seen.op, 'regime:manual-trade-retry');
    assert.deepEqual(seen.payload, { tradeId: 't-1', recoveryBuyPrice: 95000, existingBuyOrderId: undefined });
  });

  it('returns a refused retry as a 400 with the engine explanation', async () => {
    const app = setupApp(() => Promise.resolve({ success: false, error: 'Recovery buy b-1 is still active or unconfirmed' }));

    const req = reqFor({ existingBuyOrderId: 'b-2' });
    const res = await invoke(app, 'POST /api/:exchange/regime/manual-trade/:tradeId/retry', { ...req, params: { ...req.params, tradeId: 't-1' } });

    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /still active or unconfirmed/);
  });
});


describe('placement intent discard respects engine ownership', () => {
  afterEach(() => mock.restoreAll());

  const setup = (ipc) => {
    const discard = mock.method(placementIntents, 'resolvePlacementIntent', () => true);
    const register = requireFreshRoutes();
    setupFsMocks(BASE_CONFIG);
    const app = createFakeApp();
    register(app, { exchangeIPCMap: ipc ? { cryptocom: ipc } : {} });
    return { app, discard };
  };

  for (const kind of ['refusal', 'timeout']) {
    it(`does not discard on disk after a connected engine ${kind}`, async () => {
      const { app, discard } = setup({
        isConnected: () => true,
        request: () => kind === 'refusal'
          ? Promise.resolve({ success: false, code: 'maintenance-in-progress', error: 'Engine in maintenance' })
          : Promise.reject(new Error('IPC request timeout')),
      });
      const res = await invoke(app, 'POST /api/:exchange/regime/reconcile-placement-intent', reqFor({ intentId: 'intent-1', action: 'discard' }));
      assert.equal(res.statusCode, kind === 'refusal' ? 400 : 503);
      assert.equal(res.body.success, false);
      assert.equal(res.body.engineDown, undefined);
      assert.equal(discard.mock.callCount(), 0);
    });
  }

  for (const missing of [false, true]) {
    it(`allows explicit offline discard with ${missing ? 'missing' : 'disconnected'} IPC`, async () => {
      const { app, discard } = setup(missing ? null : {
        isConnected: () => false,
        request: () => Promise.reject(new Error('IPC disconnected')),
      });
      const res = await invoke(app, 'POST /api/:exchange/regime/reconcile-placement-intent', reqFor({ intentId: 'intent-1', action: 'discard' }));
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.success, true);
      assert.equal(res.body.engineDown, true);
      assert.deepEqual(discard.mock.calls[0].arguments, ['cryptocom', 'CRO_USD', 'intent-1']);
    });
  }
});

describe('GET /regime/fills paging', () => {
  afterEach(() => { mock.restoreAll(); configUtils._resetConfigCacheForTests(); delete require.cache[ROUTES_PATH]; });
  it('forwards validated, bounded pages and rejects unpaged calls', async () => {
    const calls = [];
    const app = setupApp((...args) => { calls.push(args); return Promise.resolve({ fills: [], pageInfo: { total: 0 } }); });
    const paged = await invoke(app, 'GET /api/:exchange/regime/fills', { params: { exchange: 'cryptocom' }, query: { pair: 'CRO_USD', paged: 'true', pageSize: '99999', page: '2', side: 'sell' } });
    assert.equal(paged.statusCode, 200);
    assert.equal(calls[0][0], 'regime:fills');
    assert.equal(calls[0][1].pageSize, 100);
    assert.equal(calls[0][1].page, 2);
    assert.equal(calls[0][3], 'CRO_USD');
    const unpaged = await invoke(app, 'GET /api/:exchange/regime/fills', reqFor({}));
    assert.equal(unpaged.statusCode, 400);
    assert.equal(unpaged.body.error, 'paged=true required');
    const invalid = await invoke(app, 'GET /api/:exchange/regime/fills', { params: { exchange: 'cryptocom' }, query: { pair: 'CRO_USD', paged: 'true', sortField: 'untrusted' } });
    assert.equal(invalid.statusCode, 400);
    assert.equal(calls.length, 1);
  });
  it('forwards opt-in cycle options and rejects malformed options before IPC', async () => {
    const calls = [];
    const app = setupApp((...args) => { calls.push(args); return Promise.resolve({ cycleIds: ['cycle-1'], cycleOptionsInfo: { total: 1 } }); });
    const query = { pair: 'CRO_USD', paged: 'true', cycleOptionsPaged: 'true', cycleOffset: '100', cycleLimit: '999', cycleSearch: 'cycle-1', cycle: 'cycle-1' };
    const response = await invoke(app, 'GET /api/:exchange/regime/fills', { params: { exchange: 'cryptocom' }, query });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body.cycleIds, ['cycle-1']);
    assert.equal(calls[0][1].cycleLimit, 100);
    assert.equal(calls[0][1].cycleOffset, 100);
    assert.equal(calls[0][1].cycleSearch, 'cycle-1');
    assert.equal(calls[0][1].cycle, 'cycle-1');
    const invalid = await invoke(app, 'GET /api/:exchange/regime/fills', { params: { exchange: 'cryptocom' }, query: { ...query, cycleOffset: '-1' } });
    assert.equal(invalid.statusCode, 400);
    assert.equal(calls.length, 1);
  });
  it('preserves the stale-revision 409 across IPC', async () => {
    const app = setupApp(() => Promise.resolve({ success: false, statusCode: 409, code: 'STALE_FILL_REVISION', revision: 'new' }));
    const response = await invoke(app, 'GET /api/:exchange/regime/fills', {
      params: { exchange: 'cryptocom' }, query: { pair: 'CRO_USD', paged: 'true' },
    });
    assert.equal(response.statusCode, 409);
    assert.equal(response.body.code, 'STALE_FILL_REVISION');
  });
  it('forwards conditional cycle revisions and small unchanged responses, validating before IPC', async () => {
    const calls = [];
    const app = setupApp((...args) => {
      calls.push(args);
      return Promise.resolve({ running: true, unchanged: true, revision: 'ledger:1' });
    });
    const req = { params: { exchange: 'cryptocom' }, query: { pair: 'CRO_USD', revision: 'ledger:1' } };
    const response = await invoke(app, 'GET /api/:exchange/regime/fills/cycles', req);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body, { success: true, exchange: 'cryptocom', pair: 'CRO_USD', running: true, unchanged: true, revision: 'ledger:1' });
    assert.deepEqual(calls[0], ['regime:fills:cycles', { revision: 'ledger:1' }, 'cryptocom', 'CRO_USD']);
    for (const revision of ['', ['one', 'two'], {}, 'x'.repeat(101)]) {
      const invalid = await invoke(app, 'GET /api/:exchange/regime/fills/cycles', { ...req, query: { ...req.query, revision } });
      assert.equal(invalid.statusCode, 400);
    }
    assert.equal(calls.length, 1);
  });
  it('routes the bounded cycle read through its own IPC channel', async () => {
    const calls = [];
    const app = setupApp((...args) => { calls.push(args); return Promise.resolve({ fillCount: 7, cycles: [], totalPnl: 42 }); });
    const response = await invoke(app, 'GET /api/:exchange/regime/fills/cycles', {
      params: { exchange: 'cryptocom' }, query: { pair: 'CRO_USD' },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.totalPnl, 42);
    assert.deepEqual(calls[0].slice(0, 2), ['regime:fills:cycles', {}]);
    assert.equal(calls[0][3], 'CRO_USD');
  });
});

describe('Manual Trades unaccounted-fills scan routes (issue #966)', () => {
  afterEach(() => mock.restoreAll());

  it('starts a scan only by POST with the startDate and passes a pending job status through', async () => {
    const calls = [];
    const app = setupApp((channel, payload, exchange, pair) => {
      calls.push({ channel, payload, exchange, pair });
      return Promise.resolve({ success: true, pending: true, jobId: 'job-1', status: 'running', progress: null });
    });
    assert.equal(app.handlers['GET /api/:exchange/regime/unaccounted-fills'], undefined);
    const res = await invoke(app, 'POST /api/:exchange/regime/unaccounted-fills', {
      params: { exchange: 'cryptocom' }, query: { pair: 'CRO_USD' }, body: { startDate: '2026-01-01' },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.pending, true);
    assert.equal(res.body.jobId, 'job-1');
    assert.deepEqual(calls, [{ channel: 'regime:unaccounted-fills', payload: { startDate: '2026-01-01' }, exchange: 'cryptocom', pair: 'CRO_USD' }]);
  });

  it('reads job status through its own channel without starting a scan', async () => {
    const calls = [];
    const app = setupApp((channel, payload) => {
      calls.push({ channel, payload });
      return Promise.resolve({ success: true, pending: false, jobId: 'job-1', status: 'complete', unaccountedOrders: [] });
    });
    const res = await invoke(app, 'GET /api/:exchange/regime/unaccounted-fills/jobs/:jobId', {
      params: { exchange: 'cryptocom', jobId: 'job-1' }, query: { pair: 'CRO_USD' },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.status, 'complete');
    assert.deepEqual(calls, [{ channel: 'regime:unaccounted-fills-status', payload: { jobId: 'job-1' } }]);
  });

  it('returns an error status for a failed job and 503 when the engine is unreachable', async () => {
    let app = setupApp(() => Promise.resolve({ success: false, jobId: 'job-1', status: 'failed', error: 'Failed to fetch trades: Crypto.com API 401' }));
    let res = await invoke(app, 'GET /api/:exchange/regime/unaccounted-fills/jobs/:jobId', {
      params: { exchange: 'cryptocom', jobId: 'job-1' }, query: { pair: 'CRO_USD' },
    });
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /401/);

    mock.restoreAll();
    app = setupApp(() => Promise.reject(new Error('IPC request timeout: regime:unaccounted-fills-status')));
    res = await invoke(app, 'GET /api/:exchange/regime/unaccounted-fills/jobs/:jobId', {
      params: { exchange: 'cryptocom', jobId: 'job-1' }, query: { pair: 'CRO_USD' },
    });
    assert.equal(res.statusCode, 503);
  });
});

describe('long-running engine commands carry an IPC deadline the operation fits in', () => {
  afterEach(() => { mock.restoreAll(); configUtils._resetConfigCacheForTests(); delete require.cache[ROUTES_PATH]; });
  const { LADDER_WAIT_MS, FILL_DRAIN_MS } = require('../src/engine-locks');
  const { DEFAULT_TIMEOUT } = require('../src/ipc/ipc-protocol');

  // A deadline the engine outlives makes the gateway report "Engine
  // unavailable" for work that is still running; the operator retries and the
  // engine queues the same ladder sweep again (withLadderLock).
  for (const [route, channel, floor] of [
    ['POST /api/:exchange/regime/rebuild-ladder', 'regime:rebuild-ladder', LADDER_WAIT_MS],
    ['POST /api/:exchange/regime/cancel-ladder', 'regime:cancel-ladder', LADDER_WAIT_MS],
    ['POST /api/:exchange/regime/reset-cycle', 'regime:reset-cycle', LADDER_WAIT_MS],
    ['POST /api/:exchange/regime/rollup-all', 'regime:rollup-all', 300_000],
    ['POST /api/:exchange/regime/start', 'regime:start', FILL_DRAIN_MS + DEFAULT_TIMEOUT],
    ['POST /api/:exchange/regime/stop', 'regime:stop', FILL_DRAIN_MS + DEFAULT_TIMEOUT],
  ]) {
    it(`${route} waits at least ${floor}ms for ${channel}`, async () => {
      const calls = [];
      const app = setupApp((...args) => { calls.push(args); return Promise.resolve({ success: true }); });
      const res = await invoke(app, route, reqFor({}));
      assert.equal(res.statusCode, 200);
      assert.equal(calls.length, 1);
      assert.equal(calls[0][0], channel);
      assert.equal(calls[0][3], 'CRO_USD');
      assert.equal(typeof calls[0][4], 'number');
      assert.ok(calls[0][4] >= floor, `${channel} deadline ${calls[0][4]} < ${floor}`);
    });
  }
});

describe('engine IPC failure contract (architecture #10)', () => {
  afterEach(() => mock.restoreAll());

  const withCode = (message, code) => Object.assign(new Error(message), { code });
  const route = 'POST /api/:exchange/regime/resume';

  it('maps transport and timeout failures to 503 with the "Engine unavailable:" prefix', async () => {
    for (const code of ['transport', 'timeout']) {
      const app = setupApp(() => Promise.reject(withCode('socket gone', code)));
      const res = await invoke(app, route, reqFor({}));
      assert.equal(res.statusCode, 503, code);
      assert.equal(res.body.error, 'Engine unavailable: socket gone');
      mock.restoreAll();
    }
  });

  it('preserves busy preview, stop and status replies as 503 without an offline fallback', async () => {
    const statusMock = mock.method(regimeStatusModule, 'buildStoppedRegimeStatus', () => ({ isRunning: false }));
    const reply = require('../src/ipc/ipc-protocol').engineBusy();
    const app = setupApp(() => Promise.resolve(reply));
    for (const endpoint of ['GET /api/:exchange/regime/preview-ladder', 'POST /api/:exchange/regime/stop', 'GET /api/:exchange/regime/status']) {
      const res = await invoke(app, endpoint, reqFor({}));
      assert.equal(res.statusCode, 503, endpoint);
      assert.deepEqual(res.body, reply);
      assert.equal(res.body.engineDown, undefined);
    }
    assert.equal(statusMock.mock.calls.length, 0);
  });

  for (const code of ['maintenance-in-progress', 'restore-incomplete-recovery', 'engine-initializing', 'engine-shutting-down']) {
    it(`preserves ${code} as 503 on status and resume without reading offline state`, async () => {
      const statusMock = mock.method(regimeStatusModule, 'buildStoppedRegimeStatus', () => ({ isRunning: false }));
      const reply = { success: false, code, statusCode: 503, error: 'Engine request refused' };
      const app = setupApp(() => Promise.resolve(reply));

      for (const endpoint of ['GET /api/:exchange/regime/status', route]) {
        const res = await invoke(app, endpoint, reqFor({}));
        assert.equal(res.statusCode, 503, endpoint);
        assert.deepEqual(res.body, reply);
      }
      assert.equal(statusMock.mock.calls.length, 0);
    });
  }

  it('maps a handler throw inside a healthy engine to 500 without leaking its message', async () => {
    const app = setupApp(() => Promise.reject(withCode('TypeError: cannot read /secret/path', 'handler')));
    const res = await invoke(app, route, reqFor({}));
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.success, false);
    assert.doesNotMatch(res.body.error, /secret|unavailable/i);
  });

  it('does not serve an offline status or claim engineDown when the engine handler threw', async () => {
    const statusMock = mock.method(regimeStatusModule, 'buildStoppedRegimeStatus', () => ({ isRunning: false }));
    const app = setupApp(() => Promise.reject(withCode('boom', 'handler')));
    const res = await invoke(app, 'GET /api/:exchange/regime/status', reqFor({}));
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.engineDown, undefined);
    assert.equal(statusMock.mock.calls.length, 0);
  });

  it('derives a domain reply status from its statusCode, never from the word "unavailable"', async () => {
    let app = setupApp(() => Promise.resolve({ success: false, error: 'Ledger unavailable right now' }));
    let res = await invoke(app, route, reqFor({}));
    assert.equal(res.statusCode, 400);
    mock.restoreAll();

    app = setupApp(() => Promise.resolve({ success: false, error: 'upstream down', statusCode: 503 }));
    res = await invoke(app, route, reqFor({}));
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.error, 'upstream down');
  });

  it('keeps the failure marker out of the JSON body', async () => {
    const app = setupApp(() => Promise.reject(new Error('plain rejection')));
    const res = await invoke(app, route, reqFor({}));
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { success: false, error: 'Engine unavailable: plain rejection' });
  });
});

describe('GET /api/:exchange/regime/open-orders', () => {
  afterEach(() => mock.restoreAll());

  const route = 'GET /api/:exchange/regime/open-orders';
  const fund = { exchange: 'cryptocom', pair: 'CRO_USD' };

  for (const [name, reply] of [
    ['running engine orders', { running: true, orders: [{ orderId: 'running-tp', filledSize: 0.25 }] }],
    ['stopped market-service orders', { running: false, orders: [{ orderId: 'market-tp' }] }],
    ['stopped exchange lookup orders', { running: false, orders: [{ orderId: 'saved-tp' }] }],
    ['an empty stopped result', { running: false, orders: [] }],
  ]) {
    it(`wraps ${name} in a success envelope`, async () => {
      const request = mock.fn(async () => reply);
      const app = setupApp(request);

      const res = await invoke(app, route, reqFor({}));

      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.body, { success: true, ...fund, ...reply });
      assert.deepEqual(request.mock.calls.map((call) => call.arguments), [
        [IPC_CHANNELS.REGIME_OPEN_ORDERS, {}, fund.exchange, fund.pair],
      ]);
    });
  }

  it('preserves the registered stopped-fund lookup failure as HTTP 503', async () => {
    const handlers = new Map();
    registerRegimeIpcHandlers({ onRequest: (channel, handler) => handlers.set(channel, handler) }, {
      resolvePair: (_exchange, pair) => pair,
      fundKey: (exchange, pair) => `${exchange}/${pair}`,
      regimeEngines: new Map(),
      getMarketDataService: () => null,
      loadRegimeStateSafe: () => ({ state: { position: { activeTpOrderId: 'saved-tp' } } }),
      getAdapter: () => ({}),
      logger: () => ({}),
      lookupStoppedFundTpOrder: async () => ({ ok: false, error: 'Exchange lookup timed out' }),
    });
    const app = setupApp((channel, ...args) => handlers.get(channel)(...args));

    const res = await invoke(app, route, reqFor({}));

    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, {
      running: false, success: false, error: 'Exchange lookup timed out', statusCode: 503,
    });
  });

  it('returns a corrupt-state refusal as HTTP 400 with the repair message', async () => {
    const reply = { running: false, success: false, error: 'Saved regime state is corrupt; repair it before restarting' };
    const app = setupApp(async () => reply);

    const res = await invoke(app, route, reqFor({}));

    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, reply);
  });

  it('returns a transport failure as HTTP 503', async () => {
    const app = setupApp(async () => {
      throw Object.assign(new Error('socket closed'), { code: IPC_ERROR_CODE.TRANSPORT });
    });

    const res = await invoke(app, route, reqFor({}));

    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { success: false, error: 'Engine unavailable: socket closed' });
  });
});

describe('regime operator and dry-run route forwarding', () => {
  afterEach(() => mock.restoreAll());

  for (const [method, endpoint, channel, payload, reply] of [
    ['POST', 'pause', IPC_CHANNELS.REGIME_PAUSE, { reason: 'Operator review' }, { success: true, paused: true }],
    ['POST', 'resume-drawdown', IPC_CHANNELS.REGIME_RESUME_DRAWDOWN, {}, { success: true, message: 'Drawdown resumed' }],
    ['GET', 'manual-trades', IPC_CHANNELS.REGIME_MANUAL_TRADES, {}, { success: true, trades: [{ id: 'trade-1' }] }],
    ['POST', 'manual-trade/:tradeId/check', IPC_CHANNELS.REGIME_MANUAL_TRADE_CHECK, { tradeId: 'trade-1' },
      { success: true, trade: { id: 'trade-1', status: 'pending' } }],
    ['GET', 'dry-run/pnl', IPC_CHANNELS.REGIME_DRY_RUN_PNL, {}, { success: true, isDryRun: true, pnl: { realized: 4 } }],
    ['POST', 'dry-run/reset', IPC_CHANNELS.REGIME_DRY_RUN_RESET, {}, { success: true, status: { cyclesCompleted: 0 } }],
    ['GET', 'dry-run/state', IPC_CHANNELS.REGIME_DRY_RUN_STATE, {}, { success: true, isDryRun: true, dryRunState: { trades: [] } }],
  ]) {
    it(`${method} /regime/${endpoint} forwards its payload and returns the IPC reply`, async () => {
      const request = mock.fn(async () => reply);
      const app = setupApp(request);
      const req = reqFor({ reason: 'Operator review', tradeId: 'ignored-body-id' });
      const res = await invoke(app, `${method} /api/:exchange/regime/${endpoint}`, {
        ...req, params: { ...req.params, tradeId: 'trade-1' },
      });

      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.body, reply);
      assert.deepEqual(request.mock.calls.map((call) => call.arguments), [
        [channel, payload, 'cryptocom', 'CRO_USD'],
      ]);
    });
  }

  it('defaults, validates and clamps the dry-run log limit before forwarding', async () => {
    const reply = { success: true, isDryRun: true, log: [{ event: 'simulated fill' }] };
    const request = mock.fn(async () => reply);
    const app = setupApp(request);
    const limits = [
      [{}, 100],
      [{ limit: 'invalid' }, 100],
      [{ limit: '0' }, 100],
      [{ limit: '25' }, 25],
      [{ limit: '9999' }, 500],
    ];
    for (const [query, expectedLimit] of limits) {
      const req = reqFor({});
      const res = await invoke(app, 'GET /api/:exchange/regime/dry-run/log', {
        ...req, query: { ...req.query, ...query, offset: '12' },
      });

      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.body, reply);
      assert.deepEqual(request.mock.calls.at(-1).arguments, [
        IPC_CHANNELS.REGIME_DRY_RUN_LOG, { limit: expectedLimit }, 'cryptocom', 'CRO_USD',
      ]);
    }
    assert.equal(request.mock.callCount(), limits.length);
  });

  it('returns the live-mode dry-run reset refusal as HTTP 400', async () => {
    const reply = { success: false, error: 'Not in dry-run mode' };
    const app = setupApp(async () => reply);

    const res = await invoke(app, 'POST /api/:exchange/regime/dry-run/reset', reqFor({}));

    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, reply);
  });
});
