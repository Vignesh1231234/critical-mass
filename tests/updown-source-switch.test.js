// @ts-check
/**
 * Switching UpDown's price source archives the paper history built on the old
 * venue and starts it fresh on the new one, in-process. The operator's position,
 * contract, trade log and app quotes are theirs and stay untouched.
 */
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { createUpDownService } = require('../src/updown/updown-service')
const { createPriceSources } = require('../src/updown/price-source')
const { createScorecard } = require('../src/updown/scorecard')
const { archiveAndReset, readLastArchive } = require('../src/updown/source-switch')
const { acquireScorecardLock } = require('../src/updown/scorecard-maintenance')
const { INDICATORS, INDICATOR_WEIGHTS } = require('../src/updown/indicator-config')
const { readJSON, writeJSON } = require('../src/shared-utils')

const T0 = Date.UTC(2026, 0, 1)
const ARCHIVE_NAME = 'source-coinbase-2026-01-01T00-00-00-000Z'
const candle = (timestamp, close) => ({ timestamp, open: close, high: close, low: close, close, volume: 1 })
const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'updown-source-switch-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
const jsonl = (records) => records.map(r => JSON.stringify(r)).join('\n') + '\n'
const readTree = (dir) => fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort()

const sections = {
  signalHistory: [{ type: 'BUY', action: 'OPEN', filled: true, score: 30, confidence: 0.5, timestamp: T0 - 60_000, price: 100 }],
  stability: { publishedType: 'BUY' },
  flushSetup: { armedAt: T0 - 120_000 },
  perpBook: { lots: [{ entryPrice: 100, ts: T0 - 60_000, contracts: 1 }], realizedPnl: 4.25, closedTrades: [], contractSizeBtc: 0.01 },
}

const prediction = (id, compositeDirection, extra = {}) => ({ type: 'prediction', id, ts: new Date(T0 - 3_600_000).toISOString(), price: 100, compositeDirection, ...extra })
const outcome = (predictionId, window, compositeCorrect, extra = {}) => ({
  type: 'outcome', predictionId, window, ts: new Date(T0 - 60_000).toISOString(), compositeDirection: 'up', compositeCorrect, ...extra,
})

/** A scorecard directory shaped like the live one: day files plus backfill dotfiles. */
const seedScorecard = (scorecardDir, records = [prediction('p1', 'up'), outcome('p1', '1m', true)]) => {
  fs.mkdirSync(path.join(scorecardDir, '.backfill-backup-2025-12-31'), { recursive: true })
  fs.writeFileSync(path.join(scorecardDir, '2025-12-31.jsonl'), jsonl(records))
  fs.writeFileSync(path.join(scorecardDir, '.backfill-2025-12-31.json'), '{"done":true}\n')
  fs.writeFileSync(path.join(scorecardDir, '.backfill-backup-2025-12-31', '2025-12-31.jsonl'), jsonl(records.slice(0, 1)))
}

