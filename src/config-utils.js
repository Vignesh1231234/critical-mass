// @ts-check
/**
 * Configuration Utilities
 *
 * Handles loading, validation, and normalization of multi-exchange configuration.
 * Supports backward compatibility with single-exchange config format.
 */

const { DEFAULT_AGGRESSIVENESS_PRESETS, MERGE_PROXIMITY_BOUNDS } = require('./regime-preset-contract');
const { DEFAULT_MAX_USDC_DEPLOYED } = require('./fund-defaults');
const { createNotificationSettings, NOTIFICATION_DEFAULTS } = require('./config-settings/notification');
const { createAggressivenessSettings } = require('./config-settings/aggressiveness');
const { createBackupSettings, BACKUP_INTERVAL_BOUNDS } = require('./config-settings/backup');
const { createUpDownSettings, UPDOWN_PRICE_SOURCES, UPDOWN_DEFAULTS } = require('./config-settings/updown');
const { createSentinelSettings, SENTINEL_DEFAULTS, SENTINEL_POLL_INTERVAL_BOUNDS, SENTINEL_MAX_ALERTS_BOUNDS } = require('./config-settings/sentinel');
const { createArbitrageSettings, ARBITRAGE_DEFAULTS } = require('./config-settings/arbitrage');
const fs = require('fs');
const { atomicWriteSync } = require('./durable-write');
const path = require('path');
const { jsonReadError } = require('./json-diagnostics');
const { normalizeConfig: normalizeIntervalConfig } = require('./interval-utils');
const pathsModule = require('./paths');
const { reconcileBaseConfig, withConfigWriteLock, readConfigObject } = require('./config-base-drift');
// logger imports fund-paths; fund-paths' back-edge to config-utils (the default
// pair lookup) stays lazy, so requiring fund-paths here is cycle-free.
const { createContextLogger } = require('./logger');
const fundPaths = require('./fund-paths');

const configLogger = createContextLogger({ module: 'config-utils' });

// Lazy back-edges — config-snapshot.js and config-validator.js (issue #727)
// each require several of THIS module's exports (REGIME_DEFAULTS,
// resolveFundConfig, computeDiff, BACKUP_INTERVAL_BOUNDS, …) at their own
// module top level, so a top-level `require` of either one here would form a
// genuine circular require and see config-utils.js's exports before this
// module finishes initializing. Deferring the require until the wrapper is
// actually called sidesteps it.
const getConfigSnapshot = () => require('./config-snapshot');
const getConfigValidator = () => require('./config-validator');

/**
 * @typedef {import('./types').ExchangeConfig} ExchangeConfig
 * @typedef {import('./types').GlobalConfig} GlobalConfig
 * @typedef {import('./types').MultiExchangeConfig} MultiExchangeConfig
 * @typedef {import('./types').ValidationResult} ValidationResult
 * @typedef {import('./types').RegimeStrategyConfig} RegimeStrategyConfig
 */

const BASE_CONFIG_FILE = path.join(__dirname, '..', 'config.json');
const EXAMPLE_CONFIG_FILE = path.join(__dirname, '..', 'config.example.json');
const getUserConfigFile = () => path.join(pathsModule.DATA_DIR, 'config.json');
// Preserve the exported path snapshot for callers that use it as metadata;
// file I/O below resolves the current centralized data root at call time so
// isolated test processes can redirect user config without touching live data.
const USER_CONFIG_FILE = getUserConfigFile();

// Resolve the effective base-config path. config.json is git-ignored (it holds
// the operator's real allocations/capital), so a fresh clone won't have one —
// fall back to the committed config.example.json so the app boots out of the
// box with safe dry-run defaults. Operator overrides still land in
// data/config.json and merge on top either way.
const resolveBaseConfigFile = () =>
  fs.existsSync(BASE_CONFIG_FILE) ? BASE_CONFIG_FILE : EXAMPLE_CONFIG_FILE;

/**
 * Deep merge two objects. Values from `override` take precedence.
 * Arrays are replaced, not concatenated.
 * @param {Object} base - Base object
 * @param {Object} override - Override object
 * @returns {Object} Merged object
 */
const deepMerge = (base, override) => {
  const result = { ...base };
  for (const key of Object.keys(override)) {
    const baseVal = base[key];
    const overVal = override[key];
    if (
      overVal && typeof overVal === 'object' && !Array.isArray(overVal) &&
      baseVal && typeof baseVal === 'object' && !Array.isArray(baseVal)
    ) {
      result[key] = deepMerge(baseVal, overVal);
    } else {
      result[key] = overVal;
    }
  }
  return result;
};

/**
 * Compute the diff between base and modified config.
 * Returns only keys/values that differ from base (user overrides).
 * @param {Object} base - Base configuration
 * @param {Object} modified - Modified configuration
 * @param {Object} [selected] - Existing explicit overrides to retain, even if equal
 * @returns {Object} Differences and retained selections
 */
const computeDiff = (base, modified, selected = {}) => {
  const diff = {};
  for (const key of Object.keys(modified)) {
    const baseVal = base[key];
    const modVal = modified[key];
    if (modVal && typeof modVal === 'object' && !Array.isArray(modVal) &&
        baseVal && typeof baseVal === 'object' && !Array.isArray(baseVal)) {
      const nested = computeDiff(baseVal, modVal, selected[key] && typeof selected[key] === 'object' ? selected[key] : {});
      if (Object.keys(nested).length) diff[key] = nested;
    } else if (Object.hasOwn(selected, key) || JSON.stringify(baseVal) !== JSON.stringify(modVal)) {
      diff[key] = modVal;
    }
  }
  return diff;
};

/**
 * Default configuration values
 * @type {ExchangeConfig}
 */
const DEFAULTS = {
  productId: 'BTC-USDC',
  totalAllocation: 10000,
  intervalsToSpread: 60,
  intervalType: 'daily',
  sellMarkupPercent: 10,
  holdbackPercent: 5,
  minOrderSize: 1,
  maxBuyPrice: 500000,
  enabled: false,
  dryRun: true,
  dcaStrategy: 'fixed',
  fibBaseAmount: 10,
};

/**
 * Default regime strategy configuration
 * @type {RegimeStrategyConfig}
 */
