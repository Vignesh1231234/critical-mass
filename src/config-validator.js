// @ts-check
/**
 * Configuration update validation with schema-based whitelisting.
 * Prevents arbitrary field injection from `{ ...config, ...req.body }`.
 */

const { validateConfigUpdate } = require('./config-validation');
const { DEFAULT_AGGRESSIVENESS_PRESETS, PRESET_FIELD_RULES, LEGACY_PRESET_FIELD_RULES } = require('./regime-preset-contract');
const { BASE_SIZE_USDC_BOUNDS, MAX_USDC_DEPLOYED_MIN } = require('./regime-sizing-contract');
const { REGIME_DEFAULTS } = require('./config-schema');
const { NOTIFICATION_DEFAULTS } = require('./config-settings/notification');
const { BACKUP_INTERVAL_BOUNDS } = require('./config-settings/backup');
const { SENTINEL_POLL_INTERVAL_BOUNDS, SENTINEL_MAX_ALERTS_BOUNDS } = require('./config-settings/sentinel');
const { UPDOWN_PRICE_SOURCES } = require('./config-settings/updown');

/** @typedef {import('./types').RegimeStrategyConfig} RegimeStrategyConfig */

const REGIME_ALLOWED_KEYS = new Set(Object.keys(REGIME_DEFAULTS));
// Node schedules out-of-range timer delays at 1 ms.
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const POSITIVE_TIMER_RULE = { type: 'number', min: 1, max: MAX_TIMER_DELAY_MS, integer: true };