describe('archiveAndReset', () => {
  it('archive holds scorecard files, dotfiles, state sections and summary', async t => {
    const DATA_DIR = tempDir(t)
    const scorecardDir = path.join(DATA_DIR, 'updown', 'scorecard')
    seedScorecard(scorecardDir)
    const before = readTree(scorecardDir)
    const dayBytes = fs.readFileSync(path.join(scorecardDir, '2025-12-31.jsonl'))

    const { archiveDir, summary } = await archiveAndReset({ from: 'coinbase', to: 'cryptocom', DATA_DIR, state: sections, scorecardDir, now: T0 })

    assert.equal(archiveDir, path.join(DATA_DIR, 'updown', 'archive', ARCHIVE_NAME))
    assert.deepEqual(readTree(path.join(archiveDir, 'scorecard')), before, 'every file and dotfile moved')
    assert.deepEqual(fs.readFileSync(path.join(archiveDir, 'scorecard', '2025-12-31.jsonl')), dayBytes)
    assert.deepEqual(fs.readdirSync(scorecardDir), [], 'an empty scorecard directory, lock released')
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(archiveDir, 'state-sections.json'), 'utf8')), sections)
    const saved = JSON.parse(fs.readFileSync(path.join(archiveDir, 'summary.json'), 'utf8'))
    assert.deepEqual(saved, summary)
    assert.deepEqual(Object.keys(saved).sort(), ['archivedAt', 'from', 'hitRate', 'outcomes', 'perpRealizedPnl', 'predictions', 'to'])
    assert.equal(saved.from, 'coinbase')
    assert.equal(saved.to, 'cryptocom')
    assert.equal(saved.archivedAt, T0)
    assert.deepEqual(readLastArchive(DATA_DIR), saved)
  })

  it('recreates a missing scorecard directory', async t => {
    const DATA_DIR = tempDir(t)
    const scorecardDir = path.join(DATA_DIR, 'updown', 'scorecard')
    const { summary } = await archiveAndReset({ from: 'coinbase', to: 'cryptocom', DATA_DIR, state: sections, scorecardDir, now: T0 })
    assert.equal(summary.predictions, 0)
    assert.deepEqual(fs.readdirSync(scorecardDir), [])
  })

  it('summary counts and hit rates from fixture journal', async t => {
    const DATA_DIR = tempDir(t)
    const scorecardDir = path.join(DATA_DIR, 'updown', 'scorecard')
    fs.mkdirSync(scorecardDir, { recursive: true })
    fs.writeFileSync(path.join(scorecardDir, '2025-12-30.jsonl'), jsonl([
      prediction('p1', 'up'),
      prediction('p2', 'up', { priceSource: 'coinbase' }),
      prediction('p3', 'up'),
      prediction('n1', 'neutral'),
      outcome('p1', '1m', true),
      outcome('p2', '1m', false),
      outcome('p1', '5m', true),
      outcome('p1', '1h', false),
      outcome('n1', '1m', null, { compositeDirection: 'neutral', trainingOnly: true }),
    ]))
    fs.writeFileSync(path.join(scorecardDir, '2025-12-31.jsonl'), [
      outcome('p1', '1m', true), // a duplicate of the day before: counted once
      prediction('c1', 'up', { priceSource: 'cryptocom' }), // another venue's record: never in this tally
      outcome('c1', '5m', false, { priceSource: 'cryptocom' }),
      { type: 'perp_fill', ts: new Date(T0).toISOString() },
      'not json',
    ].map(r => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n'))

    const { summary } = await archiveAndReset({ from: 'coinbase', to: 'cryptocom', DATA_DIR, state: sections, scorecardDir, now: T0 })

    assert.equal(summary.predictions, 3, 'scored (up) predictions; neutrals are skips')
    assert.equal(summary.outcomes, 4, 'scored outcomes, deduped, no training-only rows')
    assert.deepEqual(summary.hitRate, { '1m': 50, '5m': 100, '15m': null, '1h': 0 })
    assert.equal(summary.perpRealizedPnl, 4.25, 'from the archived perp book')
  })

  it('archive write failure leaves state and scorecard intact', async t => {
    const DATA_DIR = tempDir(t)
    const scorecardDir = path.join(DATA_DIR, 'updown', 'scorecard')
    seedScorecard(scorecardDir)
    const before = readTree(scorecardDir)
    const writeFile = (file, data) => {
      if (path.basename(file) === 'summary.json') throw new Error('disk full')
      fs.writeFileSync(file, data)
    }
    await assert.rejects(
      archiveAndReset({ from: 'coinbase', to: 'cryptocom', DATA_DIR, state: sections, scorecardDir, now: T0, writeFile }),
      /disk full/,
    )
    assert.deepEqual(readTree(scorecardDir), before, 'nothing deleted')
    assert.equal(fs.existsSync(path.join(DATA_DIR, 'updown', 'archive', ARCHIVE_NAME, 'summary.json')), false)
    assert.equal(readLastArchive(DATA_DIR), null, 'an incomplete archive is never the last one')
  })

  it('a failed move puts the moved entries back and throws', async t => {
    const DATA_DIR = tempDir(t)
    const scorecardDir = path.join(DATA_DIR, 'updown', 'scorecard')
    seedScorecard(scorecardDir)
    const before = readTree(scorecardDir)
    const contents = before.map(name => [name, fs.statSync(path.join(scorecardDir, name)).isFile() ? fs.readFileSync(path.join(scorecardDir, name), 'utf8') : null])
    const moves = []
    const rename = (from, to) => {
      moves.push([from, to])
      if (moves.length === 3) throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' })
      fs.renameSync(from, to)
    }
    await assert.rejects(
      archiveAndReset({ from: 'coinbase', to: 'cryptocom', DATA_DIR, state: sections, scorecardDir, now: T0, rename }),
      /EXDEV/,
    )
    assert.equal(moves.length, 3 + 2, 'the two moved entries came back')
    assert.deepEqual(readTree(scorecardDir), before, 'every entry is back')
    for (const [name, text] of contents) {
      if (text !== null) assert.equal(fs.readFileSync(path.join(scorecardDir, name), 'utf8'), text, name)
    }
    assert.equal(fs.existsSync(path.join(DATA_DIR, 'updown', 'archive', ARCHIVE_NAME)), false, 'the incomplete archive is removed')
    assert.equal(readLastArchive(DATA_DIR), null)
  })

  it('moves entries rather than copying them', async t => {
    const DATA_DIR = tempDir(t)
    const scorecardDir = path.join(DATA_DIR, 'updown', 'scorecard')
    seedScorecard(scorecardDir)
    const inode = fs.statSync(path.join(scorecardDir, '2025-12-31.jsonl')).ino
    const { archiveDir } = await archiveAndReset({ from: 'coinbase', to: 'cryptocom', DATA_DIR, state: sections, scorecardDir, now: T0 })
    assert.equal(fs.statSync(path.join(archiveDir, 'scorecard', '2025-12-31.jsonl')).ino, inode)
  })

  it('refuses under the maintenance lock with nothing moved', async t => {
    const DATA_DIR = tempDir(t)
    const scorecardDir = path.join(DATA_DIR, 'updown', 'scorecard')
    seedScorecard(scorecardDir)
    const release = acquireScorecardLock(scorecardDir)
    assert.ok(release)
    t.after(() => release())
    const before = readTree(scorecardDir)
    await assert.rejects(
      archiveAndReset({ from: 'coinbase', to: 'cryptocom', DATA_DIR, state: sections, scorecardDir, now: T0 }),
      (err) => err.code === 'SCORECARD_LOCK_BUSY',
    )
    assert.deepEqual(readTree(scorecardDir), before)
    assert.equal(fs.existsSync(path.join(DATA_DIR, 'updown', 'archive')), false)
  })
})

