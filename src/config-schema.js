// @ts-check
/** Pure configuration defaults and transformations shared by readers, validators and backups. */

/**
 * @typedef {import('./types').ExchangeConfig} ExchangeConfig
 * @typedef {import('./types').MultiExchangeConfig} MultiExchangeConfig
 * @typedef {import('./types').RegimeStrategyConfig} RegimeStrategyConfig
 */

const DEFAULT_MAX_USDC_DEPLOYED = 10000;
const MERGE_PROXIMITY_BOUNDS = { min: 0.25, max: 3.0, default: 1.0 };

// Fund identifiers use uppercase on creation; lookups also accept lowercase.
const STRICT_PAIR_RE = /^[A-Z0-9]{2,8}([-_][A-Z0-9]{2,8})?$/;
const PAIR_RE = new RegExp(STRICT_PAIR_RE, 'i');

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

/** Global default configuration. */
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
 * @param {Record<string, any>} config - Single-exchange configuration
 * @returns {MultiExchangeConfig} Multi-exchange configuration
 */
const normalizeToMultiExchange = (config) => {
  if (isMultiExchangeConfig(config)) {
    return /** @type {MultiExchangeConfig} */ (config);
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

/** Credential-bearing global sections stay on the destination during restore. */
const GLOBAL_SECRET_KEYS = Object.freeze(['notifications', 'sentinel']);

/** Global-only sections that portable backups carry. */
const GLOBAL_PORTABLE_SECTION_KEYS = Object.freeze(['backup', 'aggressivenessPresets', 'updown', 'arbitrage']);

/** Global-only sections stay out of fund configs, which API routes can return verbatim. */
const GLOBAL_KEYS_EXCLUDED_FROM_FUND_CONFIG = Object.freeze([
  ...GLOBAL_SECRET_KEYS,
  ...GLOBAL_PORTABLE_SECTION_KEYS,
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
 * @returns {ExchangeConfig} Effective fund settings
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

module.exports = {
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
  DEFAULT_MAX_USDC_DEPLOYED,
};