const REGIME_DEFAULTS = {
  // Mode flags
  enabled: false,
  // Note: dryRun is read from exchange-level config, not regime config

  // Aggressiveness preset (conservative, moderate, aggressive, maximum)
  aggressiveness: 'moderate',

  // Volatility Clock
  atrPeriod: 14,
  kFactor: 0.65,
  minIntervalMs: 120000,
  maxIntervalMs: 3600000,

  // Regime Detection
  momentumMult: 1.5,
  volExpansionMult: 1.5,
  volContractionMult: 1.2,
  vwapPeriodHours: 4,
  trendConfirmationPeriods: 5,

  // Position Sizing
  minOrderSizeUsdc: 5,  // Minimum order size in USDC (floor after all multipliers)
  baseSizeUsdc: 50,
  harvestScale: 1.0,
  cautionScale: 0.5,
  trendScale: 0.0,
  maxCycleBuys: 15,
  cycleResetHours: 72, // Auto-reset cycle buys counter after 72 hours (3 days) at max, 0 to disable
  liquidityFactorCap: 2.0,
  divergenceScalePct: 5,

  // Take-Profit
  tpMult: 1.0,
  tpMinPercent: 2.0,
  tpMaxPercent: 15.0,
  tpUpdateThresholdPct: 0.5,
  holdbackRatio: 0.5,

  // Legacy satellite aliases (removed — use celestialEnabled / maxCelestialBodies)

  // Celestial Hierarchy
  celestialEnabled: true,             // Enable multi-tier position management
  maxCelestialBodies: 10,             // Maximum concurrent celestial bodies (1-1000)
  mergeProximityScale: MERGE_PROXIMITY_BOUNDS.default,  // Scale factor for merge proximity (range: see MERGE_PROXIMITY_BOUNDS)

  // TP Auto-Management
  tpAutoManaged: false,         // Opt-in flag for dynamic TP adjustment
  tpEvaluationCycles: 5,        // Evaluate every N cycles
  tpEvaluationMaxHours: 24,     // Or at least once per day
  tpMinSampleSize: 10,          // Minimum cycles before adjusting
  tpAbsoluteMin: 0.05,          // Floor for tpMinPercent
  tpAbsoluteMax: 5.0,           // Ceiling for tpMaxPercent
  tpMaxChangePercent: 25,       // Max % change per adjustment

  // Size Auto-Management
  sizeAutoManaged: false,       // Opt-in flag for dynamic position sizing
  sizeEvaluationCycles: 5,      // Evaluate every N cycles
  sizeEvaluationMaxHours: 24,   // Or at least once per day
  sizeMinSampleSize: 5,         // Minimum cycles before adjusting
  sizeAbsoluteMinBase: 10,      // Floor for baseSizeUsdc
  sizeAbsoluteMaxBase: 500,     // Ceiling for baseSizeUsdc
  sizeTargetUtilization: 0.90,  // Target 90% capital utilization
  sizeMaxChangePercent: 25,     // Max % change per adjustment
  sizeAutoCycleBuys: false,   // Also auto-adjust maxCycleBuys
  sizeMinCycleBuys: 10,       // Min cycle buys if auto-adjusting
  sizeMaxCycleBuys: 100,      // Max cycle buys if auto-adjusting

  // Risk Caps
  maxAssetExposure: 0,  // 0 = uncapped
  depositedCapital: 0,  // Total user deposits (0 = auto-derive from maxUsdcDeployed - realizedPnL)
  maxUsdcDeployed: DEFAULT_MAX_USDC_DEPLOYED,
  maxDrawdownPercent: 20,
  drawdownResetHours: 72, // Auto-reset peak after 72 hours (3 days) of drawdown pause

  // Order Execution
  entryOffsetBps: 10,
  entryOffsetUpBps: 5, // Smaller offset when momentum is UP (get fills before price rises)
  entryOffsetDownBps: 15, // Larger offset when momentum is DOWN (catch falling price)
  entryMaxRetries: 3, // Max retries for post-only rejections in fast markets
  cancelRateLimitMs: 1000,
  orderStaleMs: 30000,

  // System Health
  staleDataMs: 30000,
  staleOrdersMs: 60000,
  maxRestErrors: 5,
  maxRateLimits: 3,
  maxLatencyMs: 5000,
  safeRecoveryMs: 60000,
  wsConnectGraceMs: 30000, // initial WS connect window before ws_disconnected trips SAFE

  // Invariants
  maxOpenOrders: 100,
  reconcileIntervalMs: 60000,
  // How often the engine re-checks the exchange for fills the local ledger
  // never recorded. Detect-only (logs + surfaces on state; never auto-ingests).
  // 0 disables the sweep.
  fillDriftSweepMs: 1800000,

  // Tail Events
  maxSpreadBps: 50,
  spreadPauseMs: 300000,
  minDepthUsdc: 10000,
  depthPauseMs: 300000,
  flashMoveMult: 3.0,
  flashCooldownMs: 600000,
  cancelEntriesOnFlash: true,

  // Macro Regime
  macroEnabled: false,                 // Enable multi-timeframe macro regime overlay
  macroUpdateIntervalMs: 300000,       // How often to fetch candles and re-score (5 min)
  macroHysteresis: 5,                  // Score buffer to prevent mode chatter at boundaries
  macroAccumulationThreshold: -15,     // Score below this → ACCUMULATION
  macroDeclineThreshold: -50,          // Score below this → DECLINE
  macroMarkupThreshold: 35,            // Score above this → MARKUP
  macroAccumulationSizeMult: 1.3,      // Size multiplier in ACCUMULATION
  macroAccumulationTpMult: 0.85,       // TP multiplier in ACCUMULATION (tighter)
  macroAccumulationOffsetMult: 0.8,    // Offset multiplier in ACCUMULATION (tighter entries)
  macroMarkupSizeMult: 0.7,           // Size multiplier in MARKUP
  macroMarkupTpMult: 1.3,             // TP multiplier in MARKUP (wider)
  macroMarkupOffsetMult: 1.2,         // Offset multiplier in MARKUP (wider entries)
  macroDeclineSizeMult: 0.4,          // Size multiplier in DECLINE
  macroDeclineTpMult: 0.7,            // TP multiplier in DECLINE (tighter)
  macroDeclineOffsetMult: 1.5,        // Offset multiplier in DECLINE (wider entries)

  // Long-Term Bias / Auto-Aggressiveness (Phase 1: observe-only)
  // See docs/auto-aggressiveness.md. Phase 1 is purely advisory —
  // the depression score is computed and displayed but does not affect sizing.
  longTermBiasEnabled: true,           // Compute and expose depression score on macro state
  longTermLookbackDays: 365,           // History depth for percentile/drawdown/z-score
  longTermUpdateIntervalMs: 3600000,   // Refresh cadence for long-term candle store (1h)
  aggressivenessSuggestionHours: 6,   // Stable divergence before an advisory (hours)
  autoAggressivenessEnabled: false,    // Phase 3: modulate reactive entries and ladder rungs from the score
  autoAggressivenessMinMult: 0.5,      // Size multiplier at depression score 0 (initial narrow range)
  autoAggressivenessMaxMult: 1.5,      // Size multiplier at depression score 1, before the capital governor
  autoAggressivenessGovernorStart: 0.4, // Deployed fraction of maxUsdcDeployed where the boost starts fading
  autoAggressivenessGovernorEnd: 0.9,  // Deployed fraction at which the boost is fully removed

  // Entry Mode
  entryMode: 'reactive',              // 'reactive' | 'ladder'

  // Ladder Parameters (only when entryMode: 'ladder')
  ladderMaxAthDropPct: 80,            // Bottom of ladder = ATH × (1 - this/100). 80 = lowest bid at 20% of ATH
  ladderSpacingMode: 'sqrt',          // 'linear' | 'sqrt' | 'exponential'
  ladderSizeMode: 'fibonacci',        // 'flat' | 'linear' | 'sqrt' | 'fibonacci'
  ladderAutoSwitch: false,            // Auto-switch based on volatility
  ladderAutoSwitchVolMult: 2.0,       // Vol expansion threshold
  ladderMinSpacingPct: 0.5,           // Min % between rungs
};

/**
 * Global default configuration
 * @type {GlobalConfig}
 */
const GLOBAL_DEFAULTS = {
  simpleDcaEnabled: false,
  schedulerInterval: 30000,
  backup: {
    enabled: true,
    intervalMs: 24 * 60 * 60 * 1000, // 24 hours
    maxBackups: 7,
    fundStateIntervalMs: 60 * 60 * 1000, // 1 hour; small state snapshots close the recovery gap
    fundStateMaxBackups: 24, // retain one day of hourly fund-state recovery points
    includePriceCache: false, // price caches are ~45MB per exchange, can be regenerated
  },
};

// In-process cache for the merged config. Invalidated when either the base
// or user config file's mtime changes, so external edits (e.g. from another
// process) are picked up automatically. This eliminates O(N) disk reads
// when a single request fans out across many funds.
let _configCache = null;
let _configCacheKey = null;
// Throttle the "reload failed" warning to once per failure episode. Because
// _configCacheKey is intentionally left stale on failure (to force a retry every
// call), a persistently-broken config would otherwise re-warn on every tick
// across every process/timer. Logged once on entering the failed state; reset on
// the next clean load (#185 review).
let _configReloadFailedLogged = false;

const _statMtimeMs = (file) => {
  try { return fs.statSync(file).mtimeMs; } catch { return 0; }
};

/**
 * Drop the in-process merged-config cache so the next read comes from disk.
 *
 * Normally the mtime-keyed cache self-invalidates, but a backup restore
 * rewrites `config.json` wholesale and must not depend on filesystem timestamp
 * resolution to be observed — the gateway would keep serving (and re-saving)
 * the pre-restore config (issue #429).
 */
const invalidateConfigCache = () => {
  _configCache = null;
  _configCacheKey = null;
  _configReloadFailedLogged = false;
};