describe('scorecard.resetHistory', () => {
  it('adaptive weights reset to defaults', async t => {
    const scorecardDir = tempDir(t)
    const lead = INDICATORS[0]
    const trained = Array.from({ length: 12 }, (_, i) => outcome(`p${i}`, '1m', true, {
      indicatorTfResults: { [lead]: { '1m': { direction: 'up', correct: true } } },
    }))
    fs.writeFileSync(path.join(scorecardDir, '2025-12-31.jsonl'), jsonl([prediction('p0', 'up'), ...trained]))
    const scorecard = createScorecard({
      io: { to: () => ({ emit: () => {} }) },
      lastPriceFn: () => null,
      contractFn: () => null,
      scorecardDir,
      journalWriter: async () => {},
    })
    await scorecard.start(() => null)
    t.after(() => scorecard.stop())
    const hydrated = scorecard.getMetrics()
    assert.notDeepEqual(hydrated.adaptiveWeights, INDICATOR_WEIGHTS, 'fixture trains the weights')
    assert.equal(hydrated.totalPredictions, 1)
    assert.ok(hydrated.byWindow['1m'].total > 0)

    scorecard.resetHistory()

    const reset = scorecard.getMetrics()
    assert.deepEqual(reset.adaptiveWeights, { ...INDICATOR_WEIGHTS })
    assert.equal(reset.totalPredictions, 0)
    assert.equal(reset.totalSkipped, 0)
    assert.equal(reset.totalEvaluated, 0)
    assert.equal(reset.byWindow['1m'].total, 0)
  })
})