/** Primitive contract for every supported regime setting; preset bounds stay shared. */
const REGIME_FIELD_RULES = {
  enabled: { type: 'boolean' },
  aggressiveness: { type: 'string', enum: Object.keys(DEFAULT_AGGRESSIVENESS_PRESETS) },
  atrPeriod: { type: 'number', min: 5, max: 30 },
  momentumMult: { type: 'number', min: 1, max: 2.5 },
  volExpansionMult: { type: 'number', min: 1.2, max: 2 },
  volContractionMult: { type: 'number', min: 0.5, max: 3 },
  vwapPeriodHours: { type: 'number', min: 1, max: 168 },
  trendConfirmationPeriods: { type: 'number', min: 1, max: 100, integer: true },
  minOrderSizeUsdc: { type: 'number', min: 1, max: 100 },
  baseSizeUsdc: { type: 'number', ...BASE_SIZE_USDC_BOUNDS },
  harvestScale: { type: 'number', min: 0, max: 10 },
  cycleResetHours: { type: 'number', min: 0, max: 720 },
  liquidityFactorCap: { type: 'number', min: 1, max: 10 },
  divergenceScalePct: { type: 'number', min: 0.5, max: 20 },
  tpMult: { type: 'number', min: 0.1, max: 10 },
  tpMinPercent: { type: 'number', min: 0.01, max: 10 },
  tpMaxPercent: { type: 'number', min: 0.1, max: 50 },
  tpUpdateThresholdPct: { type: 'number', min: 0.01, max: 50 },
  holdbackRatio: { type: 'number', min: 0, max: 1 },
  celestialEnabled: { type: 'boolean' },
  maxCelestialBodies: { type: 'number', min: 1, max: 1000, integer: true },
  tpAutoManaged: { type: 'boolean' },
  tpEvaluationCycles: { type: 'number', min: 1, max: 100 },
  tpEvaluationMaxHours: { type: 'number', min: 1, max: 168 },
  tpMinSampleSize: { type: 'number', min: 3, max: 100 },
  tpAbsoluteMin: { type: 'number', min: 0.01, max: 1 },
  tpAbsoluteMax: { type: 'number', min: 1, max: 10 },
  tpMaxChangePercent: { type: 'number', min: 5, max: 50 },
  sizeAutoManaged: { type: 'boolean' },
  sizeEvaluationCycles: { type: 'number', min: 1, max: 100 },
  sizeEvaluationMaxHours: { type: 'number', min: 1, max: 168 },
  sizeMinSampleSize: { type: 'number', min: 1, max: 50 },
  sizeAbsoluteMinBase: { type: 'number', min: 1, max: 100 },
  sizeAbsoluteMaxBase: { type: 'number', min: 50, max: 2000 },
  sizeTargetUtilization: { type: 'number', min: 0.5, max: 0.99 },
  sizeMaxChangePercent: { type: 'number', min: 5, max: 50 },
  sizeAutoCycleBuys: { type: 'boolean' },
  sizeMinCycleBuys: { type: 'number', min: 5, max: 50 },
  sizeMaxCycleBuys: { type: 'number', min: 20, max: 200 },
  maxAssetExposure: { type: 'number', min: 0.01, max: 10, allowZero: true },
  depositedCapital: { type: 'number', min: 100, max: Number.MAX_VALUE, allowZero: true },
  maxUsdcDeployed: { type: 'number', min: MAX_USDC_DEPLOYED_MIN, max: Number.MAX_VALUE },
  maxDrawdownPercent: { type: 'number', min: 0, max: 100, exclusiveMin: true },
  drawdownResetHours: { type: 'number', min: 0, max: 720 },
  entryMaxRetries: { type: 'number', min: 0, max: 20, integer: true },
  cancelRateLimitMs: { type: 'number', min: 0, max: MAX_TIMER_DELAY_MS, integer: true },
  staleDataMs: POSITIVE_TIMER_RULE,
  staleOrdersMs: POSITIVE_TIMER_RULE,
  maxRestErrors: { type: 'number', min: 1, max: 100, integer: true },
  maxRateLimits: { type: 'number', min: 1, max: 100, integer: true },
  maxLatencyMs: POSITIVE_TIMER_RULE,
  safeRecoveryMs: POSITIVE_TIMER_RULE,
  wsConnectGraceMs: POSITIVE_TIMER_RULE,
  maxOpenOrders: { type: 'number', min: 1, max: 1000, integer: true },
  reconcileIntervalMs: { type: 'number', min: 5_000, max: MAX_TIMER_DELAY_MS, integer: true },
  fillDriftSweepMs: { type: 'number', min: 60_000, max: MAX_TIMER_DELAY_MS, integer: true, allowZero: true },
  maxSpreadBps: { type: 'number', min: 1, max: 10_000 },
  spreadPauseMs: POSITIVE_TIMER_RULE,
  minDepthUsdc: { type: 'number', min: 0, max: 10_000_000 },
  depthPauseMs: POSITIVE_TIMER_RULE,
  flashMoveMult: { type: 'number', min: 1, max: 20 },
  flashCooldownMs: POSITIVE_TIMER_RULE,
  cancelEntriesOnFlash: { type: 'boolean' },
  macroEnabled: { type: 'boolean' },
  macroUpdateIntervalMs: { type: 'number', min: 60_000, max: 600_000 },
  macroHysteresis: { type: 'number', min: 0, max: 20 },
  macroAccumulationThreshold: { type: 'number', min: -100, max: 100 },
  macroDeclineThreshold: { type: 'number', min: -100, max: 100 },
  macroMarkupThreshold: { type: 'number', min: -100, max: 100 },
  macroAccumulationSizeMult: { type: 'number', min: 0.1, max: 3, allowZero: true },
  macroAccumulationTpMult: { type: 'number', min: 0.1, max: 3 },
  macroAccumulationOffsetMult: { type: 'number', min: 0.1, max: 3 },
  macroMarkupSizeMult: { type: 'number', min: 0.1, max: 3, allowZero: true },
  macroMarkupTpMult: { type: 'number', min: 0.1, max: 3 },
  macroMarkupOffsetMult: { type: 'number', min: 0.1, max: 3 },
  macroDeclineSizeMult: { type: 'number', min: 0.1, max: 3, allowZero: true },
  macroDeclineTpMult: { type: 'number', min: 0.1, max: 3 },
  macroDeclineOffsetMult: { type: 'number', min: 0.1, max: 3 },
  longTermBiasEnabled: { type: 'boolean' },
  longTermLookbackDays: { type: 'number', min: 30, max: 1825, integer: true },
  longTermUpdateIntervalMs: { type: 'number', min: 60_000, max: MAX_TIMER_DELAY_MS, integer: true },
  autoAggressivenessEnabled: { type: 'boolean' },
  autoAggressivenessMinMult: { type: 'number', min: 0.1, max: 3 },
  autoAggressivenessMaxMult: { type: 'number', min: 0.1, max: 3 },
  autoAggressivenessGovernorStart: { type: 'number', min: 0, max: 1 },
  autoAggressivenessGovernorEnd: { type: 'number', min: 0, max: 1 },
  aggressivenessSuggestionHours: { type: 'number', min: 0.01, max: 720 },
  entryMode: { type: 'string', enum: ['reactive', 'ladder'] },
  ladderMaxAthDropPct: { type: 'number', min: 10, max: 95 },
  ladderSpacingMode: { type: 'string', enum: ['linear', 'sqrt', 'exponential'] },
  ladderSizeMode: { type: 'string', enum: ['flat', 'linear', 'sqrt', 'fibonacci'] },
  ladderAutoSwitch: { type: 'boolean' },
  ladderAutoSwitchVolMult: { type: 'number', min: 1, max: 10 },
  ladderMinSpacingPct: { type: 'number', min: 0.01, max: 5 },
  ...PRESET_FIELD_RULES,
};

