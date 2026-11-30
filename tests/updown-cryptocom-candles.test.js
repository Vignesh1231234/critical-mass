const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createCryptocomCandles, fetchBtcUsd } = require('../src/updown/cryptocom-candles');

const MIN = 60_000;
const TF_MS = { '1m': MIN, '5m': 5 * MIN, '15m': 15 * MIN, '1h': 60 * MIN, '1d': 1440 * MIN };
const DAY = Date.UTC(2026, 10, 29);
/** 12:10 on a UTC day; the service starts at 12:10:20, so 12:10 is joined part-way. */
const M10 = DAY + 12 * 60 * MIN + 10 * MIN;
const M11 = M10 + MIN;
const M12 = M11 + MIN;
const M13 = M12 + MIN;
/** When a minute is due: 2s after it ends. */
const due = (t) => t + MIN + 2_000;

let clock, calls, failing, short, missing, restOhlc, covered, pushIndex, pushTrade, unsubscribed, candles, dataDir;

const restBar = (tf, t) => ({ timestamp: t, open: 100, high: 110, low: 90, close: 100, volume: 7, ...(tf === '1m' ? restOhlc.get(t) : {}) });
const make = (over = {}) => {
  candles = createCryptocomCandles({
    subscribeIndex: (fn) => { pushIndex = fn; return () => { unsubscribed++; }; },
    subscribeTrades: (fn) => { pushTrade = fn; return () => { unsubscribed++; }; },
    getTradeCoverage: (t) => covered(t),
    DATA_DIR: dataDir,
    // `count` bars ending with the bucket `endTs` falls in, like the exchange.
    fetchCandles: async (tf, { count, endTs }) => {
      calls.push({ tf, count, endTs });
      if (failing.has(tf)) return [];
      if (short.has(tf)) count = short.get(tf);
      const span = TF_MS[tf];
      const last = Math.floor(endTs / span) * span;
      return Array.from({ length: count }, (_, i) => last - (count - 1 - i) * span)
        .filter((t) => !(tf === '1m' && missing.has(t)))
        .map((t) => restBar(tf, t));
    },
    now: () => clock, logger: { info() {}, warn() {} }, ...over,
  });
  return candles;
};
/** `n` index values over a minute: open, then up to `high`, down to `low`, ending at `close`. */
const minute = (t, n, { open = 200, high = 205, low = 195, close = 202 } = {}, from = t) => {
  const values = [open, high, low, ...Array(Math.max(0, n - 4)).fill(open), close].slice(0, n);
  values.forEach((value, i) => pushIndex({ value, timestamp: from + Math.floor(i * ((t + MIN - from) / n)) }));
};
const at = async (ms) => { clock = ms; await candles.poll(); };
const last = (tf = '1m') => candles.getCandles(tf).at(-1);
/** Seeded at 12:10:20, with 12:10 finalized from the index values since then. */
const ready = async (over) => {
  make(over);
  candles.start({ timer: false });
  minute(M10, 40, {}, M10 + 20_000);
  await candles.poll();
  await at(due(M10));
  calls.length = 0;
};