/** A service over real temp files: state, scorecard, trades and quotes. */
const harness = (t, { setting = 'coinbase', state, cryptocomCandles = [candle(T0 - 60_000, 200)], isMaintenanceActive, writeState = writeJSON } = {}) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: T0 })
  const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'updown-source-switch-'))
  /** @type {any} */
  let service = null
  // One hook: stop (which saves) before the directory is removed.
  t.after(() => {
    try { service?.stop() } finally { fs.rmSync(DATA_DIR, { recursive: true, force: true }) }
  })
  const scorecardDir = path.join(DATA_DIR, 'updown', 'scorecard')
  const statePath = path.join(DATA_DIR, 'updown-state.json')
  const tradesPath = path.join(DATA_DIR, 'updown-trades.json')
  const quotesPath = path.join(DATA_DIR, 'updown', 'app-quotes.json')
  seedScorecard(scorecardDir)
  fs.writeFileSync(tradesPath, JSON.stringify({ trades: [{ id: 1, pnl: 12.5, priceSource: 'coinbase' }], nextId: 2 }))
  fs.writeFileSync(quotesPath, JSON.stringify({ quotes: [{ range: 2000, halfSpread: 49 }] }))
  if (state !== undefined) fs.writeFileSync(statePath, JSON.stringify(state, null, 2))

  const calls = { weights: [], resetHistory: 0, scorecardStart: 0, emitted: [] }
  let selected = setting
  const engine = () => {
    let stability = {}
    let flush = {}
    return {
      computeSignals: () => ({ type: 'BUY', score: 30, confidence: 0.5, timestamp: Date.now(), timeframes: {}, trendGate: { open: true } }),
      setIndicatorWeights: (w) => calls.weights.push(w),
      getStabilityState: () => stability,
      setStabilityState: (s) => { stability = s },
      getFlushSetupState: () => flush,
      setFlushSetupState: (s) => { flush = s },
    }
  }
  service = createUpDownService({ to: () => ({ emit: (event, data) => calls.emitted.push([event, data]) }) }, {
    readJSON,
    writeJSON: writeState,
    DATA_DIR,
    scorecardDir,
    priceSources: createPriceSources({
      candleCache: { getCandles: (exchange, tf) => (exchange === 'coinbase' && tf === '1m' ? [candle(T0 - 60_000, 100)] : []), isSeeded: () => true },
      cryptocomCandles: {
        getCandles: (tf) => (tf === '1m' ? cryptocomCandles : []),
        isSeeded: () => true,
        isSubstituteLatest: () => false,
        getStatus: () => ({ substitutesLastHour: 0 }),
      },
    }),
    getPriceSource: () => selected,
    setPriceSource: (name) => { selected = name },
    isMaintenanceActive,
    createSignalEngine: engine,
    createScorecard: () => ({
      start: () => { calls.scorecardStart++; return Promise.resolve() },
      stop: () => {},
      resetHistory: () => { calls.resetHistory++ },
      getMetrics: () => ({ adaptiveWeights: null, byWindow: {} }),
      observePrice: () => {},
      recordPrediction: () => {},
      recordPerpFill: () => {},
    }),
  })
  return {
    service,
    DATA_DIR,
    scorecardDir,
    statePath,
    tradesPath,
    quotesPath,
    calls,
    setting: () => selected,
    select: (name) => { selected = name },
    saved: () => JSON.parse(fs.readFileSync(statePath, 'utf8')),
  }
}

const coinbaseState = {
  formatVersion: 2,
  priceSource: 'coinbase',
  contract: { expiry: T0 + 3_600_000, target: 120, stop: 90, range: 5, direction: 'up', version: 3 },
  position: { entryPrice: 100, contracts: 2, direction: 'up', entryTime: T0 - 60_000 },
  ...sections,
}