/**
 * Test-only alias for `invalidateConfigCache`. Tests that mock
 * `fs.existsSync`/`fs.readFileSync` should call this between cases since
 * the cache key is based on `fs.statSync` mtime (which the tests don't
 * mock, so the cache would otherwise stick across cases).
 */
const _resetConfigCacheForTests = invalidateConfigCache;

/**
 * Load raw configuration from base config, with user overrides from data/config.json merged on top.
 * @returns {Object} Raw configuration object
 */
const loadRawConfig = () => {
  const baseFile = resolveBaseConfigFile();
  const userConfigFile = getUserConfigFile();
  const baseMtime = _statMtimeMs(baseFile);
  const userMtime = _statMtimeMs(userConfigFile);
  const cacheKey = `${baseFile}|${baseMtime}|${userConfigFile}|${userMtime}`;
  if (_configCache && _configCacheKey === cacheKey) {
    return _configCache;
  }
  // Guard JSON.parse: loadRawConfig runs inside setInterval/setTimeout
  // callbacks (server.js exchange refresh, regime-engine updateMetrics →
  // handleTpAdjustment), so a thrown SyntaxError is an uncaught exception that
  // KILLS the whole gateway/engine — taking down live trading with no recovery
  // (observed crashing the gateway 2026-04-28 and the cryptocom engine
  // 2026-05-18 on a transient empty/partial read). The atomic write in
  // saveConfig (#123) only protects USER_CONFIG_FILE; the base config is still
  // exposed, and external corruption can hit either file. On a parse failure
  // with a last-good cache in hand, keep running on it; only a cold-start
  // failure (no cache yet) rethrows so the operator repairs before the engine
  // boots on the wrong config — mirroring fill-ledger.js's cold-start contract
  // (issue #185).
  let base;
  let user;
  let configFile = 'base config';
  try {
    base = baseMtime > 0 ? JSON.parse(fs.readFileSync(baseFile, 'utf8')) : {};
    configFile = 'user config';
    user = userMtime > 0 ? JSON.parse(fs.readFileSync(userConfigFile, 'utf8')) : {};
  } catch (err) {
    const diagnostic = jsonReadError(err, configFile);
    if (_configCache) {
      // Leave _configCacheKey stale so the next call retries the read and picks
      // up the repaired file immediately once it parses cleanly again. Warn once
      // per episode (not every tick) — a persistently-broken config edit would
      // otherwise flood every process's log. Operators must still notice their
      // change didn't take effect; the engine keeps running on last-good config.
      if (!_configReloadFailedLogged) {
        configLogger.warn(`⚠️ [config] reload failed (${diagnostic.message}) — STILL USING LAST-GOOD CONFIG; repair ${configFile}`, {
          error: diagnostic.message,
          code: diagnostic.code,
          configFile,
          usingLastGoodConfig: true,
        });
        _configReloadFailedLogged = true;
      }
      return _configCache;
    }
    throw diagnostic;
  }
  _configReloadFailedLogged = false; // clean load — re-arm the failure warning
  _configCache = Object.keys(user).length ? deepMerge(base, user) : base;
  _configCacheKey = cacheKey;
  return _configCache;
};

/**
 * Atomically replace the user override file (data/config.json) with `override`.
 *
 * Split out of `saveConfig` so backup restore can rebuild the override file at
 * an explicit path (temp-directory tests, and the restore path that reconstructs
 * overrides against the destination's base config) without going through the
 * live config cache (issue #430).
 *
 * @param {Object} override - Base-relative override object to persist
 * @param {string} [file] - Target path; defaults to the live data/config.json
 * @returns {void}
 */
const writeUserConfigFile = (override, file = getUserConfigFile()) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteSync(file, JSON.stringify(override, null, 2), { preserveMode: true });
};

/**
 * Write `config` to the user config file. The caller MUST already hold the
 * config write lock (`withConfigWriteLock`) — see `saveConfig`/`mutateConfig`.
 * @param {MultiExchangeConfig} config - Full merged configuration to save
 * @returns {void}
 */
const writeConfigLocked = (config) => {
  const baseFile = resolveBaseConfigFile();
  // Guard the parse the same way loadRawConfig does (#185): the base config
  // can be transiently unreadable (mid-write from another process, disk
  // hiccup), and a raw SyntaxError here would abort the whole save — and the
  // caller (e.g. updateRegimeConfig) has already mutated its own working
  // copy expecting saveConfig to either persist it or throw a clear error.
  let base;
  try {
    base = fs.existsSync(baseFile)
      ? JSON.parse(fs.readFileSync(baseFile, 'utf8'))
      : {};
  } catch (err) {
    throw jsonReadError(err, 'saveConfig base config');
  }
  const userFile = getUserConfigFile();
  const selected = fs.existsSync(userFile) ? readConfigObject(userFile) : {};
  // Explicit selections (including upgrade pins) survive a later base that
  // happens to equal them. Only deleting the override opts back into defaults.
  writeUserConfigFile(computeDiff(base, config, selected));
  // Bust the cache so the next read picks up our write immediately, even
  // before the OS updates mtime.
  _configCache = null;
  _configCacheKey = null;
};

/**
 * Save configuration to user config file (data/config.json).
 * Persists base differences plus existing explicit selections.
 *
 * Only the write is serialized: `config` was read before the lock, so a key
 * another process wrote in between is reverted. Read-modify-write callers
 * must use `mutateConfig` instead (issue #1396).
 * @param {MultiExchangeConfig} config - Full merged configuration to save
 * @returns {void}
 */
const saveConfig = (config) => withConfigWriteLock(pathsModule.DATA_DIR, () => writeConfigLocked(config));

/**
 * Check if config is in multi-exchange format
 * @param {Object} config - Configuration object
 * @returns {boolean}
 */
const isMultiExchangeConfig = (config) => {
  return config && typeof config.exchanges === 'object';
};

/**
 * Normalize single-exchange config to multi-exchange format
 * @param {Object} config - Single-exchange configuration
 * @returns {MultiExchangeConfig} Multi-exchange configuration
 */
const normalizeToMultiExchange = (config) => {
  if (isMultiExchangeConfig(config)) {
    return config;
  }

  // Convert flat config to multi-exchange format
  const { schedulerInterval, ...exchangeConfig } = config;

  return {
    exchanges: {
      coinbase: {
        ...DEFAULTS,
        ...exchangeConfig,
      },
      gemini: {
        ...DEFAULTS,
        productId: 'BTCUSD',
        enabled: false,
        dryRun: true,
      },
    },
    global: {
      ...GLOBAL_DEFAULTS,
      schedulerInterval: schedulerInterval || GLOBAL_DEFAULTS.schedulerInterval,
    },
  };
};

/**
 * Load and normalize configuration
 *
 * Returns a fresh deep clone on every call. loadRawConfig()/_configCache stay
 * shared for the O(N)-disk-read win that motivated the cache, but every
 * update*Config helper below mutates the object loadConfig() hands back
 * before calling saveConfig — if that were the live cache, a saveConfig
 * throw would leave the process running on a value that was never persisted
 * (issue #416). Node >= 20 per package.json `engines`, so structuredClone is
 * available.
 * @returns {MultiExchangeConfig} Normalized multi-exchange configuration
 */
const loadConfig = () => {
  const raw = loadRawConfig();
  return structuredClone(normalizeToMultiExchange(raw));
};

/**
 * Read-modify-write the configuration under the config write lock.
 *
 * The configuration is re-read from disk once the lock is held, bypassing the
 * mtime-keyed cache (a write by another engine or the gateway can land within
 * the same mtime tick), so `mutator` always edits the latest persisted state
 * and a concurrent writer's keys survive (issue #1396). A throw from `mutator`
 * writes nothing. A failed re-read leaves this process's last-good cache in
 * place and aborts the write rather than saving from a stale copy.
 *
 * The lock is not re-entrant: `mutator` must not call `saveConfig` or another
 * writer.
 * @param {(config: MultiExchangeConfig) => void} mutator - Edits `config` in place
 * @returns {MultiExchangeConfig} The configuration as written
 */
