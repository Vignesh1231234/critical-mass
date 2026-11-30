// @ts-check
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { FakeWebSocket, installFakeWebSocket } = require('./helpers/fake-websocket');

const restoreWebSocket = installFakeWebSocket();
after(restoreWebSocket);

const { createBtcFeedService } = require('../src/btc-feed/btc-feed-service');

const T0 = 1_800_000_000_000;

const setup = (t, over = {}) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  const trades = [];
  const indexes = [];
  const tradeClients = [];
  const factory = (list) => (...args) => {
    const callbacks = args[args.length - 1];
    const instance = { args, callbacks, connects: 0, disconnects: 0, connect: () => { instance.connects++; }, disconnect: () => { instance.disconnects++; } };
    list.push(instance);
    return instance;
  };
  const emitted = [];
  const logs = { warn: [], error: [] };
  const historySamples = [];
  const historyDirs = [];
  const historyCalls = [];
  const secondRows = [];
  const secondCalls = [];
  const io = { to: (room) => ({ emit: (event, payload) => emitted.push({ room, event, payload }) }) };
  const service = createBtcFeedService(over.io || io, {
    DATA_DIR: '/data-root',
    createTradeFeed: factory(trades),
    createIndexClient: factory(indexes),
    createTradeClient: factory(tradeClients),
    createIndexHistory: ({ dir }) => {
      historyDirs.push(dir);
      return { add: (s) => historySamples.push(s), pause: async () => { historyCalls.push('pause'); }, resume: () => { historyCalls.push('resume'); } };
    },
    createSecondRecorder: () => ({
      record: (row) => secondRows.push(row),
      pause: async () => { secondCalls.push('pause'); },
      resume: () => { secondCalls.push('resume'); },
      prune: async () => { secondCalls.push('prune'); return 0; },
    }),
    logger: { info: () => {}, warn: (m) => logs.warn.push(m), error: (m) => logs.error.push(m) },
    ...over.deps,
  });
  t.after(() => service.stop());
  let id = 1;
  const trade = (feed, { side = 'buy', price = 100, size = 1, timestamp = Date.now(), tradeId = String(id++) } = {}) =>
    feed.callbacks.onTrade({ tradeId, price, size, side, timestamp });
  const cryptoTrade = (client, { price = 100, qty = 1, side = 'buy', timestamp = Date.now(), tradeId = `c${id++}` } = {}) =>
    client.callbacks.onTrade({ price, qty, side, timestamp, id: tradeId });
  const index = (client, value = 100, timestamp = Date.now()) => client.callbacks.onValue({ value, timestamp });
  /** Start, connect both sources and move to the first accepted second. */
  const live = () => {
    service.start();
    trades[0].callbacks.onConnect();
    indexes[0].callbacks.onConnect();
    tradeClients[0].callbacks.onConnect();
    t.mock.timers.tick(1000);
    emitted.length = 0;
  };
  const tick = (ms) => t.mock.timers.tick(ms);
  return { service, trades, indexes, tradeClients, cryptoTrade, emitted, logs, historySamples, historyDirs, historyCalls, secondRows, secondCalls, trade, index, live, tick };
};

