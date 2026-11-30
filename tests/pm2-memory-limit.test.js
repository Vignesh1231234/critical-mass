const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { apps } = require('../ecosystem.config.cjs');

const UNITS = { K: 1024, M: 1024 ** 2, G: 1024 ** 3 };
const toBytes = (value) => {
  const m = /^(\d+)([KMG])$/.exec(String(value));
  assert.ok(m, `unrecognized max_memory_restart ${value}`);
  return Number(m[1]) * UNITS[m[2]];
};

describe('PM2 max_memory_restart', () => {
  const longRunning = apps.filter((a) => a.name !== 'critical-mass-ui');

  it('covers the gateway and every engine', () => {
    assert.ok(longRunning.length >= 4);
  });

  for (const app of longRunning) {
    it(`${app.name} has at least 2 GB of headroom before a memory restart`, () => {
      assert.ok(toBytes(app.max_memory_restart) >= 2 * UNITS.G, `${app.name}: ${app.max_memory_restart}`);
    });
  }
});
