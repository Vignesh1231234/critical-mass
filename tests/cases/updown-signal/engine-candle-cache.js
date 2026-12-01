const { it } = require('node:test');
const assert = require('node:assert/strict');
const { createSignalEngine } = require('../../../src/updown/signal-engine');
const { calculateRSI } = require('../../../src/updown/indicators');

const toCandles = (closes) => closes.map((close, i) => ({
  open: close, high: close + 1, low: close - 1, close, volume: 10, timestamp: i * 300_000,
}));

it('caches unchanged completed bars and reruns clock- and metric-dependent decisions', () => {
  const timeframes = {
    '1m': toCandles(Array(20).fill(100)),
    '5m': toCandles(Array(55).fill(100)),
    '1h': toCandles(Array(210).fill(100)),
    '1d': toCandles(Array(55).fill(100)),
    '1w': toCandles(Array(10).fill(100)),
  };
  let now = Date.UTC(2020, 0, 1, 1);
  const expiry = now + 7 * 3_600_000;
  const engine = createSignalEngine({ getCandles: tf => [...(timeframes[tf] ?? [])] }, { now: () => now });
  const first = engine.computeSignals(expiry, { byHour: { 1: { accuracy: 60, total: 20 } } });
  now += 2 * 3_600_000;
  const later = engine.computeSignals(expiry, { byHour: { 3: { accuracy: 40, total: 20 } } });
  for (const tf of Object.keys(first.timeframes)) {
    assert.equal(later.timeframes[tf].indicators, first.timeframes[tf].indicators);
  }
  for (const key of ['trendFilter', 'weeklyTrend', 'dailySMA', 'volatility']) {
    assert.equal(later[key], first[key]);
  }
  assert.equal(first.noTradeZone, false);
  assert.equal(later.noTradeZone, true);
  assert.equal(later.timestamp, now);
  assert.equal(first.todMultiplier, 1.10);
  assert.equal(later.todMultiplier, 0.90);

  timeframes['1m'].push({ ...timeframes['1m'].at(-1) });
  const moreBars = engine.computeSignals();
  assert.equal(moreBars.timeframes['1m'].candleCount, 21);
  assert.notEqual(moreBars.timeframes['1m'].indicators, later.timeframes['1m'].indicators);
  assert.equal(moreBars.timeframes['5m'].indicators, later.timeframes['5m'].indicators);

  // A same-close correction still affects ATR and stochastic inputs.
  timeframes['5m'].at(-1).high += 20;
  const corrected = engine.computeSignals();
  assert.ok(corrected.volatility.atr > moreBars.volatility.atr);
  assert.notEqual(corrected.timeframes['5m'].indicators, moreBars.timeframes['5m'].indicators);
  assert.equal(corrected.weeklyTrend, moreBars.weeklyTrend);
  assert.equal(corrected.trendFilter, moreBars.trendFilter);

  timeframes['1w'].at(-1).close = 120;
  const weekly = engine.computeSignals();
  assert.equal(weekly.weeklyTrend.weeklyBias, 'bullish');
  assert.equal(weekly.volatility, corrected.volatility);
  assert.equal(weekly.timeframes['5m'].indicators, corrected.timeframes['5m'].indicators);

  timeframes['1h'] = toCandles(Array.from({ length: 210 }, (_, i) => 100 + i));
  const trending = engine.computeSignals();
  assert.equal(trending.trendFilter.trendBias, 'bullish');
  assert.notEqual(trending.timeframes['5m'].indicators, weekly.timeframes['5m'].indicators);
  assert.equal(trending.volatility, weekly.volatility);
});

it('only invalidates timeframe results when the adaptive weight values change', () => {
  const candles = toCandles(Array(30).fill(100));
  candles.at(-1).close = 99;
  const engine = createSignalEngine({ getCandles: tf => tf === '5m' ? candles : [] });
  engine.setIndicatorWeights({ rsi: 0.25, macd: 0.15 });
  const before = engine.computeSignals();
  engine.setIndicatorWeights({ macd: 0.15, rsi: 0.25 });
  const repeated = engine.computeSignals();
  assert.equal(repeated.timeframes['5m'].scores, before.timeframes['5m'].scores);
  engine.setIndicatorWeights({ macd: 0.15, rsi: 0.75 });
  const changed = engine.computeSignals();
  assert.notEqual(changed.timeframes['5m'].score, before.timeframes['5m'].score);
  assert.deepEqual(changed.timeframes['5m'].scores, before.timeframes['5m'].scores);
  assert.equal(changed.volatility, before.volatility);
});

it('does not reuse cached histories from a different candle source with identical tails', () => {
  const first = toCandles(Array(55).fill(100));
  const second = toCandles([...Array(54).fill(110), 100]);
  let source = 'coinbase';
  const engine = createSignalEngine({
    getCandles: (tf) => ['5m', '1d'].includes(tf) ? (source === 'coinbase' ? first : second) : [],
    getSourceKey: () => source,
  });
  const coinbase = engine.computeSignals();
  source = 'cryptocom';
  const index = engine.computeSignals();
  assert.equal(coinbase.timeframes['5m'].indicators.rsi, 50);
  assert.equal(index.timeframes['5m'].indicators.rsi, 0);
  assert.equal(coinbase.dailySMA.sma50, 100);
  assert.equal(index.dailySMA.sma50, 109.8);
});

it('keeps the latest scalar RSI through warmup and on flat and mixed closes', () => {
  const mixed = Array.from({ length: 80 }, (_, i) => 100 + i % 9 - i % 4);
  for (const closes of [mixed.slice(0, 14), mixed.slice(0, 15), Array(50).fill(100), mixed]) {
    const candles = toCandles(closes);
    const engine = createSignalEngine({ getCandles: tf => tf === '5m' ? candles : [] });
    assert.equal(engine.computeSignals().timeframes['5m'].indicators.rsi, calculateRSI(closes));
  }
});
