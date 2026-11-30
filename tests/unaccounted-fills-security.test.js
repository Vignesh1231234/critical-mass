// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');
const { IPC_CHANNELS } = require('../src/ipc/ipc-protocol');
const {
  MAX_UNACCOUNTED_FILLS_LOOKBACK_DAYS,
  validateUnaccountedFillsStartDate,
} = require('../src/unaccounted-fills-start-date');

const DAY_MS = 24 * 60 * 60 * 1000;

describe('unaccounted-fills scan security boundary', () => {
  it('accepts the bounded year-scale history and rejects older dates', () => {
    const now = Date.UTC(2026, 10, 30, 12);
    const oldest = new Date(now - MAX_UNACCOUNTED_FILLS_LOOKBACK_DAYS * DAY_MS).toISOString();
    const tooOld = new Date(now - MAX_UNACCOUNTED_FILLS_LOOKBACK_DAYS * DAY_MS - 1).toISOString();

    assert.deepEqual(validateUnaccountedFillsStartDate(oldest, now), {
      success: true,
      startTimestampMs: Date.parse(oldest),
    });
    assert.deepEqual(validateUnaccountedFillsStartDate(tooOld, now), {
      success: false,
      error: `startDate must be within the last ${MAX_UNACCOUNTED_FILLS_LOOKBACK_DAYS} days`,
    });
  });

  it('rejects excessive history before reading the ledger or reserving a scan slot', async () => {
    const handlers = new Map();
    let ledgerReads = 0;
    let starts = 0;
    registerRegimeIpcHandlers({ onRequest: (channel, handler) => handlers.set(channel, handler) }, {
      resolvePair: (_exchange, pair) => pair,
      fundKey: (exchange, pair) => `${exchange}:${pair}`,
      getActiveLedger: () => { ledgerReads += 1; return {}; },
      getManualTradeStore: () => ({}),
      unaccountedFillsJobs: {
        start: async () => { starts += 1; return { success: true, pending: true, jobId: 'job-1' }; },
      },
    });
    const start = handlers.get(IPC_CHANNELS.REGIME_UNACCOUNTED_FILLS);
    const tooOld = new Date(Date.now() - (MAX_UNACCOUNTED_FILLS_LOOKBACK_DAYS + 1) * DAY_MS).toISOString();

    const rejected = await start({ startDate: tooOld }, 'cryptocom', 'CRO_USD');

    assert.equal(rejected.success, false);
    assert.match(rejected.error, /within the last 366 days/);
    assert.equal(ledgerReads, 0);
    assert.equal(starts, 0);
  });

  it('still starts a documented 252-day scan for the selected fund', async () => {
    const handlers = new Map();
    const starts = [];
    registerRegimeIpcHandlers({ onRequest: (channel, handler) => handlers.set(channel, handler) }, {
      resolvePair: (_exchange, pair) => pair,
      fundKey: (exchange, pair) => `${exchange}:${pair}`,
      getActiveLedger: () => ({}),
      getManualTradeStore: () => ({}),
      unaccountedFillsJobs: {
        start: async (key) => {
          starts.push(key);
          return { success: true, pending: true, jobId: 'job-1' };
        },
      },
    });
    const start = handlers.get(IPC_CHANNELS.REGIME_UNACCOUNTED_FILLS);
    const startDate = new Date(Date.now() - 252 * DAY_MS).toISOString();

    const accepted = await start({ startDate }, 'cryptocom', 'CRO_USD');

    assert.equal(accepted.success, true);
    assert.equal(accepted.pending, true);
    assert.equal(starts.length, 1);
    assert.match(starts[0], /^cryptocom:CRO_USD::\d+$/);
  });
});
