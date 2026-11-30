// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { createUpDownService } = require('../src/updown/updown-service')
const { createPriceSources } = require('../src/updown/price-source')

const T0 = Date.UTC(2026, 0, 1)
const candle = (timestamp, close) => ({ timestamp, open: close, high: close, low: close, close, volume: 1 })

/**
 * Both venues behind the real price-source layer. Coinbase 1m closes at 100,
 * Crypto.com at 200, so every read shows which venue it came from.
 */
const venues = ({ coinbaseSeeded = true, cryptocomSeeded = true } = {}) => {
  const state = { coinbaseSeeded, cryptocomSeeded }
  const reads = []
  const coinbase = { '1m': [candle(T0 - 300_000, 99), candle(T0 - 240_000, 99), candle(T0 - 180_000, 99), candle(T0 - 120_000, 99), candle(T0 - 60_000, 100)] }
  const cryptocom = { '1m': [candle(T0 - 180_000, 199), candle(T0 - 120_000, 199), candle(T0 - 60_000, 200)] }
  const candleCache = {
    getCandles: (exchange, tf) => { reads.push(`cache:${exchange}:${tf}`); return exchange === 'coinbase' ? coinbase[tf] ?? [] : [] },
    isSeeded: (exchange) => exchange === 'coinbase' && state.coinbaseSeeded,
  }
  const cryptocomCandles = {
    getCandles: (tf) => { reads.push(`cryptocom:${tf}`); return cryptocom[tf] ?? [] },
    isSeeded: () => state.cryptocomSeeded,
    isSubstituteLatest: () => true,
    getStatus: () => ({ seeded: state.cryptocomSeeded, substitutesLastHour: 3, gapsLastHour: 0 }),
  }
  return { state, reads, priceSources: createPriceSources({ candleCache, cryptocomCandles }) }
}

const signalResult = (type) => ({
  type,
  score: type === 'BUY' ? 30 : 0,
  confidence: type === 'BUY' ? 0.5 : 0,
  timestamp: Date.now(),
  timeframes: {},
  trendFilter: { trendBias: 'neutral' },
  volatility: { ratio: 1 },
  trendGate: { open: true },
})

/** A service whose engines read '1h' through the adapter they were built with. */
const harness = async (t, { source = 'coinbase', venueOpts, timers = true } = {}) => {
  if (timers) t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: T0 })
  const v = venues(venueOpts)
  const adapters = []
  const events = []
  const observed = []
  let computeCalls = 0
  let sampler
  let selected = source
  const service = createUpDownService({ to: () => ({ emit: (name, payload) => events.push({ name, payload }) }) }, {
    readJSON: () => null,
    writeJSON: () => {},
    DATA_DIR: '/tmp/updown-price-source',
    priceSources: v.priceSources,
    getPriceSource: () => selected,
    createSignalEngine: (adapter) => {
      adapters.push(adapter)
      return {
        computeSignals: () => { computeCalls++; adapter.getCandles('1h'); return signalResult('BUY') },
        setIndicatorWeights: () => {},
        getStabilityState: () => ({}),
        setStabilityState: () => {},
      }
    },
    createScorecard: () => ({
      start: (fn) => { sampler = fn; return Promise.resolve() },
      stop: () => {},
      getMetrics: () => ({ adaptiveWeights: null, byWindow: {} }),
      observePrice: (price) => observed.push(price),
      recordPrediction: () => {},
      recordPerpFill: () => {},
    }),
  })
  await service.start()
  t.after(() => service.stop())
  return {
    service, v, adapters, events, observed,
    computeCalls: () => computeCalls,
    sample: () => sampler(),
    sampler: () => sampler,
    select: (name) => { selected = name },
  }
}

