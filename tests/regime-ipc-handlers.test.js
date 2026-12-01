const { describe, it, mock } = require('node:test');
const assert = require('node:assert/strict');
const { IPC_CHANNELS } = require('../src/ipc/ipc-protocol');
const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');

const EXCHANGE = 'cryptocom';
const PAIR = 'CRO_USD';
const fund = { exchange: EXCHANGE, pair: PAIR };
const fundKey = (exchange, pair) => `${exchange}/${pair}`;
const notRunning = { success: false, error: 'Regime engine not running' };
const notDryRun = { success: false, error: 'Not in dry-run mode' };

const register = (deps = {}, engine) => {
  const handlers = new Map();
  registerRegimeIpcHandlers({ onRequest: (channel, handler) => handlers.set(channel, handler) }, {
    resolvePair: (exchange, pair) => {
      assert.equal(exchange, EXCHANGE);
      return pair.toUpperCase();
    },
    fundKey,
    regimeEngines: engine ? new Map([[fundKey(EXCHANGE, PAIR), engine]]) : new Map(),
    ...deps,
  });
  return (channel, payload = {}) => {
    const handler = handlers.get(channel);
    assert.ok(handler, `${channel} must be registered`);
    return handler(payload, EXCHANGE, 'cro_usd');
  };
};

const argsOf = (fn) => fn.mock.calls.map((call) => call.arguments);

describe('regime open-orders IPC', () => {
  const channel = IPC_CHANNELS.REGIME_OPEN_ORDERS;
  const position = { activeTpOrderId: 'saved-tp' };

  it('uses the running engine pending orders, including partial fills', async () => {
    const orders = [{ orderId: 'running-tp', filledSize: 0.25 }];
    const getStatus = mock.fn(() => ({ pendingOrders: orders }));
    const call = register({
      getMarketDataService: () => assert.fail('running fund must not consult the stopped market service'),
      loadRegimeStateSafe: () => assert.fail('running fund must not read persisted state'),
    }, { getStatus });

    assert.deepEqual(await call(channel), { running: true, orders });
    assert.deepEqual(argsOf(getStatus), [[]]);
  });

  it('returns stopped market-service orders without looking up the saved TP', async () => {
    const orders = [{ orderId: 'market-tp' }];
    const getOpenOrders = mock.fn(() => orders);
    const getMarketDataService = mock.fn(() => ({ getOpenOrders }));
    const loadRegimeStateSafe = mock.fn(() => ({ state: { position } }));
    const call = register({
      getMarketDataService,
      loadRegimeStateSafe,
      getAdapter: () => assert.fail('market-service orders must short-circuit the exchange lookup'),
    });

    assert.deepEqual(await call(channel), { running: false, orders, ...fund });
    assert.deepEqual(argsOf(getMarketDataService), [[EXCHANGE, PAIR]]);
    assert.deepEqual(argsOf(loadRegimeStateSafe), [[EXCHANGE, PAIR]]);
    assert.deepEqual(argsOf(getOpenOrders), [[]]);
  });

  const savedOrder = { orderId: 'saved-tp' };
  for (const [name, lookup, reply] of [
    ['returns the saved TP found on the exchange', { ok: true, order: savedOrder },
      { running: false, orders: [savedOrder], ...fund }],
    ['returns no orders for a missing saved TP', { ok: true, order: null },
      { running: false, orders: [], ...fund }],
    ['reports an exchange lookup outage as 503', { ok: false, error: 'Exchange lookup timed out' },
      { running: false, success: false, error: 'Exchange lookup timed out', statusCode: 503 }],
  ]) {
    it(name, async () => {
      const adapter = {};
      const fundLogger = {};
      const getAdapter = mock.fn(() => adapter);
      const logger = mock.fn(() => fundLogger);
      const lookupStoppedFundTpOrder = mock.fn(async () => lookup);
      const call = register({
        getMarketDataService: () => ({ getOpenOrders: () => [] }),
        loadRegimeStateSafe: () => ({ state: { position } }),
        getAdapter,
        logger,
        lookupStoppedFundTpOrder,
      });

      assert.deepEqual(await call(channel), reply);
      assert.deepEqual(argsOf(getAdapter), [[EXCHANGE]]);
      assert.deepEqual(argsOf(logger), [[EXCHANGE, PAIR]]);
      assert.deepEqual(argsOf(lookupStoppedFundTpOrder), [[{ adapter, position, ...fund, logger: fundLogger }]]);
    });
  }

  it('returns a saved-state corruption error before inspecting stopped orders', async () => {
    const error = 'Saved regime state is corrupt; repair it before restarting';
    const loadRegimeStateSafe = mock.fn(() => ({ state: null, error }));
    const call = register({
      loadRegimeStateSafe,
      getMarketDataService: () => ({
        getOpenOrders: () => assert.fail('corrupt state must be surfaced before reading orders'),
      }),
      getAdapter: () => assert.fail('corrupt state must not reach an exchange lookup'),
    });

    assert.deepEqual(await call(channel), { running: false, success: false, error });
    assert.deepEqual(argsOf(loadRegimeStateSafe), [[EXCHANGE, PAIR]]);
  });
});

