// @ts-check
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { FakeWebSocket, installFakeWebSocket } = require('./helpers/fake-websocket');

const restoreWebSocket = installFakeWebSocket();
after(restoreWebSocket);
const { createCryptocomWebSocketFeed } = require('../src/adapters/cryptocom/websocket');

const tickerMessage = (tick) => JSON.stringify({
  result: { channel: 'ticker.BTC_USD', data: [tick] },
});

describe('Crypto.com websocket ticker validation', () => {
  it('terminates on a rejected subscription and reconnects with preserved backoff', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    FakeWebSocket.instances = [];
    const errors = [];
    const feed = createCryptocomWebSocketFeed('cryptocom', {
      productId: 'BTC-USD',
      onError: (error) => errors.push(error),
    });
    feed.connect();
    let socket = FakeWebSocket.instances[0];
    socket.open();
    t.mock.timers.tick(1000);

    socket.receive(JSON.stringify({ method: 'subscribe', code: 10006, message: 'TOO_MANY_REQUESTS' }));
    assert.equal(errors.length, 1);
    assert.equal(errors[0].message, 'TOO_MANY_REQUESTS');
    assert.equal(socket.closeCalls.length, 1, 'rejected subscription terminates its socket');
    assert.equal(feed.getStatus().reconnectAttempts, 0, 'failure does not mark the socket stable');

    t.mock.timers.tick(999);
    assert.equal(FakeWebSocket.instances.length, 1);
    t.mock.timers.tick(1);
    assert.equal(FakeWebSocket.instances.length, 2, 'lifecycle schedules a reconnect');
    assert.equal(feed.getStatus().reconnectAttempts, 1);

    socket = FakeWebSocket.instances[1];
    socket.open();
    t.mock.timers.tick(1000);
    socket.receive(JSON.stringify({ method: 'subscribe', code: 10006, message: 'TOO_MANY_REQUESTS' }));
    assert.equal(feed.getStatus().reconnectAttempts, 1, 'the next rejection preserves the increased backoff');
    t.mock.timers.tick(1999);
    assert.equal(FakeWebSocket.instances.length, 2);
    t.mock.timers.tick(1);
    assert.equal(FakeWebSocket.instances.length, 3, 'the following reconnect uses the doubled delay');
    feed.disconnect();
  });

  it('keeps successful subscribe acknowledgements and attached ticker data flowing', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    FakeWebSocket.instances = [];
    const tickers = [];
    const feed = createCryptocomWebSocketFeed('cryptocom', {
      productId: 'BTC-USD',
      onTicker: (ticker) => tickers.push(ticker),
    });
    feed.connect();
    const socket = FakeWebSocket.instances[0];
    socket.open();
    t.mock.timers.tick(1000);
    socket.receive(JSON.stringify({
      method: 'subscribe', code: 0,
      result: { channel: 'ticker.BTC_USD', data: [{ a: '100', b: '99', k: '101', v: '10', t: 123 }] },
    }));

    assert.equal(socket.closeCalls.length, 0);
    assert.equal(FakeWebSocket.instances.length, 1);
    assert.deepEqual(tickers, [{ price: 100, bid: 99, ask: 101, volume24h: 10, timestamp: 123 }]);
    feed.disconnect();
  });

  it('forwards a complete, finite, uncrossed ticker', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    FakeWebSocket.instances = [];
    const tickers = [];
    const feed = createCryptocomWebSocketFeed('cryptocom', {
      productId: 'BTC-USD',
      onTicker: (ticker) => tickers.push(ticker),
    });
    feed.connect();
    const socket = FakeWebSocket.instances[0];
    socket.open();
    socket.receive(tickerMessage({ a: '100', b: '99', k: '101', v: '10', t: 123 }));

    assert.deepEqual(tickers, [{ price: 100, bid: 99, ask: 101, volume24h: 10, timestamp: 123 }]);
    feed.disconnect();
  });

  it('withholds missing, non-finite, non-positive, and crossed ticker data', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    FakeWebSocket.instances = [];
    const tickers = [];
    const feed = createCryptocomWebSocketFeed('cryptocom', {
      productId: 'BTC-USD',
      onTicker: (ticker) => tickers.push(ticker),
    });
    feed.connect();
    const socket = FakeWebSocket.instances[0];
    socket.open();

    for (const tick of [
      { a: '100', b: '99' },
      { a: 'not-a-price', b: '99', k: '101' },
      { a: '100', b: '0', k: '101' },
      { a: '100', b: '102', k: '101' },
    ]) {
      socket.receive(tickerMessage(tick));
    }

    assert.deepEqual(tickers, []);
    feed.disconnect();
  });
});
