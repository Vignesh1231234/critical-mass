const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { run, formatReport, verdictFor } = require('../scripts/research-app-price-source');

const T0 = Date.parse('2026-12-01T10:00:00Z');
const MIN = 60_000;
const RANGE = [89000, 91000];

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-price-research-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const writeData = ({ orders = [], trades, quotes, seconds = [] }) => {
  fs.mkdirSync(path.join(dir, 'updown', 'import'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'updown', 'import', 'order-history.jsonl'), orders.map((o) => JSON.stringify(o)).join('\n'));
  if (trades) fs.writeFileSync(path.join(dir, 'updown-trades.json'), JSON.stringify({ trades, nextId: trades.length + 1 }));
  if (quotes) fs.writeFileSync(path.join(dir, 'updown', 'app-quotes.json'), JSON.stringify({ quotes }));
  const byDay = new Map();
  for (const row of seconds) {
    const file = `seconds-${new Date(row.t).toISOString().slice(0, 10)}.jsonl`;
    byDay.set(file, [...(byDay.get(file) ?? []), JSON.stringify(row)]);
  }
  fs.mkdirSync(path.join(dir, 'btc-feed'), { recursive: true });
  for (const [file, lines] of byDay) fs.writeFileSync(path.join(dir, 'btc-feed', file), `${lines.join('\n')}\n`);
};

const iso = (ms) => new Date(ms).toISOString();
const order = (fills, range = RANGE) => ({ n: 1, range, expiry: '2026-12-05', fills, pnl: 0 });
const noFetch = async (url) => { throw new Error(`unexpected fetch ${url}`); };
const research = async ({ fetchJson = noFetch, argv = ['--json'] } = {}) => {
  const printed = [];
  const report = await run({ argv, dataDir: dir, fetchJson, print: (s) => printed.push(s) });
  return { report, printed };
};

/**
 * `count` alternating buy/sell fills a minute apart at a $35 half-spread around an app mid
 * equal to the index, with Coinbase $15 above it and BTC_USD $12 below, plus ±$1 of noise.
 */
const indexFixture = (count) => {
  const fills = [];
  const seconds = [];
  for (let j = 0; j < count; j++) {
    const t = T0 + j * MIN + 17_000;
    const mid = 90000 + j * 3;
    const side = j % 2 ? 'sell' : 'buy';
    const noise = (j % 3) - 1;
    fills.push({ side, qty: 1, btc: mid + (side === 'buy' ? 35 : -35) + noise, amount: 500, time: iso(t) });
    seconds.push({ t, coinbase: mid + 15, index: mid, btcUsd: mid - 12 });
  }
  return { orders: [order(fills)], seconds };
};

