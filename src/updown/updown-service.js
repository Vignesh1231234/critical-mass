// @ts-check
/**
 * UpDown Service
 *
 * Top-level coordinator for the UpDown BTC perp-long signal dashboard.
 * Manages signal computation, state persistence, and realtime emission.
 * Candle aggregation is delegated to the shared candle-cache.
 */

const path = require('path');
const { createSignalEngine, scoreToSignalDynamic, resolveNoTradeZoneType, applyUpOnlyGate } = require('./signal-engine');
const { clampScoreToExistingType, preventTickCreatedSignal, alignJournalType } = require('./signal-stability');
const { createScorecard, SCORECARD_DIR, JOURNAL_WRITE_LABEL } = require('./scorecard');
const { archiveAndReset } = require('./source-switch');
const { INDICATOR_WEIGHTS } = require('./indicator-config');
const { createPerpBook, livePerpCosts } = require('./perp-book');
const { UPDOWN_STATE_FORMAT_VERSION } = require('../persisted-payload-validation');
const { PERP_CONTRACT_SIZE_BTC, calculatePerpPnl } = require('./perp-contract');
const { labelHistoryActions } = require('./signal-actions');
const { createContextLogger } = require('../logger');
const { quarantineIfUnreadable } = require('../state-file-quarantine');
const { drainPendingWrites } = require('../pending-writes');
const { TIMEFRAME_KEYS } = require('../candle-aggregator');

/**
 * UpDown runs a single paper-traded BTC perp book with no exchange behind it,
 * so `module` is the only stable context; the signal/perp detail is per call.
 */
const updownLogger = createContextLogger({ module: 'updown-service' });

const STATE_FILE = 'updown-state.json';
/**
 * On-disk format revision of updown-state.json (issue #1397). A build refuses a
 * file stamped newer than it understands: running an older build over newer
 * paper-book data is unsupported (e.g. a pre-contractSizeBtc build drops that
 * field, so the next upgrade would rescale P&L a second time). A missing stamp
 * means a pre-versioning file (revision 0).
 */
const STATE_FORMAT_VERSION = UPDOWN_STATE_FORMAT_VERSION;
const SIGNAL_INTERVAL_MS = 5_000;
const TICK_THROTTLE_MS = 1_000;
const PRICE_STALE_MS = 30_000;
const MAX_SIGNAL_HISTORY = 100;
const SIGNAL_DEBOUNCE_MS = 5 * 60 * 1000; // 5 min minimum between same-type history entries
/** getStatus().candleCounts keys, in their published order. */
const CANDLE_COUNT_TIMEFRAMES = ['1m', '3m', '5m', '10m', '15m', '30m', '1h', '2h', '4h', '1d', '1w'];
/** Each source's overlay partner: the other venue. */
const OTHER_SOURCE = { coinbase: 'cryptocom', cryptocom: 'coinbase' };
/** How long a switch lets in-flight journal appends finish before it takes the lock. */
const JOURNAL_DRAIN_MS = 5_000;

/** @param {string} message @param {string} code */
const codedError = (message, code) => Object.assign(new Error(message), { code });

const isFreshPrice = (price, lastTickAt, now = Date.now(), maxAgeMs = PRICE_STALE_MS) =>
  Number.isFinite(price) && price > 0 && Number.isFinite(lastTickAt) &&
  lastTickAt > 0 && now - lastTickAt >= 0 && now - lastTickAt <= maxAgeMs;

/**
 * Adjust the composite score while preserving the engine's multi-factor confidence.
 * Transient ticks cannot create or cancel a direction.
 */
const applyTickMomentumAdjustment = (result, tickMomentum, position) => {
  // A flush-setup BUY is a rule decision with its own exit, not a composite
  // score: a tick-damped score must not flip it to SELL (= CLOSE).
  if (result.source === 'flush-setup') return;
  const typeBeforeTick = result.type;
  if (Math.abs(result.score) >= 5 && tickMomentum.magnitude > 0) {
    const scoreDir = result.score > 0 ? 'up' : 'down';
    let adjusted = result.score;
    if (tickMomentum.direction === scoreDir) {
      const boostFactor = 1 + 0.25 * Math.min(1, tickMomentum.magnitude / 20);
      adjusted = Math.round(result.score * boostFactor * 100) / 100;
    } else if (tickMomentum.direction !== 'neutral') {
      const dampFactor = 1 - 0.15 * Math.min(1, tickMomentum.magnitude / 20);
      adjusted = Math.round(result.score * dampFactor * 100) / 100;
    }
    const atrRatio = result.volatility?.ratio ?? 1;
    result.score = clampScoreToExistingType(typeBeforeTick, result.score, adjusted, atrRatio);
    const adjustedRaw = scoreToSignalDynamic(result.score, atrRatio);
    const gated = applyUpOnlyGate(adjustedRaw, result.trendGate?.open !== false, position);
    const candidate = resolveNoTradeZoneType(gated, result.noTradeZone, position);
    result.type = preventTickCreatedSignal(typeBeforeTick, candidate);
  }
};

