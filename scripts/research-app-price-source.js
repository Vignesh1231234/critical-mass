#!/usr/bin/env node
// @ts-check
/**
 * Which BTC price does the Crypto.com app quote Up contracts on: Coinbase BTC-USD, the
 * Crypto.com BTCUSD-INDEX, or Crypto.com BTC_USD? READ-ONLY: prints to stdout, writes nothing.
 *
 * Usage: node scripts/research-app-price-source.js [--since YYYY-MM-DD] [--json]
 *
 * Every app fill carries a half-spread: a buy sits above the app's mid and a sell below it.
 * Against the source the app uses, price − source has a buy median of about +h and a sell
 * median of about −h, so the mid bias (buy + sell) / 2 is near 0 and the residual MAD of
 * side × (price − source) is small.
 *
 * Inputs, all under the data dir: the imported app order history
 * (updown/import/order-history.jsonl), the trade log's app-import entries (updown-trades.json),
 * and the recorded app quotes (updown/app-quotes.json; Up is a buy, Down a sell). A fill in both
 * the history and the trade log counts once (same time, side and price). Only $2,000 ranges
 * enter the spread statistics ($500 ranges have no spread). Knock-out sells sit at a bound, not
 * a quote, so they are used only to check which sources touched that bound. Trade-log fills
 * flagged `substitute` or stamped with an unknown `priceSource` are excluded and counted.
 *
 * Matches:
 * - second-level: a value for that source at the fill's exact second in
 *   btc-feed/seconds-YYYY-MM-DD.jsonl (no interpolation across seconds);
 * - minute-level, for any other time: public 1m candles interpolated open→close by the second.
 *   There is no public index history, so this covers coinbase and btcUsd only.
 *
 * Verdict: "consistent with <source>" only with ≥20 second-level matches for every source and a
 * residual MAD at least 20% below the next source's; otherwise "not enough evidence (n=<k>)".
 */
const fs = require('fs')
const path = require('path')
const { APP_SOURCE } = require('../src/updown/app-order-history')

const SOURCES = /** @type {const} */ (['coinbase', 'index', 'btcUsd'])
const MINUTE_SOURCES = /** @type {const} */ (['coinbase', 'btcUsd'])
const LABEL = { coinbase: 'Coinbase BTC-USD', index: 'Crypto.com BTCUSD-INDEX', btcUsd: 'Crypto.com BTC_USD' }
/** Venues a trade-log entry's price may have been stamped with (Task 7); absent = Coinbase. */
const KNOWN_PRICE_SOURCES = new Set(['coinbase', 'cryptocom'])
const SPREAD_RANGE = 2000
const MIN_SECOND_MATCHES = 20
const MIN_MARGIN = 0.2
const SECOND_MS = 1000
const MINUTE_MS = 60_000
/** A source that drove a knock-out touched the bound before the app's timestamp (plus slack). */
const KO_BEFORE_MS = 10 * MINUTE_MS
const KO_AFTER_MS = MINUTE_MS
/** Share of the window's seconds a source needs for a second-level "no touch" to count. */
const MIN_KO_COVERAGE = 0.95
/** Minutes per candle request: under both venues' 300-row page. */
const CHUNK_MINUTES = 290
const MINUTE_NOTE = 'public 1m candles interpolated open→close; no public index history, so coinbase and btcUsd only'

const round2 = (n) => (n == null ? null : Math.round(n * 100) / 100)
const median = (values) => {
  if (!values.length) return null
  const s = [...values].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const mad = (values) => {
  const m = median(values)
  return m == null ? null : median(values.map((x) => Math.abs(x - m)))
}
const secondOf = (ms) => Math.floor(ms / SECOND_MS) * SECOND_MS
const minuteOf = (ms) => Math.floor(ms / MINUTE_MS) * MINUTE_MS
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10)

/**
 * @typedef {{t: number, side: 'buy'|'sell', price: number, range: number, floor: number, ceiling: number,
 *   knockOut: boolean, excluded: null|'substitute'|'unknownSource'}} Item
 * @typedef {{t: number, coinbase: number|null, index: number|null, btcUsd: number|null}} SecondRow
 * @typedef {{t: number, o: number, h: number, l: number, c: number}} Candle
 */

