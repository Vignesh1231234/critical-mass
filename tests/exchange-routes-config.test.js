// @ts-check
/**
 * Round-trip tests for PUT /api/:exchange/config (the endpoint the config
 * editor's "Save Configuration" button calls).
 *
 * Regression for the "can't save config" bug: the config editor GETs the full
 * stored fund config and PUTs it back verbatim. A fund whose persisted regime
 * block carried a key that was later removed from the engine (e.g.
 * satelliteTpEnabled) used to make the handler 400 with "Unknown regime keys",
 * so the fund became permanently unsaveable — toggling dryRun and saving
 * silently failed. The handler now DROPS unknown regime keys (keeping the
 * security intent — they're never persisted) so the save succeeds and the
 * stale key is stripped on the way through.
 */
const { describe, it, afterEach, before, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { supportConfigDescriptors } = require('./helpers/config-fs-descriptors');
const path = require('path');

const configUtils = require('../src/config-utils');
const registerExchangeRoutes = require('../src/routes/exchange-routes');

const BASE_CONFIG_FILE = path.join(__dirname, '..', 'config.json');
const USER_CONFIG_FILE = path.join(require('../src/paths').DATA_DIR, 'config.json');

// A coinbase fund whose stored regime block carries three dead keys (mirrors the
// live coinbase/BTC-USDC config that triggered the bug).
const BASE_CONFIG = {
  exchanges: {
    coinbase: {
      pairs: {
        'BTC-USDC': {
          productId: 'BTC-USDC',
          enabled: true,
          dryRun: true,
          regime: {
            enabled: true,
            baseSizeUsdc: 50,
            satelliteTpEnabled: true,        // dead key — removed from engine
            tpMergeMinImprovementPct: 0.5,   // dead key
            maxSatelliteOrders: 4,           // dead key
          },
        },
      },
    },
  },
};

// Mirrors void's layout: the full config (with the dead keys) lives in the BASE
// config.json; saveConfig writes only a diff to the USER data/config.json, and
// loads deepMerge base+user. This is the exact arrangement that makes the
// self-heal-on-disk impossible — the test pins the real contract: the save
// succeeds and the dropped keys never enter the persisted user overrides.
const setupFsMocks = (base) => {
  let userData = null; // the user-override diff written by saveConfig
  configUtils._resetConfigCacheForTests();

  mock.method(fs, 'existsSync', (filePath) => {
    if (filePath === BASE_CONFIG_FILE) return base !== null;
    if (filePath === USER_CONFIG_FILE) return userData !== null;
    return false;
  });
  mock.method(fs, 'readFileSync', (filePath) => {
    if (filePath === USER_CONFIG_FILE && userData !== null) return JSON.stringify(userData);
    if (filePath === BASE_CONFIG_FILE && base !== null) return JSON.stringify(base);
    throw new Error(`ENOENT: ${filePath}`);
  });
  let mtime = 0;
  mock.method(fs, 'statSync', (filePath) => {
    if (filePath === USER_CONFIG_FILE && userData !== null) return { mtimeMs: ++mtime, mode: 0o600 };
    if (filePath === BASE_CONFIG_FILE && base !== null) return { mtimeMs: ++mtime, mode: 0o600 };
    const err = new Error(`ENOENT: ${filePath}`);
    err.code = 'ENOENT';
    throw err;
  });
  mock.method(fs, 'writeFileSync', (filePath, data) => {
    if (filePath === USER_CONFIG_FILE || String(filePath).startsWith(USER_CONFIG_FILE + '.')) {
      userData = JSON.parse(data);
      configUtils._resetConfigCacheForTests();
    }
  });
  mock.method(fs, 'renameSync', () => {});
  mock.method(fs, 'mkdirSync', () => {});
  mock.method(fs, 'rmdirSync', () => {}); // paired with the synthetic lock-directory creation

  supportConfigDescriptors(USER_CONFIG_FILE);

  return { user: () => userData };
};

const createFakeApp = () => {
  const handlers = {};
  const register = (method) => (route, handler) => { handlers[`${method} ${route}`] = handler; };
  return { handlers, get: register('GET'), put: register('PUT'), patch: register('PATCH'), post: register('POST'), delete: register('DELETE') };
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

describe('PUT /api/:exchange/config tolerates stale regime keys', () => {
  afterEach(() => mock.restoreAll());

  const setup = () => {
    const fsMocks = setupFsMocks(BASE_CONFIG);
    const app = createFakeApp();
    registerExchangeRoutes(app, {
      exchangeIPCMap: { coinbase: { request: () => Promise.resolve({ success: true }) } },
      parseTSV: () => [],
      calculateCostBasis: () => ({}),
      getNextTradeInfo: () => ({}),
    });
    return { app, fsMocks };
  };

  const reqFor = (body) => ({ params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' }, body });

  it('saves a full round-trip config that carries dead regime keys (no 400)', async () => {
    const { app } = setup();

    // Simulate the editor: GET the full config, flip dryRun, PUT it back verbatim.
    const got = await invoke(app, 'GET /api/:exchange/config', reqFor({}));
    const fullConfig = { ...got.body, dryRun: false };
    assert.ok('satelliteTpEnabled' in fullConfig.regime, 'precondition: GET returns the dead key');

    const res = await invoke(app, 'PUT /api/:exchange/config', reqFor(fullConfig));
    assert.equal(res.statusCode, 200, `save must not 400 (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
    assert.equal(res.body.success, true);
  });

  it('persists the dryRun change and never writes the dead keys into the overrides', async () => {
    const { app, fsMocks } = setup();
    const got = await invoke(app, 'GET /api/:exchange/config', reqFor({}));
    await invoke(app, 'PUT /api/:exchange/config', reqFor({ ...got.body, dryRun: false }));

    const after = await invoke(app, 'GET /api/:exchange/config', reqFor({}));
    assert.equal(after.body.dryRun, false, 'dryRun change must persist');
    assert.equal(after.body.regime.baseSizeUsdc, 50, 'known regime field must survive');
    assert.equal(after.body.regime.enabled, true, 'known regime field must survive');

    // The dropped keys must never be written into the persisted user overrides
    // (they stay inert in the base file but are never propagated forward or to
    // the engine). Assert against what saveConfig actually wrote to disk.
    const written = JSON.stringify(fsMocks.user());
    assert.ok(!written.includes('satelliteTpEnabled'), 'dead key must not enter saved overrides');
    assert.ok(!written.includes('tpMergeMinImprovementPct'), 'dead key must not enter saved overrides');
    assert.ok(!written.includes('maxSatelliteOrders'), 'dead key must not enter saved overrides');
  });

  it('keeps the engine-written correction metadata through a full save', async () => {
    const { app, fsMocks } = setup();
    // What applyBuyCorrectionCapital / applySellCorrectionCapital persist (#836).
    const corrections = {
      appliedBuyCorrections: ['buy-correction-1'],
      buyCorrectionCapitalRemainder: 0.004,
      appliedSellCorrections: ['sell-correction-1'],
      sellCorrectionCapitalRemainder: -0.002,
    };
    configUtils.updateRegimeConfig('coinbase', 'BTC-USDC', corrections);

    const got = await invoke(app, 'GET /api/:exchange/config', reqFor({}));
    const res = await invoke(app, 'PUT /api/:exchange/config', reqFor({ ...got.body, dryRun: false }));
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));

    const saved = fsMocks.user().exchanges.coinbase.pairs['BTC-USDC'];
    assert.equal(saved.dryRun, false);
    for (const [key, value] of Object.entries(corrections)) {
      assert.deepEqual(saved.regime[key], value, `${key} must survive a full save`);
    }
  });
});

// A stale Config draft must not revert capital the engine credited after the
// form loaded (#1395): the editor sends only edited keys and the route merges
// them, so maxUsdcDeployed is neither rewritten on disk nor re-sent over IPC
// (where the engine would book the drop as an operator withdrawal).
describe('PUT /api/:exchange/config keeps engine-credited capital (#1395)', () => {
  afterEach(() => mock.restoreAll());
  let buildSavePayload;
  before(async () => {
    ({ buildSavePayload } = await import('../admin/src/utils/configSavePayload.mjs'));
  });

  const setup = () => {
    const fsMocks = setupFsMocks(BASE_CONFIG);
    configUtils.updateRegimeConfig('coinbase', 'BTC-USDC', { maxUsdcDeployed: 1000 });
    const ipcCalls = [];
    const app = createFakeApp();
    registerExchangeRoutes(app, {
      exchangeIPCMap: { coinbase: { request: async (channel, updates) => { ipcCalls.push({ channel, updates }); return { success: true }; } } },
      parseTSV: () => [], calculateCostBasis: () => ({}), getNextTradeInfo: () => ({}),
    });
    return { app, fsMocks, ipcCalls };
  };
  const reqFor = (body) => ({ params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' }, body });

  const saveStaleDraft = async (editDraft) => {
    const { app, ipcCalls } = setup();
    const loaded = (await invoke(app, 'GET /api/:exchange/config', reqFor({}))).body;
    // A take-profit credit lands while the operator is editing.
    configUtils.updateRegimeConfig('coinbase', 'BTC-USDC', { maxUsdcDeployed: 1012.5 });
    const draft = structuredClone(loaded);
    editDraft(draft);
    const res = await invoke(app, 'PUT /api/:exchange/config', reqFor(buildSavePayload(draft, loaded)));
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    return { saved: configUtils.getFundConfig('coinbase', 'BTC-USDC').regime, ipcCalls };
  };

  it('a draft editing another field keeps the credited maxUsdcDeployed on disk and off the IPC', async () => {
    const { saved, ipcCalls } = await saveStaleDraft((draft) => { draft.regime.baseSizeUsdc = 75; });
    assert.equal(saved.maxUsdcDeployed, 1012.5);
    assert.equal(saved.baseSizeUsdc, 75);
    assert.equal(saved.enabled, true, 'untouched stored regime keys survive the merge');
    assert.equal(ipcCalls.length, 1);
    assert.deepEqual(ipcCalls[0].updates, { baseSizeUsdc: 75 });
  });

  it('editing maxUsdcDeployed itself still persists and forwards it', async () => {
    const { saved, ipcCalls } = await saveStaleDraft((draft) => { draft.regime.maxUsdcDeployed = 1500; });
    assert.equal(saved.maxUsdcDeployed, 1500);
    assert.deepEqual(ipcCalls[0].updates, { maxUsdcDeployed: 1500 });
  });

  it('a fund-level-only edit writes no regime values and forwards only that field', async () => {
    const { saved, ipcCalls } = await saveStaleDraft((draft) => { draft.dryRun = false; });
    assert.equal(saved.maxUsdcDeployed, 1012.5);
    assert.deepEqual(ipcCalls[0].updates, { dryRun: false });
  });
});

// Parity regression for #452: this route used to only sanitize regime key NAMES
// (sanitizeRegimeConfig), never their values, so a payload rejected by the
// dedicated PUT /api/:exchange/regime/config route — e.g. maxDrawdownPercent: 999,
// outside the documented 10-30 range — was persisted here and forwarded to the
// live engine anyway. It now runs through the same validateRegimeConfig check.
describe('PUT /api/:exchange/config rejects out-of-range nested regime values', () => {
  afterEach(() => mock.restoreAll());

  const setup = (coinbaseRequest = () => Promise.resolve({ success: true })) => {
    const fsMocks = setupFsMocks(BASE_CONFIG);
    const app = createFakeApp();
    registerExchangeRoutes(app, {
      exchangeIPCMap: { coinbase: { request: coinbaseRequest } },
      parseTSV: () => [],
      calculateCostBasis: () => ({}),
      getNextTradeInfo: () => ({}),
    });
    return { app, fsMocks };
  };

  const reqFor = (body) => ({ params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' }, body });

  for (const bad of [999, 'oops', '20', {}, [], true, null, NaN, Infinity, -Infinity]) {
    it('rejects invalid maxDrawdownPercent before writes or IPC (' + String(bad) + ')', async () => {
      let ipcCalls = 0;
      const { app, fsMocks } = setup(() => { ipcCalls += 1; return Promise.resolve({ success: true }); });
      const before = JSON.stringify(fsMocks.user());

      const res = await invoke(app, 'PUT /api/:exchange/config', reqFor({ regime: { maxDrawdownPercent: bad } }));

      assert.equal(res.statusCode, 400, `out-of-range value must 400 (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
      assert.match(res.body.error, /maxDrawdownPercent/);
      assert.equal(JSON.stringify(fsMocks.user()), before, 'a rejected value must never be persisted');
      assert.equal(ipcCalls, 0, 'a rejected value must never reach the live engine');
    });
  }

  for (const bad of ['oops', 20, [], true, null]) {
    it('rejects malformed regime containers before writes or IPC (' + String(bad) + ')', async () => {
      let ipcCalls = 0;
      const { app, fsMocks } = setup(() => { ipcCalls += 1; return Promise.resolve({ success: true }); });
      const before = JSON.stringify(fsMocks.user());

      const res = await invoke(app, 'PUT /api/:exchange/config', reqFor({ regime: bad }));

      assert.equal(res.statusCode, 400, `out-of-range value must 400 (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
      assert.match(res.body.error, /regime update must be an object/);
      assert.equal(JSON.stringify(fsMocks.user()), before, 'a rejected value must never be persisted');
      assert.equal(ipcCalls, 0, 'a rejected value must never reach the live engine');
    });
  }

  it('still allows a valid partial regime update on the same route (no false positive)', async () => {
    const { app } = setup();

    const res = await invoke(app, 'PUT /api/:exchange/config', reqFor({ regime: { baseSizeUsdc: 75 } }));

    assert.equal(res.statusCode, 200, `valid value must not 400 (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
    const after = await invoke(app, 'GET /api/:exchange/config', reqFor({}));
    assert.equal(after.body.regime.baseSizeUsdc, 75, 'valid regime field must persist');
  });

  for (const [label, regime] of [
    ['base 1250 / cap 22500', { baseSizeUsdc: 1250, maxUsdcDeployed: 22500 }],
    ['base 90 / cap 900', { baseSizeUsdc: 90, maxUsdcDeployed: 900 }],
  ]) {
    it('saves a full config carrying optimizer output (' + label + ')', async () => {
      const { app } = setup();
      const got = await invoke(app, 'GET /api/:exchange/config', reqFor({}));
      const res = await invoke(app, 'PUT /api/:exchange/config', reqFor({ ...got.body, regime: { ...got.body.regime, ...regime } }));
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      const after = await invoke(app, 'GET /api/:exchange/config', reqFor({}));
      assert.equal(after.body.regime.baseSizeUsdc, regime.baseSizeUsdc);
      assert.equal(after.body.regime.maxUsdcDeployed, regime.maxUsdcDeployed);
    });
  }
});

describe('configured fund selection', () => {
  afterEach(() => mock.restoreAll());

  it('rejects a syntactically valid pair that is not configured for the exchange', async () => {
    setupFsMocks(BASE_CONFIG);
    const app = createFakeApp();
    registerExchangeRoutes(app, {
      exchangeIPCMap: { coinbase: { request: () => Promise.resolve({ success: true }) } },
      parseTSV: () => [], calculateCostBasis: () => ({}), getNextTradeInfo: () => ({}),
    });

    const res = await invoke(app, 'GET /api/:exchange/config', {
      params: { exchange: 'coinbase' }, query: { pair: 'ETH-USDC' },
    });
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /unknown configured fund/i);
  });
});

// A Gemini fund (ETHUSD) alongside a Coinbase fund (BTC-USDC). The bug: switching
// the platform on the config page could leave the editor holding Coinbase's stale
// config (productId "BTC-USDC") while the URL/query already pointed at the Gemini
// ETHUSD fund, so the "Save" PUT wrote a Coinbase BTC productId over the Gemini ETH
// fund — which then priced the ETH fund off the BTC feed.
const MULTI_EXCHANGE_CONFIG = {
  exchanges: {
    coinbase: {
      pairs: {
        'BTC-USDC': { productId: 'BTC-USDC', enabled: true, dryRun: true },
      },
    },
    gemini: {
      pairs: {
        ETHUSD: { productId: 'ETHUSD', enabled: true, dryRun: false, totalAllocation: 10000 },
      },
    },
  },
};

describe('PUT /api/:exchange/config refuses a cross-market productId', () => {
  afterEach(() => mock.restoreAll());

  const setup = (geminiRequest = () => Promise.resolve({ success: true })) => {
    const fsMocks = setupFsMocks(MULTI_EXCHANGE_CONFIG);
    const app = createFakeApp();
    registerExchangeRoutes(app, {
      exchangeIPCMap: {
        coinbase: { request: () => Promise.resolve({ success: true }) },
        gemini: { request: geminiRequest },
      },
      parseTSV: () => [],
      calculateCostBasis: () => ({}),
      getNextTradeInfo: () => ({}),
    });
    return { app, fsMocks };
  };

  const geminiReq = (body) => ({ params: { exchange: 'gemini' }, query: { pair: 'ETHUSD' }, body });

  it('rejects saving a Coinbase BTC productId over the Gemini ETH fund (400)', async () => {
    const { app } = setup();

    // Editor holds Coinbase's stale config but the query targets the Gemini ETH fund.
    const stale = { productId: 'BTC-USDC', enabled: true, dryRun: false };
    const res = await invoke(app, 'PUT /api/:exchange/config', geminiReq(stale));

    assert.equal(res.statusCode, 400, `cross-market save must 400 (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
  });

  it('does not clobber the stored ETHUSD productId when a bad save is rejected', async () => {
    const { app } = setup();
    await invoke(app, 'PUT /api/:exchange/config', geminiReq({ productId: 'BTC-USDC' }));

    const after = await invoke(app, 'GET /api/:exchange/config', geminiReq({}));
    assert.equal(after.body.productId, 'ETHUSD', 'ETH fund must keep its own productId');
  });

  it('still allows a legitimate same-asset save (quote-only change USD→USDC)', async () => {
    const { app } = setup();
    const res = await invoke(app, 'PUT /api/:exchange/config', geminiReq({ productId: 'ETH-USDC', totalAllocation: 12000 }));

    assert.equal(res.statusCode, 200, `same-asset save must succeed (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
    const after = await invoke(app, 'GET /api/:exchange/config', geminiReq({}));
    assert.equal(after.body.totalAllocation, 12000, 'legitimate field change must persist');
  });

  it('propagates fund-level live settings and surfaces an engine rejection', async () => {
    let seenPayload = null;
    const { app } = setup((_op, payload) => {
      seenPayload = payload;
      return Promise.reject(new Error('engine unavailable'));
    });

    const res = await invoke(app, 'PUT /api/:exchange/config', geminiReq({ dryRun: true, productId: 'ETHUSD' }));
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.persisted, true);
    assert.equal(res.body.applied, false);
    assert.deepStrictEqual(seenPayload, { dryRun: true, productId: 'ETHUSD' });

    const after = await invoke(app, 'GET /api/:exchange/config', geminiReq({}));
    assert.equal(after.body.dryRun, true, 'disk state must match the persisted:true response');
  });
});

// Regression for #548: the config editor sends consolidateAfterOrders and
// consolidateInterval, but EXCHANGE_CONFIG_SCHEMA didn't list either field, so
// validateConfigUpdate silently dropped both and the route echoed back
// success:true with the stored (unchanged) values.
describe('PUT /api/:exchange/config persists consolidation settings (#548)', () => {
  afterEach(() => mock.restoreAll());

  const setup = () => {
    const fsMocks = setupFsMocks(BASE_CONFIG);
    const app = createFakeApp();
    registerExchangeRoutes(app, {
      exchangeIPCMap: { coinbase: { request: () => Promise.resolve({ success: true }) } },
      parseTSV: () => [],
      calculateCostBasis: () => ({}),
      getNextTradeInfo: () => ({}),
    });
    return { app, fsMocks };
  };

  const reqFor = (body) => ({ params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' }, body });

  it('saves and a follow-up GET reports both consolidation fields', async () => {
    const { app } = setup();

    const res = await invoke(app, 'PUT /api/:exchange/config', reqFor({
      consolidateAfterOrders: 25,
      consolidateInterval: 'daily',
    }));
    assert.equal(res.statusCode, 200, `save must not 400 (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
    assert.equal(res.body.config.consolidateAfterOrders, 25);
    assert.equal(res.body.config.consolidateInterval, 'daily');

    const after = await invoke(app, 'GET /api/:exchange/config', reqFor({}));
    assert.equal(after.body.consolidateAfterOrders, 25, 'consolidateAfterOrders must persist');
    assert.equal(after.body.consolidateInterval, 'daily', 'consolidateInterval must persist');
  });

  it('rejects a negative consolidateAfterOrders with a field-named 400 (not a silent drop)', async () => {
    const { app, fsMocks } = setup();
    const before = JSON.stringify(fsMocks.user());

    const res = await invoke(app, 'PUT /api/:exchange/config', reqFor({ consolidateAfterOrders: -1 }));

    assert.equal(res.statusCode, 400, `invalid value must 400 (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
    assert.match(res.body.error, /consolidateAfterOrders/);
    assert.equal(JSON.stringify(fsMocks.user()), before, 'a rejected value must never be persisted');
  });

  it('rejects an out-of-enum consolidateInterval with a field-named 400 (not a silent drop)', async () => {
    const { app, fsMocks } = setup();
    const before = JSON.stringify(fsMocks.user());

    const res = await invoke(app, 'PUT /api/:exchange/config', reqFor({ consolidateInterval: 'hourly' }));

    assert.equal(res.statusCode, 400, `invalid value must 400 (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
    assert.match(res.body.error, /consolidateInterval/);
    assert.equal(JSON.stringify(fsMocks.user()), before, 'a rejected value must never be persisted');
  });
});

// Regression for #569: PATCH /api/:exchange/config used to apply enabled/dryRun
// only when they were literal booleans but reported applied:true regardless, so
// a caller sending "true"/"false" strings (or a mistyped key) got an affirmative
// 200 while nothing changed. Now both fields go through readBooleanFlag (same
// convention as regime-routes.js), rejecting non-booleans before any write or
// IPC call, and the response's `applied` reflects whether either flag was set.
describe('PATCH /api/:exchange/config validates enabled/dryRun (issue #569)', () => {
  afterEach(() => mock.restoreAll());

  const setup = (coinbaseRequest = () => Promise.resolve({ success: true })) => {
    const fsMocks = setupFsMocks(BASE_CONFIG);
    const app = createFakeApp();
    registerExchangeRoutes(app, {
      exchangeIPCMap: { coinbase: { request: coinbaseRequest } },
      parseTSV: () => [],
      calculateCostBasis: () => ({}),
      getNextTradeInfo: () => ({}),
    });
    return { app, fsMocks };
  };

  const reqFor = (body) => ({ params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' }, body });

  const NON_BOOLEAN_FLAG_VALUES = ['false', 'true', 0, 1, [], {}, null];

  for (const field of ['enabled', 'dryRun']) {
    for (const bad of NON_BOOLEAN_FLAG_VALUES) {
      it(`rejects a non-boolean ${field} (${JSON.stringify(bad)}) with 400 and never persists or calls IPC`, async () => {
        let ipcCalls = 0;
        const { app, fsMocks } = setup(() => { ipcCalls += 1; return Promise.resolve({ success: true }); });
        const before = JSON.stringify(fsMocks.user());

        const res = await invoke(app, 'PATCH /api/:exchange/config', reqFor({ [field]: bad }));

        assert.equal(res.statusCode, 400, `non-boolean ${field} must 400 (got ${res.statusCode}: ${JSON.stringify(res.body)})`);
        assert.equal(res.body.success, false);
        assert.match(res.body.error, new RegExp(`${field} must be a boolean`));
        assert.equal(JSON.stringify(fsMocks.user()), before, 'a rejected flag must never be persisted');
        assert.equal(ipcCalls, 0, 'a rejected flag must never reach the live engine');
      });
    }
  }

  it('rejects before any write when enabled is invalid, even if dryRun is a valid boolean', async () => {
    let ipcCalls = 0;
    const { app, fsMocks } = setup(() => { ipcCalls += 1; return Promise.resolve({ success: true }); });
    const before = JSON.stringify(fsMocks.user());

    const res = await invoke(app, 'PATCH /api/:exchange/config', reqFor({ enabled: 'true', dryRun: false }));

    assert.equal(res.statusCode, 400);
    assert.equal(JSON.stringify(fsMocks.user()), before, 'nothing must be persisted when either flag is rejected');
    assert.equal(ipcCalls, 0, 'IPC must not be reached when either flag is rejected');
  });

  it('a body with neither field is a no-op: 200, applied:false, config untouched', async () => {
    const { app, fsMocks } = setup();
    const before = JSON.stringify(fsMocks.user());

    const res = await invoke(app, 'PATCH /api/:exchange/config', reqFor({}));

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.applied, false);
    assert.equal(JSON.stringify(fsMocks.user()), before, 'no field supplied must not persist anything');
  });

  it('a body with a mistyped key (dry_run) is a no-op: 200, applied:false', async () => {
    const { app, fsMocks } = setup();
    const before = JSON.stringify(fsMocks.user());

    const res = await invoke(app, 'PATCH /api/:exchange/config', reqFor({ dry_run: false }));

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.applied, false);
    assert.equal(JSON.stringify(fsMocks.user()), before, 'a mistyped key must not be treated as a match');
  });

  it('applies a literal enabled=false and reports applied:true', async () => {
    const { app } = setup();

    const res = await invoke(app, 'PATCH /api/:exchange/config', reqFor({ enabled: false }));

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.applied, true);
    assert.equal(res.body.persisted, true);
    assert.equal(res.body.config.enabled, false);
  });

  it('applies a literal dryRun=false, forwards it to the engine, and reports applied:true', async () => {
    let seenPayload = null;
    const { app } = setup((_op, payload) => { seenPayload = payload; return Promise.resolve({ success: true }); });

    const res = await invoke(app, 'PATCH /api/:exchange/config', reqFor({ dryRun: false }));

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.applied, true);
    assert.equal(res.body.config.dryRun, false);
    assert.deepStrictEqual(seenPayload, { dryRun: false });
  });

  it('persists dryRun but reports restart-required when the running executor mode differs', async () => {
    const { app } = setup(() => Promise.resolve({ success: true, applied: false, restartRequired: true }));

    const res = await invoke(app, 'PATCH /api/:exchange/config', reqFor({ dryRun: false }));

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.persisted, true);
    assert.equal(res.body.applied, false);
    assert.equal(res.body.restartRequired, true);
    assert.equal(res.body.config.dryRun, false);
  });

  it('preserves the 503 persisted:true/applied:false engine-rejection path for dryRun', async () => {
    const { app } = setup(() => Promise.reject(new Error('engine unavailable')));

    const res = await invoke(app, 'PATCH /api/:exchange/config', reqFor({ dryRun: false }));

    assert.equal(res.statusCode, 503);
    assert.equal(res.body.success, false);
    assert.equal(res.body.persisted, true);
    assert.equal(res.body.applied, false);

    const after = await invoke(app, 'GET /api/:exchange/config', reqFor({}));
    assert.equal(after.body.dryRun, false, 'disk state must match the persisted:true response');
  });
});

// Exercise both transport wrappers against the real shared writer, rather than
// only asserting the helpers' output. Endpoint envelopes intentionally differ.
describe('PUT config-save boundary parity (#806)', () => {
  afterEach(() => mock.restoreAll());

  const registerRegimeRoutes = require('../src/routes/regime-routes');
  const runSave = async (regimeOnly, flatUpdates, ipcResult = { success: true }) => {
    const fsMocks = setupFsMocks(BASE_CONFIG);
    const calls = [];
    const request = async (operation, payload, exchange, pair) => {
      calls.push({ operation, payload, exchange, pair, disk: fsMocks.user() });
      return ipcResult;
    };
    const app = createFakeApp();
    const deps = {
      exchangeIPCMap: { coinbase: { request } },
      parseTSV: () => [], calculateCostBasis: () => ({}), getNextTradeInfo: () => ({}),
    };
    (regimeOnly ? registerRegimeRoutes : registerExchangeRoutes)(app, deps);
    const { dryRun, productId, ...regime } = flatUpdates;
    const body = regimeOnly ? flatUpdates : {
      ...(Object.hasOwn(flatUpdates, 'dryRun') ? { dryRun } : {}),
      ...(Object.hasOwn(flatUpdates, 'productId') ? { productId } : {}),
      regime,
    };
    const res = await invoke(app, regimeOnly ? 'PUT /api/:exchange/regime/config' : 'PUT /api/:exchange/config', {
      params: { exchange: 'coinbase' }, query: { pair: 'BTC-USDC' }, body,
    });
    const saved = configUtils.getFundConfig('coinbase', 'BTC-USDC');
    const written = fsMocks.user();
    mock.restoreAll();
    return { res, saved, written, calls };
  };

  for (const updates of [
    { dryRun: false },
    { productId: 'BTC-USD' },
    { enabled: true, baseSizeUsdc: 25 },
    { dryRun: false, productId: 'BTC-USD', enabled: true, baseSizeUsdc: 25, obsoleteThreshold: 999 },
  ]) {
    it(`normalizes equivalent updates and writes before IPC: ${JSON.stringify(updates)}`, async () => {
      const full = await runSave(false, updates);
      const regime = await runSave(true, updates);
      assert.equal(full.res.statusCode, 200);
      assert.equal(regime.res.statusCode, 200);
      assert.deepEqual(full.saved, regime.saved);
      assert.deepEqual(full.written, regime.written);
      assert.deepEqual(full.calls, regime.calls);
      assert.equal(full.calls.length, 1);
      assert.deepEqual(full.calls[0].disk, full.written, 'all disk writes precede IPC');
      assert.equal(full.calls[0].payload.obsoleteThreshold, undefined);
    });
  }

  for (const updates of [
    { dryRun: 'false' },
    { productId: 'ETH-USD' },
    { dryRun: false, maxDrawdownPercent: 999, obsoleteThreshold: 999 },
  ]) {
    it(`rejects equivalent unsafe updates without writes or IPC: ${JSON.stringify(updates)}`, async () => {
      const full = await runSave(false, updates);
      const regime = await runSave(true, updates);
      for (const result of [full, regime]) {
        assert.equal(result.res.statusCode, 400);
        assert.equal(result.written, null);
        assert.deepEqual(result.calls, []);
        assert.equal(result.saved.dryRun, true);
      }
      assert.deepEqual(full.saved, regime.saved);
    });
  }

  it('returns the saved config with persisted/applied status when IPC rejects', async () => {
    const updates = { dryRun: false, productId: 'BTC-USD', baseSizeUsdc: 25 };
    const full = await runSave(false, updates, { success: false, message: 'Engine unavailable' });
    const regime = await runSave(true, updates, { success: false, message: 'Engine unavailable' });
    assert.deepEqual(full.calls, regime.calls);
    for (const result of [full, regime]) {
      assert.equal(result.res.statusCode, 503);
      assert.equal(result.res.body.persisted, true);
      assert.equal(result.res.body.applied, false);
      assert.match(result.res.body.error, /Engine unavailable/);
      assert.equal(result.saved.dryRun, false);
      assert.equal(result.res.body.config.productId, 'BTC-USD');
    }
    assert.equal(full.res.body.config.regime.baseSizeUsdc, 25);
    assert.equal(regime.res.body.config.baseSizeUsdc, 25);
  });

  it('returns restart-required without failing either PUT transport', async () => {
    const updates = { dryRun: false, baseSizeUsdc: 25 };
    const ipcResult = { success: true, applied: false, restartRequired: true };
    const full = await runSave(false, updates, ipcResult);
    const regime = await runSave(true, updates, ipcResult);

    for (const result of [full, regime]) {
      assert.equal(result.res.statusCode, 200);
      assert.equal(result.res.body.success, true);
      assert.equal(result.res.body.persisted, true);
      assert.equal(result.res.body.applied, false);
      assert.equal(result.res.body.restartRequired, true);
      assert.equal(result.saved.dryRun, false);
    }
    assert.equal(full.res.body.config.regime.baseSizeUsdc, 25);
    assert.equal(regime.res.body.config.baseSizeUsdc, 25);
  });

  it('preserves the endpoint-specific empty-update IPC behavior', async () => {
    const full = await runSave(false, {});
    const regime = await runSave(true, {});
    assert.equal(full.calls.length, 0);
    assert.deepEqual(regime.calls.map(({ payload }) => payload), [{}]);
    assert.equal(full.res.statusCode, 200);
    assert.equal(regime.res.statusCode, 200);
  });
});
