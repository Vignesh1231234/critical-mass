// @ts-check
/**
 * Shared disk reader for the base config and user overrides.
 * @typedef {(diagnostic: ReturnType<typeof jsonReadError>, configFile: string) => void} ReloadFailureHandler
 * @typedef {{fresh?: boolean, onReloadFailed?: ReloadFailureHandler}} ReadOptions
 */

const fs = require('fs');
const path = require('path');
const pathsModule = require('./paths');
const { jsonReadError } = require('./json-diagnostics');
const { deepMerge, normalizeToMultiExchange, getDeletedPairs } = require('./config-schema');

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

// In-process cache for the merged config. Invalidated when either the base
// or user config file's mtime changes, so external edits (e.g. from another
// process) are picked up automatically. This eliminates O(N) disk reads
// when a single request fans out across many funds.
/** @type {Record<string, any> | null} */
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
 * @param {ReadOptions} [options]
 *   A fresh read bypasses the cache and rejects a corrupt file, as required before a write.
 * @returns {Record<string, any>} Raw configuration object
 */
const loadRawConfig = ({ fresh = false, onReloadFailed } = {}) => {
  const baseFile = resolveBaseConfigFile();
  const userConfigFile = getUserConfigFile();
  const baseMtime = _statMtimeMs(baseFile);
  const userMtime = _statMtimeMs(userConfigFile);
  const cacheKey = `${baseFile}|${baseMtime}|${userConfigFile}|${userMtime}`;
  if (!fresh && _configCache && _configCacheKey === cacheKey) {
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
    if (!fresh && _configCache) {
      // Leave _configCacheKey stale so the next call retries the read and picks
      // up the repaired file immediately once it parses cleanly again. Warn once
      // per episode (not every tick) — a persistently-broken config edit would
      // otherwise flood every process's log. Operators must still notice their
      // change didn't take effect; the engine keeps running on last-good config.
      if (!_configReloadFailedLogged && onReloadFailed) {
        onReloadFailed(diagnostic, configFile);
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
 * Get a mutable copy of the normalized config. A rejected fresh read leaves
 * the last-good cache available to ordinary readers.
 * @param {ReadOptions} [options]
 */
const loadConfig = (options) => {
  const previous = _configCache;
  const previousKey = _configCacheKey;
  const previousWarning = _configReloadFailedLogged;
  try {
    return structuredClone(normalizeToMultiExchange(loadRawConfig(options)));
  } catch (error) {
    if (options?.fresh) {
      _configCache = previous;
      _configCacheKey = previousKey;
      _configReloadFailedLogged = previousWarning;
    }
    throw error;
  }
};

/**
 * Get the default pair for an exchange. For legacy flat config this is the
 * exchange's productId; for nested config it is the first key in `pairs`.
 *
 * @param {string} exchange - Exchange name
 * @param {ReloadFailureHandler} [onReloadFailed]
 * @returns {string|null} Default pair name, or null if exchange has no funds
 */
const getDefaultPair = (exchange, onReloadFailed) => {
  const config = normalizeToMultiExchange(loadRawConfig({ onReloadFailed }));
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

module.exports = {
  USER_CONFIG_FILE,
  getUserConfigFile,
  resolveBaseConfigFile,
  invalidateConfigCache,
  _resetConfigCacheForTests,
  loadRawConfig,
  loadConfig,
  getDefaultPair,
};