describe('UpDown price sources', () => {
  it('names and labels both venues, with no Coinbase substitutes', () => {
    const { priceSources } = venues()
    const coinbase = priceSources.get('coinbase')
    const cryptocom = priceSources.get('cryptocom')
    assert.deepEqual([coinbase.name, coinbase.label, coinbase.isSubstituteLatest()], ['coinbase', 'Coinbase', false])
    assert.deepEqual([cryptocom.name, cryptocom.label, cryptocom.isSubstituteLatest()], ['cryptocom', 'Crypto.com index', true])
    assert.equal(coinbase.substitutesLastHour(), 0)
    assert.equal(cryptocom.substitutesLastHour(), 3)
  })

  it('coinbase selected uses candleCache coinbase', async t => {
    const h = await harness(t, { source: 'coinbase' })
    h.service.handlePriceTick(100, Date.now(), 'coinbase')
    t.mock.timers.tick(5_000)
    assert.equal(h.computeCalls(), 1)
    assert.notEqual(h.sample(), null)
    assert.ok(h.v.reads.length > 0)
    assert.ok(h.v.reads.every(r => r.startsWith('cache:coinbase:')), h.v.reads.join(','))
    const status = h.service.getStatus()
    assert.equal(status.priceSource, 'coinbase')
    assert.equal(status.pauseReason, null)
    assert.equal(status.substitutesLastHour, 0)
    assert.equal(status.lastPrice, 100)
    assert.equal(status.perp.contracts, 1)
  })

  it('cryptocom selected reads cryptocom candles in both signal engines', async t => {
    const h = await harness(t, { source: 'cryptocom' })
    assert.equal(h.adapters.length, 2)
    for (const adapter of h.adapters) assert.equal(adapter.getCandles('1m').at(-1).close, 200)
    h.v.reads.length = 0
    h.service.handlePriceTick(200, Date.now(), 'cryptocom')
    t.mock.timers.tick(5_000)
    assert.notEqual(h.sample(), null)
    assert.equal(h.computeCalls(), 2, 'live cycle and scorecard sampler both computed')
    assert.deepEqual(h.v.reads, ['cryptocom:1h', 'cryptocom:1h'])
    assert.equal(h.service.getStatus().substitutesLastHour, 3)
  })

  it('ticks from the other source only update overlay', async t => {
    const h = await harness(t, { source: 'cryptocom' })
    h.service.handlePriceTick(150, Date.now(), 'coinbase')
    let status = h.service.getStatus()
    assert.equal(status.lastPrice, null)
    assert.equal(status.priceFresh, false)
    assert.deepEqual(status.overlay, { source: 'coinbase', price: 150, at: T0 })
    assert.deepEqual(h.observed, [], 'the scorecard sees only the active venue')
    assert.equal(h.events.filter(e => e.name === 'updown:tick').length, 0)
    t.mock.timers.tick(5_000)
    assert.equal(h.computeCalls(), 0)
    assert.equal(h.service.getStatus().perp.contracts, 0)

    h.service.handlePriceTick('201', Date.now() - 1_000, 'cryptocom')
    status = h.service.getStatus()
    assert.equal(status.lastPrice, 201)
    assert.deepEqual(h.observed, [201])
    const tick = h.events.filter(e => e.name === 'updown:tick').at(-1).payload
    assert.equal(tick.price, 201)
    assert.equal(tick.priceSource, 'cryptocom')
    assert.deepEqual(tick.overlay, { source: 'coinbase', price: 150, at: T0 })

    h.service.handlePriceTick(999, Date.now(), 'kraken')
    assert.equal(h.service.getStatus().lastPrice, 201, 'unknown sources are ignored')
  })

  it('stale selected source pauses with no fallback', async t => {
    const h = await harness(t, { source: 'cryptocom' })
    h.service.handlePriceTick(200, Date.now(), 'cryptocom')
    t.mock.timers.tick(5_000)
    assert.equal(h.computeCalls(), 1)
    const fills = h.service.getStatus().perp.contracts
    // The index drops for 40s while Coinbase keeps ticking every second.
    for (let s = 0; s < 40; s++) {
      h.service.handlePriceTick(100 + s, Date.now(), 'coinbase')
      t.mock.timers.tick(1_000)
    }
    const callsAtStale = h.computeCalls()
    t.mock.timers.tick(5_000)
    assert.equal(h.computeCalls(), callsAtStale, 'a stale index must not run the model')
    const status = h.service.getStatus()
    assert.equal(status.pauseReason, 'stale-price')
    assert.equal(status.priceFresh, false)
    assert.equal(status.lastPrice, null)
    assert.equal(status.lastKnownPrice, 200)
    assert.equal(status.priceSource, 'cryptocom')
    assert.equal(status.overlay.source, 'coinbase')
    assert.equal(status.perp.contracts, fills)
    assert.equal(h.service.getTradeContext().lastPrice, null)
    assert.equal(h.service.getPriceAt(Date.now()), null, 'no forming-minute fallback to Coinbase')
  })

  it('cryptocom selected and unseeded pauses the cycle', async t => {
    const h = await harness(t, { source: 'cryptocom', venueOpts: { cryptocomSeeded: false } })
    h.service.handlePriceTick(200, Date.now(), 'cryptocom')
    h.service.handlePriceTick(100, Date.now(), 'coinbase')
    t.mock.timers.tick(5_000)
    assert.equal(h.computeCalls(), 0, 'empty history must not be scored, and seeded Coinbase is no substitute')
    assert.equal(h.sample(), null)
    assert.equal(h.service.getStatus().pauseReason, 'candles-not-seeded')
    assert.equal(h.service.getStatus().perp.contracts, 0)

    h.v.state.cryptocomSeeded = true
    h.service.handlePriceTick(200, Date.now(), 'cryptocom')
    t.mock.timers.tick(5_000)
    assert.equal(h.computeCalls(), 1)
    assert.equal(h.service.getStatus().pauseReason, null)
    assert.equal(h.service.getStatus().perp.contracts, 1)
  })

  it('an unreadable setting pauses with no cycle and no sample', async t => {
    const h = await harness(t, { source: null })
    h.service.handlePriceTick(100, Date.now(), 'coinbase')
    h.service.handlePriceTick(200, Date.now(), 'cryptocom')
    t.mock.timers.tick(5_000)
    assert.equal(h.computeCalls(), 0)
    assert.equal(h.sampler(), undefined, 'the scorecard sampler is never started')
    const status = h.service.getStatus()
    assert.equal(status.priceSource, null)
    assert.equal(status.pauseReason, 'setting-unreadable')
    assert.equal(status.lastPrice, null)
    assert.equal(status.overlay, null)
    assert.equal(status.substitutesLastHour, 0)
    assert.equal(status.candleCounts['1m'], 0)
    assert.equal(h.events.filter(e => e.name === 'updown:tick').length, 0)
  })

  it('getPriceAt follows the active source', async t => {
    const cb = await harness(t, { source: 'coinbase' })
    assert.equal(cb.service.getPriceAt(T0 - 30_000), 100)
    cb.service.stop()
    const cc = await harness(t, { source: 'cryptocom', timers: false })
    assert.equal(cc.service.getPriceAt(T0 - 30_000), 200)
    assert.equal(cc.service.getPriceAt(T0 - 290_000), null, 'no Coinbase fallback for an uncovered moment')
  })

  it('status candleCounts follow the active source', async t => {
    const cb = await harness(t, { source: 'coinbase' })
    assert.equal(cb.service.getStatus().candleCounts['1m'], 5)
    cb.service.stop()
    const cc = await harness(t, { source: 'cryptocom', timers: false })
    assert.equal(cc.service.getStatus().candleCounts['1m'], 3)
    assert.deepEqual(Object.keys(cc.service.getStatus().candleCounts), ['1m', '3m', '5m', '10m', '15m', '30m', '1h', '2h', '4h', '1d', '1w'])
  })

  it('start seeds lastPrice from the active source', async t => {
    const cb = await harness(t, { source: 'coinbase' })
    assert.equal(cb.service.getStatus().lastKnownPrice, 100)
    cb.service.stop()
    const cc = await harness(t, { source: 'cryptocom', timers: false })
    assert.equal(cc.service.getStatus().lastKnownPrice, 200)
    assert.equal(cc.service.getStatus().lastPrice, null, 'a seeded close is not a fresh mark')
  })

  it('reads the setting again at start', async t => {
    const h = await harness(t, { source: 'coinbase' })
    h.service.stop()
    h.select('cryptocom')
    await h.service.start()
    assert.equal(h.service.getStatus().priceSource, 'cryptocom')
    assert.equal(h.service.getStatus().lastKnownPrice, 200)
  })
})
