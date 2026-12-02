'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');

test('each npm package disables dependency lifecycle scripts', () => {
  for (const directory of ['.', 'admin', 'docker/pm2']) {
    const config = path.join(directory, '.npmrc');
    assert.match(readFileSync(path.join(root, config), 'utf8'), /^ignore-scripts=true$/m, config);
  }
});

test('npm resolves ignore-scripts from each package with a clean home', (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'critical-mass-npm-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home };
  const checks = [
    { directory: '.' },
    { directory: '.', prefix: 'admin' },
    { directory: 'admin' },
    { directory: '.', prefix: 'docker/pm2' },
  ];

  for (const { directory, prefix } of checks) {
    const args = ['config', 'get', 'ignore-scripts', '--globalconfig', path.join(home, 'global-npmrc')];
    if (prefix) args.push('--prefix', prefix);
    const value = execFileSync('npm', args, {
      cwd: path.join(root, directory),
      encoding: 'utf8',
      env,
    });
    assert.equal(value.trim(), 'true', `cwd=${directory}, prefix=${prefix ?? '(default)'}`);
  }
});

test('Dockerfile disables lifecycle scripts before npm runs in each stage', () => {
  const dockerfile = readFileSync(path.join(root, 'Dockerfile'), 'utf8');
  const stages = dockerfile.split(/^FROM\s+/im).slice(1);
  assert.equal(stages.length, 2);

  for (const stage of stages) {
    const stageName = stage.split('\n', 1)[0];
    const instructions = stage.replace(/\\\r?\n/g, ' ').split(/\r?\n/);
    const npmCommands = instructions.filter((line) => /^RUN\s+.*\bnpm\s+/i.test(line));
    assert.ok(npmCommands.length > 0, `expected npm commands in ${stageName}`);

    let ignoreScripts;
    for (const instruction of instructions) {
      const setting = instruction.match(/^ENV\s+npm_config_ignore_scripts=(\S+)\s*$/i);
      if (setting) ignoreScripts = setting[1];
      if (npmCommands.includes(instruction)) {
        assert.equal(ignoreScripts, 'true', `${stageName}: ${instruction}`);
      }
    }
  }
});

test('Dockerfile does not globally install npm and strips bundled npm from the runtime image', () => {
  const dockerfile = readFileSync(path.join(root, 'Dockerfile'), 'utf8');
  const instructions = dockerfile.replace(/\\\r?\n/g, ' ').split(/\r?\n/);

  assert.ok(!instructions.some((line) => /^RUN\s+.*\bnpm\s+install\s+--global\b/i.test(line)),
    'Dockerfile must not run `npm install --global`');
  assert.ok(!dockerfile.includes('npm@12.2.2'),
    'Dockerfile must not pin a global npm version');
  assert.ok(instructions.some((line) => /rm\s+-rf\s+\/usr\/local\/lib\/node_modules\/npm\b/.test(line)),
    'Dockerfile must strip /usr/local/lib/node_modules/npm from the runtime image');
});