const mutateConfig = (mutator) => withConfigWriteLock(pathsModule.DATA_DIR, () => {
  const lastGood = _configCache;
  const lastGoodKey = _configCacheKey;
  _configCache = null;
  _configCacheKey = null;
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    _configCache = lastGood;
    _configCacheKey = lastGoodKey;
    throw err;
  }
  mutator(config);
  writeConfigLocked(config);
  return config;
});

// ============================================================================
// Multi-Pair (Fund) Helpers
//
// A "fund" is identified by (exchange, pair). One exchange can host multiple
// funds, each with its own productId, regime config, allocation, lifecycle,
// and on-disk state. The on-disk config supports two layouts for an
// exchange's block:
//
//   Legacy (single fund per exchange):
//     { exchanges: { coinbase: { productId, regime, ...flatFields } } }
//
//   Nested (multi-pair):
//     { exchanges: { coinbase: { pairs: {
//         "BTC-USDC": { productId, regime, ...flatFields },
//         "ETH-USDC": { productId, regime, ...flatFields },
//     } } } }
//
// All readers use `normalizeExchangeBlock` so both layouts present a uniform
// `pairs` map internally. Writers (addFund/updateFundConfig) auto-convert from
// legacy → nested when a second pair is added.
// ============================================================================

// ============================================================================
// Currency parsing utilities
// ============================================================================

/**
 * Extract base currency from product ID.
 * Handles all exchange formats: BTC-USDC (Coinbase), CRO_USD (Crypto.com), BTCUSD (Gemini).
 * @param {string} productId
 * @returns {string} Base currency (e.g., 'BTC', 'ETH', 'CRO')
 */
const getBaseCurrency = (productId) => {
  if (!productId) return 'BTC';
  if (productId.includes('-')) return productId.split('-')[0];
  if (productId.includes('_')) return productId.split('_')[0];
  const upper = productId.toUpperCase();
  if (upper.endsWith('USDC')) return upper.slice(0, -4);
  if (upper.endsWith('USDT')) return upper.slice(0, -4);
  if (upper.endsWith('USD')) return upper.slice(0, -3);
  const match = upper.match(/^(.+?)(EUR|GBP|SGD|BTC|ETH)$/);
  if (match) return match[1];
  return upper;
};

/**
 * Extract quote currency from product ID.
 * @param {string} productId
 * @returns {string} Quote currency (e.g., 'USDC', 'USD')
 */
const getQuoteCurrency = (productId) => {
  if (!productId) return 'USD';
  if (productId.includes('-')) return productId.split('-')[1];
  if (productId.includes('_')) return productId.split('_')[1];
  const upper = productId.toUpperCase();
  if (upper.endsWith('USDC')) return 'USDC';
  if (upper.endsWith('USDT')) return 'USDT';
  if (upper.endsWith('USD')) return 'USD';
  const match = upper.match(/^(.+?)(EUR|GBP|SGD|BTC|ETH)$/);
  if (match) return match[2];
  return 'USD';
};

/**
 * Check whether a productId trades the same base asset as a fund's pair. A
 * fund's pair IS its identity, so a productId supplied at creation (POST
 * /api/:exchange/funds) or update (PUT /api/:exchange/config) must trade the
 * same base asset as the pair — a quote-only difference (e.g. USD -> USDC)
 * is allowed. Shared by both routes (and by `addFund`'s defensive check) so
 * the identity rule can't drift between entry points.
 *
 * @param {string} pair
 * @param {string} productId
 * @returns {{ ok: boolean, pairBase: string, incomingBase: string }}
 */
const productIdMatchesPair = (pair, productId) => {
  const pairBase = getBaseCurrency(pair);
  const incomingBase = getBaseCurrency(productId);
  return { ok: pairBase === incomingBase, pairBase, incomingBase };
};

/** Return the conflict raised when a removed pair still has durable state. */
const getFundStateConflict = (exchange, pair) => {
  // A configured pair is an ordinary duplicate, and malformed identities are
  // left to addFund's existing validation rather than used in path lookup.
  if (getFundsForExchange(exchange).includes(pair) || !/^[A-Z0-9]{2,8}([-_][A-Z0-9]{2,8})?$/.test(pair)) return null;
  const fundDir = fundPaths.resolveFundDataDir(exchange, pair);
  const retainedStateFiles = ['state.json', 'regime-state.json', 'fill-ledger.json'];
  if (!retainedStateFiles.some((name) => fs.existsSync(path.join(fundDir, name)))) return null;
  const error = new Error(`Fund data for ${exchange}/${pair} already exists at data/${exchange}/${pair}/. Move or archive that directory (or choose another pair) before re-adding.`);
  error.code = 'FUND_STATE_EXISTS';
  return error;
};

/** Keys that stay at the exchange level (shared across all funds on that exchange) */
const EXCHANGE_LEVEL_KEYS = new Set([
  'pairs',
  'deletedPairs',
  'schedulerInterval',
  'aggressivenessPresets',
]);

/**
 * Exchange-level key holding fund deletion tombstones (issue #441).
 *
 * `saveConfig` persists only `computeDiff(base, merged)`, and `computeDiff`
 * walks `Object.keys(modified)` — so a pair *removed* from the merged tree is
 * simply absent from the diff, not recorded as deleted, and the next
 * `deepMerge(base, userDiff)` restores it from the base `config.json`. Making
 * `computeDiff` emit a marker for every missing base key would be wrong: the
 * config editor deliberately drops unknown/dead `regime` keys on the way
 * through and they must stay inert in base rather than be tombstoned
 * (tests/exchange-routes-config.test.js).
 *
 * So the tombstone is narrow and explicit: a string array of deleted pair
 * names stored at the exchange level. It lives OUTSIDE `pairs` on purpose —
 * every writer round-trips the block through `normalizeExchangeBlock`, which
 * filters tombstoned pairs out of `pairs` but carries the marker list through
 * untouched, so no ordinary save can resurrect a deleted fund. It is a plain
 * JSON array, so `loadRawConfig`/`deepMerge` (arrays are replaced wholesale)
 * round-trip it without any format awareness, and older builds reading a
 * tombstoned `data/config.json` just see an unknown key rather than throwing.
 */
const DELETED_PAIRS_KEY = 'deletedPairs';

/**
 * Read an exchange block's deletion tombstones, tolerating absent/garbage values.
 * @param {Object} [exchangeBlock]
 * @returns {string[]} Deleted pair names (possibly empty)
 */
const getDeletedPairs = (exchangeBlock) => {
  const list = exchangeBlock?.[DELETED_PAIRS_KEY];
  return Array.isArray(list) ? list.filter((p) => typeof p === 'string' && p) : [];
};

/**
 * Drop a pair's tombstone so a legitimate re-add isn't suppressed. Returns the
 * block unchanged (same reference) when there is nothing to clear, so ordinary
 * saves never introduce a `deletedPairs` key. Keeps an emptied list as `[]`
 * rather than deleting the key — the diff has to be able to override a
 * tombstone that lives in the base config.
 * @param {Object} exchangeBlock
 * @param {string} pair
 * @returns {Object}
 */
const clearDeletedPair = (exchangeBlock, pair) => {
  const list = getDeletedPairs(exchangeBlock);
  if (!list.includes(pair)) return exchangeBlock;
  return { ...exchangeBlock, [DELETED_PAIRS_KEY]: list.filter((p) => p !== pair) };
};

/**
 * Global sub-objects that must NEVER be merged into per-fund configs.
 * They carry secrets (notifications.telegram.botToken) or unrelated global
 * settings (sentinel, backup, aggressivenessPresets), and fund configs are
 * returned verbatim by API routes (e.g. legacy GET /api/config on an
 * unauthenticated listener). Consumers that need these sub-objects read them
 * via the dedicated accessors: getNotificationConfig, getSentinelConfig,
 * getBackupConfig, getAggressivenessPresets, getUpDownConfig.
 */
