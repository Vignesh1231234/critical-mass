// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs/promises')
const os = require('os')
const path = require('path')
const { createScorecard, buildOutcomeRecord } = require('../../../src/updown/scorecard')

const io = { to: () => ({ emit: () => {} }) }
const buy = { score: 30, type: 'BUY', confidence: 0.8, timeframes: { '1m': { score: 30, scores: {} } } }
const fill = { action: 'OPEN', signalType: 'BUY', price: 100, ts: Date.UTC(2026, 0, 1), contracts: 1, side: 'buy', pnl: 0, trade: null, book: { contracts: 1, realizedPnl: 0 } }
const flush = () => new Promise(resolve => setImmediate(resolve))

describe('scorecard price-source stamps', () => {
  it('scorecard records are stamped', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.UTC(2026, 0, 1, 12) })
    const writes = []
    let source = 'cryptocom'
    const scorecard = createScorecard({
      io,
      lastPriceFn: () => 101,
      contractFn: () => ({ target: 120, stop: 90, range: 5, direction: 'up', expiry: Date.now() + 120_000 }),
      journalWriter: (record) => { writes.push(record) },
      scorecardDir: path.join(os.tmpdir(), 'scorecard-source-stamp-missing'),
      priceSource: () => source,
    })
    await scorecard.start(() => null)
    t.after(() => scorecard.stop())

    scorecard.recordPrediction(buy, 'signal_change')
    scorecard.recordPerpFill(fill)
    t.mock.timers.tick(60_000) // 1m outcome + throttled weights record
    scorecard.observePrice(80, Date.now()) // contract knockout + its outcome batch
    await flush()

    const types = new Set(writes.map(r => r.type))
    for (const type of ['prediction', 'perp_fill', 'outcome', 'weights', 'contract_knockout']) {
      assert.ok(types.has(type), `wrote a ${type} record`)
    }
    for (const record of writes) assert.equal(record.priceSource, 'cryptocom', `${record.type} stamped`)

    // The stamp follows the source the scorecard is running on.
    source = 'coinbase'
    scorecard.recordPerpFill(fill)
    await flush()
    assert.equal(writes.at(-1).priceSource, 'coinbase')
  })

  it('a plain string source and the coinbase default stamp too', async () => {
    const writes = []
    const stamped = createScorecard({ io, lastPriceFn: () => 100, journalWriter: (r) => { writes.push(r) }, priceSource: 'cryptocom' })
    const legacy = createScorecard({ io, lastPriceFn: () => 100, journalWriter: (r) => { writes.push(r) } })
    stamped.recordPerpFill(fill)
    legacy.recordPerpFill(fill)
    await flush()
    assert.deepEqual(writes.map(r => r.priceSource), ['cryptocom', 'coinbase'])
    stamped.stop()
    legacy.stop()
  })

  it('substitute flag on prediction and perp_fill', async () => {
    const writes = []
    let substitute = true
    const scorecard = createScorecard({
      io,
      lastPriceFn: () => 100,
      journalWriter: (r) => { writes.push(r) },
      priceSource: 'cryptocom',
      isSubstituteLatest: () => substitute,
    })
    scorecard.recordPrediction(buy, 'signal_change')
    scorecard.recordPerpFill(fill)
    substitute = false
    scorecard.recordPrediction(buy, 'signal_change')
    scorecard.recordPerpFill(fill)
    await flush()
    assert.deepEqual(writes.map(r => [r.type, r.substitute]), [
      ['prediction', true], ['perp_fill', true],
      ['prediction', undefined], ['perp_fill', undefined],
    ])
    scorecard.stop()
  })

  it('hydration skips foreign-source records', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scorecard-source-stamp-'))
    t.after(() => fs.rm(dir, { recursive: true, force: true }))
    const prediction = (id, ts, priceSource) => ({
      type: 'prediction', id, ts, price: 100, compositeScore: 30, compositeDirection: 'up',
      timeframes: {}, contract: null, ...(priceSource ? { priceSource } : {}),
    })
    const settled = (p, exitPrice) => [60_000, 300_000, 900_000, 3_600_000].map(windowMs => ({
      ...buildOutcomeRecord(p, windowMs, exitPrice, { ts: new Date(Date.parse(p.ts) + windowMs).toISOString() }),
      ...(p.priceSource ? { priceSource: p.priceSource } : {}),
    }))
    const legacy = prediction('cb1', '2026-08-30T10:00:00.000Z') // unstamped = coinbase
    const index = prediction('cc1', '2026-08-30T10:00:30.000Z', 'cryptocom')
    const indexMiss = prediction('cc2', '2026-08-30T10:01:00.000Z', 'cryptocom')
    // An unsettled Crypto.com prediction must not be backfilled by a Coinbase scorecard.
    const orphan = prediction('cc3', '2026-08-30T11:30:00.000Z', 'cryptocom')
    const rows = [legacy, ...settled(legacy, 101), index, ...settled(index, 101), indexMiss, ...settled(indexMiss, 99), orphan]
    await fs.writeFile(path.join(dir, '2026-08-30.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n')

    const hydrate = async (priceSource) => {
      const writes = []
      const scorecard = createScorecard({ io, lastPriceFn: () => 101, journalWriter: (r) => { writes.push(r) }, scorecardDir: dir, priceSource })
      await scorecard.start(() => null)
      const metrics = scorecard.getMetrics()
      scorecard.stop()
      await flush()
      return { metrics, writes }
    }

    const coinbase = await hydrate('coinbase')
    assert.equal(coinbase.metrics.totalPredictions, 1)
    assert.equal(coinbase.metrics.totalEvaluated, 4)
    assert.equal(coinbase.metrics.overall.correct, 4)
    assert.equal(coinbase.writes.filter(r => String(r.predictionId).startsWith('cc')).length, 0, 'no recovery of foreign predictions')

    const cryptocom = await hydrate('cryptocom')
    assert.equal(cryptocom.metrics.totalPredictions, 3)
    assert.equal(cryptocom.metrics.totalEvaluated, 8)
    assert.equal(cryptocom.metrics.overall.correct, 4)
    assert.ok(cryptocom.writes.some(r => r.predictionId === 'cc3'), 'its own orphan is recovered')
    assert.equal(cryptocom.writes.filter(r => r.predictionId === 'cb1').length, 0)
  })
})
