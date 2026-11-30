// @ts-check
/**
 * Append-only per-second record of the latest Coinbase, Crypto.com index and
 * Crypto.com BTC_USD prices, one JSONL file per UTC day. It exists so the
 * operator's app fills and quotes can later be matched to the second against
 * each venue. A second where no source ticked is not written; a failed append
 * costs that line only.
 */

const fs = require('fs');
const path = require('path');
const { trackPendingWrite } = require('../pending-writes');

const DAY_MS = 86_400_000;
const MAX_QUEUED = 3600;
const FILE_RE = /^seconds-(\d{4}-\d{2}-\d{2})\.jsonl$/;

const defaultAppend = (file, line) => trackPendingWrite('btc-second-recorder', async () => {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.appendFile(file, line, { mode: 0o600 });
});

/**
 * @param {{dir: string, logger: {warn: Function}, append?: (file: string, line: string) => Promise<any>, unlink?: (file: string) => Promise<any>, now?: () => number, retentionDays?: number}} deps
 */
const createSecondRecorder = ({
  dir,
  logger,
  append = defaultAppend,
  unlink = (file) => fs.promises.unlink(file),
  now = Date.now,
  retentionDays = 30,
}) => {
  /** @type {{file: string, line: string}[]} */
  const queue = [];
  let paused = false;
  let dropped = 0;
  /** @type {Promise<void> | null} */
  let writing = null;

  const write = async ({ file, line }) => {
    try {
      await append(file, line);
    } catch (err) {
      logger.warn(`⚠️ 📊 BTC second record append failed: ${err.message}`, { action: 'btc-second-append', error: err.message });
    }
  };

  /** One warning when an overflow episode ends, with how many lines it cost. */
  const reportDropped = () => {
    if (!dropped) return;
    logger.warn(`⚠️ 📊 BTC second record queue overflowed: ${dropped} oldest line(s) dropped`, { action: 'btc-second-overflow', dropped });
    dropped = 0;
  };

  const pump = () => {
    if (paused || writing) return;
    if (!queue.length) return reportDropped();
    writing = write(/** @type {{file: string, line: string}} */ (queue.shift())).then(() => {
      writing = null;
      pump();
    });
  };

  /** @param {{t: number, coinbase: number | null, index: number | null, btcUsd: number | null}} row */
  const record = ({ t, coinbase, index, btcUsd }) => {
    if (coinbase === null && index === null && btcUsd === null) return;
    queue.push({
      file: path.join(dir, `seconds-${new Date(t).toISOString().slice(0, 10)}.jsonl`),
      line: `${JSON.stringify({ t, coinbase, index, btcUsd })}\n`,
    });
    if (queue.length > MAX_QUEUED) {
      queue.shift();
      if (!dropped++) logger.warn(`⚠️ 📊 BTC second record queue is full (${MAX_QUEUED}): dropping oldest lines until it drains`, { action: 'btc-second-overflow-start' });
    }
    pump();
  };

  /** Stop appending; resolves once no append is in flight. Lines are held. */
  const pause = async () => {
    paused = true;
    await writing;
  };

  const resume = () => {
    paused = false;
    pump();
  };

  /** Delete second files older than the retention window; index files are never touched. @returns {Promise<number>} files deleted */
  const prune = async () => {
    const cutoff = Math.floor(now() / DAY_MS) * DAY_MS - retentionDays * DAY_MS;
    let names;
    try {
      names = await fs.promises.readdir(dir);
    } catch (err) {
      if (err.code !== 'ENOENT') logger.warn(`⚠️ 📊 BTC second record prune failed: ${err.message}`, { error: err.message });
      return 0;
    }
    let deleted = 0;
    for (const name of names) {
      const day = FILE_RE.exec(name)?.[1];
      if (!day || Date.parse(`${day}T00:00:00Z`) >= cutoff) continue;
      try {
        await unlink(path.join(dir, name));
        deleted++;
      } catch (err) {
        logger.warn(`⚠️ 📊 BTC second record prune could not delete ${name}: ${err.message}`, { error: err.message });
      }
    }
    return deleted;
  };

  return { record, pause, resume, prune };
};

module.exports = { createSecondRecorder };