const GLOBAL_KEYS_EXCLUDED_FROM_FUND_CONFIG = Object.freeze([
  'notifications',
  'sentinel',
  'updown',
  'arbitrage',
  'backup',
  'aggressivenessPresets',
]);

/**
 * Copy of `global` with the secret-bearing/excluded sub-objects removed,
 * safe to spread into a fund config.
 * @param {Object|undefined} globalConfig
 * @returns {Object}
 */
const omitExcludedGlobals = (globalConfig) => {
  const safe = { ...(globalConfig || {}) };
  for (const key of GLOBAL_KEYS_EXCLUDED_FROM_FUND_CONFIG) delete safe[key];
  return safe;
};

/**
 * Resolve one fund's effective settings from a raw fund block.
 *
 * Pure counterpart of `getFundConfig` (which adds interval normalization on
 * top): DEFAULTS < non-excluded globals < the fund's own block. Shared with
 * `buildConfigSnapshot` so an archived snapshot materializes exactly the
 * values a reader would have seen (issue #430).
 *
 * @param {Object|undefined} globalConfig - The config's `global` block
 * @param {Object|undefined} fundBlock - Raw per-pair block
 * @returns {Object} Effective fund settings
 */
const resolveFundConfig = (globalConfig, fundBlock) => ({
  ...DEFAULTS,
  ...omitExcludedGlobals(globalConfig),
  ...(fundBlock || {}),
});

/**
 * Resolve one fund's effective regime settings from a raw fund block.
 *
 * Pure counterpart of `getRegimeConfig`, including the on-disk migration of
 * the pre-rename exposure cap key.
 *
 * @param {Object|undefined} fundBlock - Raw per-pair block
 * @returns {Object} Effective regime settings
 */
const resolveRegimeConfig = (fundBlock) => {
  const merged = { ...REGIME_DEFAULTS, ...(fundBlock?.regime || {}) };
  // Migrate old config key from disk
  const _oldKey = 'max' + 'BtcExposure'; // constructed to avoid refactoring scripts
  if (_oldKey in merged) {
    merged.maxAssetExposure = merged[_oldKey];
    delete merged[_oldKey];
  }
  return merged;
};

/**
 * Mask a secret for display: first 6 chars + '...' + last 4 chars.
 * @param {string} [secret]
 * @returns {string}
 */
const maskSecret = (secret) => typeof secret === 'string' && secret
  ? `${secret.slice(0, 6)}...${secret.slice(-4)}`
  : '';

/**
 * Detect a previously-masked secret being echoed back by a client
 * (round-trip guard). Real Telegram bot tokens never contain '...'.
 * @param {*} value
 * @returns {boolean}
 */
const isMaskedSecret = (value) => typeof value === 'string' && value.includes('...');

/**
 * Normalize an exchange block to its `{ pairs, ...exchangeLevelFields }` form.
 * If the block is in legacy flat format, synthesizes `pairs[productId]` from
 * the flat fund-level fields. The original block is NOT mutated.
 *
 * @param {Object} exchangeBlock - Raw exchange config block
 * @returns {Object} { pairs: {pair: fundBlock}, ...exchangeLevelFields }
 */
const normalizeExchangeBlock = (exchangeBlock) => {
  if (!exchangeBlock || typeof exchangeBlock !== 'object') {
    return { pairs: {} };
  }
  if (exchangeBlock.pairs && typeof exchangeBlock.pairs === 'object') {
    // Already in nested form — return a copy that also clones each pair block
    // (the comment used to say "shallow copy" but returned the LIVE cached
    // object). loadRawConfig returns the shared _configCache, and callers mutate
    // the normalized result before saveConfig: updateFundConfig replaces
    // pairs[pair] (a one-level pairs clone would suffice) but updateRegimeConfig
    // does `normalized.pairs[pair].regime = merged` IN PLACE — so the inner pair
    // objects must be cloned too, or a saveConfig throw leaves the cache showing
    // the new value while disk doesn't (#113 / review).
    // Tombstoned pairs are filtered out here (the single read chokepoint) but
    // the `deletedPairs` marker list rides along in the spread, so writers that
    // save the normalized block back keep the deletion (#441).
    const deleted = new Set(getDeletedPairs(exchangeBlock));
    const pairsCopy = {};
    for (const [p, block] of Object.entries(exchangeBlock.pairs)) {
      if (deleted.has(p)) continue;
      pairsCopy[p] = (block && typeof block === 'object') ? { ...block } : block;
    }
    return { ...exchangeBlock, pairs: pairsCopy };
  }
  // Legacy flat → synthesize a single-fund pairs map
  const productId = exchangeBlock.productId || DEFAULTS.productId;
  const fundBlock = {};
  const exchangeLevel = {};
  for (const [key, value] of Object.entries(exchangeBlock)) {
    if (EXCHANGE_LEVEL_KEYS.has(key)) {
      exchangeLevel[key] = value;
    } else {
      fundBlock[key] = value;
    }
  }
  return {
    ...exchangeLevel,
    pairs: getDeletedPairs(exchangeBlock).includes(productId)
      ? {}
      : { [productId]: fundBlock },
  };
};

/**
 * Get the default pair for an exchange. For legacy flat config this is the
 * exchange's productId; for nested config it is the first key in `pairs`.
 *
 * @param {string} exchange - Exchange name
 * @returns {string|null} Default pair name, or null if exchange has no funds
 */
const getDefaultPair = (exchange) => {
  const config = loadConfig();
  const block = config.exchanges?.[exchange];
  if (!block) return null;
  // Tombstoned pairs are skipped so a deleted fund can never become an
  // exchange's default (#441). Filtered inline rather than via
  // normalizeExchangeBlock to keep the legacy-flat semantics exactly as they
  // were: a flat block with no productId still resolves to null, not DEFAULTS.
  const deleted = new Set(getDeletedPairs(block));
  if (block.pairs && typeof block.pairs === 'object') {
    const keys = Object.keys(block.pairs).filter((p) => !deleted.has(p));
    return keys.length > 0 ? keys[0] : null;
  }
  return (block.productId && !deleted.has(block.productId)) ? block.productId : null;
};

/**
 * Get all configured funds across all exchanges.
 * @returns {Array<{exchange: string, pair: string}>}
 */
const getConfiguredFunds = () => {
  const config = loadConfig();
  const funds = [];
  for (const [exchange, block] of Object.entries(config.exchanges || {})) {
    const normalized = normalizeExchangeBlock(block);
    for (const pair of Object.keys(normalized.pairs || {})) {
      funds.push({ exchange, pair });
    }
  }
  return funds;
};

/**
 * Get all configured funds for a specific exchange.
 * @param {string} exchange
 * @returns {string[]} List of pair names
 */
const getFundsForExchange = (exchange) => {
  const config = loadConfig();
  const block = config.exchanges?.[exchange];
  if (!block) return [];
  const normalized = normalizeExchangeBlock(block);
  return Object.keys(normalized.pairs || {});
};

// Pair names are identifiers, not filesystem paths. Keep this format check
// alongside the configured-fund lookup so HTTP and IPC callers share one
// definition of an acceptable fund identity.
const PAIR_RE = /^[A-Z0-9]{2,8}([-_][A-Z0-9]{2,8})?$/i;

/**
 * Resolve a requested pair to the exact configured fund key for an exchange.
 * A missing pair keeps the legacy default-fund behavior; supplied pairs must
 * be strings in a supported exchange format and name an existing fund.
 *
 * @param {string} exchange
 * @param {unknown} pair
 * @returns {{ pair: string | null, error: string | null }}
 */
const resolveConfiguredPair = (exchange, pair) => {
  const configuredFunds = getFundsForExchange(exchange);
  if (pair === undefined || pair === null || pair === '') {
    const defaultPair = getDefaultPair(exchange);
    if (!defaultPair || !configuredFunds.includes(defaultPair)) {
      return { pair: null, error: `No configured fund for exchange: ${exchange}` };
    }
    return { pair: defaultPair, error: null };
  }

  if (typeof pair !== 'string' || !PAIR_RE.test(pair)) {
    return { pair: null, error: 'Invalid pair. Expected a configured pair such as BTC-USDC, BTC_USD, or ETHUSD' };
  }

  const normalized = pair.toUpperCase();
  const configuredPair = configuredFunds.find((fund) => fund.toUpperCase() === normalized);
  if (!configuredPair) {
    return { pair: null, error: `Unknown configured fund for ${exchange}: ${normalized}` };
  }
  return { pair: configuredPair, error: null };
};