/**
 * Every app fill and quote side, deduplicated, with the counts the report shows.
 * @param {{orders: any[], trades: any[], quotes: any[], sinceMs?: number|null}} input
 */
const collectItems = ({ orders, trades, quotes, sinceMs = null }) => {
  /** @type {Map<string, Item>} */
  const byKey = new Map()
  const inputs = { historyFills: 0, tradeLogFills: 0, quoteSides: 0, duplicates: 0 }
  const add = (counter, { t, side, price, floor, ceiling, knockOut = false, excluded = null }) => {
    if (!Number.isFinite(t) || !Number.isFinite(price) || !['buy', 'sell'].includes(side)) return
    if (sinceMs != null && t < sinceMs) return
    inputs[counter]++
    const key = `${t}|${side}|${price}`
    const seen = byKey.get(key)
    if (seen) {
      inputs.duplicates++
      seen.excluded ??= excluded
      return
    }
    byKey.set(key, { t, side, price, range: ceiling - floor, floor, ceiling, knockOut, excluded })
  }
  for (const o of orders) {
    const [floor, ceiling] = Array.isArray(o?.range) ? o.range : []
    for (const f of o?.fills ?? []) {
      add('historyFills', { t: Date.parse(f.time), side: f.side, price: f.btc, floor, ceiling, knockOut: f.exit === 'knocked_out' })
    }
  }
  for (const tr of trades) {
    if (tr?.source !== APP_SOURCE || !Array.isArray(tr.fills)) continue
    const excluded = tr.substitute ? 'substitute'
      : tr.priceSource != null && !KNOWN_PRICE_SOURCES.has(tr.priceSource) ? 'unknownSource' : null
    const { floor, ceiling } = tr.contract ?? {}
    for (const f of tr.fills) {
      add('tradeLogFills', { t: Date.parse(f.time), side: f.side, price: f.btcPrice, floor, ceiling, knockOut: f.exitType === 'knocked_out', excluded })
    }
  }
  for (const q of quotes) {
    add('quoteSides', { t: q?.capturedAt, side: 'buy', price: q?.up, floor: q?.floor, ceiling: q?.ceiling })
    add('quoteSides', { t: q?.capturedAt, side: 'sell', price: q?.down, floor: q?.floor, ceiling: q?.ceiling })
  }
  return { items: [...byKey.values()].sort((a, b) => a.t - b.t), inputs }
}

/** Open→close by the second within the minute. */
const interpolate = (candle, t) => candle.o + (candle.c - candle.o) * ((t - candle.t) / MINUTE_MS)

const secondValue = (seconds, source, t) => {
  const v = seconds.get(secondOf(t))?.[source]
  return Number.isFinite(v) ? v : null
}

const koWindow = (t) => ({ from: secondOf(t - KO_BEFORE_MS), to: secondOf(t + KO_AFTER_MS) })
const windowLength = ({ from, to }) => (to - from) / SECOND_MS + 1

/** Seconds of the window with a value for `source`. */
const windowSeconds = (seconds, source, { from, to }) => {
  const out = []
  for (let s = from; s <= to; s += SECOND_MS) {
    const v = secondValue(seconds, source, s)
    if (v !== null) out.push({ t: s, v })
  }
  return out
}

/**
 * Split the items into spread items and knock-outs, counting the exclusions.
 * @param {Item[]} items
 */
const partition = (items) => {
  const excluded = { substitute: 0, unknownSource: 0, otherRange: 0, knockOut: 0 }
  const spread = []
  const knockOuts = []
  for (const item of items) {
    if (item.excluded) { excluded[item.excluded]++; continue }
    if (item.knockOut) { excluded.knockOut++; knockOuts.push(item); continue }
    if (item.range !== SPREAD_RANGE) { excluded.otherRange++; continue }
    spread.push(item)
  }
  return { spread, knockOuts, excluded }
}

/**
 * Minute starts each minute-level source needs candles for: fills without a value at their
 * second, and knock-out windows the second files do not cover.
 * @param {Item[]} items
 * @param {Map<number, SecondRow>} seconds
 */
