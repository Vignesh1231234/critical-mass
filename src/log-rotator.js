// @ts-check
const { createWriteStream } = require('node:fs');
const { open, readdir, rename, rm } = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { createGzip } = require('node:zlib');

/** @param {Date} date */
function localTimestamp(date) {
  const pad = (/** @type {number} */ value) => String(value).padStart(2, '0');
  const day = [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join('-');
  return { day, stamp: `${day}_${time}` };
}

/**
 * @param {{cwd: string, out_file?: string, error_file?: string}[]} apps
 * @param {string} [pm2Home]
 */
function getPm2LogPaths(apps, pm2Home = process.env.PM2_HOME) {
  const files = apps.flatMap(({ cwd, out_file, error_file }) =>
    [out_file, error_file].filter(Boolean).map(file => path.resolve(cwd, file)));
  if (pm2Home) files.push(path.resolve(pm2Home, 'pm2.log'));
  return files;
}

/**
 * @param {string} file
 * @param {import('node:fs/promises').FileHandle} source
 * @param {import('node:fs').Stats} before
 * @param {string} stamp
 * @param {number} retain
 */
async function rotate(file, source, before, stamp, retain) {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}__`;
  const archives = [];
  let counter = -1;
  for (const name of await readdir(dir)) {
    if (!name.startsWith(prefix)) continue;
    const match = /^(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})(?:-(\d+))?\.gz(\.tmp)?$/.exec(name.slice(prefix.length));
    if (!match) continue;
    const [, timestamp, suffix, temporary] = match;
    if (timestamp === stamp) counter = Math.max(counter, Number(suffix ?? 0));
    if (!temporary) archives.push({ name, timestamp, counter: Number(suffix ?? 0) });
  }
  counter++;
  const archive = `${prefix}${stamp}${counter ? `-${counter}` : ''}.gz`;

  const published = path.join(dir, archive);
  const temporary = `${published}.tmp`;
  // Reserve the temporary file before the pipeline so cleanup only removes our file.
  const output = await open(temporary, 'wx', 0o600);
  try {
    await pipeline(
      source.createReadStream({ autoClose: false, start: 0, end: before.size - 1 }),
      createGzip(),
      createWriteStream(temporary, { fd: output.fd, autoClose: false }),
    );
    await output.close();
    await rename(temporary, published);
  } catch (error) {
    await output.close();
    await rm(temporary, { force: true });
    throw error;
  }

  // Copy-truncate has a small check-to-truncate race with PM2's append writes.
  // If a write arrived during compression, keep the live file and retry.
  const after = await source.stat();
  if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
    await rm(published);
    return false;
  }
  await source.truncate(0);

  archives.push({ name: archive, timestamp: stamp, counter });
  archives.sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.counter - b.counter);
  for (const { name } of archives.slice(0, Math.max(0, archives.length - retain))) {
    await rm(path.join(dir, name), { force: true });
  }
  return true;
}

/**
 * @param {{
 *   files: string[], warn: (message: string) => void,
 *   checkIntervalMs?: number, maxSizeBytes?: number, retain?: number, now?: () => Date
 * }} options
 */
function createLogRotator({
  files, warn, checkIntervalMs = 30_000, maxSizeBytes = 20 * 1024 * 1024, retain = 5,
  now = () => new Date(),
}) {
  /** @type {Map<string, string>} */
  const checkedDays = new Map();
  const missingFiles = new Set();
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {Promise<void> | undefined} */
  let inFlight;

  async function checkLogs() {
    const { day, stamp } = localTimestamp(now());
    for (const file of files) {
      try {
        const source = await open(file, 'r+');
        missingFiles.delete(file);
        try {
          const before = await source.stat();
          const previousDay = checkedDays.get(file) ?? localTimestamp(before.mtime).day;
          if (before.isFile() && before.size > 0 && (before.size >= maxSizeBytes || previousDay !== day)) {
            if (!await rotate(file, source, before, stamp, retain)) continue;
          }
          checkedDays.set(file, day);
        } finally {
          await source.close();
        }
      } catch (error) {
        // PM2 may not have created every configured log yet. Warn once per absence.
        if (error.code === 'ENOENT') {
          if (missingFiles.has(file)) continue;
          missingFiles.add(file);
          checkedDays.delete(file);
        }
        warn(`Log rotation failed for ${path.basename(file)}: ${error.code || error.message}`);
      }
    }
  }

  function tick() {
    inFlight ??= checkLogs().finally(() => { inFlight = undefined; });
    return inFlight;
  }

  return {
    start() {
      timer ??= setInterval(tick, checkIntervalMs).unref();
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
      return inFlight;
    },
    tick,
  };
}

module.exports = { createLogRotator, getPm2LogPaths };
