// @ts-check
/**
 * Sentinel Service
 *
 * Core service for monitoring RSS feeds for market-moving events.
 * Follows the createUpDownService factory pattern.
 */

const path = require('path');
const crypto = require('crypto');
const { fetchAllFeeds, sanitizeLink, MAX_TITLE_LENGTH } = require('./feed-poller');
const { classifyByKeywords, classifyByAI, resolveSeverity, sanitizeForTelegram } = require('./classifier');
const { createContextLogger } = require('../logger');
const { quarantineIfUnreadable } = require('../state-file-quarantine');
const { tradeEvents } = require('../trade-events');

/**
 * Sentinel watches news feeds, not a trading pair, so `module` is the only
 * stable context; poll counts and errors ride along per call.
 */
const sentinelLogger = createContextLogger({ module: 'sentinel-service' });

const STATE_FILE = 'sentinel-state.json';
// Overall per-poll budget for AI classification. Items still unclassified at the
// deadline are alerted with their keyword severity so a slow provider can't delay alerts.
const AI_CLASSIFY_DEADLINE_MS = 20_000;
const MAX_SEEN_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
// Feed identifiers are attacker-controlled. Persist only fixed-size digests and
// bound both the number and compact serialized size of the deduplication map.
const SEEN_GUID_STATE_VERSION = 1;
const MAX_SEEN_GUIDS = 10_000;
const MAX_SEEN_GUIDS_BYTES = 1024 * 1024;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

/** Fixed-size state identity for an untrusted feed field. */
const digestFeedIdentity = (kind, value) => crypto.createHash('sha256')
  .update(kind, 'utf8')
  .update('\0', 'utf8')
  .update(String(value), 'utf8')
  .digest('hex');

const seenGuidKey = (guid) => digestFeedIdentity('guid', guid);
const seenSourceKey = (source) => source === null || source === undefined
  ? null
  : digestFeedIdentity('source', source);

/**
 * Create the Sentinel service
 * @param {Object} io - realtime bus (src/realtime-bus.js)
 * @param {Object} deps
 * @param {Function} deps.readJSON - Read JSON file
 * @param {Function} deps.writeJSON - Write JSON file
 * @param {string} deps.DATA_DIR - Data directory path
 * @param {Function} deps.getSentinelConfig - Get sentinel config
 * @param {Function} [deps.fetchAllFeeds] - Feed fetcher override for tests
 * @param {Function} [deps.classifyByAI] - AI classifier override for tests
 * @param {number} [deps.aiClassifyDeadlineMs] - Per-poll AI classification deadline override for tests
 * @returns {Object}
 */