const minutesNeeded = (items, seconds) => {
  const { spread, knockOuts } = partition(items)
  const needed = Object.fromEntries(MINUTE_SOURCES.map((s) => [s, new Set()]))
  for (const source of MINUTE_SOURCES) {
    for (const item of spread) if (secondValue(seconds, source, item.t) === null) needed[source].add(minuteOf(item.t))
    for (const ko of knockOuts) {
      const win = koWindow(ko.t)
      if (secondTouch(ko, seconds, source).conclusive) continue
      for (let m = minuteOf(win.from); m <= win.to; m += MINUTE_MS) needed[source].add(m)
    }
  }
  return needed
}

/** Bucket price − source by side. */
const statsFor = (diffs) => {
  if (!diffs.length) return { n: 0, nBuy: 0, nSell: 0, buyMedian: null, sellMedian: null, midBias: null, halfSpread: null, residualMad: null }
  const buy = diffs.filter((d) => d.side === 'buy').map((d) => d.diff)
  const sell = diffs.filter((d) => d.side === 'sell').map((d) => d.diff)
  const b = median(buy)
  const s = median(sell)
  return {
    n: diffs.length, nBuy: buy.length, nSell: sell.length,
    buyMedian: round2(b), sellMedian: round2(s),
    midBias: b == null || s == null ? null : round2((b + s) / 2),
    halfSpread: b == null || s == null ? null : round2((b - s) / 2),
    residualMad: round2(mad(diffs.map((d) => (d.side === 'buy' ? 1 : -1) * d.diff))),
  }
}

/**
 * Whether one source fits clearly better than the rest.
 * @param {Record<string, ReturnType<typeof statsFor>>} second
 */
const verdictFor = (second) => {
  const n = Math.min(...SOURCES.map((s) => second[s].n))
  const ranked = SOURCES.filter((s) => second[s].residualMad != null).sort((a, b) => second[a].residualMad - second[b].residualMad)
  let margin = null
  if (ranked.length >= 2) {
    const best = second[ranked[0]].residualMad
    const next = second[ranked[1]].residualMad
    margin = next > 0 ? (next - best) / next : 0
  }
  // The raw ratio is tested; rounding is for display only.
  const clear = n >= MIN_SECOND_MATCHES && margin !== null && margin >= MIN_MARGIN
  return {
    text: clear ? `consistent with ${ranked[0]}` : `not enough evidence (n=${n})`,
    source: clear ? ranked[0] : null,
    n,
    margin: margin === null ? null : Math.round(margin * 10_000) / 10_000,
    rule: `≥${MIN_SECOND_MATCHES} second-level matches per source and a residual MAD ≥${MIN_MARGIN * 100}% below the next source's`,
  }
}

/** @param {Item} ko */
const koBound = (ko) => {
  const boundType = Math.abs(ko.price - ko.floor) <= Math.abs(ko.price - ko.ceiling) ? 'floor' : 'ceiling'
  return { boundType, bound: boundType === 'floor' ? ko.floor : ko.ceiling }
}

/**
 * A source's second-level view of a knock-out window. A touch counts at any coverage; a
 * "no touch" only from MIN_KO_COVERAGE of the seconds, since a gap (or a wick inside a second,
 * which keeps only its last value) can hide one.
 * @param {Item} ko
 * @param {Map<number, SecondRow>} seconds
 * @param {string} source
 */
const secondTouch = (ko, seconds, source) => {
  const { boundType, bound } = koBound(ko)
  const win = koWindow(ko.t)
  const secs = windowSeconds(seconds, source, win)
  const hit = secs.find(({ v }) => (boundType === 'floor' ? v <= bound : v >= bound)) ?? null
  const coverage = { seconds: secs.length, of: windowLength(win) }
  return { hit, coverage, conclusive: Boolean(hit) || secs.length >= MIN_KO_COVERAGE * coverage.of }
}

