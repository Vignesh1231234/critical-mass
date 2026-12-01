// @ts-check
/**
 * Configuration Utilities
 *
 * Handles loading, validation, and normalization of multi-exchange configuration.
 * Supports backward compatibility with single-exchange config format.
 */

const { DEFAULT_AGGRESSIVENESS_PRESETS } = require('./regime-preset-contract');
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
const { createContextLogger } = require('./logger');
const { getRetainedFundStateConflict } = require('./fund-state-conflict');
const configReader = require('./config-reader');
const { validateRegimeConfig } = require('./config-validator');
const {
  USER_CONFIG_FILE,
  getUserConfigFile,
  resolveBaseConfigFile,
  invalidateConfigCache,
  _resetConfigCacheForTests,
} = configReader;
const {
  DEFAULTS,
  REGIME_DEFAULTS,
  GLOBAL_DEFAULTS,
  EXCHANGE_LEVEL_KEYS,
  DELETED_PAIRS_KEY,
  PAIR_RE,
  STRICT_PAIR_RE,
  GLOBAL_SECRET_KEYS,
  GLOBAL_PORTABLE_SECTION_KEYS,
  GLOBAL_KEYS_EXCLUDED_FROM_FUND_CONFIG,
  omitExcludedGlobals,
  deepMerge,
  computeDiff,
  isMultiExchangeConfig,
  normalizeToMultiExchange,
  normalizeExchangeBlock,
  resolveFundConfig,
  resolveRegimeConfig,
  getBaseCurrency,
  getQuoteCurrency,
  productIdMatchesPair,
  getDeletedPairs,
  clearDeletedPair,
  maskSecret,
  isMaskedSecret,
  MERGE_PROXIMITY_BOUNDS,
} = require('./config-schema');

const configLogger = createContextLogger({ module: 'config-utils' });

/**
 * @param {ReturnType<typeof jsonReadError>} diagnostic
 * @param {string} configFile
 */
const reportReloadFailure = (diagnostic, configFile) => {
  configLogger.warn(`⚠️ [config] reload failed (${diagnostic.message}) — STILL USING LAST-GOOD CONFIG; repair ${configFile}`, {
    error: diagnostic.message,
    code: diagnostic.code,
    configFile,
    usingLastGoodConfig: true,
  });
};

const loadRawConfig = () => configReader.loadRawConfig({ onReloadFailed: reportReloadFailure });

/** @param {string} exchange */
const getDefaultPair = (exchange) => configReader.getDefaultPair(exchange, reportReloadFailure);

/**
 * @typedef {import('./types').ExchangeConfig} ExchangeConfig
 * @typedef {import('./types').GlobalConfig} GlobalConfig
 * @typedef {import('./types').MultiExchangeConfig} MultiExchangeConfig
 * @typedef {import('./types').RegimeStrategyConfig} RegimeStrategyConfig
 */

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
  invalidateConfigCache();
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

/** Load a fresh deep clone for callers to edit without affecting the shared cache. */
const loadConfig = () => configReader.loadConfig({ onReloadFailed: reportReloadFailure });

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
  const config = configReader.loadConfig({ fresh: true });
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

/**
 * Check for retained state before reusing a removed fund's identity.
 * @param {string} exchange
 * @param {string} pair
 */
const getFundStateConflict = (exchange, pair) => {
  // Leave configured duplicates and malformed identities to addFund.
  if (getFundsForExchange(exchange).includes(pair) || !STRICT_PAIR_RE.test(pair)) return null;
  return getRetainedFundStateConflict(exchange, pair);
};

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
  if (!STRICT_PAIR_RE.test(pair)) {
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

// Settings share fund writes' lock and fresh read through mutateConfig.
const { getNotificationConfig, updateNotificationConfig } = createNotificationSettings({ loadConfig, mutateConfig });
const { getAggressivenessPresets, updateAggressivenessPresets } = createAggressivenessSettings({
  loadConfig, mutateConfig, computeDiff, configLogger, validateRegimeConfig,
});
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
  // Global section classification
  GLOBAL_SECRET_KEYS,
  GLOBAL_PORTABLE_SECTION_KEYS,
  GLOBAL_KEYS_EXCLUDED_FROM_FUND_CONFIG,
  // Secret handling
  maskSecret,
  isMaskedSecret,
  computeDiff,
  resolveFundConfig,
  resolveRegimeConfig,
  DELETED_PAIRS_KEY,
  EXCHANGE_LEVEL_KEYS,
  getDeletedPairs,
  clearDeletedPair,
  omitExcludedGlobals,
  PAIR_RE,
  STRICT_PAIR_RE,
};