/**
 * Resolve a possibly-omitted pair to a concrete fund pair, or throw.
 * The single DCA-side "pair or default pair" resolver: an explicit (non-empty)
 * pair wins, else the exchange's default configured pair. It never invents a
 * placeholder name, so a missing fund fails loudly instead of pointing path
 * lookups at a non-existent `data/<exchange>/default`. Does not validate an
 * explicit pair against config (use `resolveConfiguredPair` for untrusted
 * route/IPC input).
 * @param {string} exchange
 * @param {string} [pair]
 * @returns {string}
 * @throws {Error} When no pair is given and the exchange has no default fund
 */
const requireFundPair = (exchange, pair) => {
  const resolved = pair || getDefaultPair(exchange);
  if (!resolved) throw new Error(`No configured fund pair for ${exchange}`);
  return resolved;
};

/**
 * Get the merged configuration for a specific fund (exchange + pair).
 * Resolves the fund's pair-level block, merges with DEFAULTS, and applies
 * interval normalization. If pair is omitted, falls back to the default pair.
 *
 * @param {string} exchange
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {ExchangeConfig} Fund configuration with defaults applied
 */
const getFundConfig = (exchange, pair) => {
  const config = loadConfig();
  const block = config.exchanges?.[exchange] || {};
  const normalized = normalizeExchangeBlock(block);
  const resolvedPair = pair || Object.keys(normalized.pairs || {})[0];
  const fundBlock = normalized.pairs?.[resolvedPair] || {};

  return normalizeIntervalConfig(resolveFundConfig(config.global, fundBlock));
};

/**
 * Get configuration for a specific exchange (returns the default fund's config).
 * Backwards-compat alias retained for legacy callers — new code should use
 * `getFundConfig(exchange, pair)`.
 *
 * @param {string} exchange - Exchange name
 * @returns {ExchangeConfig} Default fund's configuration with defaults applied
 */
const getExchangeConfig = (exchange) => getFundConfig(exchange);

/**
 * Get list of enabled exchanges (any exchange with at least one enabled fund).
 * @returns {string[]} List of enabled exchange names
 */
const getEnabledExchanges = () => {
  const config = loadConfig();
  const enabled = new Set();
  for (const [name, block] of Object.entries(config.exchanges || {})) {
    const normalized = normalizeExchangeBlock(block);
    for (const fund of Object.values(normalized.pairs || {})) {
      if (fund.enabled === true) {
        enabled.add(name);
        break;
      }
    }
  }
  return Array.from(enabled);
};

/**
 * Get list of enabled funds across all exchanges.
 * @returns {Array<{exchange: string, pair: string}>}
 */
const getEnabledFunds = () => {
  const config = loadConfig();
  const funds = [];
  for (const [exchange, block] of Object.entries(config.exchanges || {})) {
    const normalized = normalizeExchangeBlock(block);
    for (const [pair, fundBlock] of Object.entries(normalized.pairs || {})) {
      if (fundBlock.enabled === true) {
        funds.push({ exchange, pair });
      }
    }
  }
  return funds;
};

/**
 * Get list of all configured exchanges
 * @returns {string[]} List of exchange names
 */
const getConfiguredExchanges = () => {
  const config = loadConfig();
  return Object.keys(config.exchanges || {});
};

/**
 * Load → seed/normalize → mutate a single fund block → clear its deletion
 * tombstone → save. The shared write topology behind `updateFundConfig` and
 * `updateRegimeConfig` (issue #689) — before this helper existed the two
 * re-implemented `isNew` / seed-DEFAULTS / `isLegacy && pair === legacyPair` /
 * `normalizeExchangeBlock` independently and had already diverged: only
 * `updateFundConfig` cleared a fund's deletion tombstone (#441), so a regime
 * update on a tombstoned pair wrote into `pairs[pair].regime` while
 * `normalizeExchangeBlock` kept hiding that pair on every read.
 *
 * @param {string} exchange
 * @param {string} pair - Pair name
 * @param {(fundBlock: Object, isNewExchange: boolean) => Object} mutator -
 *   Receives the current fund block (DEFAULTS-seeded when the exchange entry
 *   is brand-new) and returns its full replacement.
 * @returns {MultiExchangeConfig} Updated full configuration
 */
const mutateFundBlock = (exchange, pair, mutator) => mutateConfig((config) => {
  if (!config.exchanges) config.exchanges = {};

  // Seed DEFAULTS for brand-new exchange entries (preserves legacy behavior:
  // updateExchangeConfig('kraken', {...}) used to start from DEFAULTS).
  const isNew = !config.exchanges[exchange];
  const block = isNew ? { ...DEFAULTS } : config.exchanges[exchange];

  // If the block is in legacy flat form AND the target pair is the legacy
  // pair (or no pairs map exists yet), update in place to avoid converting
  // the on-disk schema unnecessarily. Otherwise convert to nested.
  const isLegacy = !block.pairs || typeof block.pairs !== 'object';
  const legacyPair = block.productId || DEFAULTS.productId;

  if (isLegacy && pair === legacyPair) {
    // Update flat fields directly — keep legacy layout
    config.exchanges[exchange] = mutator(block, isNew);
  } else {
    // Convert to nested form (idempotent if already nested)
    const normalized = normalizeExchangeBlock(block);
    const fundBlock = normalized.pairs[pair] || {};
    normalized.pairs[pair] = mutator(fundBlock, isNew);
    config.exchanges[exchange] = normalized;
  }

  // Writing a fund re-establishes it: drop any deletion tombstone so a re-add
  // of a previously removed pair isn't suppressed on the next load (#441).
  config.exchanges[exchange] = clearDeletedPair(config.exchanges[exchange], pair);
});

/**
 * Update fund-level configuration for a specific (exchange, pair).
 * Auto-converts the exchange's block from legacy flat → nested if needed.
 *
 * @param {string} exchange
 * @param {string} pair - Pair name
 * @param {Partial<ExchangeConfig>} updates - Fund-level config updates
 * @returns {MultiExchangeConfig} Updated full configuration
 */
const updateFundConfig = (exchange, pair, updates) => mutateFundBlock(exchange, pair, (block, isNew) => {
  // Defence in depth (#685): a save to an EXISTING fund can never change its
  // traded asset. A brand-new exchange entry has no asset to protect yet
  // (updateExchangeConfig seeds it under the default pair name), so it is exempt;
  // addFund and the config routes validate new funds themselves.
  if (!isNew && updates.productId) {
    const { ok, pairBase, incomingBase } = productIdMatchesPair(pair, updates.productId);
    if (!ok) {
      throw new Error(`productId "${updates.productId}" (${incomingBase}) does not match fund ${exchange}/${pair} (${pairBase}) — a config save cannot change a fund's traded asset`);
    }
  }
  // A regime block in the updates is merged into the stored one: a full save
  // carries only the operator's edits, never engine-owned values such as a
  // take-profit credited maxUsdcDeployed or correction metadata (#1395).
  if (updates.regime) return { ...block, ...updates, regime: { ...(block.regime || {}), ...updates.regime } };
  return { ...block, ...updates };
});

/**
 * Update configuration for a specific exchange (legacy single-fund alias).
 * Updates the exchange's default fund. New code should use updateFundConfig.
 *
 * @param {string} exchange - Exchange name
 * @param {Partial<ExchangeConfig>} updates - Configuration updates
 * @returns {MultiExchangeConfig} Updated full configuration
 */
const updateExchangeConfig = (exchange, updates) => {
  const pair = getDefaultPair(exchange) || DEFAULTS.productId;
  return updateFundConfig(exchange, pair, updates);
};