/**
 * Whether each source touched a knock-out's bound in the window before it: from the seconds
 * when they settle it, else from minute candles (high/low), else `partial` or no data. Only a
 * definite touch or no touch can make a disagreement.
 * @param {Item} ko
 * @param {Map<number, SecondRow>} seconds
 * @param {Record<string, Map<number, Candle>>} candles
 */
const knockOutTouches = (ko, seconds, candles) => {
  const { boundType, bound } = koBound(ko)
  const win = koWindow(ko.t)
  const atSec = (t) => Math.round((t - ko.t) / SECOND_MS)
  const sources = {}
  for (const source of SOURCES) {
    const { hit, coverage, conclusive } = secondTouch(ko, seconds, source)
    if (conclusive) {
      sources[source] = { touched: Boolean(hit), level: 'second', atSec: hit ? atSec(hit.t) : null, coverage }
      continue
    }
    const bars = []
    for (let m = minuteOf(win.from); m <= win.to; m += MINUTE_MS) { const c = candles[source]?.get(m); if (c) bars.push(c) }
    if (bars.length) {
      const bar = bars.find((c) => (boundType === 'floor' ? c.l <= bound : c.h >= bound))
      sources[source] = { touched: Boolean(bar), level: 'minute', atSec: bar ? atSec(bar.t) : null, coverage }
      continue
    }
    sources[source] = { touched: null, level: coverage.seconds ? 'partial' : null, atSec: null, coverage }
  }
  return { time: new Date(ko.t).toISOString(), price: ko.price, bound, boundType, sources }
}

/**
 * The report, from the items, the second rows and the fetched candles. Pure.
 * @param {{items: Item[], inputs: any, seconds: Map<number, SecondRow>, candles: Record<string, Map<number, Candle>>,
 *   since?: string|null, fetchErrors?: number}} input
 */
const analyze = ({ items, inputs, seconds, candles, since = null, fetchErrors = 0 }) => {
  const { spread, knockOuts, excluded } = partition(items)
  const secondDiffs = Object.fromEntries(SOURCES.map((s) => [s, []]))
  const minuteDiffs = Object.fromEntries(MINUTE_SOURCES.map((s) => [s, []]))
  const unmatched = Object.fromEntries(SOURCES.map((s) => [s, 0]))
  for (const item of spread) {
    for (const source of SOURCES) {
      const v = secondValue(seconds, source, item.t)
      if (v !== null) { secondDiffs[source].push({ side: item.side, diff: item.price - v }); continue }
      const candle = minuteDiffs[source] && candles[source]?.get(minuteOf(item.t))
      if (candle) minuteDiffs[source].push({ side: item.side, diff: item.price - interpolate(candle, item.t) })
      else unmatched[source]++
    }
  }
  const second = Object.fromEntries(SOURCES.map((s) => [s, statsFor(secondDiffs[s])]))
  const minute = { ...Object.fromEntries(MINUTE_SOURCES.map((s) => [s, statsFor(minuteDiffs[s])])), note: MINUTE_NOTE }
  const checked = knockOuts.map((ko) => knockOutTouches(ko, seconds, candles))
  const disagreements = checked.filter((k) => {
    const known = Object.values(k.sources).map((s) => s.touched).filter((x) => x !== null)
    return known.includes(true) && known.includes(false)
  })
  return {
    since, range: SPREAD_RANGE, inputs, excluded, second, minute, unmatched, fetchErrors,
    knockOuts: { checked: checked.length, windowSec: [-KO_BEFORE_MS / SECOND_MS, KO_AFTER_MS / SECOND_MS], minCoverage: MIN_KO_COVERAGE, disagreements, rows: checked },
    verdict: verdictFor(second),
  }
}

const fmt = (v, width) => String(v == null ? '-' : v).padStart(width)
const statsRows = (block, sources) => sources.map((s) => {
  const r = block[s]
  return `  ${LABEL[s].padEnd(24)}${fmt(r.n, 5)}${fmt(r.buyMedian, 10)}${fmt(r.sellMedian, 10)}${fmt(r.midBias, 10)}${fmt(r.halfSpread, 13)}${fmt(r.residualMad, 11)}`
})
const HEADER = `  ${'source'.padEnd(24)}${fmt('n', 5)}${fmt('buy med', 10)}${fmt('sell med', 10)}${fmt('mid bias', 10)}${fmt('half-spread', 13)}${fmt('resid MAD', 11)}`

