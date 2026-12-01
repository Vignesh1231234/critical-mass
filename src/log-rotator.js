// @ts-check
const { createWriteStream } = require('node:fs');
const { open, readdir, rename, rm } = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { constants, createGzip } = require('node:zlib');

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

/** @param {string} file */
async function listArchives(file) {
  const prefix = `${path.basename(file)}__`;
  const archives = [];
  for (const name of await readdir(path.dirname(file))) {
    if (!name.startsWith(prefix)) continue;
    const match = /^(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})(?:-(\d+))?\.gz(\.tmp)?$/.exec(name.slice(prefix.length));
    if (!match) continue;
    const [, timestamp, suffix, temporary] = match;
    archives.push({ name, timestamp, counter: Number(suffix ?? 0), temporary: Boolean(temporary) });
  }
  return archives.sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.counter - b.counter);
}

/**
 * @param {string} file
 * @param {import('node:fs/promises').FileHandle} source
 * @param {number} size
 * @param {string} stamp
 * @param {number} retain
 * @param {Awaited<ReturnType<typeof listArchives>>} archives
 */
async function rotate(file, source, size, stamp, retain, archives) {
  const counter = (archives.findLast(entry => entry.timestamp === stamp)?.counter ?? -1) + 1;
  const archive = `${path.basename(file)}__${stamp}${counter ? `-${counter}` : ''}.gz`;

  const dir = path.dirname(file);
  const published = path.join(dir, archive);
  const temporary = `${published}.tmp`;
  // Reserve the temporary file before the pipeline so cleanup only removes our file.
  const output = await open(temporary, 'wx', 0o600);
  try {
    let copied = 0;
    do {
      // Append another gzip member for bytes written during compression.
      // Use fast compression so catching up does not depend on a quiet log.
      await pipeline(
        source.createReadStream({ autoClose: false, start: copied, end: size - 1 }),
        createGzip({ level: constants.Z_BEST_SPEED }),
        createWriteStream(temporary, { fd: output.fd, autoClose: false }),
      );
      copied = size;
      size = (await source.stat()).size;
    } while (size > copied);
    await output.close();
    await rename(temporary, published);
  } catch (error) {
    await output.close();
    await rm(temporary, { force: true });
    throw error;
  }

  // PM2 keeps appending on the same inode. Bytes written after the final size
  // check can still race the truncate, as with any uncoordinated copy-truncate.
  await source.truncate(0);

  // Archives are already ordered. Keep the new one even after a clock rollback.
  const completed = archives.filter(entry => !entry.temporary);
  for (const { name } of completed.slice(0, Math.max(0, completed.length + 1 - retain))) {
    await rm(path.join(dir, name), { force: true });
  }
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
          if (!before.isFile()) continue;
          let archives;
          let previousDay = checkedDays.get(file);
          if (!previousDay) {
            archives = await listArchives(file);
            const latest = archives.findLast(entry => !entry.temporary);
            // A same-day append can hide yesterday's contents from mtime.
            previousDay = latest?.timestamp.slice(0, 10) ??
              localTimestamp(before.birthtimeMs > 0 ? before.birthtime : before.mtime).day;
          }
          if (before.size > 0 && (before.size >= maxSizeBytes || previousDay < day)) {
            await rotate(file, source, before.size, stamp, retain, archives ?? await listArchives(file));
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