describe('BTC feed sources', () => {
  it('opens Coinbase BTC-USD public-only with no credentials', (t) => {
    const { service, trades } = setup(t);
    service.start();
    const [exchange, config] = trades[0].args;
    assert.equal(exchange, 'coinbase');
    assert.equal(config.productId, 'BTC-USD');
    assert.equal(config.publicOnly, true);
    assert.equal('apiKey' in config || 'apiSecret' in config, false);
    assert.equal(trades[0].connects, 1);
  });

  it('counts volume by the taker side the feed reports', (t) => {
    const { service, trades, trade, live } = setup(t);
    live();
    trade(trades[0], { side: 'buy', size: 2 });
    trade(trades[0], { side: 'sell', size: 5 });
    const [bar] = service.getWindow(60).bars;
    assert.equal(bar.buyVolume, 2);
    assert.equal(bar.sellVolume, 5);
  });

  it('rejects a trade whose side is neither buy nor sell', (t) => {
    const { service, trades, trade, live } = setup(t);
    live();
    trade(trades[0], { side: 'unknown' });
    assert.deepEqual(service.getWindow(60).bars, []);
  });

  it('turns a raw Coinbase maker BUY frame into sell volume end to end', (t) => {
    FakeWebSocket.reset();
    const { service } = setup(t, { deps: { createTradeFeed: undefined } });
    service.start();
    const socket = FakeWebSocket.instances[0];
    socket.open();
    t.mock.timers.tick(1000);
    socket.receive(JSON.stringify({
      channel: 'market_trades',
      events: [{ type: 'update', trades: [{ trade_id: '1', product_id: 'BTC-USD', price: '100', size: '3', side: 'BUY', time: new Date().toISOString() }] }],
    }));
    const [bar] = service.getWindow(60).bars;
    assert.equal(bar.sellVolume, 3, 'Coinbase sends the maker side: exactly one layer (websocket-feed) must invert it');
    assert.equal(bar.buyVolume, 0);
  });

  it('records index values in the window and in history under DATA_DIR/btc-feed', (t) => {
    const { service, indexes, index, live, historySamples, historyDirs } = setup(t);
    live();
    index(indexes[0], 61234.5);
    assert.deepEqual(service.getWindow(60).index, [{ t: T0 + 1000, value: 61234.5 }]);
    assert.deepEqual(historySamples, [{ value: 61234.5, timestamp: T0 + 1000 }]);
    assert.deepEqual(historyDirs, [path.join('/data-root', 'btc-feed')]);
  });

  it('does not record a rejected index value', (t) => {
    const { indexes, index, live, historySamples } = setup(t);
    live();
    index(indexes[0], 100, Date.now() - 60_000);
    assert.deepEqual(historySamples, []);
  });

  it('limits the window to the requested seconds', (t) => {
    const { service, trades, trade, live, tick } = setup(t);
    live();
    for (let i = 0; i < 4; i++) { trade(trades[0]); tick(1000); }
    trade(trades[0]);
    assert.deepEqual(service.getWindow(2).bars.map(b => (b.t - T0) / 1000), [4, 5]);
  });
});

describe('BTC feed consumers', () => {
  it('hands accepted index values, and only those, to subscribers', (t) => {
    const { service, indexes, index, live } = setup(t);
    const seen = [];
    const unsubscribe = service.subscribeIndex((sample) => seen.push(sample));
    live();
    index(indexes[0], 61234.5);
    index(indexes[0], 100, Date.now() - 60_000);
    assert.deepEqual(seen, [{ value: 61234.5, timestamp: T0 + 1000 }]);
    unsubscribe();
    index(indexes[0], 61235, Date.now() + 1);
    assert.equal(seen.length, 1);
  });

  it('contains a subscriber that throws', (t) => {
    const { service, indexes, index, live, historySamples, logs } = setup(t);
    const seen = [];
    service.subscribeIndex(() => { throw new Error('consumer bug'); });
    service.subscribeIndex((sample) => seen.push(sample.value));
    live();
    index(indexes[0], 5);
    assert.deepEqual(seen, [5]);
    assert.equal(historySamples.length, 1);
    assert.match(logs.warn[0], /consumer bug/);
  });

  it('reports the latest accepted price of each source', (t) => {
    const { service, trades, indexes, trade, index, live, tick } = setup(t);
    assert.deepEqual(service.getLatest(), { coinbase: null, index: null, btcUsd: null });
    live();
    trade(trades[0], { price: 101 });
    index(indexes[0], 99);
    tick(400);
    assert.deepEqual(service.getLatest(), { coinbase: { value: 101, at: T0 + 1000 }, index: { value: 99, at: T0 + 1000 }, btcUsd: null });
  });

  it('keeps reporting the age of an old price rather than forgetting it', (t) => {
    const { service, trades, trade, live, tick } = setup(t);
    live();
    trade(trades[0], { price: 101 });
    tick(120_000);
    assert.deepEqual(service.getLatest().coinbase, { value: 101, at: T0 + 1000 });
  });
});