/** The compact human table. */
const formatReport = (report) => {
  const { inputs, excluded, knockOuts, verdict } = report
  const touch = (s) => `${s.touched === null ? (s.level ?? 'no data') : s.touched ? `touched ${s.atSec}s (${s.level})` : `no touch (${s.level})`} [${s.coverage.seconds}/${s.coverage.of}s]`
  const koLine = (k) => `  ${k.time} ${k.boundType} ${k.bound} (app ${k.price}): ${SOURCES.map((s) => `${s} ${touch(k.sources[s])}`).join(', ')}`
  const others = knockOuts.rows.filter((k) => !knockOuts.disagreements.includes(k))
  const lines = [
    `App price source evidence: $${report.range} ranges${report.since ? `, since ${report.since}` : ''} (price − source, BTC dollars)`,
    `inputs: ${inputs.historyFills} history fills, ${inputs.tradeLogFills} trade-log fills, ${inputs.quoteSides} quote sides; ${inputs.duplicates} duplicates counted once`,
    `excluded: substitute ${excluded.substitute}, unknown source ${excluded.unknownSource}, other range ${excluded.otherRange}, knock-outs ${excluded.knockOut} (touch check only)`,
    '',
    'second-level (exact second in the btc-feed second files)',
    HEADER,
    ...statsRows(report.second, SOURCES),
    '',
    `minute-level (${report.minute.note})`,
    HEADER,
    ...statsRows(report.minute, MINUTE_SOURCES),
    `unmatched: ${SOURCES.map((s) => `${s} ${report.unmatched[s]}`).join(', ')}${report.fetchErrors ? `; ${report.fetchErrors} candle request(s) failed` : ''}`,
    '',
    `knock-outs: ${knockOuts.checked} checked (window ${knockOuts.windowSec[0]}s..+${knockOuts.windowSec[1]}s), ${knockOuts.disagreements.length} where the sources disagree on a touch`,
    ...knockOuts.disagreements.map(koLine),
    ...(others.length ? ['  agreeing or inconclusive:', ...others.map((k) => `  ${koLine(k)}`)] : []),
    '',
    `verdict: ${verdict.text}; margin ${verdict.margin == null ? 'n/a' : `${(verdict.margin * 100).toFixed(1)}%`} (needs ≥${MIN_MARGIN * 100}%); rule: ${verdict.rule}`,
  ]
  return lines.join('\n')
}

/** Rows of the second files for the given UTC days; missing files and bad lines are skipped. */
const readSeconds = (dir, days) => {
  /** @type {Map<number, SecondRow>} */
  const rows = new Map()
  for (const day of days) {
    const file = path.join(dir, `seconds-${day}.jsonl`)
    if (!fs.existsSync(file)) continue
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const row = JSON.parse(line)
        if (Number.isFinite(row?.t)) rows.set(row.t, row)
      } catch { /* a torn line costs that second only */ }
    }
  }
  return rows
}

const coinbaseUrl = (start, end) =>
  `https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60&start=${new Date(start).toISOString()}&end=${new Date(end).toISOString()}`
const cryptocomUrl = (start, end) =>
  `https://api.crypto.com/exchange/v1/public/get-candlestick?instrument_name=BTC_USD&timeframe=1m&start_ts=${start}&end_ts=${end}&count=300`
const CANDLE_API = {
  coinbase: { url: coinbaseUrl, parse: (body) => (Array.isArray(body) ? body : []).map(([t, l, h, o, c]) => ({ t: t * 1000, o, h, l, c })) },
  btcUsd: { url: cryptocomUrl, parse: (body) => (body?.result?.data ?? []).map((d) => ({ t: Number(d.t), o: Number(d.o), h: Number(d.h), l: Number(d.l), c: Number(d.c) })) },
}

/**
 * 1m candles for the needed minutes, a page at a time. A failed page is counted, not fatal.
 * @param {'coinbase'|'btcUsd'} source
 * @param {Set<number>} minutes
 * @param {(url: string) => Promise<any>} fetchJson
 */