/**
 * Add a new fund (exchange + pair). The exchange must already exist (i.e.
 * an adapter is configured for it). Refuses to overwrite an existing fund.
 *
 * @param {string} exchange
 * @param {string} pair
 * @param {Partial<ExchangeConfig>} initialConfig - Initial fund config (productId, enabled, dryRun, etc.)
 * @returns {MultiExchangeConfig} Updated full configuration
 * @throws {Error} If the exchange is unknown or the fund already exists
 */
const addFund = (exchange, pair, initialConfig = {}) => {
  if (!exchange || typeof exchange !== 'string') {
    throw new Error('exchange is required');
  }
  if (!pair || typeof pair !== 'string') {
    throw new Error('pair is required');
  }
  // Accept three formats:
  //   BASE-QUOTE (Coinbase, e.g. BTC-USDC)
  //   BASE_QUOTE (Crypto.com, e.g. BTC_USD)
  //   BASEQUOTE  (Gemini, e.g. BTCUSD)
  // The actual product validity is checked downstream via adapter.getProductDetails.
  if (!/^[A-Z0-9]{2,8}([-_][A-Z0-9]{2,8})?$/.test(pair)) {
    throw new Error(`Invalid pair format: ${pair} (expected e.g. BTC-USDC, ETHUSD, BTC_USD)`);
  }
  const existing = getFundsForExchange(exchange);
  if (existing.includes(pair)) {
    throw new Error(`Fund ${exchange}/${pair} already exists`);
  }

  // Removing a fund deliberately preserves its financial history. Refuse to
  // reuse that identity while durable fund state remains, even for callers
  // that bypass the HTTP route. Operational files such as chart buffers and
  // placement intents do not carry the retired fund's accounting state.
  const stateConflict = getFundStateConflict(exchange, pair);
  if (stateConflict) throw stateConflict;

  // Defensive invariant: a fund's pair IS its identity, so a supplied
  // productId must trade the same base asset (quote-only differences, e.g.
  // USD -> USDC, are fine). POST /api/:exchange/funds already enforces this
  // at the request boundary, but that's an easy check to route around —
  // this repeats it here so no other caller can recreate the mismatch.
  if (initialConfig.productId !== undefined && initialConfig.productId !== null) {
    if (typeof initialConfig.productId !== 'string' || !initialConfig.productId) {
      throw new Error('productId must be a non-empty string');
    }
    const { ok, pairBase, incomingBase } = productIdMatchesPair(pair, initialConfig.productId);
    if (!ok) {
      throw new Error(`productId "${initialConfig.productId}" (${incomingBase}) does not match fund ${exchange}/${pair} (${pairBase}); a fund's traded asset must match its pair`);
    }
  }

  // Build the new fund block
  const fundBlock = {
    enabled: false,         // safer default — operator must explicitly enable
    dryRun: true,           // safer default
    productId: pair,        // pair IS the productId
    ...initialConfig,
  };

  return updateFundConfig(exchange, pair, fundBlock);
};

/**
 * Remove a fund (exchange + pair). Refuses to remove the last remaining fund
 * on an exchange — at least one fund must remain. Use this only after the
 * fund has been closed (lifecycle = closed) and its on-disk state archived
 * elsewhere; this function only mutates config, not state files.
 *
 * @param {string} exchange
 * @param {string} pair
 * @returns {MultiExchangeConfig} Updated full configuration
 */
const removeFund = (exchange, pair) => mutateConfig((config) => {
  const block = config.exchanges?.[exchange];
  if (!block) {
    throw new Error(`Exchange ${exchange} not found`);
  }

  // Checked against the config re-read under the lock (#1396), not a
  // separate cached read, so a concurrent removal can't empty the exchange.
  const normalized = normalizeExchangeBlock(block);
  const existing = Object.keys(normalized.pairs || {});
  if (!existing.includes(pair)) {
    throw new Error(`Fund ${exchange}/${pair} not found`);
  }
  if (existing.length === 1) {
    throw new Error(`Cannot remove the last remaining fund on ${exchange}`);
  }

  delete normalized.pairs[pair];
  // Deleting the key is not enough on its own: saveConfig persists only the
  // diff against the base config.json, so a pair defined there would re-merge
  // on the next load. Record an explicit tombstone (#441).
  normalized[DELETED_PAIRS_KEY] = [...new Set([...getDeletedPairs(normalized), pair])];
  config.exchanges[exchange] = normalized;
});

/**
 * Update global configuration
 * @param {Partial<GlobalConfig>} updates - Global configuration updates
 * @returns {MultiExchangeConfig} Updated full configuration
 */
const updateGlobalConfig = (updates) => mutateConfig((config) => {
  config.global = {
    ...config.global,
    ...updates,
  };
});

/**
 * Guard shared by every explicit-pair fund writer (issue #689): a caller that
 * resolves `pair` first (as every current caller does — see
 * `resolveConfiguredPair`) can never trip this, but a bare `undefined` no
 * longer silently falls through to a 2-arg legacy-dispatch interpretation —
 * it throws immediately instead of writing the wrong fund or dropping the
 * update on the floor.
 * @param {string} fnName - Name to quote in the thrown message
 * @param {unknown} pair
 * @throws {TypeError} When `pair` is not a non-empty string
 */
const requirePairString = (fnName, pair) => {
  if (typeof pair !== 'string' || !pair) {
    throw new TypeError(`${fnName} requires a non-empty string pair — got ${JSON.stringify(pair)}. Use the exchange-level alias for the default fund instead.`);
  }
};

/**
 * Enable or disable a specific fund.
 * @param {string} exchange - Exchange name
 * @param {string} pair - Pair name
 * @param {boolean} enabled
 * @returns {MultiExchangeConfig} Updated configuration
 * @throws {TypeError} When `pair` is not a non-empty string
 */
const setFundEnabled = (exchange, pair, enabled) => {
  requirePairString('setFundEnabled', pair);
  return updateFundConfig(exchange, pair, { enabled });
};

/**
 * Enable or disable the default fund of an exchange (legacy single-fund alias).
 * @param {string} exchange - Exchange name
 * @param {boolean} enabled
 * @returns {MultiExchangeConfig} Updated configuration
 */
const setExchangeEnabled = (exchange, enabled) => updateExchangeConfig(exchange, { enabled });

/**
 * Set dry-run mode for a specific fund.
 * @param {string} exchange - Exchange name
 * @param {string} pair - Pair name
 * @param {boolean} dryRun
 * @returns {MultiExchangeConfig} Updated configuration
 * @throws {TypeError} When `pair` is not a non-empty string
 */
const setFundDryRun = (exchange, pair, dryRun) => {
  requirePairString('setFundDryRun', pair);
  return updateFundConfig(exchange, pair, { dryRun });
};

/**
 * Set dry-run mode for the default fund of an exchange (legacy single-fund alias).
 * @param {string} exchange - Exchange name
 * @param {boolean} dryRun
 * @returns {MultiExchangeConfig} Updated configuration
 */
const setExchangeDryRun = (exchange, dryRun) => updateExchangeConfig(exchange, { dryRun });

/**
 * Get global configuration
 * @returns {GlobalConfig} Global configuration
 */
const getGlobalConfig = () => {
  const config = loadConfig();
  return {
    ...GLOBAL_DEFAULTS,
    ...config.global,
  };
};

/**
 * Get regime strategy configuration for a specific fund (exchange + pair).
 * If pair is omitted, falls back to the exchange's default fund.
 *
 * @param {string} exchange - Exchange name
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {RegimeStrategyConfig} Regime configuration with defaults applied
 */
const getRegimeConfig = (exchange, pair) => {
  const config = loadConfig();
  const block = config.exchanges?.[exchange] || {};
  const normalized = normalizeExchangeBlock(block);
  const resolvedPair = pair || Object.keys(normalized.pairs || {})[0];
  return resolveRegimeConfig(normalized.pairs?.[resolvedPair]);
};

