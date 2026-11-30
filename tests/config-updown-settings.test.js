// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createUpDownSettings, UPDOWN_PRICE_SOURCES, UPDOWN_DEFAULTS } = require('../src/config-settings/updown');
const { GLOBAL_KEYS_EXCLUDED_FROM_FUND_CONFIG, getUpDownConfig, setUpDownPriceSource } = require('../src/config-utils');
const { validateConfigUpdate } = require('../src/config-validation');
const { UPDOWN_CONFIG_SCHEMA } = require('../src/config-validator');

const make = (global) => {
  const config = { global };
  const settings = createUpDownSettings({
    loadConfig: () => config,
    mutateConfig: (fn) => { fn(config); return config; },
  });
  return { config, settings };
};

describe('UpDown price source setting', () => {
  it('exposes the source names and default', () => {
    assert.deepEqual(UPDOWN_PRICE_SOURCES, ['coinbase', 'cryptocom']);
    assert.deepEqual(UPDOWN_DEFAULTS, { priceSource: 'coinbase' });
  });

  it('missing block defaults to coinbase', () => {
    assert.deepEqual(make({}).settings.getUpDownConfig(), { priceSource: 'coinbase' });
    assert.deepEqual(make(undefined).settings.getUpDownConfig(), { priceSource: 'coinbase' });
    assert.deepEqual(make({ updown: {} }).settings.getUpDownConfig(), { priceSource: 'coinbase' });
  });

  it('valid stored value is returned', () => {
    assert.equal(make({ updown: { priceSource: 'cryptocom' } }).settings.getUpDownConfig().priceSource, 'cryptocom');
  });

  it('invalid value returns null with error', () => {
    const r = make({ updown: { priceSource: 'kraken' } }).settings.getUpDownConfig();
    assert.equal(r.priceSource, null);
    assert.match(String(r.error), /kraken/);
    assert.equal(make({ updown: { priceSource: 5 } }).settings.getUpDownConfig().priceSource, null);
  });

  it('malformed updown block returns null with error', () => {
    for (const bad of [null, 'cryptocom', ['cryptocom'], 5]) {
      const r = make({ updown: bad }).settings.getUpDownConfig();
      assert.equal(r.priceSource, null);
      assert.ok(r.error);
    }
  });

  it('set replaces a malformed block', () => {
    for (const bad of [null, 'cryptocom', ['x']]) {
      const { config, settings } = make({ updown: bad });
      settings.setUpDownPriceSource('cryptocom');
      assert.deepEqual(config.global.updown, { priceSource: 'cryptocom' });
    }
  });

  it('set persists through mutateConfig and keeps other keys', () => {
    const { config, settings } = make({ updown: { other: 1 } });
    settings.setUpDownPriceSource('cryptocom');
    assert.deepEqual(config.global.updown, { other: 1, priceSource: 'cryptocom' });
    const fresh = make(undefined);
    fresh.settings.setUpDownPriceSource('coinbase');
    assert.equal(fresh.config.global.updown.priceSource, 'coinbase');
  });

  it('set rejects unknown names', () => {
    const { config, settings } = make({});
    assert.throws(() => settings.setUpDownPriceSource('kraken'), /kraken/);
    assert.equal(config.global.updown, undefined);
  });

  it('config-utils exports the accessors', () => {
    assert.equal(typeof getUpDownConfig, 'function');
    assert.equal(typeof setUpDownPriceSource, 'function');
  });

  it('updown block is excluded from fund config', () => {
    assert.ok(GLOBAL_KEYS_EXCLUDED_FROM_FUND_CONFIG.includes('updown'));
  });

  it('validator rejects unknown source', () => {
    assert.equal(validateConfigUpdate(UPDOWN_CONFIG_SCHEMA, { priceSource: 'kraken' }).errors.length, 1);
    assert.equal(validateConfigUpdate(UPDOWN_CONFIG_SCHEMA, { priceSource: 'cryptocom' }).errors.length, 0);
  });
});