beforeEach(() => {
  clock = M10 + 20_000;
  calls = [];
  failing = new Set();
  short = new Map();
  missing = new Set();
  restOhlc = new Map();
  covered = () => true;
  unsubscribed = 0;
  pushIndex = () => {};
  pushTrade = () => {};
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cryptocom-candles-'));
});
afterEach(() => {
  candles?.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('live minutes', () => {
  it('builds a 1m bar from index values and covered trade volume', async () => {
    await ready();
    minute(M11, 40, { open: 200, high: 205, low: 195, close: 202 });
    pushTrade({ price: 200, qty: 0.5, side: 'buy', timestamp: M11 + 1_000, id: 'a' });
    pushTrade({ price: 200, qty: 0.25, side: 'sell', timestamp: M11 + 59_000, id: 'b' });
    await at(due(M11) - 1);
    assert.equal(last().timestamp, M10, 'not before 2s after the minute ends');
    await at(due(M11));
    assert.deepEqual(last(), { timestamp: M11, open: 200, high: 205, low: 195, close: 202, volume: 0.75 });
    assert.equal(candles.isSubstituteLatest(), false);
    assert.deepEqual(calls, [], 'no REST candle needed');
    assert.deepEqual(candles.getLastPrice(), { value: 202, at: due(M10) }, 'latest index value and its arrival time');
  });

  it('a quiet minute is held until the stall watchdog has run, then covered uses trade volume', async () => {
    await ready();
    minute(M11, 40);
    pushTrade({ price: 200, qty: 0.5, side: 'buy', timestamp: M11 + 1_000, id: 'a' });
    pushTrade({ price: 200, qty: 0.25, side: 'buy', timestamp: M11 + 31_000, id: 'b' });
    await at(due(M11));
    assert.equal(last().timestamp, M10, 'last trade 29s before the end: held until 12:12:03');
    await at(M11 + 31_000 + 32_000);
    assert.equal(last().volume, 0.75);
    assert.deepEqual(calls, [], 'no REST candle needed');
  });

  it('a quiet minute whose coverage turns false after the stall uses REST volume', async () => {
    await ready();
    minute(M11, 40);
    minute(M12, 40);
    pushTrade({ price: 200, qty: 0.25, side: 'buy', timestamp: M11 + 31_000, id: 'b' });
    await at(due(M11));
    assert.equal(last().timestamp, M10);
    // The watchdog called the stall and backdated it to the last trade.
    covered = (t) => t < M11;
    await at(M11 + 31_000 + 32_000);
    assert.deepEqual(last(), { timestamp: M11, open: 200, high: 205, low: 195, close: 202, volume: 7 });
  });

  it('a held minute and the next one settle in order', async () => {
    await ready();
    minute(M11, 40);
    minute(M12, 40);
    pushTrade({ price: 200, qty: 0.25, side: 'buy', timestamp: M11 + 31_000, id: 'b' });
    pushTrade({ price: 200, qty: 0.5, side: 'buy', timestamp: M12 + 59_000, id: 'c' });
    await at(M11 + 31_000 + 32_000 - 1);
    assert.equal(last().timestamp, M10);
    await at(due(M12));
    assert.deepEqual(candles.getCandles('1m').slice(-2).map((c) => [c.timestamp, c.volume]), [[M11, 0.25], [M12, 0.5]]);
  });

  it('a replayed trade counts once', async () => {
    await ready();
    minute(M11, 40);
    const trade = { price: 200, qty: 0.5, side: 'buy', timestamp: M11 + 1_000, id: 'a' };
    pushTrade(trade);
    pushTrade({ ...trade });
    await at(due(M11));
    assert.equal(last().volume, 0.5);
  });

  it('a minute joined part-way takes REST volume', async () => {
    make();
    candles.start({ timer: false });
    minute(M10, 40, {}, M10 + 20_000);
    pushTrade({ price: 200, qty: 0.5, side: 'buy', timestamp: M10 + 30_000, id: 'a' });
    await candles.poll();
    await at(due(M10));
    assert.deepEqual(last(), { timestamp: M10, open: 200, high: 205, low: 195, close: 202, volume: 7 },
      'the trades before subscribing were never seen, whatever the feed says');
  });

  it('thin minute uses the REST candle flagged substitute', async () => {
    await ready();
    restOhlc.set(M11, { open: 300, high: 310, low: 290, close: 305, volume: 9 });
    minute(M11, 29);
    pushTrade({ price: 200, qty: 0.5, side: 'buy', timestamp: M11 + 1_000, id: 'a' });
    await at(due(M11));
    assert.deepEqual(last(), { timestamp: M11, open: 300, high: 310, low: 290, close: 305, volume: 0.5, substitute: true },
      'OHLC from REST, volume still from covered trades');
    assert.equal(candles.isSubstituteLatest(), true);
    assert.deepEqual(calls.map((c) => c.tf), ['1m']);
  });

  it('partial trade coverage takes REST volume', async () => {
    await ready();
    covered = (t) => t !== M11;
    minute(M11, 40);
    pushTrade({ price: 200, qty: 0.2, side: 'buy', timestamp: M11 + 1_000, id: 'a' });
    await at(due(M11));
    assert.deepEqual(last(), { timestamp: M11, open: 200, high: 205, low: 195, close: 202, volume: 7 },
      'OHLC from the index, volume from REST, not the partial trade sum');
    assert.equal(candles.isSubstituteLatest(), false);
  });

  it('double miss becomes a gap after 2 minutes', async () => {
    await ready();
    missing.add(M11);
    minute(M11, 10);
    minute(M12, 40);
    await at(due(M11));
    await at(due(M12));
    await at(M11 + MIN + 120_000 - 1);
    assert.equal(last().timestamp, M10, 'still waiting for the REST candle');
    await at(M11 + MIN + 120_000);
    assert.deepEqual(candles.getCandles('1m').slice(-2).map((c) => c.timestamp), [M10, M12], 'the missing minute is left out');
    assert.equal(candles.getStatus().gapsLastHour, 1);
  });

  it('missing volume with no REST candle is a gap too', async () => {
    await ready();
    covered = (t) => t !== M11;
    missing.add(M11);
    minute(M11, 40);
    await at(M11 + MIN + 120_000);
    assert.equal(candles.getCandles('1m').some((c) => c.timestamp === M11), false);
    assert.equal(candles.getStatus().gapsLastHour, 1);
  });

  it('minutes finalize in order', async () => {
    await ready();
    missing.add(M11);
    minute(M11, 10);
    minute(M12, 40);
    await at(due(M11));
    await at(due(M12));
    assert.equal(last().timestamp, M10, 'a later complete minute waits for the earlier one');
    missing.delete(M11);
    await at(due(M12) + 20_000);
    const tail = candles.getCandles('1m').slice(-3);
    assert.deepEqual(tail.map((c) => c.timestamp), [M10, M11, M12]);
    assert.equal(tail[1].substitute, true);
    assert.equal(tail[2].substitute, undefined);
  });

  it('a REST candle fetched before its minute was due is not used', async () => {
    await ready();
    minute(M11, 10);
    minute(M12, 10);
    await at(due(M11));
    assert.equal(last().timestamp, M11, 'this fetch also returned 12:12, still forming');
    failing.add('1m');
    await at(due(M12));
    assert.equal(last().timestamp, M11, 'the forming 12:12 candle was not kept');
  });

  it('later minutes roll up into the higher timeframes, volume counted once', async () => {
    await ready();
    for (let t = M11; t <= M10 + 5 * MIN; t += MIN) minute(t, 40, { open: 200, high: 205 + (t - M10) / MIN, low: 195, close: 202 });
    await at(due(M10 + 5 * MIN));
    assert.deepEqual(last('5m'), { timestamp: M10, open: 100, high: 209, low: 90, close: 202, volume: 7 },
      'the seeded in-progress bucket keeps its REST part less the boundary minute; 12:10 adds REST volume once, the covered minutes had no trades');
  });
});

describe('seeding', () => {
  it('fetches every timeframe at its depth', async () => {
    make();
    candles.start({ timer: false });
    await candles.poll();
    assert.deepEqual(calls.map(({ tf, count }) => [tf, count]), [['1m', 180], ['5m', 180], ['15m', 180], ['1h', 220], ['1d', 365]]);
    assert.equal(candles.getCandles('1m').length, 179, 'the in-progress minute is not a completed bar');
    assert.equal(candles.getCandles('1h').length, 219);
    assert.equal(candles.getCandles('1d').length, 364);
    assert.ok(candles.getCandles('3m').length > 0 && candles.getCandles('1w').length > 0, 'derived timeframes are built');
    assert.deepEqual(Object.keys(candles.getAllCandles()).sort(), ['10m', '15m', '1d', '1h', '1m', '1w', '2h', '30m', '3m', '4h', '5m']);
    assert.equal(last().substitute, true, 'seeded minutes are BTC_USD, not the index');
  });

  it('seed pages 1d to 365 bars', async () => {
    const urls = [];
    const realFetch = global.fetch;
    const endTs = DAY + 12 * 60 * MIN;
    global.fetch = /** @type {any} */ (async (url) => {
      urls.push(url);
      const q = new URL(url).searchParams;
      const count = Number(q.get('count'));
      const start = Number(q.get('start_ts'));
      const end = Number(q.get('end_ts'));
      const newest = Math.floor(end / TF_MS['1d']) * TF_MS['1d'];
      // The bars inside [start_ts, end_ts], newest first, as strings, like the exchange.
      const data = Array.from({ length: count + 1 }, (_, i) => newest - i * TF_MS['1d'])
        .filter((t) => t >= start && t <= end).slice(0, count)
        .map((t) => ({ t, o: '1', h: '2', l: '0.5', c: '1.5', v: '3' }));
      return { ok: true, json: async () => ({ result: { data } }) };
    });
    try {
      const bars = await fetchBtcUsd('1d', { count: 365, endTs });
      assert.equal(urls.length, 2);
      const pages = urls.map((u) => new URL(u).searchParams);
      assert.deepEqual(pages.map((q) => [q.get('instrument_name'), q.get('timeframe'), q.get('count')]), [['BTC_USD', '1D', '300'], ['BTC_USD', '1D', '65']]);
      assert.equal(Number(pages[0].get('end_ts')), endTs);
      for (const q of pages) assert.equal(Number(q.get('start_ts')), Number(q.get('end_ts')) - Number(q.get('count')) * TF_MS['1d'], 'start_ts = end_ts - n x span');
      assert.ok(Number(pages[1].get('end_ts')) < Number(pages[0].get('start_ts')) + TF_MS['1d'], 'the second window ends before the first one begins');
      assert.equal(bars.length, 365);
      assert.equal(new Set(bars.map((b) => b.timestamp)).size, 365, 'no bar twice');
      assert.ok(bars.every((b, i) => i === 0 || b.timestamp - bars[i - 1].timestamp === TF_MS['1d']), 'oldest first, contiguous');
      assert.deepEqual(bars.at(-1), { timestamp: DAY, open: 1, high: 2, low: 0.5, close: 1.5, volume: 3 });
    } finally {
      global.fetch = realFetch;
    }
  });

  const record = (minutes) => {
    fs.mkdirSync(path.join(dataDir, 'btc-feed'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'btc-feed', 'index-2026-11-29.jsonl'), minutes.map((m) => `${JSON.stringify(m)}\n`).join('') + '{"torn');
  };
  /** 12:00-12:04 recorded in full; 12:05 thin; 12:06-12:09 recorded. */
  const recordMorning = () => {
    const at = (m) => DAY + 12 * 60 * MIN + m * MIN;
    record([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((m) => ({ t: at(m), open: 500 + m, high: 520 + m, low: 480 - m, close: 501 + m, samples: m === 5 ? 29 : 60 })));
    return at;
  };

  it('recorded index minutes replace seeded OHLC and keep volume', async () => {
    const t = recordMorning();
    make();
    candles.start({ timer: false });
    await candles.poll();
    const byTime = new Map(candles.getCandles('1m').map((c) => [c.timestamp, c]));
    assert.deepEqual(byTime.get(t(0)), { timestamp: t(0), open: 500, high: 520, low: 480, close: 501, volume: 7 });
    assert.deepEqual(byTime.get(t(5)), { timestamp: t(5), open: 100, high: 110, low: 90, close: 100, volume: 7, substitute: true }, 'fewer than 30 samples');
    const fiveMin = candles.getCandles('5m').find((c) => c.timestamp === t(0));
    assert.deepEqual(fiveMin, { timestamp: t(0), open: 500, high: 524, low: 476, close: 505, volume: 7 }, 'a fully recorded 5m bucket');
  });

  it('a bucket only partly covered by recorded minutes keeps REST OHLC', async () => {
    const t = recordMorning();
    make();
    candles.start({ timer: false });
    await candles.poll();
    const fiveMin = candles.getCandles('5m').find((c) => c.timestamp === t(5));
    assert.deepEqual(fiveMin, { timestamp: t(5), open: 100, high: 110, low: 90, close: 100, volume: 7 }, '12:05 is thin');
    const hour = candles.getCandles('1h').find((c) => c.timestamp === t(-60));
    assert.deepEqual(hour, { timestamp: t(-60), open: 100, high: 110, low: 90, close: 100, volume: 7 }, 'nothing recorded that hour');
    assert.equal(candles.getCandles('1m').find((c) => c.timestamp === t(6)).open, 506, 'its fully recorded minutes are still replaced');
  });

  it('live minutes continue from the newest seeded minute', async () => {
    make();
    candles.start({ timer: false });
    minute(M10 - MIN, 40);
    await candles.poll();
    assert.equal(last().timestamp, M10 - MIN);
    assert.equal(last().open, 100, 'a minute the seed already holds is not rebuilt');
    minute(M10, 40, {}, M10 + 20_000);
    await at(due(M10));
    assert.equal(last().timestamp, M10);
  });

  it('a short 1d history fails the attempt', async () => {
    const warnings = [];
    short.set('1d', 300);
    make({ logger: { info() {}, warn: (msg) => warnings.push(msg) } });
    candles.start({ timer: false });
    await candles.poll();
    assert.equal(candles.isSeeded(), false, '300 of 365 is under 90%');
    assert.ok(warnings.some((w) => w.includes('1d 300/365')), 'the warning names the timeframe and the count');
    short.set('1d', 329);
    await at(clock + 30_000);
    assert.equal(candles.isSeeded(), true, '329 of 365 is at least 90%');
  });

  it('an unreachable API backs the seed off from 30s to 15 min, one warning per attempt, reset on success', async () => {
    const warnings = [];
    let down = true;
    make({
      logger: { info() {}, warn: (msg) => warnings.push(msg) },
      fetchCandles: async (tf, opts) => {
        calls.push({ tf, ...opts });
        if (down) throw new Error('getaddrinfo ENOTFOUND api.crypto.com');
        const span = TF_MS[tf];
        const lastBucket = Math.floor(opts.endTs / span) * span;
        return Array.from({ length: opts.count }, (_, i) => restBar(tf, lastBucket - (opts.count - 1 - i) * span));
      },
    });
    candles.start({ timer: false });
    const attempts = () => new Set(calls.map((c) => c.endTs)).size;
    const elapsed = [];
    let attempt = clock;
    await candles.poll();
    for (let s = 0; s < 3 * 3600 && attempts() < 9; s++) {
      const before = attempts();
      await at(clock + 1_000);
      if (attempts() > before) { elapsed.push(clock - attempt); attempt = clock; }
    }
    assert.deepEqual(elapsed.map((ms) => ms / 1000), [30, 60, 120, 240, 480, 900, 900, 900]);
    assert.equal(warnings.length, 9, 'one warning per attempt, not one per timeframe');
    assert.match(warnings[0], /ENOTFOUND/);
    assert.match(warnings[0], /retrying in 30s/);
    assert.match(warnings[8], /retrying in 900s/);

    down = false;
    await at(clock + 900_000);
    assert.equal(candles.isSeeded(), true);
    candles.stop();
    down = true;
    candles.start({ timer: false });
    await candles.poll();
    calls.length = 0;
    await at(clock + 29_999);
    assert.deepEqual(calls, []);
    await at(clock + 1);
    assert.ok(calls.length > 0, 'success reset the backoff to 30s');
  });

  it('isSeeded waits for all five', async () => {
    failing.add('1h');
    make();
    candles.start({ timer: false });
    await candles.poll();
    assert.equal(candles.isSeeded(), false);
    assert.equal(candles.getStatus().seeded, false);
    assert.deepEqual(candles.getCandles('1m'), [], 'nothing served before every timeframe is seeded');
    failing.clear();
    calls.length = 0;
    await at(clock + 29_999);
    assert.equal(candles.isSeeded(), false);
    assert.deepEqual(calls, [], 'retries every 30s');
    await at(clock + 1);
    assert.equal(candles.isSeeded(), true);
    assert.equal(candles.getStatus().seeded, true);
  });
});

describe('status', () => {
  it('substitutesLastHour counts', async () => {
    await ready();
    minute(M11, 10);
    minute(M12, 10);
    await at(due(M12));
    assert.deepEqual(candles.getStatus(), { seeded: true, substitutesLastHour: 2, gapsLastHour: 0 });
    for (let t = M13; t < M13 + 59 * MIN; t += MIN) minute(t, 30);
    await at(due(M13 + 58 * MIN));
    assert.equal(candles.getStatus().substitutesLastHour, 1, 'only the last 60 finalized minutes count');
  });

  it('stop clears timers', async () => {
    const realSet = global.setInterval;
    const realClear = global.clearInterval;
    const set = [];
    const cleared = [];
    global.setInterval = /** @type {any} */ ((fn, ms) => { const h = realSet(fn, ms); set.push(h); return h; });
    global.clearInterval = /** @type {any} */ ((h) => { cleared.push(h); realClear(h); });
    try {
      make();
      candles.start();
      assert.equal(set.length, 1);
      candles.stop();
      assert.deepEqual(cleared, set);
      assert.equal(unsubscribed, 2, 'both subscriptions dropped');
      assert.equal(candles.isSeeded(), false);
      calls.length = 0;
      await at(clock + 60_000);
      assert.deepEqual(calls, [], 'a poll after stop does nothing');
    } finally {
      global.setInterval = realSet;
      global.clearInterval = realClear;
    }
  });

  it('a seed that returns after stop changes nothing', async () => {
    make();
    candles.start({ timer: false });
    const pending = candles.poll();
    candles.stop();
    await pending;
    assert.equal(candles.isSeeded(), false);
  });
});
