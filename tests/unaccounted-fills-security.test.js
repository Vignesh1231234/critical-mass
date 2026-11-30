// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');
const { IPC_CHANNELS } = require('../src/ipc/ipc-protocol');
const { validateUnaccountedFillsStartDate } = require('../src/unaccounted-fills-start-date');

const DAY_MS = 24 * 60 * 60 * 1000;

const setup = () => {
  const handlers = new Map();
  const counters = { ledgerReads: 0, starts: [] };
  registerRegimeIpcHandlers({ onRequest: (channel, handler) => handlers.set(channel, handler) }, {
    resolvePair: (_exchange, pair) => pair,
    fundKey: (exchange, pair) => `${exchange}:${pair}`,
    getActiveLedger: () => { counters.ledgerReads += 1; return {}; },
    getManualTradeStore: () => ({}),
    unaccountedFillsJobs: {
      start: async (key) => { counters.starts.push(key); return { success: true, pending: true, jobId: 'job-1' }; },
    },
  });
  return { start: handlers.get(IPC_CHANNELS.REGIME_UNACCOUNTED_FILLS), counters };
};

describe('unaccounted-fills scan start-date validation', () => {
  it('accepts ISO dates and rejects missing, non-string and unparseable values', () => {
    assert.deepEqual(validateUnaccountedFillsStartDate('2026-01-01'), {
      success: true,
      startTimestampMs: Date.parse('2026-01-01'),
    });
    assert.deepEqual(validateUnaccountedFillsStartDate(undefined), { success: false, error: 'startDate is required' });
    assert.deepEqual(validateUnaccountedFillsStartDate('  '), { success: false, error: 'startDate is required' });
    assert.deepEqual(validateUnaccountedFillsStartDate(20260101), { success: false, error: 'startDate is required' });
    assert.deepEqual(validateUnaccountedFillsStartDate('not-a-date'), { success: false, error: 'Invalid startDate format' });
  });

  it('rejects an invalid startDate before reading the ledger or reserving a scan slot', async () => {
    const { start, counters } = setup();
    const rejected = await start({ startDate: 'not-a-date' }, 'cryptocom', 'CRO_USD');
    assert.equal(rejected.success, false);
    assert.equal(counters.ledgerReads, 0);
    assert.equal(counters.starts.length, 0);
  });

  it('still starts a multi-year scan for a long-running fund', async () => {
    const { start, counters } = setup();
    const startDate = new Date(Date.now() - 800 * DAY_MS).toISOString();
    const accepted = await start({ startDate }, 'cryptocom', 'CRO_USD');
    assert.equal(accepted.success, true);
    assert.equal(accepted.pending, true);
    assert.equal(counters.starts.length, 1);
    assert.match(counters.starts[0], /^cryptocom:CRO_USD::\d+$/);
  });
});
