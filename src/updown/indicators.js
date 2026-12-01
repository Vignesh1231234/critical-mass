// @ts-check
/**
 * UpDown Dashboard Technical Indicators
 *
 * Pure functions for signal generation:
 * - RSI (Wilder-smoothed)
 * - Stochastic Oscillator (%K, %D)
 * - MACD (EMA-based with signal line and histogram)
 * - Bollinger Bands (with %B and bandwidth)
 */

/**
 * Calculate EMA over a plain number array (internal helper for MACD)
 * @param {number[]} values - Array of numbers (oldest first)
 * @param {number} period - EMA period
 * @returns {number[]} Full EMA series (same length as input, first `period-1` values are 0)
 */
const emaFromValues = (values, period) => {
  const result = new Array(values.length).fill(0);
  if (!values || values.length < period) return result;

  const multiplier = 2 / (period + 1);

  // Seed with SMA of first `period` values
  let ema = 0;
  for (let i = 0; i < period; i++) {
    ema += values[i];
  }
  ema /= period;
  result[period - 1] = ema;

  for (let i = period; i < values.length; i++) {
    ema = (values[i] - ema) * multiplier + ema;
    result[i] = ema;
  }

  return result;
};

/**
 * Calculate RSI using Wilder's smoothing method
 * @param {number[]} closes - Array of closing prices (oldest first)
 * @param {number} [period=14] - RSI period
 * @returns {number|null} RSI value 0-100, or null if insufficient data (issue #212B —
 *   callers must NOT treat null as 0; a bare 0 reads as extreme-oversold to the scorers)
 */
