#!/usr/bin/env node
// @ts-check
/**
 * Open the Crypto.com BTC_USD public trade socket for a while and print one JSON
 * summary. Opens no listener, reads no config or keys, writes nothing.
 *
 *   node scripts/check-cryptocom-trades.js [seconds]
 */
const { createTradeClient } = require('../src/btc-feed/trade-client');

const runSeconds = Number(process.argv[2]) || 60;
let trades = 0;
let buyQty = 0;
let sellQty = 0;
let connects = 0;
let disconnects = 0;
let firstTrade = null;
let lastTimestamp = 0;
let maxLagMs = 0;

const client = createTradeClient({
  onTrade: (trade) => {
    trades++;
    if (trade.side === 'buy') buyQty += trade.qty;
    else sellQty += trade.qty;
    if (!firstTrade) firstTrade = trade;
    lastTimestamp = trade.timestamp;
    maxLagMs = Math.max(maxLagMs, Date.now() - trade.timestamp);
  },
  onConnect: () => { connects++; },
  onDisconnect: () => { disconnects++; },
});

client.connect();
setTimeout(() => {
  client.disconnect();
  console.log(JSON.stringify({ runSeconds, trades, buyQty, sellQty, connects, disconnects, firstTrade, lastTimestamp, maxLagMs }));
  process.exit(0);
}, runSeconds * 1000);
