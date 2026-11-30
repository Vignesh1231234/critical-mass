// @ts-check
/**
 * Keyless BTC market feed for the gateway: 1s bars from Coinbase BTC-USD trades
 * and the Crypto.com BTC index, plus the Crypto.com BTC_USD trade stream. Public
 * data only, independent of which funds are open. It places no orders; the Up dip
 * paper books read the index through subscribeIndex and trades through
 * subscribeTrades.
 */

const path = require('path');
const { createWebSocketFeed } = require('../websocket-feed');
const { createContextLogger } = require('../logger');
const { createSecondBars } = require('./second-bars');
const { createIndexSeries } = require('./index-series');
const indexClient = require('./index-client');
const indexHistory = require('./index-history');
const secondRecorder = require('./second-recorder');
const tradeClient = require('./trade-client');

const ROOM = 'btc-feed';
const EMIT_INTERVAL_MS = 250;
const WATCHDOG_INTERVAL_MS = 1000;
/** No accepted event for this long means the source is stalled, whatever its socket says. */
const STALL_MS = 30_000;
const MIN_RECREATE_MS = 60_000;
const DROPPED_WARN_COUNT = 50;
/** Drops this soon after connect are the replayed snapshot, not a clock problem. */
const SNAPSHOT_GRACE_MS = 5_000;
/** How long a trade-source outage stays queryable through getTradeCoverage. */
const TRADE_OUTAGE_KEEP_MS = 3_600_000;
const SECOND_MS = 1000;
/** A Crypto.com trade older than this on arrival (a replayed snapshot row) is not a price for this second. */
const STALE_TRADE_MS = 2_000;
const PRUNE_INTERVAL_MS = 86_400_000;

/**
 * @param {{to: (room: string) => {emit: (event: string, payload: any) => void}}} io - realtime bus
 * @param {{DATA_DIR: string, now?: () => number, createTradeFeed?: Function, createIndexClient?: Function, createTradeClient?: Function, createIndexHistory?: Function, createSecondRecorder?: Function, logger?: any}} deps
 */