describe('BTC feed Crypto.com trades', () => {
  it('subscribeTrades receives accepted trades unchanged, until unsubscribed', (t) => {
    const { service, tradeClients, cryptoTrade, live } = setup(t);
    const seen = [];
    const unsubscribe = service.subscribeTrades((trade) => seen.push(trade));
    live();
    cryptoTrade(tradeClients[0], { price: 61000, qty: 0.5, side: 'sell', timestamp: 123, tradeId: 'a' });
    assert.deepEqual(seen, [{ price: 61000, qty: 0.5, side: 'sell', timestamp: 123, id: 'a' }]);
    unsubscribe();
    cryptoTrade(tradeClients[0]);
    assert.equal(seen.length, 1);
  });

  it('contains a trade subscriber that throws', (t) => {
    const { service, tradeClients, cryptoTrade, live, logs } = setup(t);
    const seen = [];
    service.subscribeTrades(() => { throw new Error('consumer bug'); });
    service.subscribeTrades((trade) => seen.push(trade.price));
    live();
    cryptoTrade(tradeClients[0], { price: 5 });
    assert.deepEqual(seen, [5]);
    assert.match(logs.warn[0], /consumer bug/);
  });

  it('getLatest reports btcUsd and getStatus reports trades', (t) => {
    const { service, tradeClients, cryptoTrade, live, tick } = setup(t);
    live();
    cryptoTrade(tradeClients[0], { price: 61234.5 });
    tick(400);
    assert.deepEqual(service.getLatest().btcUsd, { value: 61234.5, at: T0 + 1000 });
    assert.deepEqual(service.getStatus().trades, { connected: true, lastEventAt: T0 + 1000 });
  });

  it('a snapshot frame listed newest first records the newest price', (t) => {
    const { service, tradeClients, cryptoTrade, secondRows, live, tick } = setup(t);
    live();
    secondRows.length = 0;
    const at = Date.now();
    cryptoTrade(tradeClients[0], { price: 103, timestamp: at - 200 }); // newest first, as Crypto.com sends them
    cryptoTrade(tradeClients[0], { price: 102, timestamp: at - 5_000 });
    cryptoTrade(tradeClients[0], { price: 101, timestamp: at - 40_000 });
    assert.deepEqual(service.getLatest().btcUsd, { value: 103, at });
    tick(1000);
    assert.deepEqual(secondRows.map((r) => r.btcUsd), [103]);
  });

  it('an older trade arriving after a newer one does not move the last price', (t) => {
    const { service, tradeClients, cryptoTrade, live, tick } = setup(t);
    live();
    cryptoTrade(tradeClients[0], { price: 200, timestamp: Date.now() });
    const at = Date.now();
    tick(500);
    cryptoTrade(tradeClients[0], { price: 150, timestamp: at - 1_000 });
    assert.deepEqual(service.getLatest().btcUsd, { value: 200, at });
    cryptoTrade(tradeClients[0], { price: 210, timestamp: at });
    assert.equal(service.getLatest().btcUsd?.value, 210, 'a trade at the same exchange time still advances');
  });

  it('a trade more than 2s old is not written to the second file', (t) => {
    const { service, tradeClients, cryptoTrade, secondRows, live, tick } = setup(t);
    live();
    secondRows.length = 0;
    cryptoTrade(tradeClients[0], { price: 90, timestamp: Date.now() - 2_001 }); // the newest seen, but stale
    assert.equal(service.getLatest().btcUsd?.value, 90);
    tick(1000);
    assert.deepEqual(secondRows.map((r) => r.btcUsd), [], 'no row carries the stale price');
    cryptoTrade(tradeClients[0], { price: 91, timestamp: Date.now() - 2_000 });
    tick(1000);
    assert.deepEqual(secondRows.map((r) => r.btcUsd), [91]);
  });

  it('coverage is true only for a minute the source was connected for throughout', (t) => {
    const { service, tradeClients, cryptoTrade, live, tick } = setup(t);
    const start = Math.ceil((T0 + 1000) / 60_000) * 60_000;
    live();
    cryptoTrade(tradeClients[0]);
    assert.equal(service.getTradeCoverage(start), true, 'trades flowing since before the minute');
    assert.equal(service.getTradeCoverage(start - 120_000), false, 'not connected yet then');
    for (let s = 0; s < 150; s++) { cryptoTrade(tradeClients[0]); tick(1000); }
    assert.equal(service.getTradeCoverage(start), true);
    tradeClients[0].callbacks.onDisconnect();
    tick(2000);
    tradeClients[0].callbacks.onConnect();
    cryptoTrade(tradeClients[0]);
    const disconnectedMinute = Math.floor((Date.now() - 2000) / 60_000) * 60_000;
    assert.equal(service.getTradeCoverage(disconnectedMinute), false);
    assert.equal(service.getTradeCoverage(disconnectedMinute + 60_000), true);
    assert.equal(service.getTradeCoverage(start), true, 'earlier minutes are unaffected');
  });

  it('a minute starting within the subscribe delay after connect is not covered', (t) => {
    const { service, tradeClients, cryptoTrade, tick } = setup(t);
    service.start();
    const start = Math.ceil((Date.now() + 1000) / 60_000) * 60_000;
    tick(start - 500 - Date.now()); // the silent source may have been recreated meanwhile
    const client = tradeClients[tradeClients.length - 1];
    client.callbacks.onConnect(); // socket open, subscribe frame not sent yet
    tick(500);
    assert.equal(service.getTradeCoverage(start), false, 'connected but nothing delivered');
    tick(700);
    cryptoTrade(client);
    assert.equal(service.getTradeCoverage(start), false, 'first trade came after the minute began');
    assert.equal(service.getTradeCoverage(start + 60_000), true);
  });

  it('a subscribe error leaves coverage false while the socket stays connected', (t) => {
    const { service, tradeClients, live, tick } = setup(t);
    live(); // connected, but the subscription failed so no trade ever arrives
    tick(5_000);
    assert.equal(tradeClients.length, 1, 'watchdog has not fired yet');
    assert.equal(service.getTradeCoverage(Math.floor(Date.now() / 60_000) * 60_000), false);
  });

  it('a stall recreate makes the silent span uncovered, back to the last trade', (t) => {
    const { service, tradeClients, cryptoTrade, live, tick } = setup(t);
    live();
    const start = Math.ceil((Date.now() + 1000) / 60_000) * 60_000;
    while (Date.now() < start) { cryptoTrade(tradeClients[0]); tick(1000); }
    for (let s = 0; s < 20; s++) { cryptoTrade(tradeClients[0]); tick(1000); }
    const lastTradeAt = Date.now() - 1000;
    tick(30_000); // silent: watchdog recreates the source
    assert.equal(tradeClients.length, 2);
    tradeClients[1].callbacks.onConnect();
    cryptoTrade(tradeClients[1]);
    assert.equal(service.getTradeCoverage(start), false, 'the minute contains the silent span');
    assert.equal(service.getTradeCoverage(Math.floor(lastTradeAt / 60_000) * 60_000), false);
  });

  it('coverage is false while the source is down', (t) => {
    const { service, tradeClients, live, tick } = setup(t);
    live();
    tradeClients[0].callbacks.onDisconnect();
    tick(1000);
    assert.equal(service.getTradeCoverage(Math.floor(Date.now() / 60_000) * 60_000), false);
  });

  it('a silent trade source is recreated after 30s', (t) => {
    const { trades, indexes, tradeClients, trade, index, live, tick } = setup(t);
    live();
    for (let i = 0; i < 7; i++) { trade(trades[0]); index(indexes[0]); tick(5_000); }
    assert.equal(trades.length, 1);
    assert.equal(indexes.length, 1);
    assert.equal(tradeClients.length, 2);
    assert.equal(tradeClients[0].disconnects, 1);
    assert.equal(tradeClients[1].connects, 1);
  });
});

