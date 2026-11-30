// @ts-check
/**
 * updown-state.json carries the price source its paper history was built on.
 * A setting that disagrees with that stamp, or cannot be read, pauses UpDown
 * with the state untouched instead of running one venue over the other's history.
 */
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { createUpDownService } = require('../src/updown/updown-service')
const { createPriceSources } = require('../src/updown/price-source')
const { readJSON, writeJSON } = require('../src/shared-utils')
const {
  UPDOWN_STATE_FORMAT_VERSION,
  findIncompatiblePayloadReason,
  validatePersistedPayload,
} = require('../src/persisted-payload-validation')

const T0 = Date.UTC(2026, 0, 1)
const candle = (timestamp, close) => ({ timestamp, open: close, high: close, low: close, close, volume: 1 })
const io = { to: () => ({ emit: () => {} }) }

const priceSources = () => createPriceSources({
  candleCache: { getCandles: (exchange, tf) => (exchange === 'coinbase' && tf === '1m' ? [candle(T0 - 60_000, 100)] : []), isSeeded: () => true },
  cryptocomCandles: {
    getCandles: (tf) => (tf === '1m' ? [candle(T0 - 60_000, 200)] : []),
    isSeeded: () => true,
    isSubstituteLatest: () => false,
    getStatus: () => ({ substitutesLastHour: 0 }),
  },
})

/** A service over a real temp state file, with counted engine and scorecard calls. */
const harness = (t, { setting = 'coinbase', state } = {}) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: T0 })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'updown-source-stamp-'))
  /** @type {any} */
  let service = null
  // One hook, stop first: stop() saves, and saving into a removed directory recreates it.
  t.after(() => {
    try { service?.stop() } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })
  const statePath = path.join(dir, 'updown-state.json')
  if (state !== undefined) fs.writeFileSync(statePath, JSON.stringify(state, null, 2))
  const calls = { compute: 0, scorecardStart: 0, writes: 0 }
  let selected = setting
  service = createUpDownService(io, {
    readJSON,
    writeJSON: (file, data) => { calls.writes++; writeJSON(file, data) },
    DATA_DIR: dir,
    priceSources: priceSources(),
    getPriceSource: () => {
      if (selected instanceof Error) throw selected
      return selected
    },
    createSignalEngine: () => ({
      computeSignals: () => {
        calls.compute++
        return { type: 'BUY', score: 30, confidence: 0.5, timestamp: Date.now(), timeframes: {}, trendGate: { open: true } }
      },
      setIndicatorWeights: () => {},
      getStabilityState: () => ({}),
      setStabilityState: () => {},
    }),
    createScorecard: () => ({
      start: () => { calls.scorecardStart++; return Promise.resolve() },
      stop: () => {},
      getMetrics: () => ({ adaptiveWeights: null, byWindow: {} }),
      observePrice: () => {},
      recordPrediction: () => {},
      recordPerpFill: () => {},
    }),
  })
  return {
    service,
    statePath,
    calls,
    select: (name) => { selected = name },
    saved: () => JSON.parse(fs.readFileSync(statePath, 'utf8')),
    bytes: () => fs.readFileSync(statePath),
  }
}

const coinbaseState = {
  formatVersion: 2,
  priceSource: 'coinbase',
  contract: { expiry: T0 + 3_600_000, target: 120, stop: 90, range: 5, direction: 'up', version: 3 },
  position: { entryPrice: 100, contracts: 2, direction: 'up', entryTime: T0 - 60_000 },
  signalHistory: [{ type: 'BUY', action: 'OPEN', filled: true, score: 30, confidence: 0.5, timestamp: T0 - 60_000, price: 100 }],
  stability: { publishedType: 'BUY' },
  perpBook: { lots: [{ price: 100, ts: T0 - 60_000, contracts: 1 }], realizedPnl: 4.25, closedTrades: [], contractSizeBtc: 0.01 },
}