// Each pair defines both its ordering constraint and which current value
// must accompany a one-sided update.
const REGIME_CROSS_FIELD_PARTNERS = /** @type {const} */ ([
  ['tpMinPercent', '<', 'tpMaxPercent'],
  ['minIntervalMs', '<=', 'maxIntervalMs'],
  ['tpAbsoluteMin', '<', 'tpAbsoluteMax'],
  ['sizeAbsoluteMinBase', '<=', 'sizeAbsoluteMaxBase'],
  ['sizeMinCycleBuys', '<=', 'sizeMaxCycleBuys'],
  ['macroDeclineThreshold', '<', 'macroAccumulationThreshold'],
  ['macroAccumulationThreshold', '<', 'macroMarkupThreshold'],
  ['autoAggressivenessMinMult', '<=', 'autoAggressivenessMaxMult'],
  ['autoAggressivenessGovernorStart', '<', 'autoAggressivenessGovernorEnd'],
]);

/**
 * Validate regime strategy configuration.
 * @param {unknown} config - Untrusted regime config to validate
 * @returns {import('./types').RegimeValidationResult}
 */
const validateRegimeConfig = (config) => {
  const { errors, value } = validateConfigUpdate(REGIME_FIELD_RULES, config);
  if (errors.length > 0) return { valid: false, errors };

  for (const [lowerKey, operator, upperKey] of REGIME_CROSS_FIELD_PARTNERS) {
    const lower = value[lowerKey];
    const upper = value[upperKey];
    if (lower === undefined || upper === undefined) continue;
    if (operator === '<' && lower >= upper) {
      errors.push(`${lowerKey} must be less than ${upperKey}`);
    } else if (operator === '<=' && lower > upper) {
      errors.push(`${lowerKey} must not exceed ${upperKey}`);
    }
  }

  return errors.length > 0
    ? { valid: false, errors }
    : { valid: true, errors: [], value: /** @type {Partial<RegimeStrategyConfig>} */ (config) };
};

/**
 * Drop stale or unknown regime fields while preserving the known subset.
 * Config editors round-trip stored objects, so unknown keys are ignored rather
 * than making an otherwise valid fund permanently unsaveable.
 * @param {unknown} update
 * @returns {{ value: Record<string, unknown>, droppedKeys: string[] }}
 */
const sanitizeRegimeConfig = (update) => {
  if (typeof update !== 'object' || update === null || Array.isArray(update)) {
    return { value: {}, droppedKeys: [] };
  }

  /** @type {Record<string, unknown>} */
  const value = {};
  const droppedKeys = [];
  for (const [key, fieldValue] of Object.entries(update)) {
    if (REGIME_ALLOWED_KEYS.has(key)) value[key] = fieldValue;
    else droppedKeys.push(key);
  }
  return { value, droppedKeys };
};

