// @ts-check
'use strict';

/**
 * The venue UpDown prices from: one interface over the shared Coinbase candle cache
 * and the Crypto.com index candles (cryptocom-candles.js). The service reads every
 * candle and seeded check through the selected source and never falls back to the
 * other one.
 */

/** @typedef {'coinbase'|'cryptocom'} PriceSourceName */

/**
 * @typedef {Object} PriceSource
 * @property {PriceSourceName} name
 * @property {'Coinbase'|'Crypto.com index'} label
 * @property {(tf: string) => Array<{timestamp: number, close: number}>} getCandles - completed candles, oldest first
 * @property {() => boolean} isSeeded
 * @property {() => boolean} isSubstituteLatest - the newest 1m candle is a BTC_USD stand-in for the index
 * @property {() => number} substitutesLastHour
 */

/** @type {ReadonlyArray<PriceSourceName>} */
const PRICE_SOURCE_NAMES = ['coinbase', 'cryptocom'];

/**
 * @param {Object} deps
 * @param {{getCandles: (exchange: string, tf: string) => any[], isSeeded: (exchange: string) => boolean}} deps.candleCache
 * @param {{getCandles: (tf: string) => any[], isSeeded: () => boolean, isSubstituteLatest: () => boolean, getStatus: () => {substitutesLastHour: number}} | null} deps.cryptocomCandles
 * @returns {{get: (name: string) => PriceSource | undefined}}
 */
const createPriceSources = ({ candleCache, cryptocomCandles }) => {
  /** @type {Record<PriceSourceName, PriceSource>} */
  const sources = {
    coinbase: {
      name: 'coinbase',
      label: 'Coinbase',
      getCandles: (tf) => candleCache.getCandles('coinbase', tf),
      isSeeded: () => candleCache.isSeeded('coinbase'),
      isSubstituteLatest: () => false,
      substitutesLastHour: () => 0,
    },
    cryptocom: {
      name: 'cryptocom',
      label: 'Crypto.com index',
      getCandles: (tf) => cryptocomCandles?.getCandles(tf) ?? [],
      isSeeded: () => cryptocomCandles?.isSeeded() ?? false,
      isSubstituteLatest: () => cryptocomCandles?.isSubstituteLatest() ?? false,
      substitutesLastHour: () => cryptocomCandles?.getStatus().substitutesLastHour ?? 0,
    },
  };
  return {
    get: (name) => (PRICE_SOURCE_NAMES.includes(/** @type {PriceSourceName} */ (name)) ? sources[/** @type {PriceSourceName} */ (name)] : undefined),
  };
};

module.exports = { createPriceSources, PRICE_SOURCE_NAMES };
