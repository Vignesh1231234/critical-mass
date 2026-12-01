// @ts-check
/**
 * Exchange Management & Per-Exchange API Routes
 */

const dcaState = require('../dca-state');
const regimeStateStore = require('../regime-state-store');
const placementIntents = require('../placement-intent-storage');
const { IPC_CHANNELS } = require('../ipc/ipc-protocol');
const { buildActiveFundSummary } = require('../fund-summary');
const { buildFundStatus } = require('../fund-status');
const {
  getFundConfig,
  getGlobalConfig,
  getConfiguredFunds,
  getEnabledExchanges,
  getFundsForExchange,
  getDefaultPair,
  resolveConfiguredPair,
  getRegimeConfig,
  setFundEnabled,
  setFundDryRun,
  addFund,
  removeFund,
  productIdMatchesPair,
  getFundStateConflict,
} = require('../config-utils');
const { createContextLogger, getLogFile } = require('../logger');
const { syncFundOrders, runIntervalCycle, resumePendingBuy, executeConsolidation, reconcilePlacementIntent, retryFailedSell } = require('../dca-engine');
const { shouldAutoResumeRegime, readBooleanFlag } = require('../shared-utils');
const { isPlainObject, isFiniteNumber } = require('../value-guards');
const { validateConfigUpdate, validateAndSanitizeRegimeConfig, EXCHANGE_CONFIG_SCHEMA } = require('../config-validator');
const { prepareConfigUpdate, persistConfigUpdate } = require('./config-update');
const { resolvePairParam, createIPCResolver, asyncRoute, tradeResultStatusCode, parsePaging, pagedEnvelope, isDcaBusy, sendDcaBusyResponse } = require('./route-utils');

/**
 * Tag a rejected promise's error with an HTTP status before rethrowing, so
 * the error-handling middleware (server.js) responds with that status
 * instead of the adapter's own `err.status` convention (an upstream HTTP
 * code, or the strings 'network'/'unknown' — never meant to be echoed back
 * as our gateway's response status).
 * @param {number} status
 * @returns {(err: Error & { status?: unknown }) => never}
 */
const tagUpstreamStatus = (status) => (err) => {
  err.status = status;
  throw err;
};

/** HTTP status for each retry-failed-sell refusal code; anything else is 400. */
const RETRY_FAILED_SELL_STATUS = Object.freeze({
  not_found: 404,
  not_failed: 409,
  placement_unresolved: 409,
  sell_rejected: 502,
  'dca-busy': 503,
});

/**
 * Context logger for the per-exchange fund routes. Every endpoint here is
 * fund-scoped, so exchange and pair are real context; `route` names the
 * endpoint the operator hit.
 * @param {string} [exchange] - Exchange the request targets
 * @param {string} [pair] - Fund pair the request targets
 * @param {string} [route] - Express route pattern being served
 * @returns {{info: (message: string, data?: Object) => void, warn: (message: string, data?: Object) => void, error: (message: string, data?: Object) => void}} Context logger
 */
const exchangeLogger = (exchange, pair, route) => createContextLogger({
  module: 'exchange-routes',
  exchange,
  pair,
  route,
});

/**
 * @param {import('express').Express} app
 * @param {{exchangeIPCMap: Object, parseTSV: Function, calculateCostBasis: Function, getNextTradeInfo: Function}} deps
 */