describe('regime reopen IPC', () => {
  const channel = IPC_CHANNELS.REGIME_REOPEN;
  const LIFECYCLE = { ACTIVE: 'active', CLOSED: 'closed' };
  const makeSaved = (lifecycle = LIFECYCLE.CLOSED) => ({
    position: { lifecycle, lifecycleReason: 'operator closed' },
    regime: {},
    tpOptimizer: {},
    sizeOptimizer: {},
  });

  it('reopens a saved dry-run fund and emits its configured mode', async () => {
    const saved = makeSaved();
    const emitted = mock.fn();
    const persisted = mock.fn();
    const call = register({
      LIFECYCLE,
      loadFundRegimeState: () => saved,
      saveFundRegimeState: persisted,
      getFundConfig: () => ({ dryRun: true }),
      ioProxy: { emit: emitted },
      logger: () => ({ info: () => {} }),
      fundLabel: () => 'test',
    });

    assert.deepEqual(await call(channel), { success: true, exchange: EXCHANGE, pair: PAIR, lifecycle: 'active' });
    assert.equal(saved.position.lifecycle, 'active');
    assert.equal(saved.position.lifecycleReason, null);
    assert.equal(argsOf(persisted).length, 1);
    assert.deepEqual(argsOf(emitted), [['regime:reopened', { exchange: EXCHANGE, pair: PAIR, isDryRun: true }]]);
  });

  it('emits false for a configured live fund', async () => {
    const emitted = mock.fn();
    const call = register({
      LIFECYCLE,
      loadFundRegimeState: () => makeSaved(),
      saveFundRegimeState: () => {},
      getFundConfig: () => ({ dryRun: false }),
      ioProxy: { emit: emitted },
      logger: () => ({ info: () => {} }),
      fundLabel: () => 'test',
    });
    await call(channel);
    assert.deepEqual(argsOf(emitted)[0][1], { exchange: EXCHANGE, pair: PAIR, isDryRun: false });
  });

  it('refuses to reopen while running, without saved position, or when not closed', async () => {
    const runningCall = register({ LIFECYCLE, loadFundRegimeState: () => assert.fail('must not load') }, {});
    assert.equal((await runningCall(channel)).success, false);

    const missingCall = register({ LIFECYCLE, loadFundRegimeState: () => ({}) });
    assert.deepEqual(await missingCall(channel), { success: false, error: 'No saved regime state found' });

    const activeCall = register({ LIFECYCLE, loadFundRegimeState: () => makeSaved(LIFECYCLE.ACTIVE) });
    assert.match((await activeCall(channel)).error, /Fund is not closed/);
  });
});

