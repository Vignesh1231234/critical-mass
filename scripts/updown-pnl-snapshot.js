#!/usr/bin/env node
// @ts-check
/**
 * Snapshot (and optionally hydrate) the UpDown paper-book P&L.
 *
 * Usage:
 *   node scripts/updown-pnl-snapshot.js
 *   node scripts/updown-pnl-snapshot.js --reset-book
 *   node scripts/updown-pnl-snapshot.js --hydrate-state
 *
 * --reset-book     Zero the paper book (0 lots, 0 P&L) so the next BUY is a
 *                  fresh OPEN. Historical signal labels are not a live position.
 * --hydrate-state  Replays signal history through the 0.01-BTC-per-contract
 *                  paper book using scorecard prediction prices, then writes
 *                  perpBook into data/updown-state.json.
 *
 * Both write modes refuse while the gateway (which runs UpDown) is listening:
 * it holds the book in memory and would overwrite the rewrite. They copy
 * updown-state.json to a timestamped backup first, since the previous book's
 * closed trades and realized P&L cannot be rebuilt. A rewrite keeps the file's
 * `priceSource` stamp (a v1 file is Coinbase) and saves it as the current format;
 * --hydrate-state prices the replay only from predictions on that same source.
 */

const fs = require('fs')
const path = require('path')
const { DATA_DIR, UPDOWN_DATA_DIR } = require('../src/paths')
const { readJSON, writeJSON } = require('../src/shared-utils')
const { createPerpBook, livePerpCosts } = require('../src/updown/perp-book')
const { replaySignals, priceAt, summarize } = require('../src/updown/pnl-monitor')
const { checkGatewayStopped } = require('../src/engine-liveness')
const { UPDOWN_STATE_FORMAT_VERSION } = require('../src/persisted-payload-validation')

const STATE_PATH = path.join(DATA_DIR, 'updown-state.json')
const SCORECARD_DIR = path.join(UPDOWN_DATA_DIR, 'scorecard')
const SNAPSHOT_PATH = path.join(UPDOWN_DATA_DIR, 'pnl-monitor.jsonl')
const hydrate = process.argv.includes('--hydrate-state')
const resetBook = process.argv.includes('--reset-book')
if (hydrate && resetBook) {
  console.error('📊 UpDown pnl-monitor cannot --hydrate-state and --reset-book together')
  process.exit(1)
}

/** Copy the state file aside before a write replaces its book. */
const backupState = () => {
  const backup = `${STATE_PATH}.backup-updown-pnl-snapshot-${Date.now()}`
  fs.copyFileSync(STATE_PATH, backup, fs.constants.COPYFILE_EXCL)
  console.error(`📊 UpDown pnl-monitor backup file=${backup}`)
}

/** @param {string} priceSource - only predictions priced on this venue (unstamped = coinbase) */
const loadPriceIndex = (priceSource) => {
  if (!fs.existsSync(SCORECARD_DIR)) return []
  const files = fs.readdirSync(SCORECARD_DIR).filter(f => f.endsWith('.jsonl')).sort()
  /** @type {Array<{t: number, p: number}>} */
  const index = []
  for (const f of files) {
    const content = fs.readFileSync(path.join(SCORECARD_DIR, f), 'utf8')
    for (const line of content.split('\n')) {
      if (!line) continue
      let rec
      try { rec = JSON.parse(line) } catch { continue }
      if (rec?.type !== 'prediction' || !Number.isFinite(rec.price)) continue
      if ((rec.priceSource ?? 'coinbase') !== priceSource) continue
      const t = Date.parse(rec.ts)
      if (!Number.isFinite(t)) continue
      index.push({ t, p: rec.price })
    }
  }
  index.sort((a, b) => a.t - b.t)
  return index
}

async function main() {
if (hydrate || resetBook) {
  const { safe, reason } = await checkGatewayStopped()
  if (!safe) {
    console.error(`❌ UpDown pnl-monitor refusing to rewrite the book: ${reason}. Stop the gateway first.`)
    process.exitCode = 1
    return
  }
}

const state = readJSON(STATE_PATH, null)
if (!state) {
  console.error('📊 UpDown pnl-monitor missing state file=' + STATE_PATH)
  process.exit(1)
}

if (Number(state.formatVersion) > UPDOWN_STATE_FORMAT_VERSION) {
  console.error(`❌ UpDown pnl-monitor refusing ${STATE_PATH}: written by a newer build (format v${state.formatVersion}; this build supports up to v${UPDOWN_STATE_FORMAT_VERSION})`)
  process.exitCode = 1
  return
}
const priceSource = state.priceSource ?? 'coinbase'

/** Write the rewritten book, keeping the source stamp in the current format. */
const saveState = () => {
  writeJSON(STATE_PATH, { ...state, formatVersion: UPDOWN_STATE_FORMAT_VERSION, priceSource })
}

const priceIndex = loadPriceIndex(priceSource)
const lastMark = priceIndex.length > 0 ? priceIndex[priceIndex.length - 1].p : null
const latest = Array.isArray(state.signalHistory) && state.signalHistory.length > 0
  ? state.signalHistory[state.signalHistory.length - 1]
  : null

const costs = livePerpCosts()
let book = createPerpBook({}, costs)
if (resetBook) {
  backupState()
  state.perpBook = book.serialize()
  saveState()
  console.error(`📊 UpDown pnl-monitor reset book contracts=0 file=${STATE_PATH}`)
} else if (hydrate) {
  const { book: replayed, fills } = replaySignals(
    state.signalHistory,
    (ts) => priceAt(priceIndex, ts),
    costs,
  )
  book = replayed
  backupState()
  state.perpBook = book.serialize()
  saveState()
  console.error(`📊 UpDown pnl-monitor hydrated fills=${fills.length} contracts=${book.contracts()} file=${STATE_PATH}`)
} else if (state.perpBook) {
  book.hydrate(state.perpBook)
}

const mark = lastMark
const snap = summarize(book.snapshot(mark), {
  mark,
  lastAction: latest?.action ?? null,
  lastType: latest?.type ?? null,
})

fs.mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true })
fs.appendFileSync(SNAPSHOT_PATH, JSON.stringify(snap) + '\n')
console.log(JSON.stringify(snap))
}

main().catch(err => { console.error(err); process.exitCode = 1 })