module.exports = (app, deps) => {
  const { exchangeIPCMap, parseTSV, calculateCostBasis, getNextTradeInfo } = deps;
  const getIPC = createIPCResolver(exchangeIPCMap);

  // Get list of all exchanges (with each fund flattened into the array).
  // Returns one entry per (exchange, pair) — the legacy `name` field is the
  // exchange name, and `pair`/`productId` identify the specific fund. The UI
  // groups by exchange when needed but iterates funds 1:1 with this array.
  app.get('/api/exchanges', (req, res) => {
    const funds = getConfiguredFunds();
    const enabled = getEnabledExchanges();

    const exchanges = funds.map(({ exchange, pair }) => {
      const config = getFundConfig(exchange, pair);
      const strategy = config.dcaStrategy || 'fixed';
      const regimeConfig = config.regime || {};
      const hasRegimeConfig = !!(config.regime && Object.keys(config.regime).length > 0);
      // Surface fund lifecycle from saved regime state so the UI can render
      // Draining/Closed badges without an extra round-trip.
      const regimeState = regimeStateStore.loadFundRegimeState(exchange, pair);
      const lifecycle = regimeState?.position?.lifecycle || 'active';
      return {
        name: exchange,
        exchange,
        pair,
        enabled: config.enabled,
        dryRun: config.dryRun,
        productId: config.productId,
        strategy,
        regimeEnabled: regimeConfig.enabled || false,
        regimeRunning: shouldAutoResumeRegime(exchange, pair),
        hasRegimeConfig,
        lifecycle,
        lifecycleChangedAt: regimeState?.position?.lifecycleChangedAt || null,
        lifecycleReason: regimeState?.position?.lifecycleReason || null,
      };
    });

    const globalConfig = getGlobalConfig();
    res.json({ exchanges, enabled, simpleDcaEnabled: globalConfig.simpleDcaEnabled ?? false });
  });

  // ========= Fund Management =========

  // List funds (pairs) configured on an exchange
  app.get('/api/:exchange/funds', (req, res) => {
    const { exchange } = req.params;
    const funds = getFundsForExchange(exchange);
    res.json({
      exchange,
      defaultPair: getDefaultPair(exchange),
      funds: funds.map((pair) => {
        const config = getFundConfig(exchange, pair);
        const regimeState = regimeStateStore.loadFundRegimeState(exchange, pair);
        return {
          pair,
          productId: config.productId,
          enabled: config.enabled,
          dryRun: config.dryRun,
          strategy: config.dcaStrategy || 'fixed',
          regimeRunning: shouldAutoResumeRegime(exchange, pair),
          lifecycle: regimeState?.position?.lifecycle || 'active',
        };
      }),
    });
  });

  // Add a new fund (exchange + pair). Validates pair format, refuses
  // duplicates, and verifies the productId is supported by the adapter.
  app.post('/api/:exchange/funds', async (req, res) => {
    const { exchange } = req.params;
    const { pair, productId, totalAllocation, dryRun, regime } = req.body || {};

    if (!pair || typeof pair !== 'string') {
      return res.status(400).json({ success: false, error: 'pair is required (e.g. "ETH-USDC")' });
    }

    if (productId !== undefined && productId !== null && (typeof productId !== 'string' || !productId)) {
      return res.status(400).json({ success: false, error: 'productId must be a non-empty string' });
    }

    if (totalAllocation !== undefined && (!isFiniteNumber(totalAllocation) || totalAllocation < 100)) {
      return res.status(400).json({ success: false, error: 'totalAllocation must be a finite number of at least 100' });
    }

    // Guard against creating a fund whose stored identity (pair) doesn't
    // match what it actually trades (productId) — the same base-asset rule
    // PUT /api/:exchange/config enforces on updates. Enforced before any
    // adapter lookup or persistence so a mismatched request never reaches
    // the exchange API or the config file.
    if (productId) {
      const { ok, pairBase, incomingBase } = productIdMatchesPair(pair, productId);
      if (!ok) {
        exchangeLogger(exchange, pair, '/api/:exchange/funds').warn(`⚠️ 🛑 [${exchange}/${pair}] Rejected fund creation: productId "${productId}" trades ${incomingBase}, not ${pairBase}`, {
          action: 'create-fund',
          productId,
          incomingBase,
          pairBase,
        });
        return res.status(400).json({ success: false, error: `productId "${productId}" (${incomingBase}) does not match fund ${exchange}/${pair} (${pairBase}); a fund's traded asset must match its pair` });
      }
    }

    // Verify the exchange has an adapter (guards against bogus exchange names)
    const { getAdapter } = require('../adapters');
    let adapter;
    try {
      adapter = getAdapter(exchange);
    } catch (err) {
      return res.status(400).json({ success: false, error: `Unknown exchange: ${exchange}` });
    }

    // Prevent a re-add before product lookup or any configuration write. The
    // addFund implementation repeats this guard for non-route callers.
    const stateConflict = getFundStateConflict(exchange, pair);
    if (stateConflict) {
      return res.status(409).json({ success: false, error: stateConflict.message });
    }

    // Verify the productId is valid on this exchange by hitting the API.
    // This catches typos before we persist anything to disk.
    const resolvedProductId = productId || pair;
    if (adapter.hasValidKeys && adapter.hasValidKeys()) {
      try {
        const details = await adapter.getProductDetails(resolvedProductId);
        if (!details) {
          return res.status(400).json({ success: false, error: `Product ${resolvedProductId} not found on ${exchange}` });
        }
      } catch (err) {
        return res.status(400).json({ success: false, error: `Failed to verify ${resolvedProductId} on ${exchange}: ${err.message}` });
      }
    }

    // Persist the new fund
    try {
      const initialConfig = {
        productId: resolvedProductId,
        enabled: false, // Operator must explicitly enable
        dryRun: dryRun !== false, // Default to dry-run for safety
      };
      // The regime seed goes through the same sanitize+value-validate step every
      // other regime write does (issue #452) — a fund created with an
      // out-of-range value (e.g. maxDrawdownPercent: 999) would otherwise reach
      // the live engine with no other save surface ever having checked it.
      // There's no persisted config yet, so cross-field partner checks (e.g.
      // tpMinPercent vs tpMaxPercent) fall back to REGIME_DEFAULTS via
      // getRegimeConfig, exactly as they would for an existing fund with no
      // regime overrides.
      const regimeCandidate = regime === undefined || isPlainObject(regime)
        ? { enabled: true, ...regime }
        : regime;
      if (totalAllocation !== undefined) {
        initialConfig.totalAllocation = totalAllocation;
        if (isPlainObject(regimeCandidate)) {
          // Seed the engine's capital and deployment caps while preserving explicit overrides.
          if (regimeCandidate.depositedCapital === undefined) regimeCandidate.depositedCapital = totalAllocation;
          if (regimeCandidate.maxUsdcDeployed === undefined) regimeCandidate.maxUsdcDeployed = totalAllocation;
        }
      }
      const { value: sanitizedRegime, droppedKeys, valid, errors } = validateAndSanitizeRegimeConfig(regimeCandidate, getRegimeConfig(exchange, pair));
      if (valid === false) {
        return res.status(400).json({ success: false, error: errors.join('; ') });
      }
      if (droppedKeys.length > 0) {
        exchangeLogger(exchange, pair, '/api/:exchange/funds').warn(`⚠️ 🧹 [${exchange}/${pair}] Dropped ${droppedKeys.length} unknown regime key(s) on fund creation: ${droppedKeys.join(', ')}`, {
          action: 'create-fund',
          droppedKeys,
        });
      }
      initialConfig.regime = sanitizedRegime;
      addFund(exchange, pair, initialConfig);
      exchangeLogger(exchange, pair, '/api/:exchange/funds').info(`ℹ️ 🆕 [${exchange}/${pair}] Fund created (productId=${resolvedProductId}, dryRun=${initialConfig.dryRun})`, {
        action: 'create-fund',
        productId: resolvedProductId,
        dryRun: initialConfig.dryRun,
      });
      res.json({
        success: true,
        exchange,
        pair,
        productId: resolvedProductId,
        config: getFundConfig(exchange, pair),
      });
    } catch (err) {
      const duplicate = /already exists/i.test(err.message);
      res.status(duplicate ? 409 : 400).json({ success: false, error: err.message });
    }
  });

  // Remove a fund. Refuses unless the fund is closed (lifecycle === 'closed')
  // and the engine is not running. Does NOT delete on-disk state files —
  // the directory must be moved or archived before this pair can be re-added.
  app.delete('/api/:exchange/funds/:pair', (req, res) => {
    const { exchange } = req.params;
    const resolved = resolveConfiguredPair(exchange, req.params.pair);
    if (resolved.error) {
      const malformed = /^Invalid pair\./i.test(resolved.error);
      return res.status(malformed ? 400 : 404).json({ success: false, error: resolved.error });
    }
    const pair = resolved.pair;
    const regimeState = regimeStateStore.loadFundRegimeState(exchange, pair);
    const lifecycle = regimeState?.position?.lifecycle || 'active';
    if (lifecycle !== 'closed') {
      return res.status(400).json({
        success: false,
        error: `Refusing to remove fund: lifecycle is '${lifecycle}'. Close the fund first via POST /api/${exchange}/regime/close, then wait for it to drain.`,
      });
    }
    if (shouldAutoResumeRegime(exchange, pair)) {
      return res.status(400).json({
        success: false,
        error: 'Refusing to remove fund: regime engine is still flagged as running. Stop it first.',
      });
    }
    try {
      removeFund(exchange, pair);
      exchangeLogger(exchange, pair, '/api/:exchange/funds/:pair').info(`ℹ️ 🗑️  [${exchange}/${pair}] Fund removed from config`, { action: 'remove-fund' });
      res.json({
        success: true,
        exchange,
        pair,
        note: `On-disk state at data/${exchange}/${pair}/ was not deleted. Re-adding ${exchange}/${pair} is refused until that directory is moved or archived.`,
      });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  // Get config for an exchange/fund (?pair= optional)
  app.get('/api/:exchange/config', (req, res) => {
    const { exchange } = req.params;
    const { pair, error } = resolvePairParam(req);
    if (error) return res.status(400).json({ success: false, error });
    const config = getFundConfig(exchange, pair);
    res.json(config);
  });

  // Update config for an exchange/fund (?pair= optional)
  app.put('/api/:exchange/config', async (req, res) => {
    const { exchange } = req.params;
    const { pair, error: pairError } = resolvePairParam(req);
    if (pairError) return res.status(400).json({ success: false, error: pairError });
    const logger = exchangeLogger(exchange, pair, '/api/:exchange/config');
    const { value: updates, errors } = validateConfigUpdate(EXCHANGE_CONFIG_SCHEMA, req.body);
    if (errors.length > 0) return res.status(400).json({ success: false, error: errors.join('; ') });

    const prepared = prepareConfigUpdate({
      exchange, pair, updates, fullConfig: true, rawRegime: req.body?.regime,
      onProductMismatch: ({ productId, incomingBase, pairBase }) => {
        logger.warn(`⚠️ 🛑 [${exchange}/${pair}] Rejected config save: productId "${productId}" trades ${incomingBase}, not ${pairBase}`, {
          action: 'update-config', productId, incomingBase, pairBase,
        });
      },
      onDroppedKeys: (droppedKeys) => {
        logger.warn(`⚠️ 🧹 [${exchange}/${pair}] Dropped ${droppedKeys.length} unknown regime key(s) on save: ${droppedKeys.join(', ')}`, {
          action: 'update-config', droppedKeys,
        });
      },
    });
    if (!prepared.valid) return res.status(400).json({ success: false, error: prepared.errors.join('; ') });

    const result = await persistConfigUpdate(exchange, pair, prepared, getIPC(exchange));
    if (result.restartRequired) {
      logger.warn(`⚠️ [${exchange}/${pair}] Config persisted; dry-run mode requires an engine restart`, {
        action: 'update-config', persisted: true, applied: false, restartRequired: true,
      });
      return res.json({
        success: true, persisted: true, applied: false, restartRequired: true,
        config: getFundConfig(exchange, pair),
      });
    }
    if (!result.applied) {
      logger.error(`❌ 🚨 [${exchange}/${pair}] Config persisted but live engine update failed: ${result.error}`, {
        action: 'update-config', channel: IPC_CHANNELS.REGIME_UPDATE_CONFIG,
        persisted: true, applied: false, error: result.error,
      });
      return res.status(503).json({
        success: false, persisted: true, applied: false,
        error: `Config was saved but the live engine did not apply it: ${result.error}`,
        config: getFundConfig(exchange, pair),
      });
    }

    res.json({ success: true, persisted: true, applied: true, config: getFundConfig(exchange, pair) });
  });

  // Toggle enabled/dryRun for an exchange/fund (?pair= optional)
  app.patch('/api/:exchange/config', async (req, res) => {
    const { exchange } = req.params;
    const { pair, error } = resolvePairParam(req);
    if (error) return res.status(400).json({ success: false, error });
    const body = req.body || {};
    const enabledFlag = readBooleanFlag(body, 'enabled', undefined);
    if (enabledFlag.error) return res.status(400).json({ success: false, error: enabledFlag.error });
    const dryRunFlag = readBooleanFlag(body, 'dryRun', undefined);
    if (dryRunFlag.error) return res.status(400).json({ success: false, error: dryRunFlag.error });
    const { value: enabled } = enabledFlag;
    const { value: dryRun } = dryRunFlag;
    const logger = exchangeLogger(exchange, pair, '/api/:exchange/config');
    let applied = false;
    let restartRequired = false;

    if (typeof enabled === 'boolean') {
      setFundEnabled(exchange, pair, enabled);
      applied = true;
      logger.info(`ℹ️ [${exchange}/${pair}] Trading automation ${enabled ? 'ENABLED' : 'DISABLED'}`, {
        action: 'toggle-enabled',
        enabled,
      });
    }

    if (typeof dryRun === 'boolean') {
      setFundDryRun(exchange, pair, dryRun);
      applied = true;
      logger.info(`ℹ️ [${exchange}/${pair}] Dry-run mode ${dryRun ? 'ENABLED' : 'DISABLED'}`, {
        action: 'toggle-dry-run',
        dryRun,
      });
      try {
        const engineResult = await getIPC(exchange).request(IPC_CHANNELS.REGIME_UPDATE_CONFIG, { dryRun }, exchange, pair);
        if (engineResult?.success === false) throw new Error(engineResult.error || engineResult.message || 'Engine rejected config update');
        if (engineResult?.restartRequired === true) {
          applied = false;
          restartRequired = true;
          logger.warn(`⚠️ [${exchange}/${pair}] Dry-run mode persisted; engine restart required`, {
            action: 'toggle-dry-run', persisted: true, applied: false, restartRequired: true,
          });
        } else if (engineResult?.applied === false) {
          throw new Error(engineResult.error || engineResult.message || 'Engine did not apply dry-run update');
        }
      } catch (err) {
        logger.error(`❌ 🚨 [${exchange}/${pair}] Dry-run setting persisted but live engine update failed: ${err.message}`, {
          action: 'toggle-dry-run',
          channel: IPC_CHANNELS.REGIME_UPDATE_CONFIG,
          persisted: true,
          applied: false,
          error: err.message,
        });
        return res.status(503).json({
          success: false,
          persisted: true,
          applied: false,
          error: `Dry-run setting was saved but the live engine did not apply it: ${err.message}`,
          config: getFundConfig(exchange, pair),
        });
      }
    }

    res.json({ success: true, persisted: true, applied, restartRequired, config: getFundConfig(exchange, pair) });
  });

  // Get state for an exchange/fund (?pair= optional)
  app.get('/api/:exchange/state', (req, res) => {
    const { exchange } = req.params;
    const { pair, error } = resolvePairParam(req);
    if (error) return res.status(400).json({ success: false, error });
    const config = getFundConfig(exchange, pair);
    const state = dcaState.loadState(config, exchange, pair);
    res.json(state);
  });

  // Get transactions for an exchange/fund (?pair= optional)
  app.get('/api/:exchange/transactions', (req, res) => {
    const { exchange } = req.params;
    const { pair, error } = resolvePairParam(req);
    if (error) return res.status(400).json({ success: false, error });
    const logFile = getLogFile(exchange, pair);
    const transactions = parseTSV(logFile);
    res.json(pagedEnvelope(transactions, parsePaging(req.query)));
  });

  // Get live status for an exchange
  app.get('/api/:exchange/status', async (req, res) => {
    const { exchange } = req.params;
    const { pair, error } = resolvePairParam(req);
    if (error) return res.status(400).json({ success: false, error });
    res.json(await buildFundStatus(exchange, pair, '/api/:exchange/status', 'exchange-routes'));
  });

  // Get summary for an exchange/fund (?pair= optional).
  // Match App.jsx's strategy selection. With Simple DCA disabled, keep using
  // regime data even when the config still carries a legacy DCA strategy.
  app.get('/api/:exchange/summary', (req, res) => {
    const { exchange } = req.params;
    const { pair, error } = resolvePairParam(req);
    if (error) return res.status(400).json({ success: false, error });

    res.json(buildActiveFundSummary(exchange, pair));
  });

  // Get candles for an exchange/fund (for charts)
  app.get('/api/:exchange/candles', asyncRoute(async (req, res) => {
    const { exchange } = req.params;
    const { pair, error } = resolvePairParam(req);
    if (error) return res.status(400).json({ success: false, error });

    const granularitySeconds = {
      'ONE_MINUTE': 60, 'FIVE_MINUTE': 300, 'FIFTEEN_MINUTE': 900,
      'ONE_HOUR': 3600, 'SIX_HOUR': 21600, 'ONE_DAY': 86400,
    };

    const granularity = req.query.granularity || 'ONE_MINUTE';
    const limitParam = req.query.limit ? parseInt(req.query.limit, 10) : 60;

    // Validate granularity against valid keys
    if (!(granularity in granularitySeconds)) {
      return res.status(400).json({ success: false, error: `granularity must be one of: ${Object.keys(granularitySeconds).join(', ')}` });
    }

    // Validate limit is a positive integer within sane bounds
    if (!Number.isFinite(limitParam) || limitParam <= 0 || limitParam > 350) {
      return res.status(400).json({ success: false, error: 'limit must be a positive integer between 1 and 350' });
    }

    const config = getFundConfig(exchange, pair);
    const { getAdapter } = require('../adapters');
    const adapter = getAdapter(exchange);

    const productId = config.productId;
    const now = Math.floor(Date.now() / 1000);
    const seconds = granularitySeconds[granularity];
    const start = now - (limitParam * seconds);

    // The adapter throws on failure (never returns an `{ error }` shape), so
    // there is no result to check here — just propagate as an upstream (502)
    // failure so the UI can tell "exchange is down" from "bad request".
    const result = await adapter.getCandles(productId, start, now, granularity).catch(tagUpstreamStatus(502));

    res.json({ success: true, candles: result });
  }));

  // Sync pending orders for an exchange/fund
  app.post('/api/:exchange/sync', asyncRoute(async (req, res) => {
    const { exchange } = req.params;
    const { pair, error } = resolvePairParam(req);
    if (error) return res.status(400).json({ success: false, error });

    if (!getGlobalConfig().simpleDcaEnabled) {
      return res.status(400).json({ success: false, error: 'Simple DCA is disabled. Use Regime engine.' });
    }

    const syncResult = await syncFundOrders(exchange, pair);
    if (isDcaBusy(syncResult)) {
      return sendDcaBusyResponse(res, syncResult);
    }
    const { filledOrders } = syncResult;

    res.json({
      success: true,
      exchange,
      pair,
      filledOrders: filledOrders.length,
      lastSyncTime: new Date().toISOString(),
    });
  }));

  // Trigger trade for an exchange/fund
  app.post('/api/:exchange/trade', asyncRoute(async (req, res) => {
    const { exchange } = req.params;
    const { pair, error } = resolvePairParam(req);
    if (error) return res.status(400).json({ success: false, error });

    if (!getGlobalConfig().simpleDcaEnabled) {
      return res.status(400).json({ success: false, error: 'Simple DCA is disabled. Use Regime engine.' });
    }

    exchangeLogger(exchange, pair, '/api/:exchange/trade').info(`ℹ️ [${exchange}/${pair}] Manual trade triggered via API`, { action: 'manual-trade' });

    const result = await runIntervalCycle(exchange, pair);
    if (isDcaBusy(result)) {
      return sendDcaBusyResponse(res, result);
    }
    res.status(tradeResultStatusCode(result)).json({ exchange, pair, ...result, triggeredAt: new Date().toISOString(), trigger: 'manual' });
  }));

  // Recover an accepted buy by identity. Unlike /trade this cannot buy for a
  // new interval when the original order settles (including zero-fill cancel).
  app.post('/api/:exchange/resume-pending-buy', asyncRoute(async (req, res) => {
    const { exchange } = req.params;
    const { pair, error } = resolvePairParam(req);
    if (error) return res.status(400).json({ success: false, error });
    if (!getGlobalConfig().simpleDcaEnabled) {
      return res.status(400).json({ success: false, error: 'Simple DCA is disabled. Use Regime engine.' });
    }
    const { orderId } = req.body || {};
    if (typeof orderId !== 'string' || !orderId.trim() || orderId.length > 200) {
      return res.status(400).json({ success: false, error: 'A pending buy order id is required (at most 200 characters).' });
    }
    const result = await resumePendingBuy(exchange, pair, orderId);
    if (isDcaBusy(result)) {
      return sendDcaBusyResponse(res, result);
    }
    const status = result.status === 'buy_fill_pending' ? 202 : result.success ? 200 : 409;
    res.status(status).json({ exchange, pair, ...result });
  }));

  // Consolidate pending orders for an exchange/fund
  app.post('/api/:exchange/consolidate', asyncRoute(async (req, res) => {
    const { exchange } = req.params;
    const { pair, error } = resolvePairParam(req);
    if (error) return res.status(400).json({ success: false, error });

    if (!getGlobalConfig().simpleDcaEnabled) {
      return res.status(400).json({ success: false, error: 'Simple DCA is disabled. Use Regime engine.' });
    }

    const { orderIds } = req.body || {};
    if (orderIds !== undefined) {
      const isValidOrderIdList = Array.isArray(orderIds)
        && orderIds.length <= 200
        && orderIds.every(id => typeof id === 'string' && id.length > 0);
      if (!isValidOrderIdList) {
        return res.status(400).json({ success: false, error: 'orderIds must be an array of order id strings' });
      }
    }

    exchangeLogger(exchange, pair, '/api/:exchange/consolidate').info(`ℹ️ [${exchange}/${pair}] Consolidation triggered via API`, {
      action: 'consolidate',
      orderIds,
    });

    const config = getFundConfig(exchange, pair);
    const state = dcaState.loadState(config, exchange, pair);
    const pendingOrders = (state.orders || []).filter(o => o.status === 'pending');

    const ordersToConsolidate = orderIds && orderIds.length > 0
      ? pendingOrders.filter(o => orderIds.includes(o.orderId))
      : pendingOrders;

    if (ordersToConsolidate.length < 2) {
      return res.status(400).json({
        success: false,
        error: `Need at least 2 pending orders to consolidate, found ${ordersToConsolidate.length}`,
      });
    }

    const result = await executeConsolidation(exchange, pair, orderIds);
    if (isDcaBusy(result)) {
      return sendDcaBusyResponse(res, result);
    }
    res.json({
      exchange,
      pair,
      ...result,
      triggeredAt: new Date().toISOString(),
      trigger: 'manual',
    });
  }));

  // Operator reconcile of an unresolved DCA placement intent. While one exists
  // the interval cycle refuses to place, across restarts (#472).
  app.post('/api/:exchange/reconcile-placement-intent', asyncRoute(async (req, res) => {
    const { exchange } = req.params;
    const { pair, error } = resolvePairParam(req);
    if (error) return res.status(400).json({ success: false, error });
    const { intentId, action } = req.body || {};
    if (!intentId || typeof intentId !== 'string') {
      return res.status(400).json({ success: false, error: 'intentId is required' });
    }
    if (action !== 'adopt' && action !== 'discard') {
      return res.status(400).json({ success: false, error: "action must be 'adopt' or 'discard'" });
    }

    const result = await reconcilePlacementIntent(exchange, pair, intentId, action);
    if (!result.success) return res.status(400).json(result);

    exchangeLogger(exchange, pair, '/api/:exchange/reconcile-placement-intent').info(
      `ℹ️ 🧾 [${exchange}/${pair}] Placement intent ${intentId} reconciled (${action})`,
      { action: `${action}-placement-intent`, intentId },
    );
    res.json({ exchange, pair, ...result, placementIntents: placementIntents.describePlacementIntents(exchange, pair) });
  }));

  // Operator retry of a fixed-DCA sell whose placement failed after its buy was
  // booked (issue #1035). Covers that original buy only — no new buy, no
  // re-booking, no interval change — and refuses while any earlier placement
  // outcome on the fund is unknown.
  app.post('/api/:exchange/retry-failed-sell', asyncRoute(async (req, res) => {
    const { exchange } = req.params;
    const { pair, error } = resolvePairParam(req);
    if (error) return res.status(400).json({ success: false, error });

    if (!getGlobalConfig().simpleDcaEnabled) {
      return res.status(400).json({ success: false, error: 'Simple DCA is disabled. Use Regime engine.' });
    }

    const { buyOrderId } = req.body || {};
    if (!buyOrderId || typeof buyOrderId !== 'string') {
      return res.status(400).json({ success: false, error: 'buyOrderId is required' });
    }

    exchangeLogger(exchange, pair, '/api/:exchange/retry-failed-sell').info(`ℹ️ [${exchange}/${pair}] Failed sell retry triggered via API for buy ${buyOrderId}`, {
      action: 'retry-failed-sell',
      buyOrderId,
    });

    const result = await retryFailedSell(exchange, pair, buyOrderId);
    if (isDcaBusy(result)) {
      return sendDcaBusyResponse(res, result);
    }
    res.status(result.success ? 200 : (RETRY_FAILED_SELL_STATUS[result.code] ?? 400)).json({ exchange, ...result });
  }));

};