describe('regime operator IPC', () => {
  const status = { isRunning: true };
  const mergedBody = { id: 'body-merged' };
  const finalBody = { id: 'body-final' };
  const replacementStatus = { isRunning: true, pendingOrders: [{ orderId: 'replacement-tp' }] };
  const updated = { success: true, message: 'TP updated' };
  const cases = [
    {
      channel: IPC_CHANNELS.REGIME_PAUSE, method: 'pause', payload: { reason: 'Operator review' },
      args: ['Operator review'], reply: { success: true, paused: true, status },
    },
    {
      channel: IPC_CHANNELS.REGIME_PAUSE, method: 'pause', payload: {},
      args: ['Manual pause via API'], reply: { success: true, paused: true, status },
    },
    {
      channel: IPC_CHANNELS.REGIME_RESUME, method: 'resume', payload: {},
      args: [], reply: { success: true, resumed: true, status },
    },
    {
      channel: IPC_CHANNELS.REGIME_RESUME_DRAWDOWN, method: 'forceResumeDrawdown', payload: {},
      args: [], result: { success: false, message: 'Drawdown still active' },
      reply: { success: false, message: 'Drawdown still active', status },
    },
    {
      channel: IPC_CHANNELS.REGIME_ROLLUP_ALL, method: 'rollupAllBodies', payload: {},
      args: [], result: { success: true, message: 'Bodies merged', mergedCount: 3, finalBody },
      reply: { success: true, message: 'Bodies merged', mergedCount: 3, finalBody, status },
    },
    {
      channel: IPC_CHANNELS.REGIME_ROLLUP_BODY, method: 'manualMergeBody', payload: { bodyId: 'body-1' },
      args: ['body-1'], result: { success: true, message: 'Body merged', mergedBody },
      reply: { success: true, message: 'Body merged', mergedBody, status },
    },
    {
      channel: IPC_CHANNELS.REGIME_SET_BODY_TP, method: 'setBodyTpPercent', payload: { bodyId: 'body-1', tpPct: 2.5 },
      args: ['body-1', 2.5], result: updated, reply: { ...updated, status },
    },
    {
      channel: IPC_CHANNELS.REGIME_SET_BODY_TP_PRICE, method: 'setBodyTpPrice', payload: { bodyId: 'body-1', limitPrice: 120 },
      args: ['body-1', 120], result: { ...updated, status: replacementStatus },
      reply: { ...updated, status: replacementStatus },
    },
  ];

  for (const { channel, method, payload, args, result, reply } of cases) {
    it(`${channel} delegates to ${method} with ${args.join(', ') || 'no arguments'}`, async () => {
      const action = mock.fn(
        ['pause', 'resume', 'forceResumeDrawdown'].includes(method) ? () => result : async () => result,
      );
      const call = register({}, { [method]: action, getStatus: () => status });
      assert.deepEqual(await call(channel, payload), { ...fund, ...reply });
      assert.deepEqual(argsOf(action), [args]);
    });
  }

  for (const channel of new Set(cases.map((entry) => entry.channel))) {
    it(`${channel} refuses a stopped fund`, async () => {
      assert.deepEqual(await register()(channel), notRunning);
    });
  }
});

describe('regime dry-run IPC', () => {
  const position = { cyclesCompleted: 3, realizedPnL: 8, unrealizedPnL: 5 };
  const state = { isDryRun: true, position, dryRun: { trades: [] }, regime: 'HARVEST', market: { lastPrice: 120 } };
  const log = [{ event: 'simulated fill' }];
  const pnl = { realized: 8, unrealized: 5 };
  const status = { cyclesCompleted: 0 };
  const cases = [
    [IPC_CHANNELS.REGIME_DRY_RUN_LOG, { limit: 12 }, { success: true, isDryRun: true, log }],
    [IPC_CHANNELS.REGIME_DRY_RUN_PNL, {}, {
      success: true, isDryRun: true, pnl, position, cyclesCompleted: 3, realizedPnL: 8, unrealizedPnL: 5,
    }],
    [IPC_CHANNELS.REGIME_DRY_RUN_RESET, {}, { success: true, status }],
    [IPC_CHANNELS.REGIME_DRY_RUN_STATE, {}, {
      success: true, isDryRun: true, dryRunState: state.dryRun, position, regime: 'HARVEST', market: state.market,
    }],
  ];

  for (const [channel, payload, expected] of cases) {
    it(`${channel} refuses a stopped fund`, async () => {
      assert.deepEqual(await register()(channel, payload), notRunning);
    });

    it(`${channel} refuses a live fund without touching simulation data`, async () => {
      const call = register({}, {
        isDryRun: false,
        getState: () => ({ isDryRun: false }),
        getDryRunLog: () => assert.fail('must not read a dry-run log on a live fund'),
        getDryRunPnL: () => assert.fail('must not read dry-run P&L on a live fund'),
        resetDryRun: () => assert.fail('must not reset a live fund'),
      });
      assert.deepEqual(await call(channel, payload), notDryRun);
    });

    it(`${channel} returns the simulation result`, async () => {
      const getDryRunLog = mock.fn(() => log);
      const getDryRunPnL = mock.fn(() => pnl);
      const resetDryRun = mock.fn(() => true);
      const call = register({}, {
        isDryRun: true,
        getState: () => state,
        getStatus: () => status,
        getDryRunLog,
        getDryRunPnL,
        resetDryRun,
      });

      assert.deepEqual(await call(channel, payload), expected);
      assert.deepEqual(argsOf(getDryRunLog), channel === IPC_CHANNELS.REGIME_DRY_RUN_LOG ? [[12]] : []);
      assert.deepEqual(argsOf(getDryRunPnL), channel === IPC_CHANNELS.REGIME_DRY_RUN_PNL ? [[]] : []);
      assert.deepEqual(argsOf(resetDryRun), channel === IPC_CHANNELS.REGIME_DRY_RUN_RESET ? [[]] : []);
    });
  }

  it('defaults the log limit when no IPC limit is supplied', async () => {
    const getDryRunLog = mock.fn(() => log);
    const call = register({}, { isDryRun: true, getDryRunLog });

    assert.deepEqual(await call(IPC_CHANNELS.REGIME_DRY_RUN_LOG), { success: true, isDryRun: true, log });
    assert.deepEqual(argsOf(getDryRunLog), [[100]]);
  });
});