/**
 * Create the UpDown service
 * @param {Object} io - realtime bus (src/realtime-bus.js)
 * @param {Object} deps
 * @param {Object} deps.exchangeIPCMap - Map of exchange IPC clients
 * @param {Function} deps.readJSON - Read JSON file
 * @param {Function} deps.writeJSON - Write JSON file
 * @param {string} deps.DATA_DIR - Data directory path
 * @param {{get: (name: string) => import('./price-source').PriceSource | undefined}} deps.priceSources - price-source.js
 * @param {() => string | null} deps.getPriceSource - selected source name; throws (with the reason) or returns null when the setting is unreadable
 * @param {(name: string) => void} [deps.setPriceSource] - persist the selected source (config-utils setUpDownPriceSource)
 * @param {() => boolean} [deps.isMaintenanceActive] - true while a gateway backup or restore holds the maintenance lock
 * @param {string} [deps.scorecardDir] - scorecard journal directory a switch archives
 * @returns {Object}
 */
const createUpDownService = (io, deps) => {
  const { readJSON, writeJSON, DATA_DIR, priceSources, getPriceSource, setPriceSource, scorecardDir = SCORECARD_DIR, isMaintenanceActive = () => false } = deps;
  const stateFilePath = path.join(DATA_DIR, STATE_FILE);

  const TICK_BUFFER_SIZE = 60;
  const tickBuffer = []; // { price, timestamp }
  let lastPrice = 0;
  let lastTickAt = 0;

  // The selected venue, read at construction and again at start(). Null means the
  // setting is unreadable: no cycle runs, and the other venue is never a fallback.
  /** @type {import('./price-source').PriceSource | null} */
  let active = null;
  /** Why the setting can't be read, while it can't; each new reason is logged once. @type {string | null} */
  let settingError = null;
  const readActiveSource = () => {
    let name = null;
    let error = null;
    try {
      name = getPriceSource();
      if (name && !priceSources.get(name)) error = `Unknown UpDown price source ${JSON.stringify(name)}`;
    } catch (err) {
      error = err.message;
    }
    if (error && error !== settingError) {
      updownLogger.warn(`⚠️ 📊 UpDown price source setting unreadable err=${error}`, { action: 'price-source', error });
    }
    settingError = error;
    const previous = active?.name ?? null;
    active = (name && priceSources.get(name)) || null;
    // The last price belongs to the venue that produced it: never show it under another.
    if (previous && previous !== (active?.name ?? null)) {
      lastPrice = 0;
      lastTickAt = 0;
      tickBuffer.length = 0;
    }
  };
  readActiveSource();

  let lifecycleGeneration = 0;

  // Both signal engines read candles through the active source.
  const candleAdapter = {
    getCandles: (tf) => active?.getCandles(tf) ?? [],
    // Switches and restarts may replace history while keeping the same last bar.
    getSourceKey: () => `${lifecycleGeneration}:${active?.name ?? ''}`,
  };
  const signalEngineFactory = deps.createSignalEngine ?? createSignalEngine;
  const signalEngine = signalEngineFactory(candleAdapter);
  // The live and scorecard samplers maintain independent signal stability and flush setup state.
  const scorecardSignalEngine = signalEngineFactory(candleAdapter);
  const perpBook = createPerpBook({}, livePerpCosts());
  const scorecardFactory = deps.createScorecard ?? createScorecard;
  const scorecard = scorecardFactory({
    io,
    lastPriceFn: () => isFreshPrice(lastPrice, lastTickAt) ? lastPrice : null,
    contractFn: () => contract,
    recentTicksFn: () => tickBuffer,
    perpBook,
    scorecardDir,
    priceSource: () => active?.name ?? null,
    isSubstituteLatest: () => active?.isSubstituteLatest() ?? false,
  });

  /** @type {NodeJS.Timeout | null} */
  let signalInterval = null;
  let lastTickEmit = 0;
  /** @type {Record<string, {price: number, at: number}>} latest tick from each venue, active or not */
  let lastBySource = {};
  let lastStaleLogAt = 0;
  let lastUnseededLogAt = 0;
  let lastSourceHoldLogAt = 0;
  let lastSignal = null;
  let lastSignalResult = null;
  let running = false;
  let startPromise = null;
  let switching = false;

  // State
  let contract = { expiry: null, target: null, stop: null, range: null, direction: null, version: 1 };
  let position = null;
  /** @type {Array<Object>} */
  const signalHistory = [];
  /**
   * The venue the persisted paper history was built on: the file's `priceSource`
   * ('coinbase' for a v1 or unstamped file). Null until a file is loaded or written.
   * @type {string | null}
   */
  let stateSource = null;

  /**
   * Load persisted state from disk
   */
  const loadState = () => {
    quarantineIfUnreadable(stateFilePath, updownLogger);
    const saved = readJSON(stateFilePath, null);
    if (Number(saved?.formatVersion) > STATE_FORMAT_VERSION) {
      throw new Error(`UpDown state at ${stateFilePath} was written by a newer build (format v${saved.formatVersion}; this build supports up to v${STATE_FORMAT_VERSION}). Running an older build over newer trading data is not supported — upgrade to the build that wrote it, or restore a backup taken before the upgrade (see UPGRADE.md).`);
    }
    stateSource = saved ? (saved.priceSource ?? 'coinbase') : null;
    // A reload is a replacement, not a merge: after a restore, fields absent from
    // the restored file must not keep pre-restore in-memory values.
    contract = { expiry: null, target: null, stop: null, range: null, direction: null };
    position = null;
    signalHistory.length = 0;
    signalEngine.setStabilityState({});
    signalEngine.setFlushSetupState?.(saved?.flushSetup ?? {});
    scorecardSignalEngine.setFlushSetupState?.(saved?.flushSetup ?? {});
    perpBook.hydrate({});
    if (!saved) return;
    if (saved.contract) contract = { ...contract, ...saved.contract };
    if (saved.position) position = saved.position;
    if (saved.signalHistory) {
      signalHistory.length = 0;
      // Filter out only NO_TRADE_ZONE — keep NEUTRAL and all directional signals
      for (const s of saved.signalHistory) {
        if (s.type !== 'NO_TRADE_ZONE' || s.filled === true) {
          signalHistory.push(s);
        }
      }
      // Trim to max size
      if (signalHistory.length > MAX_SIGNAL_HISTORY) {
        signalHistory.splice(0, signalHistory.length - MAX_SIGNAL_HISTORY);
      }
    }
    if (saved.stability) {
      signalEngine.setStabilityState(saved.stability);
      // Continue silently from the restored published type so a restart does
      // not re-journal / re-emit the current signal as a fresh change.
      if (saved.stability.publishedType) lastSignal = saved.stability.publishedType;
    }
    if (saved.perpBook) {
      perpBook.hydrate(saved.perpBook);
    }
    // Relabel the log for the dashboard, but do not treat historical OPEN/ADD
    // as a live position. Paper P&L starts from the persisted book only.
    if (signalHistory.length > 0) {
      const labeled = labelHistoryActions(signalHistory)
      signalHistory.length = 0
      signalHistory.push(...labeled)
    }
    updownLogger.info(`ℹ️ 📊 UpDown state loaded contract=${!!saved.contract} position=${!!saved.position} stability=${saved.stability?.publishedType || 'none'} perp=${perpBook.snapshot().contracts} open=${perpBook.isLong()}`, {
      action: 'load-state',
      hasContract: !!saved.contract,
      hasPosition: !!saved.position,
      stability: saved.stability?.publishedType || 'none',
      contracts: perpBook.snapshot().contracts,
      open: perpBook.isLong(),
    });
  };

  // Eagerly load persisted state so signal history is available even before start()
  loadState();

  /**
   * Why the paper history cannot run on the selected source: the setting is
   * unreadable, or the saved state was built on the other venue. Nothing cycles
   * and nothing is saved until the setting matches (or the archive-and-switch runs).
   * @returns {null|'setting-unreadable'|'source-mismatch'}
   */
  const getSourceHold = () => {
    if (!active) return 'setting-unreadable';
    if (stateSource && stateSource !== active.name) return 'source-mismatch';
    return null;
  };

  /** Throw before a state change that could not be saved under the current hold. */
  const assertStateWritable = () => {
    const hold = getSourceHold();
    if (hold) {
      throw codedError(`UpDown is paused (${hold}): paper history is on ${stateSource ?? 'no source yet'}, the setting says ${active?.name ?? 'unreadable'}. State is not saved until the source is resolved.`, 'UPDOWN_HELD');
    }
  };

  /**
   * Persist current state to disk
   */
  const persistState = () => {
    assertStateWritable();
    const flushSetup = signalEngine.getFlushSetupState?.();
    const priceSource = /** @type {import('./price-source').PriceSource} */ (active).name;
    writeJSON(stateFilePath, {
      formatVersion: STATE_FORMAT_VERSION,
      priceSource,
      contract,
      position,
      signalHistory: signalHistory.slice(-MAX_SIGNAL_HISTORY),
      stability: signalEngine.getStabilityState(),
      ...(flushSetup ? { flushSetup } : {}),
      perpBook: perpBook.serialize(),
    });
    stateSource = priceSource;
  };

  /**
   * Compute P&L for current position against current price
   * @returns {{pnl: number, pnlPercent: number} | null}
   */
  const computePnL = () => {
    if (!position || !isFreshPrice(lastPrice, lastTickAt)) return null;
    const entryValue = position.contracts * PERP_CONTRACT_SIZE_BTC * position.entryPrice;
    const direction = position.direction === 'up' ? 1 : -1;
    const pnl = calculatePerpPnl(position.entryPrice, lastPrice, position.contracts, direction);
    const pnlPercent = entryValue > 0 ? (pnl / entryValue) * 100 : 0;
    return { pnl: Math.round(pnl * 100) / 100, pnlPercent: Math.round(pnlPercent * 100) / 100 };
  };

  /**
   * Compute tick-level momentum from the raw tick ring buffer
   * @returns {{direction: string, magnitude: number, velocity: number}}
   */
  const computeTickMomentum = () => {
    if (tickBuffer.length < 3) return { direction: 'neutral', magnitude: 0, velocity: 0 };

    const shortWindow = tickBuffer.slice(-10);
    const longWindow = tickBuffer.slice(-30);

    const shortDir = shortWindow.length >= 2
      ? shortWindow[shortWindow.length - 1].price - shortWindow[0].price
      : 0;
    const longDir = longWindow.length >= 2
      ? longWindow[longWindow.length - 1].price - longWindow[0].price
      : 0;

    const magnitude = Math.abs(shortDir) / (shortWindow[0]?.price || 1) * 10000; // basis points
    const timeDelta = (shortWindow[shortWindow.length - 1]?.timestamp - shortWindow[0]?.timestamp) / 1000;
    const velocity = timeDelta > 0 ? shortDir / timeDelta : 0;

    let direction = 'neutral';
    if (shortDir > 0 && longDir > 0) direction = 'up';
    else if (shortDir < 0 && longDir < 0) direction = 'down';

    return {
      direction,
      magnitude: Math.round(magnitude * 100) / 100,
      velocity: Math.round(velocity * 100) / 100,
    };
  };

  /**
   * The other venue's latest tick, for the chart overlay.
   * @returns {{source: string, price: number, at: number} | null}
   */
  const getOverlay = () => {
    const source = active ? OTHER_SOURCE[active.name] : null;
    const last = source ? lastBySource[source] : null;
    return last ? { source, ...last } : null;
  };

  /**
   * Why a running service is not cycling, or null when it is.
   * @param {number} [now]
   * @returns {null|'stale-price'|'candles-not-seeded'|'setting-unreadable'|'source-mismatch'}
   */
  const getPauseReason = (now = Date.now()) => {
    const hold = getSourceHold();
    if (hold) return hold;
    if (!isFreshPrice(lastPrice, lastTickAt, now)) return 'stale-price';
    if (!active?.isSeeded()) return 'candles-not-seeded';
    return null;
  };

  /**
   * Handle a BTC price tick. Every venue's tick feeds the overlay; only the active
   * venue's drives the price, the scorecard and the paper book.
   * @param {number|string} price - Current BTC price
   * @param {number} timestamp - Tick timestamp (ms)
   * @param {string} source - 'coinbase' or 'cryptocom'
   */
  const handlePriceTick = (price, timestamp, source) => {
    if (!running) return;
    if (!Object.hasOwn(OTHER_SOURCE, source)) return;
    const numericPrice = Number(price);
    if (!Number.isFinite(numericPrice) || numericPrice <= 0) return;
    const now = Date.now();
    lastBySource[source] = { price: numericPrice, at: now };
    if (source !== active?.name) return;
    lastPrice = numericPrice;
    lastTickAt = now;
    const tickTimestamp = Number.isFinite(Number(timestamp)) ? Number(timestamp) : now;
    scorecard.observePrice?.(numericPrice, tickTimestamp);

    // Buffer all raw ticks for momentum computation
    tickBuffer.push({ price: numericPrice, timestamp: tickTimestamp });
    if (tickBuffer.length > TICK_BUFFER_SIZE) {
      tickBuffer.splice(0, tickBuffer.length - TICK_BUFFER_SIZE);
    }

    // Throttled tick emission to updown room (max 1/sec)
    if (now - lastTickEmit >= TICK_THROTTLE_MS) {
      lastTickEmit = now;
      const timeRemaining = contract.expiry ? Math.max(0, contract.expiry - now) : null;
      const pnl = computePnL();
      const tickMomentum = computeTickMomentum();
      io.to('updown').emit('updown:tick', {
        price: numericPrice,
        timestamp: now,
        timeRemaining,
        pnl,
        contract: contract.expiry ? contract : null,
        tickMomentum,
        perp: perpBook.snapshot(numericPrice),
        priceSource: active.name,
        overlay: getOverlay(),
      });
    }
  };

  /**
   * Append a type change to the bounded journal, retaining consecutive-type debounce.
   */
  const appendSignalHistory = (result, action, price, filled) => {
    // Retain all fills. Debounce consecutive same-type changes with no fill.
    // (BUY→NEUTRAL→BUY is NOT debounced — the intervening signal makes it meaningful)
    if (result.type !== 'NO_TRADE_ZONE' || filled) {
      const lastEntry = signalHistory.length > 0 ? signalHistory[signalHistory.length - 1] : null;
      const isConsecutiveDuplicate = lastEntry &&
        lastEntry.type === result.type &&
        (result.timestamp - lastEntry.timestamp) < SIGNAL_DEBOUNCE_MS;
      if (filled || !isConsecutiveDuplicate) {
        signalHistory.push({
          type: result.type,
          action,
          filled,
          ...(result.source === 'flush-setup' ? { source: 'flush-setup' } : {}),
          score: result.score,
          confidence: result.confidence,
          timestamp: result.timestamp,
          price,
        });
        if (signalHistory.length > MAX_SIGNAL_HISTORY) {
          signalHistory.splice(0, signalHistory.length - MAX_SIGNAL_HISTORY);
        }
      }
    }
  };

  /**
   * Run signal computation and emit results
   */
  const runSignalCycle = () => {
    const now = Date.now();
    const pauseReason = getPauseReason(now);
    if (pauseReason === 'setting-unreadable' || pauseReason === 'source-mismatch') {
      if (now - lastSourceHoldLogAt >= PRICE_STALE_MS) {
        lastSourceHoldLogAt = now;
        updownLogger.warn(`⚠️ 📊 UpDown signal cycle paused — ${pauseReason} stateSource=${stateSource} setting=${active?.name ?? 'unreadable'}`, {
          action: 'signal-cycle',
          reason: pauseReason,
          stateSource,
          priceSource: active?.name ?? null,
        });
      }
      return;
    }

    // A stale selected venue pauses: the other venue's ticks are overlay only.
    if (pauseReason === 'stale-price') {
      if (now - lastStaleLogAt >= PRICE_STALE_MS) {
        lastStaleLogAt = now;
        const age = lastTickAt > 0 ? now - lastTickAt : null;
        updownLogger.warn(`⚠️ 📊 UpDown signal cycle paused — ${active.label} BTC price stale ageMs=${age ?? 'unavailable'}`, {
          action: 'signal-cycle',
          reason: pauseReason,
          source: active.name,
          ageMs: age,
          staleAfterMs: PRICE_STALE_MS,
        });
      }
      return;
    }

    // Both venues' candles are memory-only and reseed after every gateway restart
    // or restore. Scoring empty history reads as NEUTRAL, which would close a
    // restored long and book a trade the market never produced.
    if (pauseReason === 'candles-not-seeded') {
      if (now - lastUnseededLogAt >= PRICE_STALE_MS) {
        lastUnseededLogAt = now;
        updownLogger.warn(`⚠️ 📊 UpDown signal cycle paused — ${active.label} candle history not seeded yet`, {
          action: 'signal-cycle',
          reason: pauseReason,
          source: active.name,
        });
      }
      return;
    }

    // Get scorecard metrics for adaptive weights + horizon prediction
    const metrics = scorecard.getMetrics();

    // Feature 7: Feed adaptive weights back to signal engine (both instances stay
    // in sync on weights).
    if (metrics.adaptiveWeights) {
      signalEngine.setIndicatorWeights(metrics.adaptiveWeights);
      scorecardSignalEngine.setIndicatorWeights(metrics.adaptiveWeights);
    }

    // Feature 8: Pass scorecard metrics for horizon prediction.
    // Pass the held position so NO_TRADE_ZONE surfaces exit signals (issue #108).
    const result = signalEngine.computeSignals(contract.expiry, metrics, position);

    // Tick momentum confirmation — adjust composite score post-computation.
    // Must not create or cancel a published type: 5s tick boosts were shoving
    // HOLD (14.5) across the BUY line as a fake 18.3 print.
    const tickMomentum = computeTickMomentum();
    applyTickMomentumAdjustment(result, tickMomentum, position);

    lastSignalResult = result;

    // Paper-trade the published type against the 0.01-BTC-per-contract perp book. Same-side
    // repeats (BUY staying BUY) do not pyramid; a new BUY after HOLD adds.
    const fillResult = lastPrice > 0
      ? perpBook.applySignal(result.type, lastPrice, result.timestamp)
      : { action: perpBook.actionFor(result.type), fill: null, trade: null };
    const action = fillResult.action;
    const perpSnap = perpBook.snapshot(lastPrice);
    if (fillResult.fill) {
      scorecard.recordPerpFill({
        action,
        signalType: result.type,
        price: fillResult.fill.price,
        ts: fillResult.fill.ts,
        contracts: fillResult.fill.contracts,
        side: fillResult.fill.side,
        pnl: fillResult.fill.pnl,
        trade: fillResult.trade,
        book: { contracts: perpSnap.contracts, realizedPnl: perpSnap.realizedPnl },
      });
    }

    // A fill is its own event, including a fill with an unchanged display type.
    const typeChanged = result.type !== lastSignal;
    const shouldPublishSignal = typeChanged || !!fillResult.fill;
    if (shouldPublishSignal) {
      lastSignal = result.type;
      appendSignalHistory(result, action, lastPrice, !!fillResult.fill);

      // Save the book and signal history together. Publication still proceeds on save failure.
      try {
        persistState();
      } catch (err) {
        updownLogger.error(`❌ 📊 UpDown state save failed during signal cycle err=${err.message}`, {
          action: 'persist-state',
          error: err.message,
        });
      }
    }

    if (fillResult.fill) {
      io.to('updown').emit('updown:scorecard', scorecard.getMetrics());
      updownLogger.info(`ℹ️ 📊 UpDown perp ${action} contracts=${fillResult.fill.contracts} price=$${fillResult.fill.price} book=${perpSnap.contracts} realized=$${perpSnap.realizedPnl}`, {
        action,
        signalType: result.type,
        contracts: fillResult.fill.contracts,
        price: fillResult.fill.price,
        bookContracts: perpSnap.contracts,
        realizedPnl: perpSnap.realizedPnl,
      });
    }

    // Emit full indicator data every cycle (with new fields)
    io.to('updown').emit('updown:indicators', {
      timeframes: result.timeframes,
      type: result.type,
      score: result.score,
      confidence: result.confidence,
      action,
      noTradeZone: result.noTradeZone,
      warningZone: result.warningZone,
      timestamp: result.timestamp,
      tickMomentum,
      trendFilter: result.trendFilter,
      weeklyTrend: result.weeklyTrend,
      dailySMA: result.dailySMA,
      adxRegime: result.adxRegime,
      volatility: result.volatility,
      pivotPoints: result.pivotPoints,
      confluence: result.confluence,
      horizonPrediction: result.horizonPrediction,
      trendGate: result.trendGate,
      source: result.source ?? 'composite',
      flushSetup: result.flushSetup ?? null,
      contractExpired: !!result.contractExpired,
      perp: perpSnap,
    });

    if (shouldPublishSignal) {
      // Record signal change for scorecard tracking
      if (typeChanged) scorecard.recordPrediction(result, 'signal_change');

      io.to('updown').emit('updown:signal', {
        type: result.type,
        action,
        filled: !!fillResult.fill,
        score: result.score,
        confidence: result.confidence,
        noTradeZone: result.noTradeZone,
        warningZone: result.warningZone,
        timeframes: result.timeframes,
        timestamp: result.timestamp,
        trendFilter: result.trendFilter,
        weeklyTrend: result.weeklyTrend,
        dailySMA: result.dailySMA,
        adxRegime: result.adxRegime,
        volatility: result.volatility,
        pivotPoints: result.pivotPoints,
        horizonPrediction: result.horizonPrediction,
        trendGate: result.trendGate,
        source: result.source ?? 'composite',
        flushSetup: result.flushSetup ?? null,
        perp: perpSnap,
      });
    }
  };

  /**
   * Start the service
   */
  const startService = async () => {
    if (running) return startPromise;
    const generation = ++lifecycleGeneration;
    loadState();

    running = true;
    io.to('updown').emit('updown:state', { running });
    lastTickAt = 0;
    lastBySource = {};
    tickBuffer.length = 0;
    readActiveSource();

    // Set lastPrice from the active source's most recent candle if available
    const candles1m = active?.getCandles('1m') ?? [];
    if (candles1m.length > 0) {
      lastPrice = candles1m[candles1m.length - 1].close;
    }

    // A mismatched or unreadable source holds: no sampler, no cycle, no save.
    // getStatus().pauseReason reports it; the archive-and-switch resolves it.
    const hold = getSourceHold();
    if (hold) {
      updownLogger.warn(`⚠️ 📊 UpDown paused at start reason=${hold} stateSource=${stateSource} setting=${active?.name ?? 'unreadable'}${settingError ? ` err=${settingError}` : ''}`, {
        action: 'start',
        reason: hold,
        stateSource,
        priceSource: active?.name ?? null,
        error: settingError,
      });
      return null;
    }

    // Start scorecard auto-sampling (every 60s) — awaits JSONL history hydration.
    // Uses scorecardSignalEngine (issue #212C), a dedicated instance, so the sampler's
    // reads don't advance the live cycle's crossover-detection memory.
    startPromise = Promise.resolve(scorecard.start(() => {
      if (!active?.isSeeded()) return null;
      const sampled = scorecardSignalEngine.computeSignals(contract.expiry, scorecard.getMetrics());
      const aligned = alignJournalType(sampled, lastSignalResult?.type);
      if (aligned && lastSignalResult) {
        aligned.source = lastSignalResult.source;
        aligned.trendGate = lastSignalResult.trendGate;
      }
      return aligned;
    })).then(() => {
      if (running && generation === lifecycleGeneration) {
        // Start live cycles only after scorecard hydration completes. Otherwise
        // a 5s cycle can journal a prediction while loadHistory is replacing
        // counters/buffers, making the new sample disappear from memory.
        signalInterval = setInterval(() => {
          try {
            runSignalCycle();
          } catch (err) {
            updownLogger.warn(`⚠️ 📊 UpDown signal cycle failed err=${err.message}`, {
              action: 'signal-cycle',
              error: err.message,
            });
          }
        }, SIGNAL_INTERVAL_MS);
        updownLogger.info('ℹ️ 📊 UpDown service started interval=5s', {
          action: 'start',
          intervalMs: SIGNAL_INTERVAL_MS,
        });
      }
    }).catch((err) => {
      if (generation === lifecycleGeneration) {
        running = false;
        io.to('updown').emit('updown:state', { running });
        if (signalInterval) {
          clearInterval(signalInterval);
          signalInterval = null;
        }
        scorecard.stop();
      }
      throw err;
    }).finally(() => {
      if (generation === lifecycleGeneration) startPromise = null;
    });
    return startPromise;
  };

  /** A switch owns the lifecycle until it restarts on the new source. */
  const start = async () => {
    if (switching) throw codedError('A price source switch is running; it restarts UpDown when it finishes', 'UPDOWN_SWITCH_BUSY');
    return startService();
  };

  /**
   * Stop the service
   */
  const stop = () => {
    running = false;
    io.to('updown').emit('updown:state', { running });
    lifecycleGeneration++;
    startPromise = null;
    if (signalInterval) {
      clearInterval(signalInterval);
      signalInterval = null;
    }
    scorecard.stop();
    // A source hold never saves: the file keeps the stamp and history it was loaded with.
    if (!getSourceHold()) persistState();
    updownLogger.info('ℹ️ 📊 UpDown service stopped', { action: 'stop' });
  };

  /**
   * Get full current status
   * @returns {Object}
   */
  const getStatus = () => {
    const latestSignal = signalHistory.length > 0 ? signalHistory[signalHistory.length - 1] : null;
    const now = Date.now();
    const priceFresh = isFreshPrice(lastPrice, lastTickAt, now);
    const visiblePrice = priceFresh ? lastPrice : null;
    const perpSnap = perpBook.snapshot(visiblePrice);
    return {
      running,
      contract,
      position,
      lastPrice: visiblePrice,
      lastKnownPrice: lastPrice || null,
      lastTickAt: lastTickAt || null,
      priceAgeMs: lastTickAt > 0 ? Math.max(0, now - lastTickAt) : null,
      priceFresh,
      pnl: computePnL(),
      latestSignal,
      signalHistory: signalHistory.slice(-100),
      scorecard: scorecard.getMetrics(),
      action: latestSignal?.action || perpBook.actionFor(latestSignal?.type),
      perp: perpSnap,
      priceSource: active?.name ?? null,
      stateSource,
      settingError,
      overlay: getOverlay(),
      pauseReason: running ? getPauseReason(now) : null,
      substitutesLastHour: active?.substitutesLastHour() ?? 0,
      candleCounts: Object.fromEntries(CANDLE_COUNT_TIMEFRAMES.map((tf) => [tf, candleAdapter.getCandles(tf).length])),
    };
  };

  /**
   * Set contract configuration
   * @param {Object} config - Contract config
   * @param {number | null} config.expiry - Expiry timestamp (ms)
   * @param {number | null} config.target - Target price
   * @param {number | null} config.stop - Stop price
   * @param {number | null} config.range - Range value
   * @param {string | null} config.direction - 'up' or 'down'
   */
  const setContract = (config) => {
    assertStateWritable();
    const nextVersion = (contract.version || 0) + 1;
    contract = { ...contract, ...config, version: nextVersion };
    persistState();
    io.to('updown').emit('updown:changed', { field: 'contract' });
    updownLogger.info(`ℹ️ 📊 UpDown contract updated expiry=${contract.expiry} direction=${contract.direction}`, {
      action: 'set-contract',
      expiry: contract.expiry,
      direction: contract.direction,
    });
    return contract;
  };

  /**
   * Set position (manual entry)
   * @param {Object} pos
   * @param {number} pos.entryPrice - Entry price
   * @param {number} pos.contracts - Number of contracts
   * @param {string} pos.direction - 'up' or 'down'
   * @param {number} [pos.entryTime] - Entry timestamp
   */
  const setPosition = (pos) => {
    assertStateWritable();
    position = { ...pos, entryTime: pos.entryTime || Date.now() };
    persistState();
    io.to('updown').emit('updown:changed', { field: 'position' });
    updownLogger.info(`ℹ️ 📊 UpDown position set entry=$${pos.entryPrice} contracts=${pos.contracts} direction=${pos.direction}`, {
      action: 'set-position',
      entryPrice: pos.entryPrice,
      contracts: pos.contracts,
      direction: pos.direction,
    });
  };

  /**
   * Get current trade context for enriching trade records
   * @returns {{contract: Object, position: Object|null, lastPrice: number, latestSignal: Object|null, trendFilter: Object|null, volatility: Object|null, priceSource: string|null}}
   */
  const getTradeContext = () => ({
    priceSource: active?.name ?? null,
    contract: { ...contract },
    position: position ? { ...position } : null,
    lastPrice: isFreshPrice(lastPrice, lastTickAt) ? lastPrice : null,
    latestSignal: lastSignalResult ? {
      type: lastSignalResult.type,
      action: perpBook.actionFor(lastSignalResult.type),
      score: lastSignalResult.score,
      confidence: lastSignalResult.confidence,
      timestamp: lastSignalResult.timestamp,
    } : null,
    trendFilter: lastSignalResult?.trendFilter ?? null,
    volatility: lastSignalResult?.volatility ?? null,
    flushSetup: lastSignalResult?.flushSetup ?? null,
  });

  /**
   * Chart history: one venue's candles and the other venue's closes for the overlay.
   * The active source, else (setting unreadable) the paper history's stamp, else
   * Coinbase; `source` says which. The two are never mixed.
   * @returns {{source: string, candles: Record<string, Array<Object>>, overlay: {source: string, closes: Record<string, Array<{timestamp: number, close: number}>>}}}
   */
  const getCandleHistory = () => {
    const fallback = stateSource && Object.hasOwn(OTHER_SOURCE, stateSource) ? stateSource : 'coinbase';
    const source = active ?? /** @type {import('./price-source').PriceSource} */ (priceSources.get(fallback));
    const otherName = OTHER_SOURCE[source.name];
    const other = /** @type {import('./price-source').PriceSource} */ (priceSources.get(otherName));
    return {
      source: source.name,
      candles: Object.fromEntries(TIMEFRAME_KEYS.map((tf) => [tf, source.getCandles(tf)])),
      overlay: {
        source: otherName,
        closes: Object.fromEntries(TIMEFRAME_KEYS.map((tf) => [tf, other.getCandles(tf).map(({ timestamp, close }) => ({ timestamp, close }))])),
      },
    };
  };

  /**
   * BTC price at a past moment on the active source, from the finest cached timeframe that still
   * covers it (1m ≈ 3h, 1h ≈ 9 days). Null when no buffer reaches back.
   * @param {number} ts - epoch ms
   * @returns {number|null}
   */
  const getPriceAt = (ts) => {
    if (!Number.isFinite(ts)) return null;
    for (const [tf, intervalMs] of /** @type {Array<[string, number]>} */ ([['1m', 60_000], ['5m', 300_000], ['15m', 900_000], ['1h', 3_600_000]])) {
      const candle = candleAdapter.getCandles(tf).find(c => ts >= c.timestamp && ts < c.timestamp + intervalMs);
      if (candle) return candle.close;
    }
    // The forming minute is not in any completed buffer yet.
    const now = Date.now();
    if (ts >= now - 60_000 && isFreshPrice(lastPrice, lastTickAt, now)) return lastPrice;
    return null;
  };

  /**
   * Clear current position
   */
  const clearPosition = () => {
    assertStateWritable();
    position = null;
    persistState();
    io.to('updown').emit('updown:changed', { field: 'position' });
    updownLogger.info('ℹ️ 📊 UpDown position cleared', { action: 'clear-position' });
  };

  /** The updown-state.json sections a switch archives and clears. */
  const paperSections = () => ({
    signalHistory: signalHistory.slice(),
    stability: signalEngine.getStabilityState(),
    flushSetup: signalEngine.getFlushSetupState?.() ?? null,
    perpBook: perpBook.serialize(),
  });

  /** Start the paper history over; the contract and position are the operator's and stay. */
  const clearPaperHistory = () => {
    signalHistory.length = 0;
    for (const engine of [signalEngine, scorecardSignalEngine]) {
      engine.setStabilityState?.({});
      engine.setFlushSetupState?.({});
    }
    perpBook.hydrate({});
    lastSignal = null;
    lastSignalResult = null;
    scorecard.resetHistory?.();
    signalEngine.setIndicatorWeights({ ...INDICATOR_WEIGHTS });
    scorecardSignalEngine.setIndicatorWeights({ ...INDICATOR_WEIGHTS });
  };

  /**
   * Move UpDown to another price source in-process. The paper history built on the
   * stamped source (or the current one when nothing is stamped) is archived first,
   * then cleared, and the cycle restarts on `to`. A held mismatch resolves the same
   * way; resolving it back to the stamped source archives nothing. A failure
   * before the archive restarts the old source with nothing cleared. If saving
   * the setting fails after the archive, the old source restarts with its
   * scorecard journal already moved into the archive (nothing is lost; a retry
   * archives what accumulated since). A failure to save state after the setting
   * is saved still restarts the cycle on `to` before reporting the error.
   * @param {string} to
   * @returns {Promise<{archiveDir: string | null, summary: Object | null}>}
   */
  const switchPriceSource = async (to) => {
    if (!priceSources.get(to)) {
      throw codedError(`Unknown UpDown price source ${JSON.stringify(to)}; expected one of ${Object.keys(OTHER_SOURCE).join(', ')}`, 'UPDOWN_UNKNOWN_SOURCE');
    }
    const from = stateSource ?? active?.name ?? null;
    if (to === active?.name && (from === null || from === to)) {
      throw codedError(`UpDown already prices from ${to}`, 'UPDOWN_SAME_SOURCE');
    }
    if (switching) throw codedError('A price source switch is already running', 'UPDOWN_SWITCH_BUSY');
    if (isMaintenanceActive()) {
      throw codedError('A gateway backup or restore is running; switch the price source when it finishes', 'UPDOWN_MAINTENANCE');
    }
    if (typeof setPriceSource !== 'function') throw new Error('UpDown price source setting cannot be saved');
    switching = true;
    const wasRunning = running;
    const restart = () => Promise.resolve(startService()).catch((err) => {
      updownLogger.error(`❌ 📊 UpDown restart after price source switch failed err=${err.message}`, { action: 'switch-source', error: err.message });
    });
    try {
      if (running) stop();
      /** @type {{archiveDir: string | null, summary: Object | null}} */
      let archived = { archiveDir: null, summary: null };
      try {
        if (from && from !== to) {
          // Let appends already in flight land in the journal being archived.
          await drainPendingWrites(JOURNAL_DRAIN_MS, (entry) => entry.label === JOURNAL_WRITE_LABEL);
          archived = await archiveAndReset({ from, to, DATA_DIR, state: paperSections(), scorecardDir, now: Date.now() });
        }
        setPriceSource(to);
      } catch (err) {
        updownLogger.error(`❌ 📊 UpDown price source switch failed from=${from} to=${to} err=${err.message}`, { action: 'switch-source', from, to, error: err.message, code: err.code });
        if (wasRunning) await restart();
        throw err;
      }
      if (archived.archiveDir) clearPaperHistory();
      readActiveSource();
      if (active?.name !== to) {
        if (wasRunning) await restart();
        throw new Error(`UpDown price source saved as ${to} but reads back as ${active?.name ?? 'unreadable'}`);
      }
      stateSource = to;
      try {
        persistState();
      } catch (err) {
        updownLogger.error(`❌ 📊 UpDown switched to ${to} but its state could not be saved err=${err.message}`, { action: 'switch-source', from, to, error: err.message });
        if (wasRunning) await restart();
        throw new Error(`UpDown now prices from ${to}, but its state could not be saved: ${err.message}`);
      }
      updownLogger.info(`ℹ️ 📊 UpDown price source switched from=${from} to=${to} archive=${archived.archiveDir ?? 'none'}`, {
        action: 'switch-source', from, to, archiveDir: archived.archiveDir,
      });
      if (wasRunning) await restart();
      io.to('updown').emit('updown:changed', { field: 'priceSource' });
      return archived;
    } finally {
      switching = false;
    }
  };

  return {
    start,
    stop,
    reloadState: loadState,
    handlePriceTick,
    getStatus,
    getScorecard: () => scorecard.getMetrics(),
    setContract,
    setPosition,
    clearPosition,
    switchPriceSource,
    getTradeContext,
    getPriceAt,
    getCandleHistory,
  };
};

module.exports = { createUpDownService, isFreshPrice, PRICE_STALE_MS };
