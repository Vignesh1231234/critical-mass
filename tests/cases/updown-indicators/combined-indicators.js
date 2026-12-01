const { it } = require('node:test');
const assert = require('node:assert/strict');
const {
  calculateMACD,
  calculateMACDHistogramSeries,
  calculateMACDWithHistogramSeries,
  calculateStochastic,
} = require('../../../src/updown/indicators');

it('preserves the latest MACD and aligned histogram, including warmup bars', () => {
  const closes = [100, 103, 101, 104, 105, 107, 104, 100, 106, 109];
  const periods = [3, 5, 2];
  const short = calculateMACDWithHistogramSeries(closes.slice(0, 6), ...periods);
  assert.deepEqual(short, { macd: 0, signal: 0, histogram: 0, histogramSeries: Array(6).fill(0) });

  const { histogramSeries, ...latest } = calculateMACDWithHistogramSeries(closes, ...periods);
  assert.deepEqual(latest, {
    macd: 1.0568544238683018,
    signal: 0.7959104938271525,
    histogram: 0.26094393004114924,
  });
  assert.deepEqual(histogramSeries, [
    0, 0, 0, 0, 0, 0.05833333333333002, -0.2092592592592577,
    -0.4050925925925961, 0.10552983539094851, 0.26094393004114924,
  ]);
  assert.deepEqual(calculateMACD(closes, ...periods), latest);
  assert.deepEqual(calculateMACDHistogramSeries(closes, ...periods), histogramSeries);
});

it('scores the previous stochastic bar without including the current bar', () => {
  const bars = Array.from({ length: 350 }, (_, i) => ({
    high: 101 + i % 9,
    low: 90 - i % 4,
    close: 96 + i % 5,
  }));
  for (const length of [15, 16, 17, 18, 350]) {
    const history = bars.slice(0, length);
    assert.deepEqual(calculateStochastic(history, 14, 3, 1), calculateStochastic(history.slice(0, -1)));
  }
  assert.equal(calculateStochastic(bars.slice(0, 16), 14, 3, 1), null);
  assert.notDeepEqual(calculateStochastic(bars, 14, 3, 1), calculateStochastic(bars));
});
