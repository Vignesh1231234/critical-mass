const { it } = require('node:test');
const assert = require('node:assert/strict');
const { createGatewayWriters } = require('../src/gateway-writers');

it('uses the same seven writers for backup and restore with operation-specific resume behavior', async () => {
  const events = [];
  const record = (event) => () => { events.push(event); };
  const service = (name, running) => ({
    getStatus: () => ({ running }),
    stop: (options) => { events.push([name, 'stop', options]); },
    reloadState: record(`${name}:reload`),
    start: record(`${name}:start`),
  });
  const book = (name) => ({
    isRunning: () => false, stop: record(`${name}:stop`),
    reload: record(`${name}:reload`), start: record(`${name}:start`),
  });
  const services = {
    updownService: service('updown', false),
    sentinelService: service('sentinel', false),
    arbitrageService: service('arbitrage', false),
    upDipPaper: book('paper'),
    upDipShadow: book('shadow'),
    btcFeedService: {
      pauseHistory: record('history:pause'), resumeHistory: record('history:resume'),
      pauseSeconds: record('seconds:pause'), resumeSeconds: record('seconds:resume'),
    },
  };
  const backupWriters = createGatewayWriters(services, { reloadOnResume: false });
  const restoreWriters = createGatewayWriters(services, { reloadOnResume: true });
  const names = [
    'UpDown', 'Sentinel', 'Arbitrage', 'UpDown paper book', 'UpDown shadow book',
    'BTC index history', 'BTC second recorder',
  ];
  assert.deepEqual(backupWriters.map(({ name }) => name), names);
  assert.deepEqual(restoreWriters.map(({ name }) => name), names);

  const stops = [
    ['updown', 'stop', undefined], ['sentinel', 'stop', undefined],
    ['arbitrage', 'stop', { preserveAlerts: true }], 'paper:stop', 'shadow:stop',
    'history:pause', 'seconds:pause',
  ];
  for (const writer of backupWriters) await writer.stop();
  for (const writer of backupWriters) await writer.resume();
  assert.deepEqual(events.splice(0), [...stops, 'history:resume', 'seconds:resume']);

  for (const writer of restoreWriters) await writer.stop();
  for (const writer of restoreWriters) await writer.resume();
  assert.deepEqual(events, [
    ...stops, 'updown:reload', 'sentinel:reload', 'sentinel:start', 'arbitrage:reload',
    'arbitrage:start', 'paper:reload', 'shadow:reload', 'history:resume', 'seconds:resume',
  ]);
});