/**
 * Update regime configuration for a specific fund (exchange + pair).
 *
 * Explicit 3-arg signature only (issue #689) — the old `typeof pairOrUpdates
 * === 'string'` overload let an unresolved `pair` (e.g. `undefined`) silently
 * fall through to the legacy 2-arg interpretation, which read `updates` from
 * the wrong argument and wrote to the wrong fund. Every current caller
 * already resolves `pair` first (`resolvePairParam`/`resolveConfiguredPair`),
 * so this only turns a latent trap for a future caller into an immediate
 * `TypeError`. Use `updateExchangeRegimeConfig` for the legacy default-fund
 * form.
 *
 * @param {string} exchange - Exchange name
 * @param {string} pair - Pair name
 * @param {Partial<RegimeStrategyConfig>} updates - Regime config updates
 * @returns {MultiExchangeConfig} Updated full configuration
 * @throws {TypeError} When `pair` is not a non-empty string
 */
const updateRegimeConfig = (exchange, pair, updates) => {
  requirePairString('updateRegimeConfig', pair);
  return mutateFundBlock(exchange, pair, (block) => ({
    ...block,
    regime: { ...(block.regime || {}), ...(updates || {}) },
  }));
};

/**
 * Update regime configuration for the default fund of an exchange (legacy
 * single-fund alias). New code should resolve a pair and call
 * `updateRegimeConfig` directly.
 *
 * @param {string} exchange - Exchange name
 * @param {Partial<RegimeStrategyConfig>} updates - Regime config updates
 * @returns {MultiExchangeConfig} Updated full configuration
 */
const updateExchangeRegimeConfig = (exchange, updates) => (
  updateRegimeConfig(exchange, getDefaultPair(exchange) || DEFAULTS.productId, updates)
);

/**
 * Backward-compatible re-export. `REGIME_FIELD_RULES`, `hasRegimeFieldTypes`,
 * and the definition of `validateRegimeConfig` itself now live in
 * `config-validator.js` (issue #727) — that module already requires several
 * of THIS module's other exports (REGIME_DEFAULTS, BACKUP_INTERVAL_BOUNDS,
 * …), so requiring it back here at module-load time would form a genuine
 * circular require; `getConfigValidator()` (defined above) defers the
 * require until this wrapper actually runs, the same pattern
 * `getConfigSnapshot()` uses for the config-snapshot.js back-edge.
 * @param {unknown} config - Untrusted regime config to validate
 * @returns {import('./types').RegimeValidationResult}
 */
const validateRegimeConfig = (config) => getConfigValidator().validateRegimeConfig(config);

// Domain factories have no runtime import of this facade. All writes retain the
// same mutateConfig closure, so settings share fund writes' lock and fresh read.
const { getNotificationConfig, updateNotificationConfig } = createNotificationSettings({ loadConfig, mutateConfig });
const { getAggressivenessPresets, updateAggressivenessPresets } = createAggressivenessSettings({ loadConfig, mutateConfig, computeDiff, configLogger });
const { getBackupConfig, updateBackupConfig } = createBackupSettings({ loadConfig, mutateConfig, globalDefaults: GLOBAL_DEFAULTS });
const { getSentinelConfig, updateSentinelConfig } = createSentinelSettings({ loadConfig, mutateConfig });
const { getUpDownConfig, setUpDownPriceSource } = createUpDownSettings({ loadConfig, mutateConfig });
const { getArbitrageConfig, updateArbitrageConfig } = createArbitrageSettings({ loadConfig, mutateConfig });

const initializeConfigBase = () => {
  const result = reconcileBaseConfig({ dataDir: pathsModule.DATA_DIR, baseConfigFile: resolveBaseConfigFile(), logger: configLogger });
  if (result.pins.length) invalidateConfigCache();
  return result;
};

module.exports = {
  initializeConfigBase,
  BACKUP_INTERVAL_BOUNDS,
  loadConfig,
  saveConfig,
  mutateConfig,
  loadRawConfig,
  invalidateConfigCache,
  _resetConfigCacheForTests,
  getExchangeConfig,
  getEnabledExchanges,
  getConfiguredExchanges,
  updateExchangeConfig,
  updateGlobalConfig,
  setExchangeEnabled,
  setExchangeDryRun,
  setFundEnabled,
  setFundDryRun,
  getGlobalConfig,
  isMultiExchangeConfig,
  normalizeToMultiExchange,
  // Multi-pair (fund) helpers
  normalizeExchangeBlock,
  getDefaultPair,
  getConfiguredFunds,
  getFundsForExchange,
  resolveConfiguredPair,
  requireFundPair,
  getEnabledFunds,
  getFundConfig,
  updateFundConfig,
  addFund,
  removeFund,
  // Regime strategy
  getRegimeConfig,
  updateRegimeConfig,
  updateExchangeRegimeConfig,
  validateRegimeConfig,
  // Notifications
  getNotificationConfig,
  updateNotificationConfig,
  // Aggressiveness presets
  getAggressivenessPresets,
  updateAggressivenessPresets,
  DEFAULT_AGGRESSIVENESS_PRESETS,
  // Backups
  getBackupConfig,
  updateBackupConfig,
  // UpDown
  getUpDownConfig,
  setUpDownPriceSource,
  UPDOWN_PRICE_SOURCES,
  UPDOWN_DEFAULTS,
  // Sentinel
  getSentinelConfig,
  updateSentinelConfig,
  SENTINEL_DEFAULTS,
  SENTINEL_POLL_INTERVAL_BOUNDS,
  SENTINEL_MAX_ALERTS_BOUNDS,
  // Cross-pair arbitrage monitor
  getArbitrageConfig,
  updateArbitrageConfig,
  ARBITRAGE_DEFAULTS,
  DEFAULTS,
  GLOBAL_DEFAULTS,
  REGIME_DEFAULTS,
  MERGE_PROXIMITY_BOUNDS,
  NOTIFICATION_DEFAULTS,
  // Currency parsing
  getBaseCurrency,
  getQuoteCurrency,
  productIdMatchesPair,
  getFundStateConflict,
  USER_CONFIG_FILE,
  deepMerge,
  writeUserConfigFile,
  resolveBaseConfigFile,
  // Secret handling
  GLOBAL_KEYS_EXCLUDED_FROM_FUND_CONFIG,
  maskSecret,
  isMaskedSecret,
  // Internal helpers exported ONLY so config-snapshot.js (issue #727) can
  // build its own snapshot/reconstruct logic without duplicating them. Not
  // part of the documented public API.
  computeDiff,
  resolveFundConfig,
  resolveRegimeConfig,
  DELETED_PAIRS_KEY,
  PAIR_RE,
  // Backward-compatible re-exports — actual definitions now live in
  // config-snapshot.js (issue #727). Lazy (via getConfigSnapshot()) so this
  // module never forms a module-load-time circular require with
  // config-snapshot.js, which requires DEFAULTS/REGIME_DEFAULTS/
  // resolveFundConfig/etc. back from this module at ITS top level.
  buildConfigSnapshot: (...args) => getConfigSnapshot().buildConfigSnapshot(...args),
  validateConfigSnapshot: (...args) => getConfigSnapshot().validateConfigSnapshot(...args),
  reconstructConfigOverride: (...args) => getConfigSnapshot().reconstructConfigOverride(...args),
  diffSnapshotAgainstConfig: (...args) => getConfigSnapshot().diffSnapshotAgainstConfig(...args),
  get CONFIG_SNAPSHOT_VERSION() { return getConfigSnapshot().CONFIG_SNAPSHOT_VERSION; },
  get CONFIG_SNAPSHOT_FIELD_REVISION() { return getConfigSnapshot().CONFIG_SNAPSHOT_FIELD_REVISION; },
  // Exported so a test can assert the field revision still matches the
  // allowlists it describes (#567).
  get SNAPSHOT_FUND_KEYS() { return getConfigSnapshot().SNAPSHOT_FUND_KEYS; },
  get SNAPSHOT_REGIME_KEYS() { return getConfigSnapshot().SNAPSHOT_REGIME_KEYS; },
  get SNAPSHOT_GLOBAL_KEYS() { return getConfigSnapshot().SNAPSHOT_GLOBAL_KEYS; },
};