describe('BTC feed emission', () => {
  it('batches changes into one update per 250ms', (t) => {
    const { trades, trade, live, tick, emitted } = setup(t);
    live();
    for (let i = 0; i < 3; i++) trade(trades[0], { price: 100 + i });
    tick(250);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].room, 'btc-feed');
    assert.equal(emitted[0].event, 'btc-feed:update');
    assert.equal(emitted[0].payload.bars[0].trades, 3);
    assert.equal(emitted[0].payload.status.coinbase.lastEventAt, T0 + 1000);
    assert.equal(emitted[0].payload.status.now, T0 + 1250);
  });

  it('stays quiet when nothing changed and reports a disconnect once', (t) => {
    const { trades, trade, live, tick, emitted } = setup(t);
    live();
    trade(trades[0]);
    tick(250);
    emitted.length = 0;
    tick(5000);
    assert.equal(emitted.length, 0);
    trades[0].callbacks.onDisconnect();
    tick(1000);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].payload.status.coinbase.connected, false);
  });

  it('survives a realtime bus that throws', (t) => {
    const { service, trades, trade, live, tick } = setup(t, { io: { to: () => ({ emit: () => { throw new Error('bus down'); } }) } });
    live();
    trade(trades[0]);
    tick(250);
    tick(250);
    assert.equal(service.getStatus().running, true);
  });

  it('survives a history that throws', (t) => {
    const { service, indexes, index, live } = setup(t, {
      deps: { createIndexHistory: () => ({ add: () => { throw new Error('boom'); }, pause: async () => {}, resume: () => {} }) },
    });
    live();
    index(indexes[0], 5);
    assert.equal(service.getWindow(60).index.length, 1);
  });
});

