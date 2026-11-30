// @ts-check
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { FakeWebSocket, installFakeWebSocket } = require('./helpers/fake-websocket');

const restoreWebSocket = installFakeWebSocket();
after(restoreWebSocket);

const { createTradeClient } = require('../src/btc-feed/trade-client');

describe('Crypto.com trade client', () => {
  const connect = (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    FakeWebSocket.reset();
    const trades = [];
    const client = createTradeClient({ onTrade: (trade) => trades.push(trade) });
    client.connect();
    const socket = FakeWebSocket.instances[0];
    socket.open();
    t.after(() => client.disconnect());
    return { socket, trades };
  };
  const frame = (data, channel = 'trade') => JSON.stringify({ result: { channel, data } });

  it('subscribes to trade.BTC_USD after the 1s post-connect delay', (t) => {
    const { socket } = connect(t);
    t.mock.timers.tick(1000);
    assert.deepEqual(socket.frames, [{ id: 1, method: 'subscribe', params: { channels: ['trade.BTC_USD'] } }]);
    assert.equal(socket.url, 'wss://stream.crypto.com/exchange/v1/market');
  });

  it('parses a trade frame into onTrade', (t) => {
    const { socket, trades } = connect(t);
    socket.receive(frame([{ d: '99', t: 5000, p: '61439.25', q: '0.5', s: 'SELL' }, { d: '100', t: 5001, p: '61440', q: '1', s: 'BUY' }]));
    assert.deepEqual(trades, [
      { price: 61439.25, qty: 0.5, side: 'sell', timestamp: 5000, id: '99' },
      { price: 61440, qty: 1, side: 'buy', timestamp: 5001, id: '100' },
    ]);
  });

  it('ignores non-trade channels and bad numbers', (t) => {
    const { socket, trades } = connect(t);
    socket.receive(frame([{ d: '1', t: 1, p: '1', q: '1', s: 'BUY' }], 'index'));
    for (const item of [
      { d: '1', t: 1, p: 'x', q: '1', s: 'BUY' }, { d: '1', t: 1, p: '1', q: '0', s: 'BUY' },
      { d: '1', t: 1, p: '-1', q: '1', s: 'BUY' }, { d: '1', p: '1', q: '1', s: 'BUY' },
      { d: '1', t: 1, p: '1', q: '1', s: 'HOLD' }, { d: '1', t: 1, p: '1', q: '1' }, null,
    ]) socket.receive(frame([item]));
    socket.receive(frame('nope'));
    socket.receive('not json');
    assert.deepEqual(trades, []);
  });

  it('answers heartbeat', (t) => {
    const { socket } = connect(t);
    socket.receive(JSON.stringify({ id: 7, method: 'public/heartbeat' }));
    assert.deepEqual(socket.frames, [{ id: 7, method: 'public/respond-heartbeat' }]);
  });
});