describe('UpDown state source stamp', () => {
  it('persisted state carries priceSource and format v2', async t => {
    assert.equal(UPDOWN_STATE_FORMAT_VERSION, 2)
    const h = harness(t, { setting: 'cryptocom' })
    await h.service.start()
    assert.equal(h.service.getStatus().pauseReason, 'stale-price')
    h.service.setContract({ expiry: T0 + 60_000, target: 210, stop: 190, range: 5, direction: 'up' })
    const saved = h.saved()
    assert.equal(saved.formatVersion, 2)
    assert.equal(saved.priceSource, 'cryptocom')
    assert.equal(h.service.getStatus().stateSource, 'cryptocom')
    h.service.stop()
    assert.equal(h.saved().priceSource, 'cryptocom')
  })

  it('v1 state loads as coinbase', async t => {
    const { priceSource, ...v1 } = { ...coinbaseState, formatVersion: 1 }
    const h = harness(t, { setting: 'coinbase', state: v1 })
    assert.equal(h.service.getStatus().stateSource, 'coinbase', 'reported before start')
    await h.service.start()
    h.service.handlePriceTick(100, Date.now(), 'coinbase')
    t.mock.timers.tick(5_000)
    assert.equal(h.calls.compute, 1)
    assert.equal(h.service.getStatus().pauseReason, null)
    h.service.stop()
    assert.equal(h.saved().formatVersion, 2)
    assert.equal(h.saved().priceSource, 'coinbase')
    assert.equal(h.saved().perpBook.realizedPnl, 4.25)
  })

  it('an unstamped pre-versioning file also loads as coinbase', async t => {
    const { priceSource, formatVersion, ...legacy } = coinbaseState
    const h = harness(t, { setting: 'cryptocom', state: legacy })
    await h.service.start()
    assert.equal(h.service.getStatus().stateSource, 'coinbase')
    assert.equal(h.service.getStatus().pauseReason, 'source-mismatch')
  })

  it('setting/stamp mismatch pauses and keeps state', async t => {
    const h = harness(t, { setting: 'cryptocom', state: coinbaseState })
    const before = h.bytes()
    await h.service.start()
    const status = h.service.getStatus()
    assert.equal(status.running, true)
    assert.equal(status.pauseReason, 'source-mismatch')
    assert.equal(status.stateSource, 'coinbase')
    assert.equal(status.priceSource, 'cryptocom')
    assert.equal(h.calls.scorecardStart, 0, 'no scorecard sampler or hydration')

    h.service.handlePriceTick(200, Date.now(), 'cryptocom')
    t.mock.timers.tick(30_000)
    assert.equal(h.calls.compute, 0, 'no signal cycle')
    assert.equal(h.service.getStatus().pauseReason, 'source-mismatch')
    assert.equal(h.service.getStatus().perp.realizedPnl, 4.25, 'the stamped book is shown, not replaced')

    assert.throws(() => h.service.setContract({ expiry: null, target: null, stop: null, range: null, direction: null }), /paused/)
    assert.throws(() => h.service.setPosition({ entryPrice: 1, contracts: 1, direction: 'up' }), /paused/)
    assert.throws(() => h.service.clearPosition(), /paused/)
    assert.equal(h.service.getStatus().contract.target, 120, 'a refused edit leaves memory as loaded')
    assert.equal(h.service.getStatus().position.contracts, 2)

    h.service.stop()
    assert.equal(h.calls.writes, 0)
    assert.deepEqual(h.bytes(), before, 'state file byte-identical')
    assert.equal(h.service.getStatus().stateSource, 'coinbase', 'reported while stopped')
    assert.equal(h.service.getStatus().pauseReason, null)

    // Setting the source back clears the pause on the next start.
    h.select('coinbase')
    await h.service.start()
    assert.equal(h.service.getStatus().pauseReason, 'stale-price')
    assert.equal(h.calls.scorecardStart, 1)
  })

  it('unreadable setting pauses', async t => {
    for (const setting of [null, new Error('config.json unreadable')]) {
      const h = harness(t, { setting, state: coinbaseState })
      const before = h.bytes()
      await h.service.start()
      const status = h.service.getStatus()
      assert.equal(status.pauseReason, 'setting-unreadable')
      assert.equal(status.stateSource, 'coinbase')
      assert.equal(status.priceSource, null)
      assert.equal(h.calls.scorecardStart, 0)
      t.mock.timers.tick(30_000)
      assert.equal(h.calls.compute, 0)
      assert.throws(() => h.service.setPosition({ entryPrice: 1, contracts: 1, direction: 'up' }), /paused/)
      h.service.stop()
      assert.equal(h.calls.writes, 0)
      assert.deepEqual(h.bytes(), before)
      t.mock.timers.reset()
    }
  })

  it('an unreadable setting reports why in status', async t => {
    const h = harness(t, { setting: new Error('Invalid global.updown.priceSource "kraken"; expected one of coinbase, cryptocom'), state: coinbaseState })
    await h.service.start()
    const status = h.service.getStatus()
    assert.equal(status.pauseReason, 'setting-unreadable')
    assert.equal(status.settingError, 'Invalid global.updown.priceSource "kraken"; expected one of coinbase, cryptocom')
    h.service.stop()
    h.select('coinbase')
    await h.service.start()
    assert.equal(h.service.getStatus().settingError, null, 'cleared once readable')
  })

  it('an older build refuses v2', () => {
    // A build at v2 refuses v3 the way a v1 build refuses v2.
    assert.match(String(findIncompatiblePayloadReason('updown-state', { formatVersion: 3 })), /newer build \(format v3; this build supports up to v2\)/)
    assert.equal(findIncompatiblePayloadReason('updown-state', { formatVersion: 2, priceSource: 'cryptocom' }), null)
    assert.equal(findIncompatiblePayloadReason('updown-state', { formatVersion: 1 }), null)
    assert.equal(validatePersistedPayload('updown-state.json', JSON.stringify({ formatVersion: 3 })).ok, false)
    assert.equal(validatePersistedPayload('updown-state.json', JSON.stringify({ formatVersion: 2, priceSource: 'coinbase' })).ok, true)
  })

  it('the service refuses a state file from a newer build', t => {
    assert.throws(() => harness(t, { state: { ...coinbaseState, formatVersion: 3 } }), /written by a newer build \(format v3; this build supports up to v2\)/)
  })

  it('trade context carries the active priceSource', async t => {
    const h = harness(t, { setting: 'cryptocom' })
    await h.service.start()
    assert.equal(h.service.getTradeContext().priceSource, 'cryptocom')
  })
})
