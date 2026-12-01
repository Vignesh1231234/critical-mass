// @ts-check
const TEST_DIR = require('node:path').resolve(__dirname, '../..');
const { it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

// Fresh processes catch partial CommonJS initialization that a warm require cache
// hides. Check that the pure consumers never pull in the disk-backed facade.
it('keeps facade, validator and snapshot contracts intact in either import order (#1719)', () => {
  const orders = [
    ['config-utils', 'config-validator', 'config-snapshot'],
    ['config-validator', 'config-snapshot', 'config-utils'],
    ['config-snapshot', 'config-validator', 'config-utils'],
    ['config-settings/notification', 'config-settings/aggressiveness', 'config-settings/backup', 'config-settings/sentinel', 'config-validator', 'config-snapshot'],
  ];
  for (const order of orders) {
    const output = execFileSync(process.execPath, ['--trace-warnings', '-e', `
      const assert = require('node:assert/strict');
      const warnings = [];
      process.on('warning', warning => warnings.push(warning.message));
      const order = JSON.parse(process.argv[1]);
      for (const [index, name] of order.entries()) {
        require('./src/' + name);
        if (!order.slice(0, index + 1).includes('config-utils')) {
          for (const diskModule of ['config-utils', 'config-reader', 'logger', 'fund-paths']) {
            assert.equal(require.cache[require.resolve('./src/' + diskModule)], undefined, diskModule);
          }
        }
      }
      const facade = require('./src/config-utils');
      const validator = require('./src/config-validator');
      const snapshot = require('./src/config-snapshot');
      assert.equal(facade.NOTIFICATION_DEFAULTS, require('./src/config-settings/notification').NOTIFICATION_DEFAULTS);
      assert.equal(facade.BACKUP_INTERVAL_BOUNDS, require('./src/config-settings/backup').BACKUP_INTERVAL_BOUNDS);
      assert.equal(facade.SENTINEL_DEFAULTS, require('./src/config-settings/sentinel').SENTINEL_DEFAULTS);
      assert.equal(facade.SENTINEL_POLL_INTERVAL_BOUNDS, require('./src/config-settings/sentinel').SENTINEL_POLL_INTERVAL_BOUNDS);
      assert.equal(facade.SENTINEL_MAX_ALERTS_BOUNDS, require('./src/config-settings/sentinel').SENTINEL_MAX_ALERTS_BOUNDS);
      for (const name of ['getNotificationConfig', 'updateNotificationConfig', 'getAggressivenessPresets', 'updateAggressivenessPresets', 'getBackupConfig', 'updateBackupConfig', 'getSentinelConfig', 'updateSentinelConfig']) {
        assert.equal(typeof facade[name], 'function', name);
      }
      const schema = require('./src/config-schema');
      assert.equal(facade.REGIME_DEFAULTS, schema.REGIME_DEFAULTS);
      assert.equal(facade.normalizeExchangeBlock, schema.normalizeExchangeBlock);
      assert.equal(validator.validateRegimeConfig(facade.DEFAULT_AGGRESSIVENESS_PRESETS.moderate).valid, true);
      assert.equal(snapshot.buildConfigSnapshot({ exchanges: {}, global: {} }).version, snapshot.CONFIG_SNAPSHOT_VERSION);
      setImmediate(() => assert.deepEqual(warnings, []));
    `, JSON.stringify(order)], { cwd: path.join(TEST_DIR, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(output, '', order.join(' -> '));
  }
});
