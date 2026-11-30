// @ts-check
/**
 * Archive-and-reset for a UpDown price source switch.
 *
 * The paper history (scorecard journal, signal history, stability, flush setup and
 * the perp paper book) is built on one venue. A switch moves it to
 * data/updown/archive/source-<from>-<ts>/ so the new venue starts from nothing and
 * one tally never mixes sources. Entries are moved (renamed: the archive sits on the
 * same filesystem), and a failed move or write moves them back before it throws,
 * so the scorecard directory is either fully archived or as it was.
 */
const fs = require('fs')
const path = require('path')
const { atomicWriteSync } = require('../durable-write')
const { withScorecardLock, lockPath } = require('./scorecard-maintenance')
const { tallyHistory, dedupeScorecardRecords, recordSource } = require('./scorecard')

const ARCHIVE_PREFIX = 'source-'
const SUMMARY_FILE = 'summary.json'
const HIT_RATE_WINDOWS = ['1m', '5m', '15m', '1h']

/** @param {string} DATA_DIR */
const archiveRoot = (DATA_DIR) => path.join(DATA_DIR, 'updown', 'archive')

/** @param {string} file @param {string} data */
const writeExclusive = (file, data) => atomicWriteSync(file, data, { exclusive: true })

/**
 * Every parsed record in the directory's day files.
 * @param {string} scorecardDir
 * @returns {Array<Object>}
 */
const readJournal = (scorecardDir) => {
  const records = []
  for (const file of fs.readdirSync(scorecardDir).filter(f => f.endsWith('.jsonl')).sort()) {
    for (const line of fs.readFileSync(path.join(scorecardDir, file), 'utf8').split('\n')) {
      if (!line.trim()) continue
      try { records.push(JSON.parse(line)) } catch { /* a torn line is not a record */ }
    }
  }
  return records
}

/**
 * Counts and per-window hit rates over one venue's journal, scored the way the
 * live scorecard scores them (UP calls only, deduped, training-only rows excluded).
 * @param {Array<Object>} records
 * @param {string} from
 */
const summarizeJournal = (records, from) => {
  const tally = tallyHistory(dedupeScorecardRecords(records.filter(r => r && typeof r === 'object' && recordSource(r) === from)))
  const scored = tally.outcomes.filter(o => !o.trainingOnly && o.compositeDirection !== 'down')
  const hitRate = Object.fromEntries(HIT_RATE_WINDOWS.map((window) => {
    const settled = scored.filter(o => o.window === window && o.compositeCorrect != null)
    const hits = settled.filter(o => o.compositeCorrect === true).length
    return [window, settled.length > 0 ? Math.round(hits / settled.length * 10000) / 100 : null]
  }))
  return { predictions: tally.totalPredictions, outcomes: scored.length, hitRate }
}

/**
 * Archive the paper history built on `from` and empty the scorecard directory.
 * Runs under the scorecard maintenance lock without waiting: a backfill replay
 * holding it fails the archive with SCORECARD_LOCK_BUSY and nothing moved.
 * The lock lives inside the scorecard directory, so the directory itself stays and
 * everything else in it (day files, `.backfill-*` manifests and backups) moves.
 *
 * @param {{
 *   from: string,
 *   to: string,
 *   DATA_DIR: string,
 *   state: {signalHistory: any, stability: any, flushSetup: any, perpBook: any},
 *   scorecardDir: string,
 *   now: number,
 *   writeFile?: (file: string, data: string) => void,
 *   rename?: (from: string, to: string) => void,
 * }} options
 * @returns {Promise<{archiveDir: string, summary: Object}>}
 */
const archiveAndReset = async ({ from, to, DATA_DIR, state, scorecardDir, now, writeFile = writeExclusive, rename = fs.renameSync }) => {
  fs.mkdirSync(scorecardDir, { recursive: true })
  const lockName = path.basename(lockPath(scorecardDir))
  return withScorecardLock(scorecardDir, async () => {
    const entries = fs.readdirSync(scorecardDir).filter(name => !name.startsWith(lockName))
    const summary = {
      from,
      to,
      archivedAt: now,
      ...summarizeJournal(readJournal(scorecardDir), from),
      perpRealizedPnl: Math.round((Number(state.perpBook?.realizedPnl) || 0) * 100) / 100,
    }

    const archiveDir = path.join(archiveRoot(DATA_DIR), `${ARCHIVE_PREFIX}${from}-${new Date(now).toISOString().replace(/[:.]/g, '-')}`)
    fs.mkdirSync(path.dirname(archiveDir), { recursive: true })
    fs.mkdirSync(archiveDir) // never into an existing archive
    const archivedScorecard = path.join(archiveDir, 'scorecard')
    fs.mkdirSync(archivedScorecard)
    /** @type {string[]} */
    const moved = []
    try {
      for (const name of entries) {
        rename(path.join(scorecardDir, name), path.join(archivedScorecard, name))
        moved.push(name)
      }
      const { signalHistory, stability, flushSetup, perpBook } = state
      writeFile(path.join(archiveDir, 'state-sections.json'), JSON.stringify({ signalHistory, stability, flushSetup, perpBook }, null, 2))
      // Written last: an archive with a summary is a complete archive.
      writeFile(path.join(archiveDir, SUMMARY_FILE), JSON.stringify(summary, null, 2))
    } catch (err) {
      const stranded = moved.filter((name) => {
        try {
          rename(path.join(archivedScorecard, name), path.join(scorecardDir, name))
          return false
        } catch {
          return true
        }
      })
      // An archive still holding entries keeps them; otherwise it held nothing worth keeping.
      if (stranded.length) throw new Error(`${err.message}; and ${stranded.length} scorecard entries could not be moved back from ${archivedScorecard}: ${stranded.join(', ')}`, { cause: err })
      fs.rmSync(archiveDir, { recursive: true, force: true })
      throw err
    }
    return { archiveDir, summary }
  }, { timeoutMs: 0 })
}

/**
 * The newest complete source archive's summary, or null.
 * @param {string} DATA_DIR
 * @returns {Object | null}
 */
const readLastArchive = (DATA_DIR) => {
  let names = []
  try {
    names = fs.readdirSync(archiveRoot(DATA_DIR)).filter(name => name.startsWith(ARCHIVE_PREFIX))
  } catch {
    return null
  }
  let newest = null
  for (const name of names) {
    try {
      const summary = JSON.parse(fs.readFileSync(path.join(archiveRoot(DATA_DIR), name, SUMMARY_FILE), 'utf8'))
      if (Number.isFinite(summary?.archivedAt) && (!newest || summary.archivedAt > newest.archivedAt)) newest = summary
    } catch { /* incomplete or unreadable archive */ }
  }
  return newest
}

module.exports = { archiveAndReset, readLastArchive, summarizeJournal }
