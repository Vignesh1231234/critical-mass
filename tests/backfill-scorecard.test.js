const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { assertBackfillSource, stampBackfillRecord, runGuarded } = require('../scripts/backfill-scorecard.js')

describe('scorecard backfill source guard', () => {
  it('apply refuses when source is cryptocom', () => {
    assert.throws(
      () => assertBackfillSource(true, () => ({ priceSource: 'cryptocom' })),
      /Scorecard backfill replays Coinbase prices; the UpDown source is cryptocom/,
    )
  })

  it('apply refuses when the setting cannot be read', () => {
    assert.throws(() => assertBackfillSource(true, () => { throw new Error('boom') }), /source is unknown/)
  })

  it('apply passes on coinbase and a dry run is never blocked', () => {
    assert.doesNotThrow(() => assertBackfillSource(true, () => ({ priceSource: 'coinbase' })))
    assert.doesNotThrow(() => assertBackfillSource(false, () => ({ priceSource: 'cryptocom' })))
  })

  it('the CLI wrapper exits 1 on a refusal', () => {
    const errors = []
    const code = runGuarded(() => assertBackfillSource(true, () => ({ priceSource: 'cryptocom' })), m => errors.push(m))
    assert.equal(code, 1)
    assert.match(errors[0], /the UpDown source is cryptocom/)
  })

  it('backfill records are stamped coinbase', () => {
    const line = stampBackfillRecord({ type: 'outcome', ts: 1 })
    assert.deepEqual(JSON.parse(line), { type: 'outcome', ts: 1, priceSource: 'coinbase' })
  })
})
