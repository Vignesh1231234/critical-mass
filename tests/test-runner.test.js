// @ts-check
/**
 * Lifecycle tests for scripts/test.js (the `npm test` runner). Each case runs
 * the runner against a fixture child inside a private TMPDIR parent so nothing
 * touches the real system temp directory.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { defaultChildArgs, parseSelection, ROOT_PREFIX } = require('../scripts/test');

const REPO_ROOT = path.join(__dirname, '..');
const FIXTURE_OWNER_PIDS = [process.pid, process.ppid].map(String);

// Fixture child. Modes (argv[2]):
//   leak     - create a file and a directory in TMPDIR, never clean them, exit 0
//   fail     - same, then exit 3
//   hold     - announce READY, wait for the control file `release`, then exit 0
//   graceful - announce READY; on SIGINT/SIGTERM wait for the test to acknowledge the signal,
//              record whether TMPDIR still exists, then exit 0
//   stubborn - announce READY and ignore SIGINT/SIGTERM
//   descendant[-fail] - exit with an unref'ed listener still in the owned group
const FIXTURE = `
const fs = require('fs');
const path = require('path');
const mode = process.argv[2];
const control = process.argv[3];
const owners = process.argv.slice(4);
const tmp = process.env.TMPDIR;
const ready = () => console.log('READY ' + tmp);

// Watch the test worker and its Node test runner. The launcher and listener
// can outlive their immediate parents, and SIGKILL can leave control in place.
setInterval(() => {
  if (!fs.existsSync(control)) process.exit(0);
  for (const pid of owners) {
    try { process.kill(Number(pid), 0); }
    catch (error) { if (error.code === 'ESRCH') process.exit(0); }
  }
}, 250).unref();
setTimeout(() => process.exit(0), Number(process.env.FIXTURE_DEADLINE_MS) || 60000).unref();

if (mode === 'leak' || mode === 'fail') {
  fs.writeFileSync(path.join(tmp, 'forgotten.txt'), 'x');
  fs.mkdirSync(path.join(tmp, 'forgotten-dir'));
  process.exit(mode === 'fail' ? 3 : 0);
} else if (mode === 'hold') {
  fs.writeFileSync(path.join(tmp, 'fixture.txt'), 'x');
  ready();
  const timer = setInterval(() => {
    if (fs.existsSync(path.join(control, 'release'))) { clearInterval(timer); process.exit(0); }
  }, 20);
} else if (mode === 'graceful') {
  fs.writeFileSync(path.join(tmp, 'fixture.txt'), 'x');
  const stop = () => {
    console.log('SIGNALLED');
    const timer = setInterval(() => {
      if (!fs.existsSync(path.join(control, 'release'))) return;
      clearInterval(timer);
        fs.writeFileSync(path.join(control, 'witness'), fs.existsSync(tmp) ? 'root-present' : 'root-gone');
      process.exit(0);
    }, 5);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  setInterval(() => {}, 1000);
  ready();
} else if (mode === 'stubborn') {
  process.on('SIGINT', () => {});
  process.on('SIGTERM', () => {});
  fs.writeFileSync(path.join(control, 'group-pid'), String(process.pid));
  setInterval(() => {}, 1000);
  ready();
} else if (mode === 'descendant' || mode === 'descendant-fail') {
  const child = require('child_process').spawn(process.execPath, [__filename, 'listener', control, ...owners], { stdio: 'ignore' });
  child.unref();
  setInterval(() => {
    if (fs.existsSync(path.join(control, 'descendant.json'))) process.exit(mode === 'descendant-fail' ? 3 : 0);
  }, 10);
} else if (mode === 'listener') {
  const server = require('net').createServer();
  server.listen(0, '127.0.0.1', () => {
    // File existence is the parent's readiness signal: publish complete JSON
    // atomically so runner shutdown cannot interrupt the witness write.
    const witness = path.join(control, 'descendant.json');
    fs.writeFileSync(witness + '.tmp', JSON.stringify({ pid: process.pid, port: server.address().port, root: tmp }));
    fs.renameSync(witness + '.tmp', witness);
    ready();
  });
  setInterval(() => {
    fs.mkdirSync(tmp, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'still-writing'), 'x');
  }, 10);
}
`;

describe('scripts/test.js runner lifecycle', () => {
  /** @type {string} */ let parent;      // private TMPDIR parent for the runners
  /** @type {string} */ let control;     // fixture <-> test control files (outside runner roots)
  /** @type {string} */ let launcher;
  /** @type {Set<import('child_process').ChildProcess>} */ const spawned = new Set();

  beforeEach(() => {
    parent = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-test-parent-'));
    control = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-test-control-'));
    fs.writeFileSync(path.join(control, 'fixture.js'), FIXTURE);
    launcher = path.join(control, 'launch.js');
    fs.writeFileSync(launcher, `
      const { runOwned } = require(${JSON.stringify(path.join(REPO_ROOT, 'scripts', 'test.js'))});
      runOwned({
        childArgs: [${JSON.stringify(path.join(control, 'fixture.js'))}, process.argv[2], ${JSON.stringify(control)}, ...${JSON.stringify(FIXTURE_OWNER_PIDS)}],
        killGraceMs: Number(process.env.KILL_GRACE_MS) || 10000,
      }).then((code) => { process.exitCode = code; });
    `);
  });

  afterEach(() => {
    for (const proc of spawned) {
      try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* gone */ }
      try { proc.kill('SIGKILL'); } catch { /* gone */ }
    }
    spawned.clear();
    const descendant = path.join(control, 'descendant.json');
    if (fs.existsSync(descendant)) {
      try { process.kill(JSON.parse(fs.readFileSync(descendant, 'utf8')).pid, 'SIGKILL'); } catch { /* gone */ }
    }
    fs.rmSync(parent, { recursive: true, force: true });
    fs.rmSync(control, { recursive: true, force: true });
  });

  /** Start the runner; resolves handles for output, readiness and exit. */
  function startRunner(args, overrides = {}) {
    const env = {
      ...process.env, TMPDIR: parent, TMP: parent, TEMP: parent,
      CRITICAL_MASS_TEST_RUN_TIMEOUT_MS: '', ...overrides,
    };
    delete env.NODE_TEST_CONTEXT;
    const proc = spawn(process.execPath, args, {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    spawned.add(proc);
    let out = '';
    let err = '';
    let notifyReady;
    let notifySignal;
    const signalled = new Promise((resolve) => { notifySignal = resolve; });
    const ready = new Promise((resolve) => { notifyReady = resolve; });
    proc.stdout.on('data', (chunk) => {
      out += chunk;
      const match = out.match(/READY (\S+)/);
      if (match) notifyReady(match[1]);
      if (out.includes('SIGNALLED')) notifySignal(true);
    });
    proc.stderr.on('data', (chunk) => { err += chunk; });
    const exit = new Promise((resolve) => proc.on('close', (code, signal) => resolve({ code, signal })));
    return {
      proc, ready, exit, signalled: Promise.race([signalled, exit.then(() => false)]),
      stdout: () => out, stderr: () => err,
    };
  }

  const start = (mode, env = {}) => startRunner([launcher, mode], env);

  function startFixture(mode, env = {}) {
    const args = [path.join(control, 'fixture.js'), mode, control, ...FIXTURE_OWNER_PIDS];
    const proc = spawn(process.execPath, args, {
      detached: true,
      env: { ...process.env, TMPDIR: parent, ...env },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    spawned.add(proc);
    return proc;
  }

  for (const mode of ['hold', 'graceful', 'stubborn', 'listener']) {
    it(`${mode}: exits when its control directory disappears`, { timeout: 10000 }, async () => {
      const fixture = startFixture(mode);
      await once(fixture.stdout, 'data');
      assert.equal(fixture.exitCode, null);
      fs.rmSync(control, { recursive: true });
      assert.deepEqual(await once(fixture, 'close', { signal: AbortSignal.timeout(2000) }), [0, null]);
    });
  }

  for (const [mode, expectedCode] of /** @type {const} */ ([
    ['leak', 0], ['fail', 3], ['descendant', 0], ['descendant-fail', 3],
  ])) {
    it(`${mode}: preserves its exit status and leaves no live listener after control cleanup`,
      { timeout: 10000 }, async () => {
        assert.deepEqual(await once(startFixture(mode), 'close'), [expectedCode, null]);
        const listener = mode.startsWith('descendant')
          ? JSON.parse(fs.readFileSync(path.join(control, 'descendant.json'), 'utf8')) : null;
        fs.rmSync(control, { recursive: true });
        if (listener) {
          const signal = AbortSignal.timeout(2000);
          await assert.rejects(async () => {
            while (!signal.aborted) {
              const socket = require('net').connect(listener.port, '127.0.0.1');
              try {
                await once(socket, 'connect', { signal });
              } catch (error) {
                // The listener can exit while a connection is in flight.
                if (error.code !== 'ECONNRESET') throw error;
              } finally {
                socket.destroy();
              }
              await delay(25, undefined, { signal });
            }
          }, { code: 'ECONNREFUSED' });
        }
      });
  }

  it('exits at the fixture deadline when the control directory is still present', { timeout: 10000 }, async () => {
    const fixture = startFixture('stubborn', { FIXTURE_DEADLINE_MS: '250' });
    await once(fixture.stdout, 'data');
    assert.deepEqual(await once(fixture, 'close', { signal: AbortSignal.timeout(2000) }), [0, null]);
    assert.ok(fs.existsSync(control));
  });

  const ownedRoots = () => fs.readdirSync(parent).filter((name) => name.startsWith(ROOT_PREFIX));

  it('removes the owned root after success even when the child forgot its fixtures', { timeout: 10000 }, async () => {
    const sentinel = path.join(parent, 'pre-existing-fixture');
    fs.mkdirSync(sentinel);
    const run = start('leak');
    assert.deepEqual(await run.exit, { code: 0, signal: null });
    assert.equal(run.stdout(), '');
    assert.equal(run.stderr(), '');
    assert.deepEqual(ownedRoots(), []);
    assert.ok(fs.existsSync(sentinel), 'pre-existing temp entries survive');
  });

  it('propagates a nonzero exit status and still removes the owned root', async () => {
    const run = start('fail');
    assert.deepEqual(await run.exit, { code: 3, signal: null });
    assert.deepEqual(ownedRoots(), []);
  });

  for (const [mode, code] of [['descendant', 0], ['descendant-fail', 3]]) {
    it(`${mode}: stops a surviving listener before removing its root`, { timeout: 10000 }, async () => {
      const run = start(mode);
      assert.deepEqual(await run.exit, { code, signal: null });
      const child = JSON.parse(fs.readFileSync(path.join(control, 'descendant.json'), 'utf8'));
      assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' }, 'owned descendant must already be stopped');
      assert.equal(fs.existsSync(child.root), false, 'descendant cannot recreate its deleted fixture root');
      assert.deepEqual(ownedRoots(), []);
      const socket = require('net').connect(child.port, '127.0.0.1');
      await assert.rejects(require('events').once(socket, 'connect'), { code: 'ECONNREFUSED' });
    });
  }

  for (const signal of ['SIGINT', 'SIGTERM']) {
    it(`${signal}: waits for the owned child to stop before removing its root`, async () => {
      const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      spawned.add(bystander);
      const sentinel = path.join(parent, 'pre-existing-fixture');
      fs.mkdirSync(sentinel);

      const run = start('graceful');
      const root = await run.ready;
      assert.ok(fs.existsSync(root));
      run.proc.kill(signal);
      assert.equal(await run.signalled, true, 'child acknowledged the forwarded signal');
      assert.ok(fs.existsSync(root), 'root stays available during shutdown');
      fs.writeFileSync(path.join(control, 'release'), '');
      const result = await run.exit;

      assert.equal(result.code, 0, 'runner reports the child\'s own exit status after it stops');
      assert.equal(fs.readFileSync(path.join(control, 'witness'), 'utf8'), 'root-present',
        'child was still running with its root intact when it stopped');
      assert.equal(fs.existsSync(root), false, 'root removed after the child stopped');
      assert.ok(fs.existsSync(sentinel), 'pre-existing temp entries survive');
      assert.equal(bystander.exitCode, null);
      assert.equal(bystander.signalCode, null, 'unrelated process untouched');
    });
  }

  it('escalates to SIGKILL for a child that ignores the signal, then cleans up', async () => {
    const run = start('stubborn', { KILL_GRACE_MS: '50' });
    const root = await run.ready;
    run.proc.kill('SIGTERM');
    const result = await run.exit;
    assert.equal(result.code, 128 + os.constants.signals.SIGKILL);
    assert.equal(fs.existsSync(root), false);
  });

  it('bounds a stubborn child with the whole-run deadline and removes its process group', { timeout: 10000 }, async () => {
    const run = start('stubborn', { KILL_GRACE_MS: '50', CRITICAL_MASS_TEST_RUN_TIMEOUT_MS: '750' });
    assert.deepEqual(await run.exit, { code: 128 + os.constants.signals.SIGKILL, signal: null });
    assert.equal(run.stderr(), 'test runner: run exceeded the 750 ms limit\n');
    const pid = Number(fs.readFileSync(path.join(control, 'group-pid'), 'utf8'));
    assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
    assert.deepEqual(ownedRoots(), []);
  });

  it('reports a failed run even when the child exits cleanly after deadline SIGTERM', { timeout: 10000 }, async () => {
    const run = start('graceful', { CRITICAL_MASS_TEST_RUN_TIMEOUT_MS: '750' });
    assert.equal(await run.signalled, true);
    fs.writeFileSync(path.join(control, 'release'), '');
    assert.deepEqual(await run.exit, { code: 1, signal: null });
    assert.equal(run.stderr(), 'test runner: run exceeded the 750 ms limit\n');
    assert.deepEqual(ownedRoots(), []);
  });

  it('allows opting out of the whole-run deadline', { timeout: 10000 }, async () => {
    const run = start('hold', { CRITICAL_MASS_TEST_RUN_TIMEOUT_MS: '0' });
    const root = await Promise.race([run.ready, run.exit.then(() => assert.fail(run.stderr()))]);
    assert.ok(fs.existsSync(root));
    fs.writeFileSync(path.join(control, 'release'), '');
    assert.deepEqual(await run.exit, { code: 0, signal: null });
    assert.equal(run.stderr(), '');
    assert.deepEqual(ownedRoots(), []);
  });

  it('gives two simultaneous runs distinct roots and never cleans the sibling', async () => {
    const a = start('hold');
    const b = start('hold');
    const [rootA, rootB] = await Promise.all([a.ready, b.ready]);
    assert.notEqual(rootA, rootB);
    assert.equal(path.dirname(fs.realpathSync(rootA)), fs.realpathSync(parent));
    assert.equal(path.dirname(fs.realpathSync(rootB)), fs.realpathSync(parent));

    // Both children poll the same control file and exit once it appears.
    fs.writeFileSync(path.join(control, 'release'), '');
    const [resultA, resultB] = await Promise.all([a.exit, b.exit]);
    assert.equal(resultA.code, 0);
    assert.equal(resultB.code, 0);
    assert.deepEqual(ownedRoots(), []);
  });

  it('keeps the sibling root intact when one of two runs finishes first', async () => {
    const a = start('hold');
    const rootA = await a.ready;
    // B is a different mode so it outlives A's release.
    const b = start('graceful');
    const rootB = await b.ready;
    fs.writeFileSync(path.join(control, 'release'), '');
    assert.equal((await a.exit).code, 0);
    assert.equal(fs.existsSync(rootA), false);
    assert.ok(fs.existsSync(path.join(rootB, 'fixture.txt')), 'sibling fixture survives');
    b.proc.kill('SIGTERM');
    await b.exit;
    assert.equal(fs.existsSync(rootB), false);
  });

  it('preserves test selection, preloads and argument forwarding', () => {
    const args = defaultChildArgs(['--test-name-pattern=foo']);
    assert.deepEqual(args.slice(0, 7), [
      '--require', './tests/quiet-console.js',
      '--require', './tests/isolated-data-root.js',
      '--require', './tests/skip-fsync.js',
      '--test',
    ]);
    assert.ok(args.includes(path.join('tests', 'test-runner.test.js')));
    assert.ok(args.filter((a) => a.endsWith('.test.js')).every((a) => a.startsWith('tests' + path.sep)));
    assert.equal(args[7], '--test-timeout=120000');
    assert.equal(args[8], '--test-name-pattern=foo', 'Node options must precede test file paths');
    const onDisk = fs.readdirSync(path.join(REPO_ROOT, 'tests')).filter((n) => n.endsWith('.test.js'));
    assert.equal(args.filter((a) => a.endsWith('.test.js')).length, onDisk.length);
    assert.equal(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).scripts.test, 'node scripts/test.js');
  });

  it('positional files and directories replace the default list but keep preloads and options', () => {
    const args = defaultChildArgs(['--test-name-pattern=foo', 'tests/runtime-env.test.js']);
    assert.deepEqual(args, [
      '--require', './tests/quiet-console.js',
      '--require', './tests/isolated-data-root.js',
      '--require', './tests/skip-fsync.js',
      '--test', '--test-timeout=120000', '--test-name-pattern=foo', path.join('tests', 'runtime-env.test.js'),
    ]);
    const abs = defaultChildArgs([path.join(REPO_ROOT, 'tests', 'runtime-env.test.js')]);
    assert.equal(abs.at(-1), path.join('tests', 'runtime-env.test.js'));
    const dir = parseSelection([path.join(REPO_ROOT, 'tests')]);
    assert.ok(dir.files.includes(path.join('tests', 'runtime-env.test.js')));
    assert.ok(dir.files.every((f) => f.endsWith('.test.js')));
  });

  it('forwards an explicit per-test timeout and lets Node fail a pending test', { timeout: 10000 }, async () => {
    const fixture = path.join(control, 'pending.test.js');
    fs.writeFileSync(fixture, `
      require('node:test').test('never resolves', async (t) => {
        const keepAlive = setInterval(() => {}, 1000);
        t.after(() => clearInterval(keepAlive));
        await new Promise(() => {});
      });
    `);
    const fixtureArgs = ['--test-timeout', '50', '--test-reporter=tap', fixture];
    const childArgs = defaultChildArgs(fixtureArgs);
    assert.deepEqual(childArgs.slice(7), fixtureArgs);
    assert.deepEqual(defaultChildArgs(['--test-timeout=50', fixture]).slice(7), ['--test-timeout=50', fixture]);
    const run = startRunner([path.join(REPO_ROOT, 'scripts/test.js'), ...fixtureArgs]);
    assert.deepEqual(await run.exit, { code: 1, signal: null });
    assert.match(run.stdout(), /test timed out after 50ms/);
    assert.equal(run.stderr(), '');
    assert.deepEqual(ownedRoots(), []);
  });

  it('keeps watch mode running beyond the configured limit', { timeout: 10000 }, async () => {
    const fixture = path.join(control, 'watch.test.js');
    fs.writeFileSync(fixture, `
      require('node:test').test('watch fixture', () => console.log('READY ' + process.env.TMPDIR));
    `);
    const run = startRunner([path.join(REPO_ROOT, 'scripts/test.js'), '--watch', fixture], {
      TEST_CONSOLE: '1', CRITICAL_MASS_TEST_RUN_TIMEOUT_MS: '100',
    });
    try {
      const root = await Promise.race([
        run.ready,
        run.exit.then(() => assert.fail(run.stderr())),
        delay(5000, undefined, { ref: false }).then(() => assert.fail('watch fixture did not start')),
      ]);
      await delay(150);
      assert.equal(run.proc.exitCode, null);
      assert.ok(fs.existsSync(root));
      assert.equal(run.stderr(), '');
    } finally {
      run.proc.kill('SIGTERM');
      await run.exit;
    }
    assert.deepEqual(ownedRoots(), []);
  });

  it('keeps non-path values as options and rejects a missing path', () => {
    const sel = parseSelection(['--test-name-pattern', 'no such thing', 'tests/runtime-env.test.js']);
    assert.deepEqual(sel.options, ['--test-name-pattern', 'no such thing']);
    assert.equal(sel.files.length, 1);
    assert.match(parseSelection(['tests/nope.test.js']).error, /path not found/);
    assert.match(parseSelection(['tests/typo-dir']).error, /path not found/);
    assert.match(parseSelection(['docs']).error, /no \*\.test\.js files/);
    const valued = parseSelection(['--test-reporter', 'tests', '--require', './nope.js', 'tests/runtime-env.test.js']);
    assert.deepEqual(valued.options, ['--test-reporter', 'tests', '--require', './nope.js']);
    assert.deepEqual(valued.files, [path.join('tests', 'runtime-env.test.js')]);
    assert.equal(valued.error, undefined);
    assert.throws(() => defaultChildArgs(['tests/nope.test.js']), /path not found/);
  });

  it('walks static imports through entry points, scripts, helpers and circular references', () => {
    const { selectChangedTests } = require('../scripts/lib/test-dependencies');
    const sources = {
      'tests/route.test.js': "require('../server'); require('./helpers/route')",
      'tests/cli.test.js': "import '../index.js'; path.join(__dirname, '..', 'scripts', 'entry.js')",
      'tests/other.test.js': "// require('../src/coinbase/api'); const label = 'api';\npath.join(__dirname, '..');",
      'tests/helpers/route/index.js': "export { route } from '../../../scripts/route.mjs'",
      'scripts/entry.js': '',
      'scripts/route.mjs': "export const route = import('../server.js')",
      'server.js': "require('./src/coinbase/api')",
      'src/coinbase/api.js': "require('../../server')",
      'index.js': "require.resolve('./shared/other/api')",
      'shared/other/api.js': '',
    };
    const tests = Object.keys(sources).filter(file => file.endsWith('.test.js'));
    const pick = (...changed) => selectChangedTests(changed, tests, [...Object.keys(sources), ...changed],
      file => sources[file]);
    assert.deepEqual(pick('src/coinbase/api.js'), ['tests/route.test.js']);
    assert.deepEqual(pick('server.js', 'scripts/route.mjs', 'tests/helpers/route/index.js'), ['tests/route.test.js']);
    assert.deepEqual(pick('index.js', 'tests/other.test.js', 'docs/x.md'), ['tests/cli.test.js', 'tests/other.test.js']);
    assert.deepEqual(pick('scripts/entry.js'), ['tests/cli.test.js']);
    assert.deepEqual(pick('server.js', 'scripts/unmapped.js'), []);
    assert.deepEqual(pick('server.js', 'tests/isolated-data-root.js'), []);
    delete sources['src/coinbase/api.js'];
    assert.deepEqual(pick('src/coinbase/api.js'), ['tests/route.test.js']);
  });

  it('distinguishes static dependencies from JavaScript literal contents and member calls', () => {
    const { selectChangedTests } = require('../scripts/lib/test-dependencies');
    const test = 'tests/scanner.test.js';
    const source = [
      '#!/usr/bin/env node',
      "import named, { other as alias } from '../src/static.js';",
      "export * as example from '../src/reexport.js';",
      "// require('../src/ignored.js');",
      "/* require('../src/ignored.js'); */",
      `const string = "require('../src/ignored.js')";`,
      "const regex = /[require('../src/ignored.js')]/;",
      "if (string) /[require('../src/ignored.js')]/.test(string);",
      "const divisor = 12 / require('../src/division.js') / 2;",
      "const divided = function named() {} / require('../src/function-division.js') / 2;",
      "function declaration() {} /[require('../src/ignored.js')]/.test(string);",
      "class Example extends mixin({}) {} /'/; require('../src/after-class.js');",
      "const classDivided = class extends class {} {} / require('../src/class-division.js') / 2;",
      "`require('../src/ignored.js') ${{ inner: `nested ${require('../src/substitution.js')}` }}`;",
      "require(`../src/template.js`);",
      "require.resolve?.(`../src/resolved.js`);",
      String.raw`require('\u002e./src/escaped.js');`,
      "path.join(__dirname, '..', 'src', 'joined.js',);",
      "path.resolve(__dirname, `../src`, 'path-resolved.js');",
      "obj.require('../src/ignored.js'); obj?.require.resolve('../src/ignored.js');",
      "obj.path.join(__dirname, '../src/ignored.js');",
      "path.join(__dirname, '../src/ignored.js', dynamic);",
      "path.resolve(__dirname, '/absolute', '../src/ignored.js');",
      "require(`../src/ignored.js${dynamic}`);",
      "require('../src/ignored.js' + suffix);",
      "new require('../src/ignored.js');",
    ].join('\n');
    const dependencies = ['static', 'reexport', 'division', 'substitution', 'template',
      'resolved', 'escaped', 'joined', 'path-resolved', 'function-division', 'after-class',
      'class-division'].map(name => `src/${name}.js`);
    const ignored = 'src/ignored.js';
    const inventory = [test, ...dependencies, ignored];
    const pick = (file) => selectChangedTests([file], [test], inventory, name => name === test ? source : '');
    for (const file of dependencies) assert.deepEqual(pick(file), [test], file);
    assert.deepEqual(pick(ignored), []);
  });

  it('the actual CLI accepts forwarded selection and reporter options', { timeout: 10000 }, async () => {
    const repo = path.join(control, 'option-repo');
    fs.mkdirSync(path.join(repo, 'scripts/lib'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'));
    fs.copyFileSync(path.join(REPO_ROOT, 'scripts/test.js'), path.join(repo, 'scripts/test.js'));
    fs.copyFileSync(path.join(REPO_ROOT, 'scripts/lib/process-group.js'), path.join(repo, 'scripts/lib/process-group.js'));
    fs.writeFileSync(path.join(repo, 'tests/quiet-console.js'), '');
    fs.copyFileSync(path.join(REPO_ROOT, 'tests/isolated-data-root.js'), path.join(repo, 'tests/isolated-data-root.js'));
    fs.writeFileSync(path.join(repo, 'tests/skip-fsync.js'), '');
    fs.writeFileSync(path.join(repo, 'tests/selection.test.js'), `
      const { test } = require('node:test');
      test('chosen', () => {
        // Concurrent test files must not share a data root.
        const dir = process.env.CRITICAL_MASS_DATA_DIR;
        if (require('path').basename(dir) !== 'pid-' + process.pid || !require('fs').statSync(dir).isDirectory()) {
          throw new Error('data root not isolated per test process: ' + dir);
        }
      });
      test('unselected', () => { throw new Error('filter was ignored'); });
    `);
    const env = { ...process.env, TMPDIR: parent, TMP: parent, TEMP: parent };
    // This fixture represents a shell invocation, not a nested test worker.
    delete env.NODE_TEST_CONTEXT;
    const proc = spawn(process.execPath, [path.join(repo, 'scripts/test.js'), '--test-name-pattern=chosen', '--test-reporter=tap'], {
      cwd: repo,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    spawned.add(proc);
    let output = '';
    for (const stream of [proc.stdout, proc.stderr]) stream.on('data', chunk => { output += chunk; });
    const [code] = await require('events').once(proc, 'close');
    assert.equal(code, 0, output);
    assert.match(output, /ok 1 - chosen/);
    assert.doesNotMatch(output, /not ok|filter was ignored/);
    assert.match(output, /^# pass 1$/m);
    assert.match(output, /^# fail 0$/m);
    assert.deepEqual(ownedRoots(), []);
  });
});