describe('regime manual-trade IPC', () => {
  const trades = [{ id: 'trade-1', status: 'pending' }];
  const cases = [
    [IPC_CHANNELS.REGIME_MANUAL_TRADE_RESUME, 'resumeBodyImport', { tradeId: 'trade-1' }, []],
    [IPC_CHANNELS.REGIME_MANUAL_TRADE_CHECK, 'checkPendingBuy', { tradeId: 'trade-1' }, ['body', 'recovery']],
    [IPC_CHANNELS.REGIME_MANUAL_TRADE_RETRY, 'retryRecovery',
      { tradeId: 'trade-1', existingBuyOrderId: 'replacement-buy' }, ['body', 'recovery']],
  ];

  it('reads trades from the selected fund store', async () => {
    const getAll = mock.fn(() => trades);
    const getManualTradeStore = mock.fn(() => ({ getAll }));
    const call = register({ getManualTradeStore });

    assert.deepEqual(await call(IPC_CHANNELS.REGIME_MANUAL_TRADES), { success: true, ...fund, trades });
    assert.deepEqual(argsOf(getManualTradeStore), [[EXCHANGE, PAIR]]);
    assert.deepEqual(argsOf(getAll), [[]]);
  });

  for (const [channel, method, payload, sweeps] of cases) {
    it(`${channel} delegates with ${sweeps.length ? 'both recovery sweeps completed first' : 'no recovery sweeps'}`, async () => {
      const steps = [];
      const completeSweep = async (sweep) => {
        await Promise.resolve();
        steps.push(sweep);
      };
      const reply = { success: true, trade: trades[0] };
      const action = mock.fn(async () => {
        steps.push(method);
        return reply;
      });
      const adapter = {};
      const fillLedger = {};
      const store = {};
      const fundConfig = { dryRun: true };
      const fundLogger = {};
      const createManualTradeImporter = mock.fn(() => ({
        [method]: action,
        recoverPendingBodyIntents: () => completeSweep('body'),
        recoverPendingRecoveryIntents: () => completeSweep('recovery'),
      }));
      const getActiveLedger = mock.fn(() => fillLedger);
      const call = register({
        getAdapter: () => adapter,
        getActiveLedger,
        getManualTradeStore: () => store,
        getFundConfig: () => fundConfig,
        logger: () => fundLogger,
        createManualTradeImporter,
      });

      assert.deepEqual(await call(channel, payload), reply);
      assert.deepEqual(steps, [...sweeps, method]);
      assert.deepEqual(argsOf(action), [[payload]]);
      assert.deepEqual(argsOf(getActiveLedger), [[EXCHANGE, PAIR]]);
      assert.deepEqual(argsOf(createManualTradeImporter), [[{
        ...fund, adapter, fillLedger, store, fundConfig, logger: fundLogger, injectBody: null, extendBody: null,
      }]]);
    });

    it(`${channel} returns a corrupt ledger error without starting the importer`, async () => {
      const error = 'Fill ledger is corrupt; restore it before retrying';
      const getActiveLedger = mock.fn(() => { throw new Error(error); });
      const call = register({
        getAdapter: () => ({}),
        getActiveLedger,
        createManualTradeImporter: () => assert.fail('corrupt ledger must not reach the importer'),
      });

      assert.deepEqual(await call(channel, payload), { success: false, error });
      assert.deepEqual(argsOf(getActiveLedger), [[EXCHANGE, PAIR]]);
    });
  }
});
