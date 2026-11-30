#!/usr/bin/env node
// @ts-check
/**
 * Open the Crypto.com BTC_USD public trade socket for a while and print one JSON
 * summary, including the order of the exchange timestamps in the first frame (the
 * replayed snapshot). Opens no listener, reads no config or keys, writes nothing.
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
/** Exchange timestamps of the first frame, in delivery order (one frame's rows arrive in one synchronous loop). */
const firstFrame = [];
let firstFrameOpen = false;

const frameOrder = (ts) => {
  if (ts.length < 2) return 'single';
  if (ts.every((t, i) => i === 0 || t <= ts[i - 1])) return 'newest-first';
  if (ts.every((t, i) => i === 0 || t >= ts[i - 1])) return 'oldest-first';
  return 'mixed';
};

const client = createTradeClient({
  onTrade: (trade) => {
    trades++;
    if (trade.side === 'buy') buyQty += trade.qty;
    else sellQty += trade.qty;
    if (!firstTrade) {
      firstTrade = trade;
      firstFrameOpen = true;
      queueMicrotask(() => { firstFrameOpen = false; });
    }
    if (firstFrameOpen) firstFrame.push(trade.timestamp);
    lastTimestamp = trade.timestamp;
    maxLagMs = Math.max(maxLagMs, Date.now() - trade.timestamp);
  },
  onConnect: () => { connects++; },
  onDisconnect: () => { disconnects++; },
});

client.connect();
setTimeout(() => {
  client.disconnect();
  const firstFrameSummary = { rows: firstFrame.length, order: frameOrder(firstFrame), firstT: firstFrame[0] ?? null, lastT: firstFrame[firstFrame.length - 1] ?? null };
  console.log(JSON.stringify({ runSeconds, trades, buyQty, sellQty, connects, disconnects, firstTrade, firstFrame: firstFrameSummary, lastTimestamp, maxLagMs }));
  process.exit(0);
}, runSeconds * 1000);
