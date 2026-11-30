// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');
const { IPC_CHANNELS } = require('../src/ipc/ipc-protocol');

const setup = (engine) => {
  const handlers = new Map();
  const regimeEngines = new Map();
  if (engine) regimeEngines.set('coinbase/BTC-USDC', engine);
  registerRegimeIpcHandlers({
    onRequest: (channel, handler) => handlers.set(channel, handler),
  }, {
    regimeEngines,
    resolvePair: (_exchange, pair) => pair,
    fundKey: (exchange, pair) => `${exchange}/${pair}`,
  });
  return handlers.get(IPC_CHANNELS.REGIME_UPDATE_CONFIG);
};

describe('regime dry-run config transitions', () => {
  it('requires restart instead of replacing a running live executor', async () => {
    const applied = [];
    const update = setup({
      isDryRun: false,
      updateConfig: updates => applied.push(updates),
    });

    const result = await update(
      { dryRun: true, baseSizeUsdc: 25 },
      'coinbase',
      'BTC-USDC',
    );

    assert.deepEqual(result, { success: true, applied: false, restartRequired: true });
    assert.deepEqual(applied, [{ baseSizeUsdc: 25 }], 'ordinary settings still hot-apply without copying dryRun into live config');
  });

  it('accepts a dry-run value matching the running executor', async () => {
    const applied = [];
    const update = setup({
      isDryRun: true,
      updateConfig: updates => applied.push(updates),
    });

    const result = await update({ dryRun: true }, 'coinbase', 'BTC-USDC');

    assert.deepEqual(result, { success: true, applied: true, restartRequired: false });
    assert.deepEqual(applied, [], 'a matching mode needs neither mutation nor restart');
  });

  it('accepts the persisted mode when no engine is running', async () => {
    const update = setup(null);

    const result = await update({ dryRun: true }, 'coinbase', 'BTC-USDC');

    assert.deepEqual(result, { success: true, applied: true, restartRequired: false });
  });
});