describe('BTC feed stall recovery', () => {
  it('replaces a connected but silent Coinbase feed after 30s, then at most once per minute', (t) => {
    const { trades, live, tick } = setup(t);
    live(); // 1s in
    tick(28_000);
    assert.equal(trades.length, 1);
    tick(2_000);
    assert.equal(trades.length, 2);
    assert.equal(trades[0].disconnects, 1);
    assert.equal(trades[1].connects, 1);
    tick(58_000);
    assert.equal(trades.length, 2);
    tick(3_000);
    assert.equal(trades.length, 3);
  });

  it('leaves a source alone while it is delivering', (t) => {
    const { trades, indexes, trade, index, live, tick } = setup(t);
    live();
    for (let i = 0; i < 12; i++) { trade(trades[0]); index(indexes[0]); tick(10_000); }
    assert.equal(trades.length, 1);
    assert.equal(indexes.length, 1);
  });

  it('replaces only the index client when only the index stalls', (t) => {
    const { trades, indexes, trade, live, tick } = setup(t);
    live();
    for (let i = 0; i < 7; i++) { trade(trades[0]); tick(5_000); }
    assert.equal(trades.length, 1);
    assert.equal(indexes.length, 2);
    assert.equal(indexes[0].disconnects, 1);
  });

  it('is not postponed by duplicate or late trades', (t) => {
    const { service, trades, trade, live, tick } = setup(t);
    live();
    trade(trades[0], { tradeId: 'same' });
    const acceptedAt = Date.now();
    for (let i = 0; i < 4; i++) {
      tick(8_000);
      if (trades.length > 1) break;
      trade(trades[0], { tradeId: 'same', timestamp: acceptedAt });
      trade(trades[0], { timestamp: Date.now() - 11_000 });
    }
    assert.equal(service.getStatus().coinbase.lastEventAt, acceptedAt);
    assert.equal(trades.length, 2);
  });

  it('ignores every callback from a replaced feed', (t) => {
    const { service, trades, trade, live, tick } = setup(t);
    live();
    tick(30_000);
    assert.equal(trades.length, 2);
    trades[1].callbacks.onConnect();
    tick(1000);
    trade(trades[0], { price: 999 });
    trades[0].callbacks.onDisconnect();
    assert.deepEqual(service.getWindow(60).bars, []);
    assert.equal(service.getStatus().coinbase.connected, true);
    trade(trades[1], { price: 100 });
    trades[0].callbacks.onConnect();
    trade(trades[1], { price: 101 });
    assert.equal(service.getWindow(60).bars[0].trades, 2, 'a stale onConnect must not restart the accept window');
  });

  it('warns once per connection when every trade is being dropped', (t) => {
    const { trades, trade, live, tick, logs } = setup(t);
    live();
    tick(5_000);
    for (let i = 0; i < 120; i++) trade(trades[0], { timestamp: Date.now() - 20_000 });
    assert.equal(logs.warn.length, 1);
    assert.match(logs.warn[0], /clock/i);
    trades[0].callbacks.onDisconnect();
    trades[0].callbacks.onConnect();
    tick(6_000);
    for (let i = 0; i < 60; i++) trade(trades[0], { timestamp: Date.now() - 20_000 });
    assert.equal(logs.warn.length, 2);
  });

  it('does not warn about the snapshot replayed on connect', (t) => {
    const { service, trades, trade, logs } = setup(t);
    service.start();
    trades[0].callbacks.onConnect();
    for (let i = 0; i < 200; i++) trade(trades[0], { timestamp: Date.now() - 3_000 });
    assert.deepEqual(logs.warn, []);
  });

  it('does not warn about dropped trades once one has been accepted', (t) => {
    const { trades, trade, live, tick, logs } = setup(t);
    live();
    trade(trades[0]);
    tick(6_000);
    for (let i = 0; i < 120; i++) trade(trades[0], { timestamp: Date.now() - 20_000 });
    assert.deepEqual(logs.warn, []);
  });

  it('starts the index and retries later when the Coinbase feed cannot be created', (t) => {
    let calls = 0;
    const made = [];
    const { service, indexes, logs, tick } = setup(t, {
      deps: {
        createTradeFeed: () => {
          if (++calls === 1) throw new Error('no socket');
          const feed = { connect: () => made.push('connect'), disconnect: () => {} };
          return feed;
        },
      },
    });
    service.start();
    assert.equal(indexes[0].connects, 1);
    assert.equal(logs.error.length, 1);
    assert.match(logs.error[0], /no socket/);
    tick(31_000);
    assert.deepEqual(made, ['connect']);
  });
});