const calculateRSI = (closes, period = 14) => {
  if (!closes || closes.length < period + 1) return null;

  let avgGain = 0;
  let avgLoss = 0;

  // Initial average gain/loss from first `period` changes
  for (let i = 1; i <= period; i++) {
    const change = closes[i] - closes[i - 1];
    if (change > 0) avgGain += change;
    else avgLoss += Math.abs(change);
  }
  avgGain /= period;
  avgLoss /= period;

  // Wilder's smoothing for remaining values
  for (let i = period + 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? Math.abs(change) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  // A perfectly flat window (no gains AND no losses) is conventionally RSI=50
  // (neutral), not RSI=100 — issue #212A. RSI=100 is reserved for "all gains,
  // zero losses" (a real, if rare, all-up move).
  if (avgGain === 0 && avgLoss === 0) return 50;
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - (100 / (1 + rs));
};

/**
 * Calculate Stochastic Oscillator (%K and %D)
 * @param {Array<{high: number, low: number, close: number}>} candles - Candle data (oldest first)
 * @param {number} [kPeriod=14] - %K lookback period
 * @param {number} [dPeriod=3] - %D smoothing period (SMA of %K)
 * @param {number} [endOffset=0] - Completed bars to skip at the end
 * @returns {{k: number, d: number}|null} Both 0-100 once the full %D window is available
 */
const calculateStochastic = (candles, kPeriod = 14, dPeriod = 3, endOffset = 0) => {
  if (!candles) return null;
  const end = candles.length - endOffset;
  if (end < kPeriod + dPeriod - 1) return null;

  // Calculate raw %K values for enough periods to compute %D
  const kValues = [];
  const startIdx = end - dPeriod;

  for (let i = startIdx; i < end; i++) {
    let highest = -Infinity;
    let lowest = Infinity;
    for (let j = i - kPeriod + 1; j <= i; j++) {
      const c = candles[j];
      if (c.high > highest) highest = c.high;
      if (c.low < lowest) lowest = c.low;
    }
    const range = highest - lowest;
    const k = range === 0 ? 50 : ((candles[i].close - lowest) / range) * 100;
    kValues.push(k);
  }

  const currentK = kValues[kValues.length - 1];

  // %D is SMA of last dPeriod %K values
  const d = kValues.reduce((sum, v) => sum + v, 0) / dPeriod;

  return { k: currentK, d };
};

/**
 * Calculate MACD and its aligned histogram series with one set of EMA calculations
 * @param {number[]} closes - Array of closing prices (oldest first)
 * @param {number} [fast=12] - Fast EMA period
 * @param {number} [slow=26] - Slow EMA period
 * @param {number} [signalPeriod=9] - Signal line EMA period
 * @returns {{macd: number, signal: number, histogram: number, histogramSeries: number[]}} Zeros if insufficient data
 */
const calculateMACDWithHistogramSeries = (closes, fast = 12, slow = 26, signalPeriod = 9) => {
  const histogramSeries = new Array(closes?.length ?? 0).fill(0);
  if (!closes || closes.length < slow + signalPeriod) {
    return { macd: 0, signal: 0, histogram: 0, histogramSeries };
  }

  const fastEMA = emaFromValues(closes, fast);
  const slowEMA = emaFromValues(closes, slow);

  // MACD line = fastEMA - slowEMA (valid from index slow-1 onward)
  const macdLine = [];
  const offset = slow - 1;
  for (let i = offset; i < closes.length; i++) {
    macdLine.push(fastEMA[i] - slowEMA[i]);
  }

  // Signal line = EMA of MACD line. Leave the unsmoothed bars at zero
  // to avoid spurious divergence from raw MACD values.
  const signalLine = emaFromValues(macdLine, signalPeriod);
  for (let i = signalPeriod - 1; i < macdLine.length; i++) {
    histogramSeries[offset + i] = macdLine[i] - signalLine[i];
  }

  const macd = macdLine[macdLine.length - 1];
  const signal = signalLine[signalLine.length - 1];

  return {
    macd,
    signal,
    histogram: macd - signal,
    histogramSeries,
  };
};

/**
 * Return the latest MACD (Moving Average Convergence Divergence) values.
 * @param {number[]} closes - Array of closing prices (oldest first)
 * @param {number} [fast=12] - Fast EMA period
 * @param {number} [slow=26] - Slow EMA period
 * @param {number} [signalPeriod=9] - Signal line EMA period
 * @returns {{macd: number, signal: number, histogram: number}} Zeros if insufficient data
 */
const calculateMACD = (closes, fast = 12, slow = 26, signalPeriod = 9) => {
  const { macd, signal, histogram } = calculateMACDWithHistogramSeries(closes, fast, slow, signalPeriod);
  return { macd, signal, histogram };
};

/**
 * Calculate Bollinger Bands
 * @param {number[]} closes - Array of closing prices (oldest first)
 * @param {number} [period=20] - SMA period
 * @param {number} [mult=2] - Standard deviation multiplier
 * @returns {{upper: number, middle: number, lower: number, percentB: number|null, bandwidth: number}}
 *   percentB is null if insufficient data (issue #212B — a bare 0 reads as
 *   extreme-oversold to scoreBollinger, indistinguishable from a real reading)
 */
const calculateBollingerBands = (closes, period = 20, mult = 2) => {
  if (!closes || closes.length < period) {
    return { upper: 0, middle: 0, lower: 0, percentB: null, bandwidth: 0 };
  }

  // SMA of last `period` closes
  const window = closes.slice(-period);
  const middle = window.reduce((sum, v) => sum + v, 0) / period;

  // Standard deviation
  const squaredDiffs = window.map(v => (v - middle) ** 2);
  const variance = squaredDiffs.reduce((sum, v) => sum + v, 0) / period;
  const stdDev = Math.sqrt(variance);

  const upper = middle + mult * stdDev;
  const lower = middle - mult * stdDev;

  const bandWidth = upper - lower;
  const currentPrice = closes[closes.length - 1];
  const percentB = bandWidth === 0 ? 0.5 : (currentPrice - lower) / bandWidth;
  const bandwidth = middle === 0 ? 0 : bandWidth / middle;

  return { upper, middle, lower, percentB, bandwidth };
};

/**
 * Calculate RSI series (full array) using Wilder's smoothing method
 * Same algorithm as calculateRSI but returns the full series
 * @param {number[]} closes - Array of closing prices (oldest first)
 * @param {number} [period=14] - RSI period
 * @returns {number[]} Array of RSI values (first `period` values are 0)
 */
const calculateRSISeries = (closes, period = 14) => {
  const result = new Array(closes?.length ?? 0).fill(0);
  if (!closes || closes.length < period + 1) return result;

  let avgGain = 0;
  let avgLoss = 0;

  for (let i = 1; i <= period; i++) {
    const change = closes[i] - closes[i - 1];
    if (change > 0) avgGain += change;
    else avgLoss += Math.abs(change);
  }
  avgGain /= period;
  avgLoss /= period;

  // Flat window (no gains AND no losses) → neutral 50, not 100 (issue #212A).
  result[period] = (avgGain === 0 && avgLoss === 0) ? 50 : avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss));

  for (let i = period + 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? Math.abs(change) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    result[i] = (avgGain === 0 && avgLoss === 0) ? 50 : avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss));
  }

  return result;
};