const createBtcFeedService = (io, {
  DATA_DIR,
  now = Date.now,
  createTradeFeed = createWebSocketFeed,
  createIndexClient = indexClient.createIndexClient,
  createTradeClient = tradeClient.createTradeClient,
  createIndexHistory = indexHistory.createIndexHistory,
  createSecondRecorder = secondRecorder.createSecondRecorder,
  logger = createContextLogger({ module: 'btc-feed' }),
}) => {
  const bars = createSecondBars({ now });
  const index = createIndexSeries({ now });
  const history = createIndexHistory({ dir: path.join(DATA_DIR, 'btc-feed'), logger });
  const seconds = createSecondRecorder({ dir: path.join(DATA_DIR, 'btc-feed'), logger, now });
  let running = false;
  let statusChanged = false;
  /** @type {NodeJS.Timeout[]} */
  let timers = [];
  /** @type {Set<(sample: {value: number, timestamp: number}) => void>} */
  const indexSubscribers = new Set();
  /** @type {Set<(trade: {price: number, qty: number, side: 'buy'|'sell', timestamp: number, id: string}) => void>} */
  const tradeSubscribers = new Set();
  let lastTradePrice;
  let lastTradeAt = null;
  /** Exchange time of the newest trade seen: a frame can list trades newest first, so later rows can be older. */
  let newestTradeTimestamp = -Infinity;
  /** Spans the trade source was not connected, newest last; `to` is null while still down. */
  const tradeOutages = [{ from: -Infinity, to: /** @type {number | null} */ (null) }];
  let connectedAt = 0;
  let droppedSinceConnect = 0;
  let acceptedSinceConnect = false;

  /**
   * One socket owner. Every callback is bound to a generation, so a replaced or
   * stopped instance can no longer change anything. Replacing builds a new
   * instance because a lifecycle's disconnect() turns its reconnect off for good.
   */
  const createSource = ({ name, build, onConnect, onDisconnect, getLastEventAt }) => {
    let generation = 0;
    let instance = null;
    let connected = false;
    let openedAt = 0;
    let recreatedAt = -Infinity;

    const setConnected = (value) => {
      if (connected === value) return;
      connected = value;
      statusChanged = true;
    };
    const close = () => {
      generation++;
      const old = instance;
      instance = null;
      if (connected) onDisconnect();
      setConnected(false);
      try {
        old?.disconnect();
      } catch (err) {
        logger.error(`❌ [btc-feed] ${name} disconnect failed: ${err.message}`, { error: err.message });
      }
    };
    const open = () => {
      const mine = ++generation;
      const guard = (fn) => (...args) => { if (mine === generation) fn(...args); };
      openedAt = now();
      try {
        instance = build(guard, {
          onConnect: guard(() => { onConnect(); setConnected(true); }),
          onDisconnect: guard(() => { onDisconnect(); setConnected(false); }),
        });
        instance.connect();
      } catch (err) {
        logger.error(`❌ [btc-feed] ${name} could not be opened: ${err.message}`, { error: err.message });
      }
    };
    const check = () => {
      const at = now();
      if (at - Math.max(openedAt, getLastEventAt() ?? 0) < STALL_MS || at - recreatedAt < MIN_RECREATE_MS) return;
      logger.info(`🔄 [btc-feed] ${name} delivered nothing for ${STALL_MS / 1000}s — reconnecting`, { source: name });
      recreatedAt = at;
      close();
      open();
    };
    return { open, close, check, getStatus: () => ({ connected, lastEventAt: getLastEventAt() }) };
  };

  const handleTrade = (trade) => {
    const result = bars.addTrade(trade);
    if (result === 'accepted') {
      acceptedSinceConnect = true;
      noteAccepted('coinbase', bars.getLastPrice());
      return;
    }
    if (acceptedSinceConnect || now() - connectedAt < SNAPSHOT_GRACE_MS || ++droppedSinceConnect !== DROPPED_WARN_COUNT) return;
    logger.warn(`⚠️ [btc-feed] First ${DROPPED_WARN_COUNT} Coinbase trades since connect were all dropped (last: ${result}) — check this machine's clock`, { result });
  };

  const handleIndex = (sample) => {
    if (!index.add(sample)) return;
    noteAccepted('index', sample.value);
    try {
      history.add(sample);
    } catch (err) {
      logger.warn(`⚠️ [btc-feed] Index history rejected a value: ${err.message}`, { error: err.message });
    }
    for (const notify of indexSubscribers) {
      try {
        notify(sample);
      } catch (err) {
        logger.warn(`⚠️ [btc-feed] Index subscriber failed: ${err.message}`, { error: err.message });
      }
    }
  };

  const handleCryptoTrade = (trade) => {
    if (trade.timestamp >= newestTradeTimestamp) {
      newestTradeTimestamp = trade.timestamp;
      lastTradePrice = trade.price;
      lastTradeAt = now();
      if (now() - trade.timestamp <= STALE_TRADE_MS) noteAccepted('btcUsd', trade.price);
    }
    closeTradeOutage();
    for (const notify of tradeSubscribers) {
      try {
        notify(trade);
      } catch (err) {
        logger.warn(`⚠️ [btc-feed] Trade subscriber failed: ${err.message}`, { error: err.message });
      }
    }
  };

  /** Backdated to the last trade: a silent stretch before a disconnect or stall is not proven covered. */
  const openTradeOutage = () => {
    if (tradeOutages[tradeOutages.length - 1].to !== null) tradeOutages.push({ from: Math.min(now(), lastTradeAt ?? now()), to: null });
  };
  const closeTradeOutage = () => {
    const last = tradeOutages[tradeOutages.length - 1];
    if (last.to === null) last.to = now();
    while (tradeOutages.length > 1 && /** @type {number} */ (tradeOutages[0].to) < now() - TRADE_OUTAGE_KEEP_MS) tradeOutages.shift();
  };

  const coinbase = createSource({
    name: 'Coinbase trades',
    build: (guard, callbacks) => createTradeFeed('coinbase', { productId: 'BTC-USD', publicOnly: true, onTrade: guard(handleTrade), ...callbacks }),
    onConnect: () => {
      connectedAt = now();
      droppedSinceConnect = 0;
      acceptedSinceConnect = false;
      bars.markConnected();
    },
    onDisconnect: () => bars.markDisconnected(),
    getLastEventAt: bars.getLastAcceptedAt,
  });
  const indexSource = createSource({
    name: 'Crypto.com index',
    build: (guard, callbacks) => createIndexClient({ onValue: guard(handleIndex), ...callbacks }),
    onConnect: () => {},
    onDisconnect: () => {},
    getLastEventAt: index.getLastAcceptedAt,
  });
  const tradeSource = createSource({
    name: 'Crypto.com trades',
    build: (guard, callbacks) => createTradeClient({ onTrade: guard(handleCryptoTrade), ...callbacks }),
    onConnect: () => {}, // an open socket is not a subscribed one: the first trade ends the outage
    onDisconnect: openTradeOutage,
    getLastEventAt: () => lastTradeAt,
  });
  const sources = [coinbase, indexSource, tradeSource];

  const getStatus = () => ({ running, now: now(), coinbase: coinbase.getStatus(), index: indexSource.getStatus(), trades: tradeSource.getStatus() });

  const emitChanges = () => {
    const changedBars = bars.drainChanged();
    const changedIndex = index.drainChanged();
    if (!changedBars.length && !changedIndex.length && !statusChanged) return;
    statusChanged = false;
    try {
      io.to(ROOM).emit('btc-feed:update', { bars: changedBars, index: changedIndex, status: getStatus() });
    } catch (err) {
      logger.warn(`⚠️ [btc-feed] Update could not be sent: ${err.message}`, { error: err.message });
    }
  };

  /** Open seconds, keyed by second start: the last value each source accepted within it. */
  const openSeconds = new Map();
  /** @param {'coinbase' | 'index' | 'btcUsd'} source */
  const noteAccepted = (source, value) => {
    const t = Math.floor(now() / SECOND_MS) * SECOND_MS;
    const slot = openSeconds.get(t) ?? { t, coinbase: null, index: null, btcUsd: null };
    slot[source] = value;
    openSeconds.set(t, slot);
  };

  /** Write every second that is fully past, oldest first; the timer may fire late without moving a value. */
  const flushSeconds = () => {
    const at = now();
    for (const slot of [...openSeconds.values()].sort((x, y) => x.t - y.t)) {
      if (slot.t + SECOND_MS > at) break;
      openSeconds.delete(slot.t);
      try {
        seconds.record(slot);
      } catch (err) {
        logger.warn(`⚠️ [btc-feed] Second recorder rejected a row: ${err.message}`, { error: err.message });
      }
    }
  };

  const prune = () => {
    seconds.prune().catch((err) => logger.warn(`⚠️ [btc-feed] Second record prune failed: ${err.message}`, { error: err.message }));
  };

  const start = () => {
    if (running) return;
    running = true;
    for (const source of sources) source.open();
    timers = [
      setInterval(emitChanges, EMIT_INTERVAL_MS),
      setInterval(() => { for (const source of sources) source.check(); }, WATCHDOG_INTERVAL_MS),
      setInterval(flushSeconds, SECOND_MS),
      setInterval(prune, PRUNE_INTERVAL_MS),
    ];
    prune();
    for (const timer of timers) timer.unref?.();
  };

  const stop = () => {
    if (!running) return;
    running = false;
    for (const timer of timers) clearInterval(timer);
    timers = [];
    for (const source of sources) source.close();
  };

  /** @param {number} seconds */
  const getWindow = (seconds) => ({ bars: bars.getBars(seconds), index: index.getValues(seconds), status: getStatus() });

  /** Accepted index values as they arrive. @returns {() => void} unsubscribe */
  const subscribeIndex = (fn) => {
    indexSubscribers.add(fn);
    return () => { indexSubscribers.delete(fn); };
  };

  /** Crypto.com BTC_USD trades as they arrive, unfiltered. @returns {() => void} unsubscribe */
  const subscribeTrades = (fn) => {
    tradeSubscribers.add(fn);
    return () => { tradeSubscribers.delete(fn); };
  };

  /** True only if trades were flowing (first trade seen after connect, no disconnect or stall) for the whole minute starting at `minuteStart`. */
  const getTradeCoverage = (minuteStart) => {
    const end = minuteStart + 60_000;
    return !tradeOutages.some((o) => o.from < end && (o.to === null || o.to > minuteStart));
  };

  const latest = (value, at) => (value === undefined || at === null ? null : { value, at });

  /** The last accepted price of each source and when it arrived, however old. */
  const getLatest = () => ({
    coinbase: latest(bars.getLastPrice(), bars.getLastAcceptedAt()),
    index: latest(index.getLastValue(), index.getLastAcceptedAt()),
    btcUsd: latest(lastTradePrice, lastTradeAt),
  });

  /**
   * Coinbase's extremes in one minute, or null when nothing was seen. `complete` only
   * if every second is covered: a partial minute can prove a touch, not rule one out.
   */
  const getCoinbaseMinute = (timestamp) => {
    const seconds = bars.getBars(Math.ceil((now() - timestamp) / 1000) + 1).filter((b) => b.t >= timestamp && b.t < timestamp + 60_000);
    if (!seconds.length) return null;
    return { low: Math.min(...seconds.map((b) => b.low)), high: Math.max(...seconds.map((b) => b.high)), complete: seconds.length === 60 };
  };

  return { start, stop, getStatus, getWindow, subscribeIndex, subscribeTrades, getTradeCoverage, getLatest, getCoinbaseMinute, pauseHistory: () => history.pause(), resumeHistory: () => history.resume(), pauseSeconds: () => seconds.pause(), resumeSeconds: () => seconds.resume() };
};

module.exports = { createBtcFeedService };