describe('research-app-price-source', () => {
  it('index offset fixture picks index', async () => {
    writeData(indexFixture(40));
    const { report, printed } = await research();
    const { second } = report;
    assert.equal(second.index.n, 40);
    assert.equal(second.index.midBias, 0);
    assert.equal(second.index.halfSpread, 35);
    assert.equal(second.coinbase.midBias, -15);
    assert.equal(second.btcUsd.midBias, 12);
    assert.ok(second.index.residualMad < second.btcUsd.residualMad);
    assert.equal(report.fetchErrors, 0);
    assert.equal(report.verdict.text, 'consistent with index');
    assert.equal(report.verdict.source, 'index');
    assert.ok(report.verdict.margin >= 0.2);
    assert.equal(JSON.parse(printed.join('\n')).verdict.text, 'consistent with index');
    const table = formatReport(report);
    assert.match(table, /consistent with index/);
    assert.match(table, /margin \d+(\.\d)?% \(needs ≥20%\)/);
  });

  it('fewer than 20 second matches says not enough evidence', async () => {
    writeData(indexFixture(19));
    const { report } = await research();
    assert.equal(report.second.index.n, 19);
    assert.equal(report.verdict.source, null);
    assert.equal(report.verdict.text, 'not enough evidence (n=19)');
    assert.equal(report.fetchErrors, 0);
  });

  it('a margin under 20% says not enough evidence', async () => {
    const { orders, seconds } = indexFixture(40);
    // BTC_USD within $1 of the index: no source stands clearly lowest.
    writeData({ orders, seconds: seconds.map((r, j) => ({ ...r, btcUsd: r.index + (j % 2 ? 1 : 0) })) });
    const { report } = await research();
    assert.equal(report.verdict.source, null);
    assert.equal(report.verdict.text, 'not enough evidence (n=40)');
    assert.ok(report.verdict.margin < 0.2);
    assert.equal(report.fetchErrors, 0);
  });

  it('tests the raw margin, so 19.6% does not pass the 20% rule', () => {
    const stats = (residualMad) => ({ n: 25, residualMad });
    const near = verdictFor({ coinbase: stats(10), index: stats(8.04), btcUsd: stats(12) });
    assert.equal(near.margin, 0.196);
    assert.equal(near.source, null);
    assert.equal(near.text, 'not enough evidence (n=25)');
    const at = verdictFor({ coinbase: stats(10), index: stats(8), btcUsd: stats(12) });
    assert.equal(at.text, 'consistent with index');
  });

  it('minute-level fills are reported separately', async () => {
    const covered = T0 + 5_000;
    const minute = T0 + 30 * MIN;
    writeData({
      orders: [order([
        { side: 'buy', qty: 1, btc: 90050, amount: 500, time: iso(covered) },
        { side: 'buy', qty: 1, btc: 100065, amount: 500, time: iso(minute + 30_000) },
        { side: 'sell', qty: 2, btc: 100000, amount: 1000, time: iso(minute + 45_000) },
      ])],
      // The covered second has no index or BTC_USD value: those fall back to the minute path.
      seconds: [{ t: covered, coinbase: 90010, index: null, btcUsd: null }],
    });
    const urls = [];
    const fetchJson = async (url) => {
      urls.push(url);
      const u = new URL(url);
      if (u.hostname === 'api.exchange.coinbase.com') {
        const start = Date.parse(u.searchParams.get('start'));
        return [minute, covered - 5_000].filter((m) => m >= start).map((m) => [m / 1000, 99990, 100090, 100000, 100060, 1]);
      }
      return { result: { data: [{ t: minute, o: '100100', h: '100150', l: '100050', c: '100100', v: '2' },
        { t: covered - 5_000, o: '90020', h: '90030', l: '90010', c: '90020', v: '1' }] } };
    };
    const { report } = await research({ fetchJson });
    assert.equal(report.second.coinbase.n, 1);
    assert.equal(report.second.coinbase.buyMedian, 40);
    assert.equal(report.second.index.n, 0);
    // Open→close interpolation: 100030 at :30, 100045 at :45.
    assert.equal(report.minute.coinbase.n, 2);
    assert.equal(report.minute.coinbase.buyMedian, 35);
    assert.equal(report.minute.coinbase.sellMedian, -45);
    assert.equal(report.minute.btcUsd.n, 3);
    assert.equal(report.minute.btcUsd.sellMedian, -100);
    assert.equal(report.minute.index, undefined);
    assert.equal(report.unmatched.index, 3);
    assert.match(report.minute.note, /no public index history/i);
    // Coinbase was fetched only for the uncovered minute; BTC_USD for both.
    const coinbaseStarts = urls.filter((u) => u.includes('coinbase')).map((u) => Date.parse(new URL(u).searchParams.get('start')));
    assert.deepEqual(coinbaseStarts, [minute]);
    assert.ok(urls.every((u) => /^https:\/\/api\.(exchange\.coinbase|crypto)\.com\//.test(u)));
    assert.match(formatReport(report), /minute-level/i);
  });

  it('knock-out disagreement listed', async () => {
    const floorKo = T0 + 20 * MIN;
    const ceilingKo = T0 + 60 * MIN;
    const seconds = [];
    for (let s = -600; s <= 60; s++) {
      seconds.push({ t: floorKo + s * 1000, coinbase: s === -50 ? 88990 : 89020, index: 89005, btcUsd: s === -30 ? 88995 : 89010 });
      seconds.push({ t: ceilingKo + s * 1000, coinbase: s === -40 ? 91001 : 90980, index: s === -20 ? 91000 : 90990, btcUsd: s === -10 ? 91005 : 90990 });
    }
    writeData({
      orders: [
        order([{ side: 'buy', qty: 1, btc: 89500, amount: 250, time: iso(floorKo - 30 * MIN) }, { side: 'sell', qty: 1, btc: 89000, amount: 0, time: iso(floorKo), exit: 'knocked_out' }]),
        order([{ side: 'buy', qty: 1, btc: 90500, amount: 750, time: iso(ceilingKo - 30 * MIN) }, { side: 'sell', qty: 1, btc: 91000, amount: 998, time: iso(ceilingKo), exit: 'knocked_out' }]),
      ],
      seconds,
    });
    const fetchJson = async (url) => (url.includes('coinbase') ? [] : { result: { data: [] } });
    const { report } = await research({ fetchJson });
    assert.equal(report.knockOuts.checked, 2);
    assert.equal(report.knockOuts.disagreements.length, 1);
    const [ko] = report.knockOuts.disagreements;
    assert.equal(ko.time, iso(floorKo));
    assert.equal(ko.bound, 89000);
    assert.equal(ko.boundType, 'floor');
    const full = { seconds: 661, of: 661 };
    assert.deepEqual(ko.sources.coinbase, { touched: true, level: 'second', atSec: -50, coverage: full });
    assert.deepEqual(ko.sources.index, { touched: false, level: 'second', atSec: null, coverage: full });
    assert.deepEqual(ko.sources.btcUsd, { touched: true, level: 'second', atSec: -30, coverage: full });
    // Knock-out sells sit at a bound and never enter the spread statistics.
    assert.equal(report.second.coinbase.nSell, 0);
    assert.equal(report.excluded.knockOut, 2);
    assert.match(formatReport(report), /floor 89000 .*index no touch \(second\) \[661\/661s\]/);
  });

  const koOrder = (t, bound = 89000) => order([{ side: 'buy', qty: 1, btc: 89500, amount: 250, time: iso(t - 30 * MIN) },
    { side: 'sell', qty: 1, btc: bound, amount: 0, time: iso(t), exit: 'knocked_out' }]);

  it('partial coverage with a touch in the gap falls back to minutes and reports the touch', async () => {
    const ko = T0 + 20 * MIN;
    const seconds = [];
    // Coinbase has only the last three minutes, above the floor; the index is complete and never touches.
    for (let s = -600; s <= 60; s++) seconds.push({ t: ko + s * 1000, coinbase: s >= -120 ? 89020 : null, index: 89005, btcUsd: 88990 });
    writeData({ orders: [koOrder(ko)], seconds });
    const touchMinute = ko - 5 * MIN;
    const urls = [];
    const fetchJson = async (url) => {
      urls.push(url);
      if (!url.includes('coinbase')) return { result: { data: [] } };
      const start = Date.parse(new URL(url).searchParams.get('start'));
      return start <= touchMinute ? [[touchMinute / 1000, 88980, 89050, 89030, 89040, 1]] : [];
    };
    const { report } = await research({ fetchJson });
    assert.equal(report.fetchErrors, 0);
    const [row] = report.knockOuts.disagreements;
    assert.deepEqual(row.sources.coinbase, { touched: true, level: 'minute', atSec: -300, coverage: { seconds: 181, of: 661 } });
    assert.equal(row.sources.index.touched, false);
    assert.equal(row.sources.btcUsd.level, 'second');
    assert.ok(urls.some((u) => u.includes('coinbase')));
    assert.match(formatReport(report), /coinbase touched -300s \(minute\) \[181\/661s\]/);
  });

  it('partial index coverage is partial, not a disagreement', async () => {
    const ko = T0 + 20 * MIN;
    const seconds = [];
    // The index stops two minutes in and never touches; Coinbase touches at partial coverage.
    for (let s = -600; s <= 60; s++) {
      seconds.push({ t: ko + s * 1000, coinbase: s === -30 ? 88990 : s >= -120 ? 89010 : null, index: s < -480 ? 89005 : null, btcUsd: s === -20 ? 89000 : 89010 });
    }
    writeData({ orders: [koOrder(ko)], seconds });
    const fetchJson = async (url) => (url.includes('coinbase') ? [] : { result: { data: [] } });
    const { report } = await research({ fetchJson });
    assert.equal(report.knockOuts.checked, 1);
    assert.equal(report.knockOuts.disagreements.length, 0);
    const [{ sources }] = report.knockOuts.rows;
    assert.deepEqual(sources.index, { touched: null, level: 'partial', atSec: null, coverage: { seconds: 120, of: 661 } });
    assert.deepEqual(sources.coinbase, { touched: true, level: 'second', atSec: -30, coverage: { seconds: 181, of: 661 } });
    assert.match(formatReport(report), /1 checked.*0 where[\s\S]*agreeing or inconclusive:\n .*index partial \[120\/661s\]/);
  });

  it('counts each fill once and excludes substitute and unknown-source fills', async () => {
    const { orders, seconds } = indexFixture(4);
    const [first] = orders[0].fills;
    const appTrade = (fills, extra = {}) => ({ id: 1, source: 'app-order-history', contract: { floor: RANGE[0], ceiling: RANGE[1], range: 2000 },
      fills: fills.map((f) => ({ side: f.side, qty: 1, btcPrice: f.btc, amount: f.amount, time: f.time })), ...extra });
    const extraAt = T0 + 50 * MIN;
    writeData({
      orders,
      seconds: [...seconds, { t: extraAt, coinbase: 90000, index: 90000, btcUsd: 90000 }],
      trades: [
        appTrade([first]),
        appTrade([{ side: 'buy', btc: 90035, amount: 500, time: iso(extraAt) }], { substitute: true }),
        appTrade([{ side: 'buy', btc: 90036, amount: 500, time: iso(extraAt) }], { priceSource: 'kraken' }),
        { id: 4, source: undefined, fills: [{ side: 'buy', qty: 1, btcPrice: 1, amount: 1, time: iso(extraAt) }] },
      ],
      quotes: [
        { capturedAt: extraAt, source: 'manual', range: 2000, shown: 90000, up: 90049, down: 89951, floor: 89000, ceiling: 91000 },
        { capturedAt: extraAt, source: 'manual', range: 500, shown: 90000, up: 90000, down: 90000, floor: 89800, ceiling: 90300 },
      ],
    });
    const { report } = await research();
    assert.equal(report.inputs.duplicates, 1);
    assert.equal(report.excluded.substitute, 1);
    assert.equal(report.excluded.unknownSource, 1);
    assert.equal(report.excluded.otherRange, 2);
    // 4 history fills plus the quote's two sides.
    assert.equal(report.second.index.n, 6);
    assert.equal(report.second.index.nBuy, 3);
    assert.equal(report.fetchErrors, 0);
  });

  it('--since drops earlier fills', async () => {
    writeData(indexFixture(4));
    const { report } = await research({ argv: ['--json', '--since', '2026-12-02'] });
    assert.equal(report.since, '2026-12-02');
    assert.equal(report.second.index.n, 0);
    assert.equal(report.fetchErrors, 0);
    await assert.rejects(research({ argv: ['--since', '12/01/2026'] }), /YYYY-MM-DD/);
  });

  it('writes nothing', async () => {
    const { orders, seconds } = indexFixture(6);
    orders[0].fills.push({ side: 'sell', qty: 1, btc: 89000, amount: 0, time: iso(T0 + 90 * MIN), exit: 'knocked_out' });
    writeData({ orders, seconds, trades: [], quotes: [{ capturedAt: T0 + 2 * 86_400_000, source: 'manual', range: 2000, shown: 90000, up: 90049, down: 89951, floor: 89000, ceiling: 91000 }] });
    const snapshot = () => {
      const out = [];
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else { const st = fs.statSync(p); out.push(`${path.relative(dir, p)} ${st.size} ${st.mtimeMs}`); }
        }
      };
      walk(dir);
      return out.sort();
    };
    const before = snapshot();
    const names = ['writeFileSync', 'appendFileSync', 'renameSync', 'copyFileSync', 'mkdirSync', 'unlinkSync', 'rmSync', 'writeFile', 'appendFile', 'rename'];
    const calls = [];
    const saved = names.map((n) => [n, fs[n]]);
    const savedPromises = ['writeFile', 'appendFile', 'rename', 'mkdir', 'unlink'].map((n) => [n, fs.promises[n]]);
    for (const n of names) fs[n] = (...a) => { calls.push(n); throw new Error(`${n} called`); };
    for (const [n] of savedPromises) fs.promises[n] = async () => { calls.push(n); throw new Error(`${n} called`); };
    try {
      const fetchJson = async (url) => (url.includes('coinbase') ? [] : { result: { data: [] } });
      await research({ fetchJson });
      await research({ fetchJson, argv: [] });
    } finally {
      for (const [n, f] of saved) fs[n] = f;
      for (const [n, f] of savedPromises) fs.promises[n] = f;
    }
    assert.deepEqual(calls, []);
    assert.deepEqual(snapshot(), before);
  });
});
