// @ts-check
/**
 * GET /api/updown/candles serves the charts: the selected venue's candles and the
 * other venue's closes for the overlay, each named, never mixed.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const registerUpdownRoutes = require('../../../src/routes/updown-routes');
const { createUpDownService } = require('../../../src/updown/updown-service');
const { createPriceSources } = require('../../../src/updown/price-source');
const { TIMEFRAME_KEYS } = require('../../../src/candle-aggregator');

const createFakeApp = () => {
  const handlers = {};
  const register = (method) => (route, handler) => {
    handlers[`${method} ${route}`] = handler;
  };
  return { handlers, get: register('GET'), put: register('PUT'), patch: register('PATCH'), post: register('POST'), delete: register('DELETE') };
};

const invoke = async (app, key) => {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  await app.handlers[key]({ body: {}, params: {}, query: {} }, res, (err) => { throw err; });
  return res;
};

const candle = (timestamp, close) => ({ timestamp, open: close - 1, high: close + 1, low: close - 2, close, volume: 3 });

/** Coinbase closes at 100s, Crypto.com at 200s, so every value names its venue. */
const routesFor = ({ selected, saved = null }) => {
  const priceSources = createPriceSources({
    candleCache: {
      getCandles: (exchange, tf) => (exchange === 'coinbase' && tf === '1m' ? [candle(60_000, 101), candle(120_000, 102)] : []),
      isSeeded: () => true,
    },
    cryptocomCandles: {
      getCandles: (tf) => (tf === '1m' ? [candle(60_000, 201), candle(120_000, 202)] : tf === '1h' ? [candle(0, 250)] : []),
      isSeeded: () => true,
      isSubstituteLatest: () => false,
      getStatus: () => ({ substitutesLastHour: 0 }),
    },
  });
  const updownService = createUpDownService({ to: () => ({ emit: () => {} }) }, {
    readJSON: () => saved,
    writeJSON: () => {},
    DATA_DIR: '/tmp/updown-candle-history',
    priceSources,
    getPriceSource: () => selected,
  });
  const app = createFakeApp();
  registerUpdownRoutes(app, { updownService, readJSON: () => null, writeJSON: () => {}, DATA_DIR: '/tmp/updown-candle-history' });
  return app;
};

describe('UpDown candle history', () => {
  it('GET /api/updown/candles returns active source and overlay closes', async () => {
    const res = await invoke(routesFor({ selected: 'cryptocom' }), 'GET /api/updown/candles');
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.source, 'cryptocom');
    assert.deepEqual(Object.keys(res.body.candles).sort(), [...TIMEFRAME_KEYS].sort());
    assert.deepEqual(res.body.candles['1m'], [candle(60_000, 201), candle(120_000, 202)]);
    assert.deepEqual(res.body.candles['1h'], [candle(0, 250)]);
    assert.equal(res.body.overlay.source, 'coinbase');
    assert.deepEqual(Object.keys(res.body.overlay.closes).sort(), [...TIMEFRAME_KEYS].sort());
    assert.deepEqual(res.body.overlay.closes['1m'], [{ timestamp: 60_000, close: 101 }, { timestamp: 120_000, close: 102 }]);
    assert.deepEqual(res.body.overlay.closes['1h'], []);

    const coinbase = await invoke(routesFor({ selected: 'coinbase' }), 'GET /api/updown/candles');
    assert.equal(coinbase.body.source, 'coinbase');
    assert.deepEqual(coinbase.body.candles['1m'].map(c => c.close), [101, 102]);
    assert.equal(coinbase.body.overlay.source, 'cryptocom');
    assert.deepEqual(coinbase.body.overlay.closes['1m'].map(c => c.close), [201, 202]);
  });

  it('an unreadable setting serves the paper history\'s source, else Coinbase, and says which', async () => {
    const stamped = await invoke(routesFor({ selected: null, saved: { formatVersion: 1, priceSource: 'cryptocom' } }), 'GET /api/updown/candles');
    assert.equal(stamped.body.source, 'cryptocom');
    assert.deepEqual(stamped.body.candles['1m'].map(c => c.close), [201, 202]);
    assert.equal(stamped.body.overlay.source, 'coinbase');

    const fresh = await invoke(routesFor({ selected: null }), 'GET /api/updown/candles');
    assert.equal(fresh.body.source, 'coinbase');
    assert.deepEqual(fresh.body.candles['1m'].map(c => c.close), [101, 102]);
    assert.equal(fresh.body.overlay.source, 'cryptocom');
    assert.deepEqual(fresh.body.overlay.closes['1m'].map(c => c.close), [201, 202]);
  });
});