/**
 * Calculate On-Balance Volume (OBV)
 * @param {Array<{close: number, volume: number}>} candles - Candle data (oldest first)
 * @param {number} [lookback=14] - Lookback period for slope normalization
 * @returns {{obv: number, slope: number, direction: 'up'|'down'|'neutral'}}
 */
const calculateOBV = (candles, lookback = 14) => {
  if (!candles || candles.length < 2) return { obv: 0, slope: 0, direction: 'neutral' };

  // Compute cumulative OBV
  const obvSeries = [0];
  for (let i = 1; i < candles.length; i++) {
    const prev = obvSeries[i - 1];
    if (candles[i].close > candles[i - 1].close) {
      obvSeries.push(prev + (candles[i].volume || 0));
    } else if (candles[i].close < candles[i - 1].close) {
      obvSeries.push(prev - (candles[i].volume || 0));
    } else {
      obvSeries.push(prev);
    }
  }

  const obv = obvSeries[obvSeries.length - 1];

  // Compute normalized slope over lookback period using linear regression
  const slice = obvSeries.slice(-lookback);
  if (slice.length < 3) return { obv, slope: 0, direction: 'neutral' };

  const n = slice.length;
  let sumX = 0, sumY = 0, sumXY = 0, sumX2 = 0;
  for (let i = 0; i < n; i++) {
    sumX += i;
    sumY += slice[i];
    sumXY += i * slice[i];
    sumX2 += i * i;
  }
  const rawSlope = (n * sumXY - sumX * sumY) / (n * sumX2 - sumX * sumX);

  // Normalize slope by recent average volume (NOT by the cumulative OBV level — issue
  // #696). Normalizing by avgAbsOBV made the score depend on where the rolling candle
  // buffer happened to start (and how much trend the now-discarded older history
  // contained): a long prior uptrend inflates the OBV level and crushes the slope
  // toward 0, while a level that has drifted near 0 saturates the slope to ±1, even
  // when the last `lookback` candles carry identical recent volume flow. Average
  // volume over the same window is local to the lookback and carries no such
  // history dependency, so the same recent volume always produces the same slope.
  const windowCandles = candles.slice(-n);
  const avgVolume = windowCandles.reduce((s, c) => s + Math.abs(c.volume || 0), 0) / n;
  const slope = avgVolume > 0 ? Math.max(-1, Math.min(1, rawSlope / avgVolume)) : 0;

  /** @type {'neutral'|'up'|'down'} */
  let direction = 'neutral';
  if (slope > 0.1) direction = 'up';
  else if (slope < -0.1) direction = 'down';

  return { obv, slope, direction };
};

/**
 * Calculate MACD histogram series (full array, same length as closes)
 * Useful for divergence detection where we need the full histogram history.
 * @param {number[]} closes - Array of closing prices (oldest first)
 * @param {number} [fast=12]
 * @param {number} [slow=26]
 * @param {number} [signalPeriod=9]
 * @returns {number[]} Histogram array (zeros where insufficient data)
 */
const calculateMACDHistogramSeries = (closes, fast = 12, slow = 26, signalPeriod = 9) =>
  calculateMACDWithHistogramSeries(closes, fast, slow, signalPeriod).histogramSeries;

/**
 * Calculate Average Directional Index (ADX) using Wilder's method
 * @param {Array<{high: number, low: number, close: number}>} candles - Candle data (oldest first)
 * @param {number} [period=14] - ADX smoothing period
 * @returns {{adx: number, plusDI: number, minusDI: number, trending: boolean}}
 */
