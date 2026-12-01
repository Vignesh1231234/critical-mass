// @ts-check
/**
 * Interval utilities for granular time-based trading
 * Supports 10-minute, 1-hour, 4-hour, and daily intervals
 */

/**
 * @typedef {import('./types').IntervalType} IntervalType
 * @typedef {import('./types').IntervalDefinition} IntervalDefinition
 * @typedef {import('./types').ExchangeConfig} ExchangeConfig
 */

/**
 * Interval definitions with ms values and Coinbase API granularity
 * @type {Record<IntervalType, IntervalDefinition>}
 */
const INTERVAL_DEFINITIONS = require('../shared/interval-definitions.json');

/**
 * Get interval config by type
 * @param {IntervalType} intervalType - One of: 5min, 10min, 30min, 1hour, 4hour, daily
 * @returns {IntervalDefinition} Interval configuration
 */
const getIntervalConfig = (intervalType) =>
  INTERVAL_DEFINITIONS[intervalType] || INTERVAL_DEFINITIONS['daily'];

/**
 * Start of the next interval slot — the moment getRunIdentifier changes and the
 * scheduler may run again. Daily slots therefore start at 00:00 UTC; any other
 * alignment would show a countdown to a time nothing runs and give
 * planScheduledRetry the wrong interval end.
 * @param {IntervalType} intervalType - Interval type
 * @returns {number} Next execution timestamp in ms
 */
const getNextExecutionTime = (intervalType) => {
  const { ms } = getIntervalConfig(intervalType);
  return (Math.floor(Date.now() / ms) + 1) * ms;
};

/**
 * Generate unique run identifier for an interval slot
 * Prevents duplicate runs within the same interval
 * @param {IntervalType} intervalType - Interval type
 * @returns {string} Unique run identifier
 */
const getRunIdentifier = (intervalType) => {
  const now = Date.now();
  const { ms } = getIntervalConfig(intervalType);
  const intervalIndex = Math.floor(now / ms);
  return `${intervalType}-${intervalIndex}`;
};

/**
 * Check if current interval was already executed
 * @param {string|null} lastRunId - Last run identifier from state
 * @param {IntervalType} intervalType - Interval type
 * @returns {boolean} True if already ran this interval
 */
const hasRunThisInterval = (lastRunId, intervalType) => {
  const currentId = getRunIdentifier(intervalType);
  return lastRunId === currentId;
};

/**
 * Normalize config for backwards compatibility
 * Handles both old (daysToSpread) and new (intervalsToSpread) formats
 * @template {Partial<ExchangeConfig> & {daysToSpread?: number}} T
 * @param {T} config - Configuration object
 * @returns {T & Pick<ExchangeConfig, 'intervalsToSpread'|'intervalType'>} Normalized configuration
 */
const normalizeConfig = (config) => ({
  ...config,
  intervalsToSpread: config.intervalsToSpread || config.daysToSpread || 60,
  intervalType: config.intervalType || 'daily'
});

/**
 * Format interval for display
 * @param {IntervalType} intervalType - Interval type
 * @returns {string} Human-readable label
 */
const formatInterval = (intervalType) => {
  const config = getIntervalConfig(intervalType);
  return config.label;
};

/** Delays before re-running a scheduled cycle that rejected within its interval. */
const SCHEDULED_RETRY_DELAYS_MS = Object.freeze([5 * 60_000, 15 * 60_000, 45 * 60_000]);
/** Minimum gap between operator alerts while scheduled cycles keep failing. */
const SCHEDULED_FAILURE_ALERT_INTERVAL_MS = 60 * 60_000;

/**
 * Plan the response to a scheduled cycle that rejected. Retries are counted per
 * run identifier and only scheduled before the interval ends: past that point
 * the next interval's own run takes over, and a later retry would skip it.
 * Alerts go out on the first failure after a success, then at most hourly, so a
 * persistent outage on a short interval cannot page every few minutes.
 * @param {{retryRunId?: string|null, retryCount?: number, lastAlertAt?: number|null}} entry - The fund's scheduler entry
 * @param {{runId: string, now: number, intervalEnd: number}} attempt - The failed run and when its interval ends
 * @returns {{failures: number, retryAt: number|null, alert: boolean}} retryAt is null when no retry fits in this interval
 */
const planScheduledRetry = (entry, { runId, now, intervalEnd }) => {
  const failures = (entry.retryRunId === runId ? entry.retryCount || 0 : 0) + 1;
  const delay = SCHEDULED_RETRY_DELAYS_MS[failures - 1];
  const retryAt = delay !== undefined && now + delay < intervalEnd ? now + delay : null;
  const alert = entry.lastAlertAt == null || now - entry.lastAlertAt >= SCHEDULED_FAILURE_ALERT_INTERVAL_MS;
  return { failures, retryAt, alert };
};

/**
 * Get time until next execution
 * @param {IntervalType} intervalType - Interval type
 * @returns {{ms: number, formatted: string}} Time until next run
 */
const getTimeUntilNext = (intervalType) => {
  const nextTime = getNextExecutionTime(intervalType);
  const ms = nextTime - Date.now();

  const hours = Math.floor(ms / (60 * 60 * 1000));
  const minutes = Math.floor((ms % (60 * 60 * 1000)) / (60 * 1000));
  const seconds = Math.floor((ms % (60 * 1000)) / 1000);

  let formatted;
  if (hours > 0) {
    formatted = `${hours}h ${minutes}m`;
  } else if (minutes > 0) {
    formatted = `${minutes}m ${seconds}s`;
  } else {
    formatted = `${seconds}s`;
  }

  return { ms, formatted };
};

/**
 * Consolidation interval definitions (for order consolidation)
 * @type {Record<string, {ms: number, label: string}>}
 */
const CONSOLIDATION_INTERVALS = {
  'never': { ms: 0, label: 'Never' },
  'daily': { ms: 24 * 60 * 60 * 1000, label: 'Daily' },
  'weekly': { ms: 7 * 24 * 60 * 60 * 1000, label: 'Weekly' },
};

/**
 * Get consolidation run identifier
 * @param {'daily' | 'weekly'} intervalType - Consolidation interval type
 * @returns {string} Unique run identifier
 */
const getConsolidationRunId = (intervalType) => {
  const now = Date.now();
  const { ms } = CONSOLIDATION_INTERVALS[intervalType] || CONSOLIDATION_INTERVALS['daily'];
  const intervalIndex = Math.floor(now / ms);
  return `consolidate-${intervalType}-${intervalIndex}`;
};

/**
 * Check if consolidation should run based on interval
 * @param {string|null|undefined} lastConsolidationId - Last consolidation run ID
 * @param {'never' | 'daily' | 'weekly'} consolidateInterval - Consolidation interval setting
 * @returns {boolean} True if consolidation should run
 */
const shouldRunConsolidation = (lastConsolidationId, consolidateInterval) => {
  if (!consolidateInterval || consolidateInterval === 'never') {
    return false;
  }
  const currentId = getConsolidationRunId(consolidateInterval);
  return lastConsolidationId !== currentId;
};

module.exports = {
  INTERVAL_DEFINITIONS,
  CONSOLIDATION_INTERVALS,
  getIntervalConfig,
  getNextExecutionTime,
  getRunIdentifier,
  hasRunThisInterval,
  normalizeConfig,
  formatInterval,
  getTimeUntilNext,
  SCHEDULED_RETRY_DELAYS_MS,
  SCHEDULED_FAILURE_ALERT_INTERVAL_MS,
  planScheduledRetry,
  getConsolidationRunId,
  shouldRunConsolidation,
};
