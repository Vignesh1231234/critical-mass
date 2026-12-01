// @ts-check
/**
 * Round-trip tests for PUT/GET /api/:exchange/regime/config.
 *
 * Regression for the "dry-run toggle resets on refresh" bug: `dryRun` is a
 * fund/exchange-level field (GET reads it from getFundConfig -> fundBlock.dryRun),
 * but the PUT handler used to route the entire body — including dryRun — through
 * updateRegimeConfig, which nests it under pairs[pair].regime.dryRun where GET
 * never reads it. The toggle appeared to do nothing after a refresh.
 */
const { describe, it, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { supportConfigDescriptors } = require('./helpers/config-fs-descriptors');
const path = require('path');

const configUtils = require('../src/config-utils');
const registerRegimeRoutes = require('../src/routes/regime-routes');

const BASE_CONFIG_FILE = path.join(__dirname, '..', 'config.json');
const USER_CONFIG_FILE = path.join(require('../src/paths').DATA_DIR, 'config.json');

// Fund in nested form with dryRun enabled at the fund level (mirrors live config).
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

describe('PUT/GET /api/:exchange/regime/config dryRun round-trip', () => {
  afterEach(() => mock.restoreAll());

  const setup = () => {
    setupFsMocks(BASE_CONFIG);
    const app = createFakeApp();
    // IPC is fire-and-forget here; a stub that resolves is enough.
    registerRegimeRoutes(app, { exchangeIPCMap: { cryptocom: { request: () => Promise.resolve({ success: true }) } } });
    return app;
  };

  const reqFor = (body) => ({ params: { exchange: 'cryptocom' }, query: { pair: 'CRO_USD' }, body });

  it('persists a dryRun=false toggle so a subsequent GET reflects it', async () => {
    const app = setup();

    const putRes = await invoke(app, 'PUT /api/:exchange/regime/config', reqFor({ dryRun: false }));
    assert.equal(putRes.statusCode, 200);
    assert.equal(putRes.body.success, true);

    const getRes = await invoke(app, 'GET /api/:exchange/regime/config', reqFor({}));
    assert.equal(getRes.body.config.dryRun, false, 'GET must reflect the toggled dryRun after a refresh');
  });

  it('rejects a non-boolean dryRun so it can never flip the fund to live trading', async () => {
    const app = setup();

    const res = await invoke(app, 'PUT /api/:exchange/regime/config', reqFor({ dryRun: 'false' }));
    assert.equal(res.statusCode, 400, 'a string dryRun must be rejected, not persisted');
    assert.equal(res.body.success, false);

    // The fund must remain in its original dry-run state, untouched.
    const getRes = await invoke(app, 'GET /api/:exchange/regime/config', reqFor({}));
    assert.equal(getRes.body.config.dryRun, true, 'dryRun must be unchanged after a rejected write');
  });

  it('persists dryRun even when bundled with regime field updates', async () => {
    const app = setup();

    await invoke(app, 'PUT /api/:exchange/regime/config', reqFor({ dryRun: false, baseSizeUsdc: 25 }));

    const getRes = await invoke(app, 'GET /api/:exchange/regime/config', reqFor({}));
    assert.equal(getRes.body.config.dryRun, false, 'dryRun must persist alongside regime updates');
    assert.equal(getRes.body.config.baseSizeUsdc, 25, 'regime field must still persist');
  });

  it('persists and applies all Long-Term Bias and Auto Aggressiveness settings', async () => {
    setupFsMocks(BASE_CONFIG);
    let ipcPayload;
    const app = createFakeApp();
    registerRegimeRoutes(app, {
      exchangeIPCMap: { cryptocom: { request: (_op, payload) => { ipcPayload = payload; return Promise.resolve({ success: true }); } } },
    });
    const update = {
      longTermBiasEnabled: true, longTermLookbackDays: 480, longTermUpdateIntervalMs: 5_400_000,
      autoAggressivenessEnabled: true, autoAggressivenessMinMult: 0.6, autoAggressivenessMaxMult: 1.8,
      autoAggressivenessGovernorStart: 0, autoAggressivenessGovernorEnd: 0.8,
    };

    const putRes = await invoke(app, 'PUT /api/:exchange/regime/config', reqFor(update));
    assert.equal(putRes.statusCode, 200, JSON.stringify(putRes.body));
    assert.deepEqual(ipcPayload, update);
    const getRes = await invoke(app, 'GET /api/:exchange/regime/config', reqFor({}));
    for (const [key, value] of Object.entries(update)) assert.equal(getRes.body.config[key], value, key);
  });

  for (const [label, update] of [
    ['base 1250 / cap 22500', { baseSizeUsdc: 1250, maxUsdcDeployed: 22500 }],
    ['base 90 / cap 900', { baseSizeUsdc: 90, maxUsdcDeployed: 900 }],
  ]) {
    it('saves optimizer output via the regime route (' + label + ')', async () => {
      const app = setup();
      const putRes = await invoke(app, 'PUT /api/:exchange/regime/config', reqFor(update));
      assert.equal(putRes.statusCode, 200, JSON.stringify(putRes.body));
      const getRes = await invoke(app, 'GET /api/:exchange/regime/config', reqFor({}));
      assert.equal(getRes.body.config.baseSizeUsdc, update.baseSizeUsdc);
      assert.equal(getRes.body.config.maxUsdcDeployed, update.maxUsdcDeployed);
    });
  }

  it('drops unknown regime keys from persistence and live IPC propagation', async () => {
    setupFsMocks(BASE_CONFIG);
    let ipcPayload;
    const app = createFakeApp();
    registerRegimeRoutes(app, {
      exchangeIPCMap: { cryptocom: { request: (_op, payload) => { ipcPayload = payload; return Promise.resolve({ success: true }); } } },
    });

    const res = await invoke(app, 'PUT /api/:exchange/regime/config', reqFor({
      dryRun: false,
      baseSizeUsdc: 25,
      obsoleteThreshold: 999,
    }));

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.config.baseSizeUsdc, 25);
    assert.equal(res.body.config.obsoleteThreshold, undefined);
    assert.deepStrictEqual(ipcPayload, { baseSizeUsdc: 25, dryRun: false });
    const getRes = await invoke(app, 'GET /api/:exchange/regime/config', reqFor({}));
    assert.equal(getRes.body.config.obsoleteThreshold, undefined);
  });

  for (const bad of [999, 'oops', '20', {}, [], true, null, NaN, Infinity, -Infinity]) {
    it('rejects invalid maxDrawdownPercent before writes or IPC (' + String(bad) + ')', async () => {
      setupFsMocks(BASE_CONFIG);
      const writes = mock.method(fs, 'writeFileSync', () => {});
      let ipcCalls = 0;
      const app = createFakeApp();
      registerRegimeRoutes(app, {
        exchangeIPCMap: { cryptocom: { request: () => { ipcCalls += 1; return Promise.resolve({ success: true }); } } },
      });

      const res = await invoke(app, 'PUT /api/:exchange/regime/config', reqFor({ maxDrawdownPercent: bad }));

      assert.equal(res.statusCode, 400, `out-of-range value must 400 (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
      assert.equal(res.body.success, false);
      assert.match(res.body.errors.join('; '), /maxDrawdownPercent/);
      assert.equal(ipcCalls, 0, 'a rejected value must never reach the live engine');
      assert.equal(writes.mock.callCount(), 0);

      const getRes = await invoke(app, 'GET /api/:exchange/regime/config', reqFor({}));
      assert.equal(getRes.body.config.maxDrawdownPercent, 20, 'the fund must keep its original default, unmodified');
    });
  }

  it('rejects a partial update whose value conflicts with the fund\'s current cross-field partner', async () => {
    // BASE_CONFIG's regime block never sets macroMarkupThreshold, so it's the
    // default (35). A request that only touches macroAccumulationThreshold must
    // still be checked against that real current macroMarkupThreshold, not
    // `undefined` — raising macroAccumulationThreshold above it must fail even
    // though this request never mentions macroMarkupThreshold at all.
    setupFsMocks(BASE_CONFIG);
    const app = createFakeApp();
    registerRegimeRoutes(app, {
      exchangeIPCMap: { cryptocom: { request: () => Promise.resolve({ success: true }) } },
    });

    const res = await invoke(app, 'PUT /api/:exchange/regime/config', reqFor({ macroAccumulationThreshold: 40 }));

    assert.equal(res.statusCode, 400, `must reject macroAccumulationThreshold above the current macroMarkupThreshold (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
    assert.match(res.body.errors.join('; '), /macroAccumulationThreshold must be less than macroMarkupThreshold/);

    const getRes = await invoke(app, 'GET /api/:exchange/regime/config', reqFor({}));
    assert.equal(getRes.body.config.macroAccumulationThreshold, -15, 'macroAccumulationThreshold must remain unchanged after a rejected write');
  });

  it('reports persisted-but-not-applied when live config propagation fails', async () => {
    setupFsMocks(BASE_CONFIG);
    const app = createFakeApp();
    registerRegimeRoutes(app, {
      exchangeIPCMap: { cryptocom: { request: () => Promise.reject(new Error('engine offline')) } },
    });

    const res = await invoke(app, 'PUT /api/:exchange/regime/config', reqFor({ dryRun: false }));
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.success, false);
    assert.equal(res.body.persisted, true);
    assert.equal(res.body.applied, false);
    assert.match(res.body.error, /engine offline/);

    const getRes = await invoke(app, 'GET /api/:exchange/regime/config', reqFor({}));
    assert.equal(getRes.body.config.dryRun, false, 'the response must accurately report that disk persistence succeeded');
  });

  it('never falls back to the Coinbase IPC client when the requested engine is missing', async () => {
    setupFsMocks(BASE_CONFIG);
    let coinbaseCalls = 0;
    const app = createFakeApp();
    registerRegimeRoutes(app, {
      exchangeIPCMap: { coinbase: { request: () => { coinbaseCalls += 1; return Promise.resolve({ success: true }); } } },
    });

    const res = await invoke(app, 'PUT /api/:exchange/regime/config', reqFor({ dryRun: false }));
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.applied, false);
    assert.equal(coinbaseCalls, 0, 'a Crypto.com request must never execute against Coinbase');
  });

  it('rejects productId mismatches that would change a fund\'s traded asset (issue #685)', async () => {
    setupFsMocks(BASE_CONFIG);
    const writes = mock.method(fs, 'writeFileSync', () => {});
    let ipcCalls = 0;
    const app = createFakeApp();
    registerRegimeRoutes(app, {
      exchangeIPCMap: { cryptocom: { request: () => { ipcCalls += 1; return Promise.resolve({ success: true }); } } },
    });

    // BTC_USD has a different base asset (BTC) than CRO_USD (CRO) — must reject
    const res = await invoke(app, 'PUT /api/:exchange/regime/config', reqFor({ productId: 'BTC_USD' }));

    assert.equal(res.statusCode, 400, `cross-asset productId must 400 (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
    assert.equal(res.body.success, false);
    assert.match(res.body.errors.join('; '), /productId.*does not match fund/);
    assert.equal(ipcCalls, 0, 'a rejected productId must never reach the live engine');
    assert.equal(writes.mock.callCount(), 0, 'a rejected productId must never be persisted');

    // Verify the fund retained its original productId
    const getRes = await invoke(app, 'GET /api/:exchange/regime/config', reqFor({}));
    assert.equal(getRes.body.config.productId, 'CRO_USD', 'productId must be unchanged after a rejected write');
  });

  it('accepts productId quote-only changes that keep the same base asset', async () => {
    setupFsMocks(BASE_CONFIG);
    const app = createFakeApp();
    let ipcPayload;
    registerRegimeRoutes(app, {
      exchangeIPCMap: { cryptocom: { request: (_op, payload) => { ipcPayload = payload; return Promise.resolve({ success: true }); } } },
    });

    // CRO_USDT has the same base asset (CRO) as CRO_USD — must accept
    const res = await invoke(app, 'PUT /api/:exchange/regime/config', reqFor({ productId: 'CRO_USDT' }));

    assert.equal(res.statusCode, 200, `same-base productId must 200 (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
    assert.equal(res.body.success, true);
    assert.equal(res.body.config.productId, 'CRO_USDT', 'quote-only productId change must persist');
    assert.deepStrictEqual(ipcPayload, { productId: 'CRO_USDT' }, 'quote-only change must reach the IPC layer');

    // Verify the fund retained the new productId
    const getRes = await invoke(app, 'GET /api/:exchange/regime/config', reqFor({}));
    assert.equal(getRes.body.config.productId, 'CRO_USDT', 'productId must reflect the accepted update');
  });
});

describe('POST /api/:exchange/regime/reset-cycle (#232)', () => {
  afterEach(() => mock.restoreAll());

  const setupWithIPC = (request) => {
    setupFsMocks(BASE_CONFIG);
    const app = createFakeApp();
    registerRegimeRoutes(app, { exchangeIPCMap: { cryptocom: { request } } });
    return app;
  };

  const req = { params: { exchange: 'cryptocom' }, query: { pair: 'CRO_USD' } };

  it('forwards to the regime:reset-cycle IPC op with the resolved pair', async () => {
    let seen = null;
    const app = setupWithIPC((op, payload, exchange, pair) => {
      seen = { op, payload, exchange, pair };
      return Promise.resolve({ success: true, message: 'Cycle reset — buying re-enabled', status: { position: { cycleBuys: 0 } } });
    });

    const res = await invoke(app, 'POST /api/:exchange/regime/reset-cycle', req);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.status.position.cycleBuys, 0, 'resumed cycle reported as 0 buys');
    assert.equal(seen.op, 'regime:reset-cycle');
    assert.equal(seen.exchange, 'cryptocom');
    assert.equal(seen.pair, 'CRO_USD');
  });

  it('propagates an engine-refusal (merge in progress) as a 400', async () => {
    const app = setupWithIPC(() => Promise.resolve({ success: false, message: 'A merge or reconcile is in progress — try again' }));

    const res = await invoke(app, 'POST /api/:exchange/regime/reset-cycle', req);

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.match(res.body.message, /merge or reconcile/i);
  });

  it('maps an IPC outage to a 503', async () => {
    const app = setupWithIPC(() => Promise.reject(new Error('connect ECONNREFUSED')));

    const res = await invoke(app, 'POST /api/:exchange/regime/reset-cycle', req);

    assert.equal(res.statusCode, 503);
    assert.equal(res.body.success, false);
  });
});

describe('regime pair validation', () => {
  afterEach(() => mock.restoreAll());

  it('rejects traversal before forwarding a regime command over IPC', async () => {
    setupFsMocks(BASE_CONFIG);
    let ipcCalls = 0;
    const app = createFakeApp();
    registerRegimeRoutes(app, {
      exchangeIPCMap: { cryptocom: { request: () => { ipcCalls += 1; return Promise.resolve({ success: true }); } } },
    });

    const res = await invoke(app, 'POST /api/:exchange/regime/start', {
      params: { exchange: 'cryptocom' }, query: { pair: '../keys' },
    });
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /invalid pair/i);
    assert.equal(ipcCalls, 0);
  });
});