describe('switchPriceSource', () => {
  it('switch clears paper sections and keeps position, contract, trades and quotes', async t => {
    const h = harness(t, { state: coinbaseState, cryptocomCandles: [] })
    const trades = fs.readFileSync(h.tradesPath)
    const quotes = fs.readFileSync(h.quotesPath)
    await h.service.start()
    h.service.handlePriceTick(101, Date.now(), 'coinbase')
    assert.equal(h.service.getStatus().lastPrice, 101)

    const { archiveDir, summary } = await h.service.switchPriceSource('cryptocom')

    assert.equal(archiveDir, path.join(h.DATA_DIR, 'updown', 'archive', ARCHIVE_NAME))
    assert.equal(summary.from, 'coinbase')
    assert.equal(summary.perpRealizedPnl, 4.25)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(archiveDir, 'state-sections.json'), 'utf8')).signalHistory.map(s => s.type), ['BUY'])
    assert.equal(h.setting(), 'cryptocom', 'the setting is saved')

    const saved = h.saved()
    assert.equal(saved.priceSource, 'cryptocom')
    assert.deepEqual(saved.signalHistory, [])
    assert.deepEqual(saved.stability, {})
    assert.deepEqual(saved.flushSetup, {})
    assert.deepEqual(saved.perpBook.lots, [])
    assert.equal(saved.perpBook.realizedPnl, 0)
    assert.deepEqual(saved.contract, coinbaseState.contract, 'contract kept')
    assert.deepEqual(saved.position, coinbaseState.position, 'position kept')
    assert.deepEqual(fs.readFileSync(h.tradesPath), trades, 'trade log untouched')
    assert.deepEqual(fs.readFileSync(h.quotesPath), quotes, 'app quotes untouched')
    assert.deepEqual(fs.readdirSync(h.scorecardDir), [])

    const status = h.service.getStatus()
    assert.equal(status.running, true, 'restarted in-process')
    assert.equal(status.priceSource, 'cryptocom')
    assert.equal(status.stateSource, 'cryptocom')
    assert.equal(status.pauseReason, 'stale-price')
    assert.equal(status.lastKnownPrice, null, 'the old venue price is not shown under the new source')
    assert.deepEqual(status.signalHistory, [])
    assert.equal(status.perp.realizedPnl, 0)
    assert.equal(h.calls.scorecardStart, 2)
    assert.deepEqual(h.calls.emitted.filter(([event]) => event === 'updown:changed'), [['updown:changed', { field: 'priceSource' }]])

    // The new source cycles: a cryptocom tick drives the price, a coinbase one does not.
    h.service.handlePriceTick(202, Date.now(), 'cryptocom')
    h.service.handlePriceTick(99, Date.now(), 'coinbase')
    assert.equal(h.service.getStatus().lastPrice, 202)
    assert.equal(h.service.getStatus().pauseReason, null)
  })

  it('adaptive weights reset to defaults', async t => {
    const h = harness(t, { state: coinbaseState })
    await h.service.start()
    await h.service.switchPriceSource('cryptocom')
    assert.equal(h.calls.resetHistory, 1)
    assert.deepEqual(h.calls.weights, [{ ...INDICATOR_WEIGHTS }, { ...INDICATOR_WEIGHTS }], 'both engines get the defaults')
  })

  it('switch refuses under the maintenance lock', async t => {
    const h = harness(t, { state: coinbaseState })
    await h.service.start()
    const release = acquireScorecardLock(h.scorecardDir)
    assert.ok(release)
    t.after(() => release())
    const before = readTree(h.scorecardDir)

    await assert.rejects(h.service.switchPriceSource('cryptocom'), (err) => err.code === 'SCORECARD_LOCK_BUSY')

    assert.deepEqual(readTree(h.scorecardDir), before, 'nothing archived or cleared')
    assert.equal(fs.existsSync(path.join(h.DATA_DIR, 'updown', 'archive')), false)
    assert.equal(h.setting(), 'coinbase')
    const status = h.service.getStatus()
    assert.equal(status.running, true, 'restarted on the old source')
    assert.equal(status.priceSource, 'coinbase')
    assert.deepEqual(status.signalHistory.map(s => s.type), ['BUY'])
    assert.equal(status.perp.realizedPnl, 4.25)
    assert.equal(h.saved().priceSource, 'coinbase')
    assert.equal(h.saved().perpBook.realizedPnl, 4.25)
    assert.equal(h.calls.resetHistory, 0)
  })

  it('switch refuses while a gateway backup or restore is running', async t => {
    let maintenance = true
    const h = harness(t, { state: coinbaseState, isMaintenanceActive: () => maintenance })
    await h.service.start()
    const before = readTree(h.scorecardDir)
    await assert.rejects(h.service.switchPriceSource('cryptocom'), (err) => err.code === 'UPDOWN_MAINTENANCE' && /backup or restore/.test(err.message))
    assert.deepEqual(readTree(h.scorecardDir), before, 'nothing archived')
    assert.equal(fs.existsSync(path.join(h.DATA_DIR, 'updown', 'archive')), false)
    assert.equal(h.setting(), 'coinbase')
    assert.equal(h.service.getStatus().running, true, 'never stopped')
    assert.equal(h.calls.scorecardStart, 1)
    maintenance = false
    await h.service.switchPriceSource('cryptocom')
    assert.equal(h.setting(), 'cryptocom')
  })

  it('archive write failure leaves state and scorecard intact', async t => {
    const h = harness(t, { state: coinbaseState })
    await h.service.start()
    fs.writeFileSync(path.join(h.DATA_DIR, 'updown', 'archive'), 'a file where the archive directory goes')
    const before = readTree(h.scorecardDir)

    await assert.rejects(h.service.switchPriceSource('cryptocom'), (err) => err.code !== 'SCORECARD_LOCK_BUSY')

    assert.deepEqual(readTree(h.scorecardDir), before)
    assert.equal(h.setting(), 'coinbase')
    const status = h.service.getStatus()
    assert.equal(status.running, true)
    assert.equal(status.priceSource, 'coinbase')
    assert.equal(status.stateSource, 'coinbase')
    assert.deepEqual(status.signalHistory.map(s => s.type), ['BUY'])
    assert.equal(h.saved().perpBook.realizedPnl, 4.25)
    assert.equal(h.calls.resetHistory, 0)
    assert.equal(h.calls.emitted.some(([event]) => event === 'updown:changed'), false)
  })

  it('a state save failure after the setting is saved still restarts the cycle on the new source', async t => {
    const h = harness(t, {
      state: coinbaseState,
      writeState: (file, data) => {
        if (data?.priceSource === 'cryptocom' && file.endsWith('updown-state.json') && !h.allowSave) throw new Error('disk full')
        return writeJSON(file, data)
      },
    })
    await h.service.start()

    await assert.rejects(h.service.switchPriceSource('cryptocom'), /now prices from cryptocom, but its state could not be saved: disk full/)

    assert.equal(h.setting(), 'cryptocom')
    const status = h.service.getStatus()
    assert.equal(status.running, true, 'UpDown is not left stopped')
    assert.equal(status.priceSource, 'cryptocom')
    h.allowSave = true
  })

  it('switch from mismatch archives under the stamped source', async t => {
    const h = harness(t, { setting: 'cryptocom', state: coinbaseState })
    await h.service.start()
    assert.equal(h.service.getStatus().pauseReason, 'source-mismatch')
    assert.equal(h.calls.scorecardStart, 0)

    const { archiveDir, summary } = await h.service.switchPriceSource('cryptocom')

    assert.equal(path.basename(archiveDir), ARCHIVE_NAME)
    assert.equal(summary.from, 'coinbase')
    assert.equal(summary.to, 'cryptocom')
    assert.equal(summary.perpRealizedPnl, 4.25, 'the stamped book')
    const status = h.service.getStatus()
    assert.equal(status.stateSource, 'cryptocom')
    assert.equal(status.priceSource, 'cryptocom')
    assert.notEqual(status.pauseReason, 'source-mismatch')
    assert.equal(h.calls.scorecardStart, 1, 'the sampler runs now')
    assert.equal(h.saved().priceSource, 'cryptocom')
    assert.deepEqual(h.saved().position, coinbaseState.position)
    // Edits work again once the hold is resolved.
    h.service.setPosition({ entryPrice: 200, contracts: 1, direction: 'up' })
    assert.equal(h.saved().position.entryPrice, 200)
  })

  it('a mismatch resolved back to the stamped source archives nothing', async t => {
    const h = harness(t, { setting: 'cryptocom', state: coinbaseState })
    await h.service.start()
    const result = await h.service.switchPriceSource('coinbase')
    assert.deepEqual(result, { archiveDir: null, summary: null })
    assert.equal(h.setting(), 'coinbase')
    assert.equal(fs.existsSync(path.join(h.DATA_DIR, 'updown', 'archive')), false)
    const status = h.service.getStatus()
    assert.equal(status.priceSource, 'coinbase')
    assert.equal(status.pauseReason, 'stale-price')
    assert.deepEqual(status.signalHistory.map(s => s.type), ['BUY'], 'history kept')
    assert.equal(h.calls.resetHistory, 0)
  })

  it('refuses the same source and an unknown one', async t => {
    const h = harness(t, { state: coinbaseState })
    await h.service.start()
    await assert.rejects(h.service.switchPriceSource('coinbase'), (err) => err.code === 'UPDOWN_SAME_SOURCE')
    await assert.rejects(h.service.switchPriceSource('kraken'), (err) => err.code === 'UPDOWN_UNKNOWN_SOURCE')
    assert.equal(fs.existsSync(path.join(h.DATA_DIR, 'updown', 'archive')), false)
    assert.equal(h.service.getStatus().running, true)
  })

  it('a switch owns the lifecycle until it finishes', async t => {
    const h = harness(t, { state: coinbaseState })
    await h.service.start()
    const switching = h.service.switchPriceSource('cryptocom')
    await assert.rejects(h.service.start(), (err) => err.code === 'UPDOWN_SWITCH_BUSY')
    await assert.rejects(h.service.switchPriceSource('cryptocom'), (err) => err.code === 'UPDOWN_SWITCH_BUSY')
    await switching
    assert.equal(h.service.getStatus().running, true)
    assert.equal(h.service.getStatus().priceSource, 'cryptocom')
    assert.equal(h.calls.scorecardStart, 2, 'restarted once, by the switch')
  })

  it('edits refused while held carry UPDOWN_HELD', async t => {
    const h = harness(t, { setting: 'cryptocom', state: coinbaseState })
    await h.service.start()
    for (const edit of [
      () => h.service.setContract({ expiry: null }),
      () => h.service.setPosition({ entryPrice: 1, contracts: 1, direction: 'up' }),
      () => h.service.clearPosition(),
    ]) {
      assert.throws(edit, (err) => err.code === 'UPDOWN_HELD' && /paused/.test(err.message))
    }
  })

  it('a start on another source drops the old venue price', async t => {
    const h = harness(t, { cryptocomCandles: [] })
    await h.service.start()
    h.service.handlePriceTick(101, Date.now(), 'coinbase')
    h.service.stop()
    assert.equal(h.service.getStatus().lastKnownPrice, 101)
    fs.rmSync(h.statePath) // no stamp, so the new setting is not a mismatch
    h.select('cryptocom')
    await h.service.start()
    const status = h.service.getStatus()
    assert.equal(status.priceSource, 'cryptocom')
    assert.equal(status.lastKnownPrice, null)
    assert.equal(status.lastTickAt, null)
  })
})