describe('BTC feed lifecycle', () => {
  it('start is idempotent', (t) => {
    const { service, trades } = setup(t);
    service.start();
    service.start();
    assert.equal(trades.length, 1);
  });

  it('stop disconnects both sources, silences timers and ignores late callbacks', (t) => {
    const { service, trades, indexes, trade, live, tick, emitted } = setup(t);
    live();
    trade(trades[0]);
    service.stop();
    assert.equal(trades[0].disconnects, 1);
    assert.equal(indexes[0].disconnects, 1);
    trades[0].callbacks.onConnect();
    trade(trades[0], { price: 500 });
    tick(120_000);
    assert.equal(emitted.length, 0);
    assert.equal(trades.length, 1);
    const status = service.getStatus();
    assert.equal(status.running, false);
    assert.equal(status.coinbase.connected, false);
  });

  it('can start again after a stop', (t) => {
    const { service, trades, trade, live, tick } = setup(t);
    live();
    service.stop();
    service.start();
    assert.equal(trades.length, 2);
    trades[1].callbacks.onConnect();
    tick(1000);
    trade(trades[1], { price: 7 });
    assert.equal(service.getWindow(60).bars[0].close, 7);
  });

  it('passes history pause and resume through', async (t) => {
    const { service, historyCalls } = setup(t);
    await service.pauseHistory();
    service.resumeHistory();
    assert.deepEqual(historyCalls, ['pause', 'resume']);
  });

  it('passes second recorder pause and resume through', async (t) => {
    const { service, secondCalls } = setup(t);
    await service.pauseSeconds();
    service.resumeSeconds();
    assert.deepEqual(secondCalls, ['pause', 'resume']);
  });

  it('prunes second records on start', (t) => {
    const { service, secondCalls } = setup(t);
    service.start();
    assert.deepEqual(secondCalls, ['prune']);
  });

  it('records each source only if it was accepted within the second that ended', (t) => {
    const { service, indexes, tradeClients, secondRows, trade, trades, index, cryptoTrade, tick } = setup(t);
    service.start();
    trades[0].callbacks.onConnect();
    indexes[0].callbacks.onConnect();
    tradeClients[0].callbacks.onConnect();
    tick(1500); // Coinbase accepts from the first whole second after connect; T0+1500
    secondRows.length = 0;
    trade(trades[0], { price: 100.5, timestamp: Date.now() });
    index(indexes[0], 99, Date.now());
    tick(500); // T0+2000 closes second T0+1000
    assert.deepEqual(secondRows, [{ t: T0 + 1000, coinbase: 100.5, index: 99, btcUsd: null }]);
    secondRows.length = 0;
    cryptoTrade(tradeClients[0], { price: 98, timestamp: Date.now() });
    tick(1000); // second T0+2000: only BTC_USD ticked
    assert.deepEqual(secondRows, [{ t: T0 + 2000, coinbase: null, index: null, btcUsd: 98 }]);
  });

  it('keeps each value in the second it was accepted when the timer fires late', (t) => {
    let clock = T0 + 1000;
    const { service, indexes, secondRows, index, tick } = setup(t, { deps: { now: () => clock } });
    service.start();
    clock = T0 + 1900;
    index(indexes[0], 50, clock); // second T0+1000
    clock = T0 + 2050;
    index(indexes[0], 51, clock); // second T0+2000, before the timer's late fire
    clock = T0 + 2100;
    tick(1000); // the timer fires once, 100ms late for the T0+2000 boundary
    assert.deepEqual(secondRows, [{ t: T0 + 1000, coinbase: null, index: 50, btcUsd: null }]);
    clock = T0 + 3100;
    tick(1000);
    assert.deepEqual(secondRows, [
      { t: T0 + 1000, coinbase: null, index: 50, btcUsd: null },
      { t: T0 + 2000, coinbase: null, index: 51, btcUsd: null },
    ]);
  });

  it('opens nothing before start', (t) => {
    const { trades, indexes } = setup(t, { deps: { DATA_DIR: os.tmpdir() } });
    assert.equal(trades.length + indexes.length, 0);
  });
});

describe('BTC feed Coinbase minute', () => {
  it('reports the extremes of a minute, and whether every second was seen', (t) => {
    const { service, trades, trade, live, tick } = setup(t);
    live(); // T0 + 1s
    const start = Math.ceil((T0 + 1000) / 60_000) * 60_000;
    while (Date.now() < start) { trade(trades[0]); tick(1000); } // a silent feed would be replaced
    for (let s = 0; s < 60; s++) { trade(trades[0], { price: s === 30 ? 90 : s === 40 ? 120 : 100 }); tick(1000); }
    assert.deepEqual(service.getCoinbaseMinute(start), { low: 90, high: 120, complete: true });
  });

  it('is incomplete when seconds are missing, and null when nothing was seen', (t) => {
    const { service, trades, trade, live, tick } = setup(t);
    live();
    const start = Math.ceil((T0 + 1000) / 60_000) * 60_000;
    while (Date.now() < start) { trade(trades[0]); tick(1000); } // a silent feed would be replaced
    for (let s = 0; s < 30; s++) { trade(trades[0]); tick(1000); }
    tick(40_000);
    assert.equal(service.getCoinbaseMinute(start).complete, false);
    assert.equal(service.getCoinbaseMinute(start - 3_600_000), null);
  });
});