const fetchCandles = async (source, minutes, fetchJson) => {
  /** @type {Map<number, Candle>} */
  const out = new Map()
  let errors = 0
  const sorted = [...minutes].sort((a, b) => a - b)
  for (let i = 0; i < sorted.length;) {
    const start = sorted[i]
    const end = start + CHUNK_MINUTES * MINUTE_MS
    while (i < sorted.length && sorted[i] < end) i++
    try {
      for (const c of CANDLE_API[source].parse(await fetchJson(CANDLE_API[source].url(start, end)))) {
        if ([c.t, c.o, c.h, c.l, c.c].every(Number.isFinite)) out.set(c.t, c)
      }
    } catch { errors++ }
  }
  return { candles: out, errors }
}

/** Public GET with a generic User-Agent, a short pause between requests and a few retries. */
const defaultFetchJson = async (url) => {
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  for (let attempt = 1; ; attempt++) {
    await pause(250)
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'candle-research' }, signal: AbortSignal.timeout(15_000) })
      if (res.ok) return await res.json()
      if (attempt >= 3) throw new Error(`HTTP ${res.status}`)
    } catch (err) {
      if (attempt >= 3) throw err
    }
    await pause(1500 * attempt)
  }
}

const readJson = (file, fallback) => {
  if (!fs.existsSync(file)) return fallback
  const raw = fs.readFileSync(file, 'utf8')
  return raw.trim() ? JSON.parse(raw) : fallback
}

const parseArgs = (argv) => {
  const i = argv.indexOf('--since')
  const since = i >= 0 ? argv[i + 1] : null
  if (since != null && !(/^\d{4}-\d{2}-\d{2}$/.test(since) && Number.isFinite(Date.parse(`${since}T00:00:00Z`)))) {
    throw new Error(`--since must be YYYY-MM-DD, got ${since}`)
  }
  return { since, json: argv.includes('--json') }
}

/**
 * Read the inputs, fetch candles for times outside the second files, print the report.
 * @param {{argv?: string[], dataDir?: string, fetchJson?: (url: string) => Promise<any>, print?: (s: string) => void}} [opts]
 */
const run = async ({ argv = [], dataDir = require('../src/paths').DATA_DIR, fetchJson = defaultFetchJson, print = console.log } = {}) => {
  const { since, json } = parseArgs(argv)
  const historyFile = path.join(dataDir, 'updown', 'import', 'order-history.jsonl')
  const orders = fs.existsSync(historyFile)
    ? fs.readFileSync(historyFile, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
    : []
  const trades = readJson(path.join(dataDir, 'updown-trades.json'), { trades: [] }).trades ?? []
  const quotes = readJson(path.join(dataDir, 'updown', 'app-quotes.json'), { quotes: [] }).quotes ?? []
  const { items, inputs } = collectItems({ orders, trades, quotes, sinceMs: since ? Date.parse(`${since}T00:00:00Z`) : null })

  const days = new Set()
  for (const item of items) {
    days.add(dayOf(item.t))
    if (item.knockOut) { const win = koWindow(item.t); days.add(dayOf(win.from)); days.add(dayOf(win.to)) }
  }
  const seconds = readSeconds(path.join(dataDir, 'btc-feed'), [...days].sort())
  const needed = minutesNeeded(items, seconds)
  /** @type {Record<string, Map<number, Candle>>} */
  const candles = {}
  let fetchErrors = 0
  for (const source of MINUTE_SOURCES) {
    const { candles: got, errors } = await fetchCandles(source, needed[source], fetchJson)
    candles[source] = got
    fetchErrors += errors
  }
  const report = analyze({ items, inputs, seconds, candles, since, fetchErrors })
  print(json ? JSON.stringify(report, null, 2) : formatReport(report))
  return report
}

if (require.main === module) {
  run({ argv: process.argv.slice(2) }).catch((err) => { console.error(err.message); process.exitCode = 1 })
}

module.exports = { run, analyze, collectItems, minutesNeeded, verdictFor, statsFor, interpolate, formatReport, parseArgs, median, mad }