describe('UpDown config routes', () => {
  const setup = (t, service) => {
    const DATA_DIR = tempDir(t)
    const handlers = {}
    const reg = (m) => (route, h) => { handlers[`${m} ${route}`] = h }
    require('../src/routes/updown-routes')({ get: reg('GET'), put: reg('PUT'), patch: reg('PATCH'), post: reg('POST'), delete: reg('DELETE') }, {
      updownService: service, candleCache: { getAllCandles: () => [] },
      readJSON: () => ({ trades: [], nextId: 1 }), writeJSON: () => {}, DATA_DIR, io: { to: () => ({ emit: () => {} }) },
    })
    const call = async (key, body) => {
      const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this }, json(b) { this.body = b; return this } }
      await handlers[key]({ query: {}, params: {}, body }, res)
      return res
    }
    return { call, DATA_DIR }
  }
  const tagged = (message, code) => Object.assign(new Error(message), { code })

  it('PUT /api/updown/config validation and 409s', async t => {
    const switched = []
    let failure = null
    const service = {
      getStatus: () => ({ priceSource: 'coinbase', stateSource: 'coinbase' }),
      switchPriceSource: async (to) => {
        switched.push(to)
        if (failure) throw failure
        return { archiveDir: '/data/updown/archive/x', summary: { from: 'coinbase', to } }
      },
    }
    const { call } = setup(t, service)
    const put = (body) => call('PUT /api/updown/config', body)

    for (const body of [undefined, null, [], 'cryptocom', {}, { priceSource: 'cryptocom', extra: 1 }, { priceSource: 'kraken' }, { priceSource: 7 }]) {
      const res = await put(body)
      assert.equal(res.statusCode, 400, `400 for ${JSON.stringify(body)}`)
      assert.equal(res.body.success, false)
    }
    assert.deepEqual(switched, [], 'nothing reached the service')

    const ok = await put({ priceSource: 'cryptocom' })
    assert.equal(ok.statusCode, 200)
    assert.deepEqual(ok.body, { success: true, priceSource: 'cryptocom', archiveDir: '/data/updown/archive/x', summary: { from: 'coinbase', to: 'cryptocom' } })

    for (const [code, status] of [['UPDOWN_SAME_SOURCE', 409], ['SCORECARD_LOCK_BUSY', 409], ['UPDOWN_SWITCH_BUSY', 409], ['UPDOWN_MAINTENANCE', 409], ['UPDOWN_UNKNOWN_SOURCE', 400]]) {
      failure = tagged(`refused ${code}`, code)
      const res = await put({ priceSource: 'cryptocom' })
      assert.equal(res.statusCode, status, code)
      assert.equal(res.body.error, `refused ${code}`, 'the message is shown')
    }

    failure = new Error('EACCES writing summary.json')
    const broken = await put({ priceSource: 'cryptocom' })
    assert.equal(broken.statusCode, 500)
    assert.match(broken.body.error, /coinbase is still active/)
    assert.match(broken.body.error, /EACCES/)
  })

  it('GET /api/updown/config returns the source, the stamp and the last archive', async t => {
    const { call, DATA_DIR } = setup(t, { getStatus: () => ({ priceSource: 'cryptocom', stateSource: 'coinbase' }) })
    const empty = await call('GET /api/updown/config')
    assert.deepEqual(empty.body, { success: true, priceSource: 'cryptocom', stateSource: 'coinbase', lastArchive: null })

    const scorecardDir = path.join(DATA_DIR, 'updown', 'scorecard')
    await archiveAndReset({ from: 'coinbase', to: 'cryptocom', DATA_DIR, state: sections, scorecardDir, now: T0 })
    const { summary: newer } = await archiveAndReset({ from: 'cryptocom', to: 'coinbase', DATA_DIR, state: sections, scorecardDir, now: T0 + 1_000 })
    const res = await call('GET /api/updown/config')
    assert.deepEqual(res.body.lastArchive, newer)
  })

  it('held contract and position edits answer 409 with the message', async t => {
    const held = () => { throw tagged('UpDown is paused (source-mismatch): ...', 'UPDOWN_HELD') }
    const { call } = setup(t, { setContract: held, setPosition: held, clearPosition: held })
    for (const [key, body] of [
      ['PUT /api/updown/contract', { target: 100, stop: 90, direction: 'up' }],
      ['PUT /api/updown/position', { entryPrice: 100, contracts: 1, direction: 'up' }],
      ['DELETE /api/updown/position', undefined],
    ]) {
      const res = await call(key, body)
      assert.equal(res.statusCode, 409, key)
      assert.deepEqual(res.body, { success: false, error: 'UpDown is paused (source-mismatch): ...' })
    }
  })

  it('other edit failures still throw', async t => {
    const { call } = setup(t, { clearPosition: () => { throw new Error('disk full') } })
    await assert.rejects(call('DELETE /api/updown/position'), /disk full/)
  })
})