const createSentinelService = (io, deps) => {
  const { readJSON, writeJSON, DATA_DIR, getSentinelConfig, fetchAllFeeds: fetchFeeds = fetchAllFeeds,
    classifyByAI: classifyAI = classifyByAI, aiClassifyDeadlineMs = AI_CLASSIFY_DEADLINE_MS } = deps;
  const stateFilePath = path.join(DATA_DIR, STATE_FILE);

  /** @type {NodeJS.Timeout | null} */
  let pollInterval = null;
  /** @type {NodeJS.Timeout | null} */
  let initialPollTimeout = null;
  let running = false;
  let lifecycleGeneration = 0;
  /** @type {Promise<void>|null} */
  let activePoll = null;
  let activePollGeneration = -1;
  /** @type {Promise<void>|null} */
  let queuedPoll = null;

  /** @type {Array<Object>} */
  let alerts = [];

  /** @type {Map<string, {ts: number, source: string|null}>} digested guid -> metadata */
  let seenGuids = new Map();

  let lastPollAt = null;
  let pollCount = 0;
  let errorCount = 0;
  // Feed acquisition health (cumulative counters persist; current* reflect the latest poll).
  let lastSuccessfulFetchAt = null;
  let lastFullySuccessfulPollAt = null;
  let failedPollCount = 0; // poll cycles where every enabled feed failed
  let feedFailureCount = 0; // cumulative individual feed failures
  /** @type {{ enabled: number, succeeded: number, failed: number, failures: Array<{feed: string, category: string}> } | null} */
  let currentFeedOutcome = null;

  /** Compact JSON bytes contributed by one seen-state property, excluding a comma. */
  const seenEntryBytes = (guid, record) => Buffer.byteLength(
    `${JSON.stringify(guid)}:${JSON.stringify(record)}`,
    'utf8'
  );

  /**
   * Evict oldest records until both persistent-state budgets hold. Timestamp
   * ties use insertion order, so a burst retains the most recently received IDs.
   * @returns {number} Number of records evicted
   */
  const enforceSeenGuidBudgets = () => {
    const oldestFirst = [...seenGuids].map(([guid, record], index) => ({
      guid, record, index, bytes: seenEntryBytes(guid, record),
    })).sort((a, b) => a.record.ts - b.record.ts || a.index - b.index);
    let serializedBytes = 2; // {}
    for (const entry of oldestFirst) serializedBytes += entry.bytes;
    if (oldestFirst.length > 1) serializedBytes += oldestFirst.length - 1; // commas

    let remaining = oldestFirst.length;
    let evicted = 0;
    for (const entry of oldestFirst) {
      if (remaining <= MAX_SEEN_GUIDS && serializedBytes <= MAX_SEEN_GUIDS_BYTES) break;
      seenGuids.delete(entry.guid);
      serializedBytes -= entry.bytes + (remaining > 1 ? 1 : 0);
      remaining--;
      evicted++;
    }
    return evicted;
  };

  /** Normalize legacy/raw state into the current fixed-size representation. */
  const loadSeenGuids = (saved) => {
    const encoded = saved?.seenGuidsVersion === SEEN_GUID_STATE_VERSION;
    const persisted = saved?.seenGuids;
    seenGuids = new Map();
    if (!persisted || typeof persisted !== 'object' || Array.isArray(persisted)) return;

    // Avoid creating another attacker-sized Object.entries array while migrating
    // an old state file. Periodic enforcement also keeps this replacement map bounded.
    for (const rawGuid in persisted) {
      if (!Object.prototype.hasOwnProperty.call(persisted, rawGuid)) continue;
      const value = persisted[rawGuid];
      const rawTimestamp = typeof value === 'number' ? value : Number(value?.ts);
      const ts = Number.isFinite(rawTimestamp) ? rawTimestamp : 0;
      const rawSource = typeof value === 'number' ? null : value?.source;
      const guid = encoded && SHA256_HEX_RE.test(rawGuid) ? rawGuid : seenGuidKey(rawGuid);
      const source = encoded && typeof rawSource === 'string' && SHA256_HEX_RE.test(rawSource)
        ? rawSource
        : seenSourceKey(rawSource);
      const previous = seenGuids.get(guid);
      if (!previous || ts >= previous.ts) seenGuids.set(guid, { ts, source });
      if (seenGuids.size > MAX_SEEN_GUIDS * 2) enforceSeenGuidBudgets();
    }
    enforceSeenGuidBudgets();
  };

  /**
   * Load persisted state from disk, fully REPLACING what is held in memory.
   *
   * This is also the post-restore reload hook: a backup restore rewrites the
   * sentinel state file underneath us, and the surviving in-memory alerts /
   * seen-GUID map would otherwise be written straight back over the recovered
   * file by the next persistState() (issue #429). Replacing rather than merging
   * is what makes the reload honest — a restored file with no alerts must clear
   * the pre-restore ones.
   */
  const loadState = () => {
    quarantineIfUnreadable(stateFilePath, sentinelLogger);
    const saved = readJSON(stateFilePath, null);
    let migratedAlerts = false;
    alerts = Array.isArray(saved?.alerts) ? saved.alerts.map(alert => {
      if (!alert || typeof alert !== 'object') return alert;
      const title = typeof alert.title === 'string' ? alert.title.slice(0, MAX_TITLE_LENGTH) : alert.title;
      const sourceUrl = typeof alert.sourceUrl === 'string' ? sanitizeLink(alert.sourceUrl) : alert.sourceUrl;
      if (title === alert.title && sourceUrl === alert.sourceUrl) return alert;
      migratedAlerts = true;
      return { ...alert, title, sourceUrl };
    }) : [];
    // Entries are { ts, source }; legacy state stored a bare timestamp (no feed owner).
    loadSeenGuids(saved);
    lastPollAt = saved?.lastPollAt || null;
    pollCount = saved?.pollCount || 0;
    lastSuccessfulFetchAt = saved?.lastSuccessfulFetchAt || null;
    lastFullySuccessfulPollAt = saved?.lastFullySuccessfulPollAt || null;
    failedPollCount = saved?.failedPollCount || 0;
    feedFailureCount = saved?.feedFailureCount || 0;
    currentFeedOutcome = null;
    if (migratedAlerts) {
      try {
        persistState();
      } catch (err) {
        sentinelLogger.warn('⚠️ Could not rewrite migrated Sentinel alerts', {
          action: 'load-state', error: err.message,
        });
      }
    }
    sentinelLogger.info(`ℹ️ Sentinel state loaded: ${alerts.length} alerts, ${seenGuids.size} seen items`, {
      action: 'load-state',
      alerts: alerts.length,
      seenItems: seenGuids.size,
    });
  };

  /**
   * Persist current state to disk
   */
  const persistState = () => {
    const config = getSentinelConfig();
    enforceSeenGuidBudgets();
    // Trim alerts
    const maxAlerts = config.maxAlerts || 200;
    if (alerts.length > maxAlerts) {
      alerts = alerts.slice(-maxAlerts);
    }
    writeJSON(stateFilePath, {
      alerts,
      seenGuidsVersion: SEEN_GUID_STATE_VERSION,
      seenGuids: Object.fromEntries(seenGuids),
      lastPollAt,
      pollCount,
      lastSuccessfulFetchAt,
      lastFullySuccessfulPollAt,
      failedPollCount,
      feedFailureCount,
    });
  };

  // Load state eagerly, rewriting oversized legacy alerts even when polling is disabled.
  loadState();

  /**
   * Prune seen GUIDs that are older than the retention window AND whose feed
   * succeeded in this poll without listing them (gone from the feed). Only called
   * from a poll: dismiss/clear/stop persists must never forget seen items, and a
   * failing feed's items must survive until it recovers. Legacy entries with no
   * recorded feed are pruned only when every enabled feed succeeded.
   * @returns {number} pruned count
   */
  const pruneSeenGuids = (feeds, failures) => {
    const enabled = new Set((feeds || []).filter(f => f.enabled !== false).map(f => seenSourceKey(f.name)));
    const failed = new Set(failures.map(f => seenSourceKey(f.feed)));
    const cutoff = Date.now() - MAX_SEEN_AGE_MS;
    let pruned = 0;
    for (const [guid, { ts, source }] of seenGuids) {
      if (ts >= cutoff) continue;
      const feedOk = source === null
        ? enabled.size > 0 && failed.size === 0
        : enabled.has(source) && !failed.has(source);
      if (feedOk) { seenGuids.delete(guid); pruned++; }
    }
    return pruned;
  };

  /**
   * Normalize a fetcher result. Plain item arrays (legacy injected fetchers)
   * count as a fully successful single-feed fetch.
   */
  const normalizeFetchResult = (result) => {
    if (Array.isArray(result)) {
      return { items: result, enabled: 1, succeeded: 1, failed: 0, failures: [] };
    }
    return {
      items: Array.isArray(result?.items) ? result.items : [],
      enabled: result?.enabled || 0,
      succeeded: result?.succeeded || 0,
      failed: result?.failed || 0,
      failures: Array.isArray(result?.failures) ? result.failures : [],
    };
  };

  /**
   * Build an alert from a keyword match and an optional AI classification.
   * @param {Object} item - Normalized feed item
   * @param {{severity: string, matchedKeywords: string[]}} keywordResult
   * @param {Object|null} aiResult - AI classification, or null when off/failed/late
   * @returns {Object} Alert
   */
  const buildAlert = (item, keywordResult, aiResult) => {
    const id = crypto.randomUUID();
    return {
      id,
      title: item.title.slice(0, MAX_TITLE_LENGTH),
      source: item.source,
      sourceUrl: sanitizeLink(item.link),
      category: aiResult?.category || 'unknown',
      // The AI severity may only upgrade the keyword severity, never downgrade it, and
      // an invalid/out-of-enum AI value is ignored entirely (issue #212F).
      severity: resolveSeverity(keywordResult.severity, aiResult?.severity),
      summary: aiResult?.summary || item.description.slice(0, 200),
      suggestedAction: aiResult?.suggestedAction || null,
      matchedKeywords: keywordResult.matchedKeywords,
      publishedAt: item.pubDate,
      detectedAt: new Date().toISOString(),
      dismissed: false,
    };
  };

  /**
   * Run a poll cycle
   */
  const runPoll = async (generation, allowStopped = false) => {
    const config = getSentinelConfig();
    const isCurrent = () => generation === lifecycleGeneration && (running || allowStopped);
    if (!config.enabled || !isCurrent()) return;

    try {
      const fetched = normalizeFetchResult(await fetchFeeds(config.feeds || []));
      if (!isCurrent()) return;
      const items = fetched.items;
      let newAlerts = 0;
      let suppressed = 0;
      // Seen records older than MAX_SEEN_AGE_MS are pruned, so after a gap that long
      // (Sentinel disabled, or every feed failing) the feed's old items look new. Mark
      // them seen without alerting; likewise any item published before the retention window.
      const gapSinceFetch = lastSuccessfulFetchAt ? Date.now() - Date.parse(lastSuccessfulFetchAt) : 0;
      const afterLongGap = gapSinceFetch > MAX_SEEN_AGE_MS;
      const staleBefore = Date.now() - MAX_SEEN_AGE_MS;

      // Pass 1 (synchronous): refresh/suppress already-known items and collect keyword matches.
      /** @type {Array<{item: Object, seenKey: string, keywordResult: Object, aiResult: Object|null}>} */
      const candidates = [];
      const pendingGuids = new Set();
      for (const item of items) {
        const seenKey = seenGuidKey(item.guid);
        if (seenGuids.has(seenKey) || pendingGuids.has(seenKey)) {
          // Refresh timestamp so items still in feed don't expire after MAX_SEEN_AGE_MS.
          // Without this, items that remain in the feed for >7 days get pruned and re-alerted
          // on the next poll (issue #695).
          if (seenGuids.has(seenKey)) seenGuids.set(seenKey, { ts: Date.now(), source: seenSourceKey(item.source) });
          continue;
        }

        const publishedAt = Date.parse(item.pubDate);
        if (afterLongGap || publishedAt < staleBefore) {
          seenGuids.set(seenKey, { ts: Date.now(), source: seenSourceKey(item.source) });
          suppressed++;
          continue;
        }

        pendingGuids.add(seenKey);
        candidates.push({ item, seenKey, keywordResult: classifyByKeywords(item, config.keywords), aiResult: null });
      }

      // Pass 2: classify all keyword matches concurrently under ONE deadline. Quota
      // accounting stays inside classifyByAI (one call per matched item, as before).
      // Anything unfinished at the deadline keeps aiResult = null (keyword severity).
      const matched = candidates.filter(c => c.keywordResult);
      if (matched.length > 0) {
        let timer;
        const controller = new AbortController();
        const { signal } = controller;
        const deadline = new Promise(resolve => {
          timer = setTimeout(() => { controller.abort(); resolve(); }, aiClassifyDeadlineMs);
        });
        const classifications = Promise.all(matched.map(async (c) => {
          try {
            const aiResult = await classifyAI(c.item, config.aiClassification, signal);
            if (!signal.aborted) c.aiResult = aiResult ?? null;
          } catch {
            // Keep keyword classification for this item.
          }
        }));
        try {
          await Promise.race([classifications, deadline]);
        } finally {
          clearTimeout(timer);
        }
      }
      if (!isCurrent()) return;

      // Pass 3: commit in feed order. Mark each item seen only after the lifecycle
      // check above, so stop() can persist safely without recording an item whose
      // alert was never committed.
      for (const { item, seenKey, keywordResult, aiResult } of candidates) {
        seenGuids.set(seenKey, { ts: Date.now(), source: seenSourceKey(item.source) });
        if (!keywordResult) continue;
        const alert = buildAlert(item, keywordResult, aiResult);

        alerts.push(alert);
        newAlerts++;

        // Emit on the realtime bus
        io.to('sentinel').emit('sentinel:alert', alert);

        // Emit critical/warning alerts via tradeEvents for Telegram. alert.title
        // and (when AI classification is off/failed) alert.summary carry raw,
        // untrusted feed content — sanitizeForTelegram already protects the
        // AI-derived summary/suggestedAction (issue #212F) but title and the
        // raw-description fallback were never run through it, so an unescaped
        // `*`/`_`/`` ` ``/`[`/`]` in a feed item could break Markdown parsing
        // (silently dropping delivery) or inject fake formatting. Sanitize only
        // for the Telegram message — the stored/emitted `alert` object keeps
        // the raw title/summary for the dashboard display.
        const tgTitle = sanitizeForTelegram(alert.title, 200);
        const tgSummary = sanitizeForTelegram(alert.summary, 300);
        if (alert.severity === 'critical') {
          tradeEvents.emit('trade', {
            type: 'sentinel_critical',
            exchange: 'sentinel',
            message: `*NEWS ALERT*\n${tgTitle}\n${tgSummary}\n${alert.suggestedAction ? `Action: ${alert.suggestedAction}` : ''}`,
          });
        } else if (alert.severity === 'warning') {
          tradeEvents.emit('trade', {
            type: 'sentinel_warning',
            exchange: 'sentinel',
            message: `*News Warning*\n${tgTitle}\n${tgSummary}`,
          });
        }
      }

      const now = new Date().toISOString();
      lastPollAt = now;
      pollCount++;
      currentFeedOutcome = {
        enabled: fetched.enabled,
        succeeded: fetched.succeeded,
        failed: fetched.failed,
        failures: fetched.failures.map(f => ({ feed: String(f.feed), category: String(f.category) })),
      };
      feedFailureCount += fetched.failed;
      if (fetched.succeeded > 0) lastSuccessfulFetchAt = now;
      if (fetched.enabled > 0 && fetched.failed === 0) lastFullySuccessfulPollAt = now;
      const allFailed = fetched.enabled > 0 && fetched.succeeded === 0;
      if (allFailed) failedPollCount++;
      if (fetched.failed > 0) {
        sentinelLogger.warn(`⚠️ Sentinel poll: ${fetched.failed}/${fetched.enabled} feeds failed`, {
          action: 'poll',
          failedFeeds: fetched.failed,
          enabledFeeds: fetched.enabled,
        });
      }

      if (newAlerts > 0) {
        sentinelLogger.info(`ℹ️ Sentinel poll: ${newAlerts} new alerts from ${items.length} items`, {
          action: 'poll',
          newAlerts,
          items: items.length,
        });
      }
      const pruned = pruneSeenGuids(config.feeds, fetched.failures);
      const budgetPruned = enforceSeenGuidBudgets();
      if (newAlerts > 0 || suppressed > 0 || pruned > 0 || budgetPruned > 0 || fetched.failed > 0) persistState();

      // Emit status update
      io.to('sentinel').emit('sentinel:status', getStatus());
    } catch (err) {
      if (!isCurrent()) return;
      errorCount++;
      sentinelLogger.error(`❌ Sentinel poll error: ${err.message}`, {
        action: 'poll',
        errorCount,
        error: err.message,
      });
    }
  };

  /**
   * Coalesce polls within one lifecycle. If stop/start supersedes an in-flight
   * poll, queue exactly one current-generation poll behind the fenced old one.
   * @returns {Promise<void>}
   */
  const poll = ({ allowStopped = false } = {}) => {
    const generation = lifecycleGeneration;
    if (!running && !allowStopped) return activePoll || Promise.resolve();
    if (activePoll) {
      if (activePollGeneration === generation) return activePoll;
      if (!queuedPoll) {
        queuedPoll = activePoll.then(() => {
          queuedPoll = null;
          const lifecycleIsCurrent = generation === lifecycleGeneration;
          return lifecycleIsCurrent && (running || allowStopped)
            ? poll({ allowStopped })
            : undefined;
        });
      }
      return queuedPoll;
    }

    activePollGeneration = generation;
    const trackedPoll = runPoll(generation, allowStopped).finally(() => {
      if (activePoll === trackedPoll) {
        activePoll = null;
        activePollGeneration = -1;
      }
    });
    activePoll = trackedPoll;
    return trackedPoll;
  };

  /**
   * Start the service
   */
  const start = () => {
    const config = getSentinelConfig();
    if (!config.enabled) {
      sentinelLogger.info('ℹ️ Sentinel service disabled', { action: 'start', enabled: false });
      return;
    }
    if (running) return;

    running = true;
    lifecycleGeneration++;
    const interval = config.pollIntervalMs || 300000;
    pollInterval = setInterval(poll, interval);

    // Initial poll after short delay
    initialPollTimeout = setTimeout(poll, 5000);

    sentinelLogger.info(`ℹ️ Sentinel service started, polling every ${interval / 1000}s`, {
      action: 'start',
      pollIntervalMs: interval,
    });
  };

  /**
   * Stop the service
   */
  const stop = () => {
    running = false;
    lifecycleGeneration++;
    if (pollInterval) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
    if (initialPollTimeout) {
      clearTimeout(initialPollTimeout);
      initialPollTimeout = null;
    }
    persistState();
    sentinelLogger.info('ℹ️ Sentinel service stopped', { action: 'stop' });
  };

  /**
   * Get current status
   */
  /**
   * Feed health: disabled | no-feeds | unknown (no poll yet) | healthy |
   * degraded (some feeds failed) | unavailable (all enabled feeds failed).
   * Only diagnostics-safe fields (feed names + failure categories) are exposed.
   */
  const getFeedHealth = () => {
    const config = getSentinelConfig();
    const o = currentFeedOutcome;
    let state;
    if (!config.enabled) state = 'disabled';
    else if (!(config.feeds || []).some(f => f.enabled !== false)) state = 'no-feeds';
    else if (!o) state = 'unknown';
    else if (o.enabled > 0 && o.succeeded === 0) state = 'unavailable';
    else if (o.failed > 0) state = 'degraded';
    else state = 'healthy';
    return {
      feedState: state,
      enabledFeeds: o?.enabled ?? 0,
      succeededFeeds: o?.succeeded ?? 0,
      failedFeeds: o?.failed ?? 0,
      failedFeedDetails: o?.failures ?? [],
      lastSuccessfulFetchAt,
      lastFullySuccessfulPollAt,
      failedPollCount,
      feedFailureCount,
    };
  };

  const getStatus = () => ({
    running,
    lastPollAt,
    pollCount,
    errorCount,
    ...getFeedHealth(),
    totalAlerts: alerts.length,
    activeAlerts: alerts.filter(a => !a.dismissed).length,
    criticalAlerts: alerts.filter(a => !a.dismissed && a.severity === 'critical').length,
    warningAlerts: alerts.filter(a => !a.dismissed && a.severity === 'warning').length,
    seenItems: seenGuids.size,
  });

  /**
   * Recency timestamp for alert ordering. Prefer publishedAt (what the UI
   * shows); fall back to detectedAt. Unparseable/missing dates sort as oldest
   * so a bad feed entry cannot scatter the list.
   * @param {Object} alert
   * @returns {number}
   */
  const alertRecencyMs = (alert) => {
    const ms = new Date(alert.publishedAt || alert.detectedAt).getTime();
    return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
  };

  /**
   * Get alerts newest-first by publication (then detection) time, optionally
   * filtered by severity. Insertion order is not publication order — feeds
   * append items in whatever order each poll returns them.
   * @param {{ severity?: string }} [filter]
   * @returns {Object[]}
   */
  const getAlerts = (filter = {}) => {
    let result = [...alerts].sort((a, b) => alertRecencyMs(b) - alertRecencyMs(a));
    if (filter.severity) {
      result = result.filter(a => a.severity === filter.severity);
    }
    return result;
  };

  /**
   * Force an immediate poll
   */
  const forcePoll = async () => {
    await poll({ allowStopped: true });
  };

  /**
   * Dismiss an alert by ID
   * @param {string} alertId
   * @returns {boolean}
   */
  const dismissAlert = (alertId) => {
    const alert = alerts.find(a => a.id === alertId);
    if (!alert) return false;
    alert.dismissed = true;
    persistState();
    io.to('sentinel').emit('sentinel:status', getStatus());
    return true;
  };

  /**
   * Clear all alerts
   */
  const clearAlerts = () => {
    alerts = [];
    persistState();
    io.to('sentinel').emit('sentinel:status', getStatus());
  };

  return {
    start,
    stop,
    // Re-read the state file after a restore replaced it. Exposed separately
    // from start() because the API surface (dismiss/clear) can persist even
    // while the service is disabled or stopped.
    reloadState: loadState,
    getStatus,
    getAlerts,
    forcePoll,
    dismissAlert,
    clearAlerts,
  };
};

module.exports = { createSentinelService, MAX_SEEN_GUIDS, MAX_SEEN_GUIDS_BYTES };