/**
 * Sanitize + value-validate a nested `regime` config update in one shared step.
 * Every entry point that can persist into `regime.*` — the dedicated
 * `PUT /api/:exchange/regime/config`, the full-config `PUT /api/:exchange/config`
 * and fund creation's regime seed — must route
 * through this before persistence or IPC. Without it, a value rejected by one
 * save surface (e.g. `maxDrawdownPercent: 999`, outside the documented 0-100
 * range) could still be persisted and forwarded to the live engine through
 * another, defeating a safety limit it's supposed to enforce (issue #452).
 *
 * Unknown keys are DROPPED, not rejected — `sanitizeRegimeConfig`'s documented
 * round-trip contract, which keeps a fund whose stored regime block carries a
 * stale/removed key permanently saveable. Known values are then checked with
 * `validateRegimeConfig`, filling in `currentConfig`'s value for any
 * cross-field partner this update didn't touch, so partial updates are
 * validated against the fund's real current state.
 *
 * @param {unknown} rawUpdate - Untrusted nested regime object from a request body
 * @param {Object} [currentConfig] - The fund's current (defaults-merged) regime config, for cross-field checks
 * @returns {import('./types').RegimeValidationResult & {droppedKeys: string[]}}
 */
const validateAndSanitizeRegimeConfig = (rawUpdate, currentConfig = {}) => {
  if (typeof rawUpdate !== 'object' || rawUpdate === null || Array.isArray(rawUpdate)) {
    return { valid: false, errors: ['regime update must be an object'], droppedKeys: [] };
  }
  const { value, droppedKeys } = sanitizeRegimeConfig(rawUpdate);

  const validationSubset = { ...value };
  for (const [lowerKey, , upperKey] of REGIME_CROSS_FIELD_PARTNERS) {
    if (Object.hasOwn(value, lowerKey) && !Object.hasOwn(value, upperKey) && currentConfig?.[upperKey] !== undefined) {
      validationSubset[upperKey] = currentConfig[upperKey];
    }
    if (Object.hasOwn(value, upperKey) && !Object.hasOwn(value, lowerKey) && currentConfig?.[lowerKey] !== undefined) {
      validationSubset[lowerKey] = currentConfig[lowerKey];
    }
  }
  const result = validateRegimeConfig(validationSubset);
  if (result.valid === false) return { ...result, droppedKeys };

  // Partners are validation context, not requested updates.
  for (const key of Object.keys(result.value)) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) delete result.value[key];
  }
  return { ...result, droppedKeys };
};

// ── Exchange config schema ───────────────────────────────────────
const EXCHANGE_CONFIG_SCHEMA = {
  enabled: { type: 'boolean' },
  dryRun: { type: 'boolean' },
  productId: { type: 'string' },
  dcaStrategy: { type: 'string', enum: ['fixed', 'fibonacci'] },
  intervalType: { type: 'string' },
  amount: { type: 'number', min: 0 },
  totalAllocation: { type: 'number', min: 0 },
  intervalsToSpread: { type: 'number', min: 1 },
  sellMarkupPercent: { type: 'number', min: 0 },
  holdbackPercent: { type: 'number', min: 0, max: 100 },
  minOrderSize: { type: 'number', min: 0 },
  maxBuyPrice: { type: 'number', min: 0 },
  fibBaseAmount: { type: 'number', min: 0 },
  consolidateAfterOrders: { type: 'number', min: 0 },
  consolidateInterval: { type: 'string', enum: ['never', 'daily', 'weekly'] },
};

// ── Aggressiveness preset schema ─────────────────────────────────
const AGGRESSIVENESS_SCHEMA = { ...PRESET_FIELD_RULES, ...LEGACY_PRESET_FIELD_RULES };

// ── Backup config schema ─────────────────────────────────────────
// Mirrors GLOBAL_DEFAULTS.backup (src/config-utils.js). Both scheduler
// intervals have a 5-minute floor — below the fastest interval the UI offers,
// and far above the `setInterval` clamp that turns a bad value into a ~1ms
// backup loop (#547).
// `maxBackups` must be a whole number in [1, 100] so a persisted 0/null/-1
// can never reach `pruneBackups` and delete every archive.
const BACKUP_CONFIG_SCHEMA = {
  enabled: { type: 'boolean' },
  intervalMs: { type: 'number', ...BACKUP_INTERVAL_BOUNDS },
  maxBackups: { type: 'number', min: 1, max: 100, integer: true },
  fundStateIntervalMs: { type: 'number', ...BACKUP_INTERVAL_BOUNDS },
  fundStateMaxBackups: { type: 'number', min: 1, max: 168, integer: true },
  includePriceCache: { type: 'boolean' },
};

