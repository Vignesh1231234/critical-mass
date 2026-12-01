const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { apps } = require('../ecosystem.config.cjs');
const { SHUTDOWN_TIMEOUT_MS } = require('../src/gateway-shutdown');
const { FILL_DRAIN_MS } = require('../src/engine-locks');
const {
  DEFAULT_IPC_DRAIN_TIMEOUT_MS, DEFAULT_PROCESS_DRAIN_TIMEOUT_MS,
  DEFAULT_START_JOIN_TIMEOUT_MS, DEFAULT_SHUTDOWN_WATCHDOG_MS,
} = require('../src/engine-shutdown');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const watchdogMs = Number(/const SHUTDOWN_WATCHDOG_MS = (\d+);/.exec(read('engines/exchange-engine.js'))[1]);
const compose = read('docker-compose.yml');
const graceMs = (() => {
  const m = /stop_grace_period:\s*(\d+)(s|m)/.exec(compose);
  return Number(m[1]) * (m[2] === 'm' ? 60000 : 1000);
})();
const deadlineFor = (app) => (app.name === 'critical-mass' ? SHUTDOWN_TIMEOUT_MS : watchdogMs);

describe('PM2 kill_timeout ordering', () => {
  it('engine watchdog outlasts the in-flight fill drain', () => {
    assert.ok(watchdogMs > FILL_DRAIN_MS);
  });

  it('engine shutdown budget (bounded steps + shared stop() drain) fits inside the watchdog', () => {
    // IPC drain + fund-start join + market-start join, then stop()'s single
    // flash-cancel/fill-drain budget, then the process-wide write drain.
    const worstCaseMs = DEFAULT_IPC_DRAIN_TIMEOUT_MS + 2 * DEFAULT_START_JOIN_TIMEOUT_MS
      + FILL_DRAIN_MS + DEFAULT_PROCESS_DRAIN_TIMEOUT_MS;
    assert.ok(worstCaseMs < watchdogMs, `${worstCaseMs}ms of bounded steps must fit in the ${watchdogMs}ms watchdog`);
    assert.equal(DEFAULT_SHUTDOWN_WATCHDOG_MS, watchdogMs, 'coordinator default and engine literal agree');
  });

  const longRunning = apps.filter((a) => a.name !== 'critical-mass-ui');

  it('covers the gateway and every engine', () => {
    assert.ok(longRunning.length >= 4);
  });

  it('docker stop_grace_period covers the ordered gateway-then-engine stop', () => {
    const gateway = apps.find((a) => a.name === 'critical-mass');
    const engineKill = Math.max(...longRunning.filter((a) => a !== gateway).map((a) => a.kill_timeout));
    assert.ok(graceMs > gateway.kill_timeout + engineKill);
  });

  it('entrypoint runs pm2-runtime as a child and stops the stack in order on SIGTERM', () => {
    const entrypoint = read('docker-entrypoint.sh');
    assert.doesNotMatch(entrypoint, /^exec pm2-runtime/m);
    assert.match(entrypoint, /trap stop_stack TERM INT/);
    assert.match(entrypoint, /node \/app\/scripts\/pm2-stack\.js stop/);
    assert.ok(entrypoint.indexOf('pm2-stack.js stop') < entrypoint.indexOf('kill -TERM "$PM2_PID"'));
    assert.match(read('Dockerfile'), /COPY --chown=1000:1000 scripts\/pm2-stack\.js/);
    assert.match(read('.dockerignore'), /^!scripts\/pm2-stack\.js$/m);
  });

  it('Dockerfile disables the PM2 daily version-check call-home', () => {
    assert.match(read('Dockerfile'), /^ENV PM2_DISABLE_VERSION_CHECK=1$/m);
  });

  for (const app of longRunning) {
    it(`${app.name}: kill_timeout > in-process deadline and < docker stop_grace_period`, () => {
      assert.ok(Number.isFinite(app.kill_timeout), 'kill_timeout must be set');
      assert.ok(app.kill_timeout > deadlineFor(app));
      assert.ok(graceMs > app.kill_timeout);
    });
  }
});

describe('Docker Compose container logs', () => {
  it('rotates the critical-mass service JSON logs at 10 MiB and keeps five files', () => {
    const service = /^  critical-mass:\r?\n(?:^(?:    .*)?\r?\n)*/m.exec(compose);
    assert.ok(service, 'critical-mass service must be configured');
    assert.match(
      service[0],
      /^    logging:\r?\n      driver: json-file\r?\n      options:\r?\n        max-size: "10m"\r?\n        max-file: "5"\r?$/m,
    );
  });
});
