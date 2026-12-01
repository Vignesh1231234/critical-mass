// @ts-check
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createGeminiAdapter } = require('../../../src/adapters/gemini/api');
const { instrumentAdapterForHealth } = require('../../../src/health-monitor');

const originalFetch = global.fetch;
let adapter;

beforeEach(() => {
  adapter = createGeminiAdapter();
});

afterEach(() => {
  global.fetch = originalFetch;
});

const reply = (body, status = 200) => {
  global.fetch = async () => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 503 ? 'Service Unavailable' : 'OK',
    json: async () => body,
  });
};

describe('Gemini getCandles failure handling (#2220)', () => {
  it('maps valid candle arrays and preserves a genuine empty array', async () => {
    reply([[1700000000, '1', '2', '0.5', '1.5', '4']]);
    assert.deepEqual(await adapter.getCandles('BTC-USDC', 0, 1, 'ONE_MINUTE'), [
      { timestamp: 1700000000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 4 },
    ]);

    reply([]);
    assert.deepEqual(await adapter.getCandles('BTC-USDC', 0, 1, 'ONE_MINUTE'), []);
  });

  it('propagates HTTP errors and records the failed REST call for health monitoring', async () => {
    reply({ error: 'unavailable' }, 503);
    const health = { errors: 0, recordRestError() { this.errors++; }, recordRestLatency() {}, recordRateLimit() {}, recordAuthDenied() {} };
    const instrumented = instrumentAdapterForHealth(adapter, health);

    await assert.rejects(instrumented.getCandles('BTC-USDC', 0, 1, 'ONE_MINUTE'), /Gemini API 503/);
    assert.equal(health.errors, 1);
  });

  it('propagates transport errors with the public network status and endpoint', async () => {
    global.fetch = async () => { throw new Error('connection reset'); };
    await assert.rejects(adapter.getCandles('BTC-USDC', 0, 1, 'ONE_MINUTE'), (err) => {
      assert.equal(err.status, 'network');
      assert.equal(err.endpoint, '/v2/candles/btcusd/1m');
      return true;
    });
  });

  it('rejects a non-array success payload as an endpoint network error', async () => {
    reply({ candles: [] });
    await assert.rejects(adapter.getCandles('BTC-USDC', 0, 1, 'ONE_MINUTE'), (err) => {
      assert.equal(err.status, 'network');
      assert.equal(err.endpoint, '/v2/candles/btcusd/1m');
      assert.match(err.message, /Unexpected response format/);
      return true;
    });
  });
});