// ── Sentinel config schema ───────────────────────────────────────
// Mirrors SENTINEL_DEFAULTS (src/config-utils.js). Only the flat top-level
// fields go through `validateConfigUpdate` here — `aiClassification`,
// `feeds`, and `keywords` are nested/array shapes it can't check, so
// `validateSentinelConfigUpdate` below covers those (issue #687).
const SENTINEL_CONFIG_SCHEMA = {
  enabled: { type: 'boolean' },
  pollIntervalMs: { type: 'number', ...SENTINEL_POLL_INTERVAL_BOUNDS, integer: true },
  maxAlerts: { type: 'number', ...SENTINEL_MAX_ALERTS_BOUNDS, integer: true },
};

// ── UpDown config schema ─────────────────────────────────────────
const UPDOWN_CONFIG_SCHEMA = {
  priceSource: { type: 'string', enum: [...UPDOWN_PRICE_SOURCES] },
};

// ── Notification config validation ───────────────────────────────
const isIntegerInRange = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isPlainObject = (value) => isRecord(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const NOTIFICATION_UPDATE_KEYS = new Set(Object.keys(NOTIFICATION_DEFAULTS));
const NOTIFICATION_EVENT_KEYS = new Set(Object.keys(NOTIFICATION_DEFAULTS.events));

/**
 * Validate the subset of a `PUT /api/notifications/config` body that feeds
 * timer arithmetic (`notifier.js` `scheduleDailySummary`/`enqueue`) or the
 * quiet-hours gate. Unlike `validateConfigUpdate`, this reports errors without
 * stripping fields because the caller forwards the accepted body unchanged.
 * @param {unknown} updates - Request body (post mask round-trip guard)
 * @returns {{ errors: string[] }}
 */
const validateNotificationConfigUpdate = (updates) => {
  const errors = [];
  if (!isPlainObject(updates)) {
    return { errors: ['update must be an object'] };
  }

  for (const key of Object.keys(updates)) {
    if (!NOTIFICATION_UPDATE_KEYS.has(key)) errors.push(`${key}: unknown field`);
  }

  if (updates.enabled !== undefined && typeof updates.enabled !== 'boolean') {
    errors.push('enabled: expected boolean');
  }
  if (updates.dailySummaryHour !== undefined && !isIntegerInRange(updates.dailySummaryHour, 0, 23)) {
    errors.push('dailySummaryHour: must be an integer between 0 and 23');
  }
  if (updates.rateLimitMs !== undefined && !isIntegerInRange(updates.rateLimitMs, 1000, 300000)) {
    errors.push('rateLimitMs: must be an integer between 1000 and 300000');
  }

  if (updates.telegram !== undefined) {
    if (!isPlainObject(updates.telegram)) {
      errors.push('telegram: must be an object');
    } else {
      for (const [key, value] of Object.entries(updates.telegram)) {
        if (!['botToken', 'chatId'].includes(key)) errors.push(`telegram.${key}: unknown field`);
        else if (typeof value !== 'string' || value.length > 200) {
          errors.push(`telegram.${key}: must be a string of at most 200 characters`);
        }
      }
    }
  }

  if (updates.events !== undefined) {
    if (!isPlainObject(updates.events)) {
      errors.push('events: must be an object');
    } else {
      for (const [key, value] of Object.entries(updates.events)) {
        if (!NOTIFICATION_EVENT_KEYS.has(key)) errors.push(`events.${key}: unknown event`);
        else if (typeof value !== 'boolean') errors.push(`events.${key}: expected boolean`);
      }
    }
  }

  if (updates.quietHours !== undefined) {
    const quietHours = updates.quietHours;
    if (!isPlainObject(quietHours)) {
      errors.push('quietHours: must be an object');
    } else {
      if (quietHours.enabled !== undefined && typeof quietHours.enabled !== 'boolean') {
        errors.push('quietHours.enabled: expected boolean');
      }
      if (quietHours.start !== undefined && !isIntegerInRange(quietHours.start, 0, 23)) {
        errors.push('quietHours.start: must be an integer between 0 and 23');
      }
      if (quietHours.end !== undefined && !isIntegerInRange(quietHours.end, 0, 23)) {
        errors.push('quietHours.end: must be an integer between 0 and 23');
      }
    }
  }

  return { errors };
};

const SENTINEL_KEYWORD_CATEGORIES = ['critical', 'warning', 'info'];

/**
 * Validate the `aiClassification`/`feeds`/`keywords` sub-objects of a
 * `PUT /api/sentinel/config` body. The route's top-level allowlist admits
 * these as a unit, but nothing checked their internal shape (issue #687):
 * a non-boolean `aiClassification.enabled`, an unbounded `maxPerHour`, a
 * non-array `feeds` (which also silently skipped the SSRF check), or a
 * `keywords` category that isn't an array of strings could all reach
 * `updateSentinelConfig` verbatim. Like `validateNotificationConfigUpdate`,
 * this only reports errors — it never strips fields — because the caller
 * still needs the raw sub-objects to run the SSRF check and to forward to
 * `updateSentinelConfig`'s shallow merge.
 * @param {unknown} updates - Sanitized (allowlisted top-level keys only) update body
 * @returns {{ errors: string[] }}
 */
const validateSentinelConfigUpdate = (updates) => {
  const errors = [];
  if (!isRecord(updates)) {
    return { errors: ['update must be an object'] };
  }

  if (updates.aiClassification !== undefined) {
    const ai = updates.aiClassification;
    if (!isRecord(ai)) {
      errors.push('aiClassification: must be an object');
    } else {
      if (ai.enabled !== undefined && typeof ai.enabled !== 'boolean') {
        errors.push('aiClassification.enabled: expected boolean');
      }
      if (ai.maxPerHour !== undefined && !isIntegerInRange(ai.maxPerHour, 0, 1000)) {
        errors.push('aiClassification.maxPerHour: must be an integer between 0 and 1000');
      }
    }
  }

  if (updates.feeds !== undefined) {
    if (!Array.isArray(updates.feeds)) {
      errors.push('feeds: must be an array');
    } else if (updates.feeds.length > 50) {
      errors.push('feeds: must contain at most 50 entries');
    } else {
      updates.feeds.forEach((feed, i) => {
        if (!feed || typeof feed !== 'object' || Array.isArray(feed)) {
          errors.push(`feeds[${i}]: must be an object`);
          return;
        }
        if (typeof feed.name !== 'string') errors.push(`feeds[${i}].name: expected string`);
        if (typeof feed.url !== 'string') errors.push(`feeds[${i}].url: expected string`);
        if (feed.enabled !== undefined && typeof feed.enabled !== 'boolean') {
          errors.push(`feeds[${i}].enabled: expected boolean`);
        }
      });
    }
  }

  if (updates.keywords !== undefined) {
    const keywords = updates.keywords;
    if (!isRecord(keywords)) {
      errors.push('keywords: must be an object');
    } else {
      for (const category of SENTINEL_KEYWORD_CATEGORIES) {
        if (keywords[category] === undefined) continue;
        const list = keywords[category];
        if (!Array.isArray(list) || !list.every((entry) => typeof entry === 'string')) {
          errors.push(`keywords.${category}: must be an array of strings`);
        }
      }
    }
  }

  return { errors };
};

module.exports = {
  validateConfigUpdate,
  validateRegimeConfig,
  sanitizeRegimeConfig,
  validateAndSanitizeRegimeConfig,
  EXCHANGE_CONFIG_SCHEMA,
  AGGRESSIVENESS_SCHEMA,
  BACKUP_CONFIG_SCHEMA,
  validateNotificationConfigUpdate,
  SENTINEL_CONFIG_SCHEMA,
  validateSentinelConfigUpdate,
  UPDOWN_CONFIG_SCHEMA,
};
