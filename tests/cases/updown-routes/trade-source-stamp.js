// @ts-check
/**
 * A logged trade records which venue priced its BTC marks (btcPriceAtEntry),
 * so trades priced on Coinbase and on the Crypto.com index are never mixed unseen.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const registerUpdownRoutes = require('../../../src/routes/updown-routes');
const { writeJSON } = require('../../../src/shared-utils');

const createFakeApp = () => {
  const handlers = {};
  const register = (method) => (route, handler) => {
    handlers[`${method} ${route}`] = handler;
  };
  return { handlers, get: register('GET'), put: register('PUT'), patch: register('PATCH'), post: register('POST'), delete: register('DELETE') };
};

const invoke = async (app, key, req) => {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  await app.handlers[key]({ body: {}, params: {}, query: {}, ...req }, res, (err) => { throw err; });
  return res;
};

describe('UpDown trades carry the price source', () => {
  it('trade-log entries carry priceSource', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'updown-trade-source-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    let source = 'cryptocom';
    const app = createFakeApp();
    registerUpdownRoutes(app, {
      updownService: {
        getTradeContext: () => ({ priceSource: source, lastPrice: source === 'cryptocom' ? 200 : 100, contract: {}, position: null, latestSignal: null }),
        getPriceAt: () => (source === 'cryptocom' ? 201 : 101),
      },
      candleCache: { getAllCandles: () => [] },
      readJSON: (file, fallback) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback),
      writeJSON,
      DATA_DIR: dir,
    });

    const added = await invoke(app, 'POST /api/updown/trades', { body: { cost: 10, returnAmount: 12 } });
    assert.equal(added.statusCode, 200, JSON.stringify(added.body));
    assert.equal(added.body.trade.priceSource, 'cryptocom');
    assert.equal(added.body.trade.btcPriceAtEntry, 200);

    // An edit that re-prices the entry restamps it with the venue that priced it.
    source = 'coinbase';
    const id = added.body.trade.id;
    const noted = await invoke(app, 'PUT /api/updown/trades/:id', { params: { id: String(id) }, body: { note: 'kept' } });
    assert.equal(noted.body.trade.priceSource, 'cryptocom', 'a note edit leaves the entry price and its source alone');
    const repriced = await invoke(app, 'PUT /api/updown/trades/:id', { params: { id: String(id) }, body: { boughtAt: Date.now() - 60_000 } });
    assert.equal(repriced.body.trade.btcPriceAtEntry, 101);
    assert.equal(repriced.body.trade.priceSource, 'coinbase');

    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'updown-trades.json'), 'utf8'));
    assert.equal(saved.trades[0].priceSource, 'coinbase');
  });
});
