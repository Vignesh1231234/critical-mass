const { test } = require('node:test');
const assert = require('node:assert/strict');
const { appendFile, mkdir, mkdtemp, open, readFile, readdir, rm, stat, utimes, writeFile } = require('node:fs/promises');
const { appendFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gunzipSync } = require('node:zlib');
const { createLogRotator, getPm2LogPaths } = require('../src/log-rotator');
const { apps } = require('../ecosystem.config.cjs');

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'log-rotator-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'gateway.log');
  const warnings = [];
  const create = options => createLogRotator({ files: [file], warn: message => warnings.push(message), ...options });
  const archives = async () => (await readdir(root)).filter(name => name.endsWith('.gz'));
  return { root, file, warnings, create, archives };
}

test('uses all eight ecosystem app logs and the daemon log in a configured PM2 home', () => {
  const base = getPm2LogPaths(apps, '');
  assert.deepEqual(base, ['', '-coinbase', '-gemini', '-cryptocom'].flatMap(exchange =>
    ['out', 'error'].map(stream => path.resolve(__dirname, '..', 'logs', `critical-mass${exchange}-${stream}.log`))));
  const home = path.join(os.tmpdir(), 'pm2-home');
  assert.deepEqual(getPm2LogPaths(apps, home), [...base, path.join(home, 'pm2.log')]);
});

test('rotates at 20 MiB, keeps the live inode, and writes a readable gzip', async t => {
  const { root, file, create, archives, warnings } = await fixture(t);
  const contents = Buffer.alloc(20 * 1024 * 1024 - 1, 'a');
  await writeFile(file, contents);
  const inode = (await stat(file)).ino;
  const rotator = create();
  await rotator.tick();
  assert.deepEqual(await archives(), []);
  await appendFile(file, 'b');
  await rotator.tick();
  const [archive] = await archives();
  const saved = gunzipSync(await readFile(path.join(root, archive)));
  assert.deepEqual(saved, Buffer.concat([contents, Buffer.from('b')]));
  assert.equal((await stat(file)).size, 0);
  assert.equal((await stat(file)).ino, inode);
  assert.deepEqual(warnings, []);
  assert.deepEqual((await readdir(root)).sort(), ['gateway.log', archive].sort());
});

test('rotates a small live log on local midnight even if it has received new entries', async t => {
  const { file, root, create, archives } = await fixture(t);
  let date = new Date(2026, 0, 1, 23, 59, 50);
  await writeFile(file, 'before midnight\n');
  await utimes(file, date, date);
  const rotator = create({ now: () => date });
  await rotator.tick();
  assert.deepEqual(await archives(), []);

  date = new Date(2026, 0, 2, 0, 0, 20);
  await appendFile(file, 'after midnight\n');
  await utimes(file, date, date);
  await rotator.tick();
  const name = 'gateway.log__2026-01-02_00-00-20.gz';
  assert.deepEqual(await archives(), [name]);
  assert.equal(gunzipSync(await readFile(path.join(root, name))).toString(), 'before midnight\nafter midnight\n');

  await rotator.tick();
  assert.deepEqual(await archives(), [name]);
  assert.equal((await stat(file)).size, 0);
});

test('rotates across a gateway restart after PM2 has already appended today', async t => {
  const { root, file, create, archives } = await fixture(t);
  await writeFile(path.join(root, 'gateway.log__2026-01-01_20-00-00.gz'), 'older archive');
  await writeFile(file, 'before midnight\nafter midnight\n');
  const date = new Date(2026, 0, 2, 0, 0, 20);
  await utimes(file, date, date);
  await create({ now: () => date }).tick();
  const name = 'gateway.log__2026-01-02_00-00-20.gz';
  assert.ok((await archives()).includes(name));
  assert.equal(gunzipSync(await readFile(path.join(root, name))).toString(), 'before midnight\nafter midnight\n');
  assert.equal((await stat(file)).size, 0);
});

test('includes writes that arrive after the rotation snapshot starts', async t => {
  const { root, file, create, archives } = await fixture(t);
  await writeFile(file, 'initial\n');
  const handle = await open(file, 'r');
  const prototype = Object.getPrototypeOf(handle);
  const createReadStream = handle.createReadStream;
  await handle.close();

  let copies = 0;
  t.mock.method(prototype, 'createReadStream', function (options) {
    if (copies++ < 2) appendFileSync(file, 'while copying\n');
    return createReadStream.call(this, options);
  });
  await create({ maxSizeBytes: 1 }).tick();
  const [name] = await archives();
  assert.equal(gunzipSync(await readFile(path.join(root, name))).toString(), 'initial\nwhile copying\nwhile copying\n');
  assert.equal((await stat(file)).size, 0);
});

test('retains the latest five archives through same-second collisions', async t => {
  const { root, file, create, archives } = await fixture(t);
  const date = new Date(2026, 0, 1, 12);
  const stem = 'gateway.log__2026-01-01_12-00-00';
  await writeFile(path.join(root, `${stem}.gz.tmp`), 'interrupted run');
  await writeFile(path.join(root, 'other.log__2026-01-01_12-00-00.gz'), 'unrelated');
  const rotator = create({ maxSizeBytes: 1, now: () => date });
  for (let i = 1; i <= 12; i++) {
    await writeFile(file, String(i));
    await rotator.tick();
  }
  const saved = (await archives()).filter(name => name.startsWith(stem));
  const contents = await Promise.all(saved.map(async name => gunzipSync(await readFile(path.join(root, name))).toString()));
  assert.deepEqual(contents.map(Number).sort((a, b) => a - b), [8, 9, 10, 11, 12]);
  assert.equal(await readFile(path.join(root, `${stem}.gz.tmp`), 'utf8'), 'interrupted run');
  assert.equal(await readFile(path.join(root, 'other.log__2026-01-01_12-00-00.gz'), 'utf8'), 'unrelated');
});

test('overlapping ticks join one rotation and later ticks still run', async t => {
  const { file, create, archives } = await fixture(t);
  await writeFile(file, 'first');
  const rotator = create({ maxSizeBytes: 1 });
  const first = rotator.tick();
  assert.strictEqual(rotator.tick(), first);
  await first;
  assert.equal((await archives()).length, 1);
  await writeFile(file, 'second');
  await rotator.tick();
  assert.equal((await archives()).length, 2);
});

test('missing files and transient I/O failures do not stop the rest of a tick', async t => {
  const { root, file, create, warnings, archives } = await fixture(t);
  const missing = path.join(root, 'missing.log');
  const directory = path.join(root, 'directory.log');
  await mkdir(directory);
  await writeFile(file, 'available');
  const rotator = create({ files: [missing, directory, file], maxSizeBytes: 1 });
  await rotator.tick();
  assert.equal((await archives()).length, 1);
  assert.equal((await stat(file)).size, 0);
  await rotator.tick();
  assert.equal(warnings.filter(message => message.includes('missing.log')).length, 1);
  assert.match(warnings[1], /directory\.log/);
});

test('start schedules one interval and stop clears it', async t => {
  const { create } = await fixture(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  let ticks = 0;
  const rotator = create({ files: [], now: () => { ticks++; return new Date(); } });
  rotator.start();
  rotator.start();
  t.mock.timers.tick(30_000);
  await rotator.stop();
  t.mock.timers.tick(30_000);
  assert.equal(ticks, 1);
});