const calculateADX = (candles, period = 14) => {
  if (!candles || candles.length < period * 2) {
    return { adx: 0, plusDI: 0, minusDI: 0, trending: false };
  }

  // Compute True Range, +DM, -DM
  const trList = [];
  const plusDM = [];
  const minusDM = [];

  for (let i = 1; i < candles.length; i++) {
    const high = candles[i].high;
    const low = candles[i].low;
    const prevClose = candles[i - 1].close;

    // True Range
    const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
    trList.push(tr);

    // Directional Movement
    const upMove = high - candles[i - 1].high;
    const downMove = candles[i - 1].low - low;

    if (upMove > downMove && upMove > 0) {
      plusDM.push(upMove);
    } else {
      plusDM.push(0);
    }

    if (downMove > upMove && downMove > 0) {
      minusDM.push(downMove);
    } else {
      minusDM.push(0);
    }
  }

  // Wilder's smoothing for TR, +DM, -DM (first value = sum of first `period`)
  let smoothTR = 0, smoothPlusDM = 0, smoothMinusDM = 0;
  for (let i = 0; i < period; i++) {
    smoothTR += trList[i];
    smoothPlusDM += plusDM[i];
    smoothMinusDM += minusDM[i];
  }

  // Compute DI values and DX for Wilder's smoothing of ADX
  const dxValues = [];

  for (let i = period - 1; i < trList.length; i++) {
    if (i >= period) {
      smoothTR = smoothTR - smoothTR / period + trList[i];
      smoothPlusDM = smoothPlusDM - smoothPlusDM / period + plusDM[i];
      smoothMinusDM = smoothMinusDM - smoothMinusDM / period + minusDM[i];
    }

    const pDI = smoothTR > 0 ? (smoothPlusDM / smoothTR) * 100 : 0;
    const mDI = smoothTR > 0 ? (smoothMinusDM / smoothTR) * 100 : 0;
    const diSum = pDI + mDI;
    const dx = diSum > 0 ? (Math.abs(pDI - mDI) / diSum) * 100 : 0;
    dxValues.push({ dx, pDI, mDI });
  }

  // First ADX = average of first `period` DX values
  let adx = 0;
  for (let i = 0; i < period; i++) {
    adx += dxValues[i].dx;
  }
  adx /= period;

  // Wilder's smoothing for ADX
  for (let i = period; i < dxValues.length; i++) {
    adx = (adx * (period - 1) + dxValues[i].dx) / period;
  }

  const last = dxValues[dxValues.length - 1];

  return {
    adx: Math.round(adx * 100) / 100,
    plusDI: Math.round(last.pDI * 100) / 100,
    minusDI: Math.round(last.mDI * 100) / 100,
    trending: adx > 25,
  };
};

/**
 * Calculate Williams %R
 * Measures overbought/oversold levels, complementary to Stochastic
 * @param {Array<{high: number, low: number, close: number}>} candles - Candle data (oldest first)
 * @param {number} [period=14] - Lookback period
 * @returns {number|null} Williams %R value (-100 to 0), null if insufficient data
 */
const calculateWilliamsR = (candles, period = 14) => {
  if (!candles || candles.length < period) return null;

  const window = candles.slice(-period);
  let highest = -Infinity;
  let lowest = Infinity;
  for (const c of window) {
    if (c.high > highest) highest = c.high;
    if (c.low < lowest) lowest = c.low;
  }

  const range = highest - lowest;
  if (range === 0) return -50;

  return ((highest - candles[candles.length - 1].close) / range) * -100;
};

/**
 * Calculate Commodity Channel Index (CCI)
 * Measures deviation from the statistical mean, useful for mean-reversion timing
 * @param {Array<{high: number, low: number, close: number}>} candles - Candle data (oldest first)
 * @param {number} [period=20] - Lookback period
 * @returns {number|null} CCI value (unbounded, typically -200 to +200), null if insufficient data
 */
const calculateCCI = (candles, period = 20) => {
  if (!candles || candles.length < period) return null;

  const window = candles.slice(-period);
  const typicalPrices = window.map(c => (c.high + c.low + c.close) / 3);
  const mean = typicalPrices.reduce((s, v) => s + v, 0) / period;
  const meanDeviation = typicalPrices.reduce((s, v) => s + Math.abs(v - mean), 0) / period;

  if (meanDeviation === 0) return 0;

  const currentTP = typicalPrices[typicalPrices.length - 1];
  return (currentTP - mean) / (0.015 * meanDeviation);
};

/**
 * Calculate Simple Moving Average from candle closes
 * @param {Array<{close: number}>} candles - Candle data (oldest first)
 * @param {number} period - SMA period
 * @returns {number} SMA value (0 if insufficient data)
 */
const calculateSMA = (candles, period) => {
  if (!candles || candles.length < period) return 0;

  let sum = 0;
  for (let i = candles.length - period; i < candles.length; i++) {
    sum += candles[i].close;
  }
  return sum / period;
};

module.exports = {
  calculateRSI,
  calculateRSISeries,
  calculateStochastic,
  calculateMACD,
  calculateMACDWithHistogramSeries,
  calculateMACDHistogramSeries,
  calculateBollingerBands,
  calculateOBV,
  calculateADX,
  calculateWilliamsR,
  calculateCCI,
  calculateSMA,
  emaFromValues,
};
