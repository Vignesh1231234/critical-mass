// @ts-check
const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { useVirtualClock } = require('./virtual-clock');
const { createGeminiAdapter, createRestThrottle, isRetryableRateLimit } = require('../src/adapters/gemini/api');

// ---------------------------------------------------------------------------
// Test harness
// ---------------------------------------------------------------------------

let keysPath;
let originalFetch;

/**
 * Install a global.fetch mock that decodes the Gemini X-GEMINI-PAYLOAD header
 * so tests can assert on the exact request params sent to each endpoint.
 * @param {(endpoint: string, payload: Object, call: {endpoint: string, payload: Object}[]) => any} handler
 *   Returns the response body (object or raw JSON string). Return
 *   `{ __error: true, status }` to simulate an HTTP error.
 * @returns {{calls: Array<{endpoint: string, payload: Object}>}}
 */
const installFetchMock = (handler) => {
  const calls = [];
  global.fetch = async (url, opts) => {
    const endpoint = new URL(url).pathname;
    const payloadB64 = opts.headers['X-GEMINI-PAYLOAD'];
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64').toString());
    calls.push({ endpoint, payload });
    const body = handler(endpoint, payload, calls);
    if (body && body.__error) {
      return {
        ok: false,
        status: body.status || 400,
        statusText: 'Bad Request',
        text: async () => JSON.stringify({ reason: 'simulated error' }),
      };
    }
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    return { ok: true, status: 200, statusText: 'OK', text: async () => raw };
  };
  return { calls };
};

const mytradesCalls = (calls) => calls.filter(c => c.endpoint === '/v1/mytrades');
const heartbeatCalls = (calls) => calls.filter(c => c.endpoint === '/v1/heartbeat');
const logContext = (line) => JSON.parse(line.slice(line.lastIndexOf(' {') + 1));

const makeTrade = (overrides = {}) => ({
  tid: 1000,
  order_id: 555,
  symbol: 'ethusd',
  type: 'Buy',
  price: '2500.00',
  amount: '0.5',
  fee_amount: '1.25',
  timestampms: 1750000000000,
  is_maker: true,
  ...overrides,
});

beforeEach(() => {
  keysPath = path.join(os.tmpdir(), `gemini-test-keys-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(keysPath, JSON.stringify({ apiKey: 'test-api-key-123', apiSecret: 'test-api-secret-456' }));
  originalFetch = global.fetch;
});

afterEach(() => {
  global.fetch = originalFetch;
  fs.rmSync(keysPath, { force: true });
});

// ---------------------------------------------------------------------------
// getOrderFills — symbol + timestamp bound (issue #100)
// ---------------------------------------------------------------------------

describe('gemini getOrderFills', () => {
  it('passes the order\'s own symbol and a creation-time bound to /v1/mytrades (not hardcoded btcusd)', async () => {
    const adapter = createGeminiAdapter(keysPath);
    const createdMs = Date.now() - 3 * 60 * 60 * 1000; // 3h-old order
    const { calls } = installFetchMock((endpoint) => {
      if (endpoint === '/v1/order/status') {
        return { order_id: 555, symbol: 'ETHUSD', timestampms: createdMs };
      }
      if (endpoint === '/v1/mytrades') {
        return [
          makeTrade({ tid: 1, order_id: 555 }),
          makeTrade({ tid: 2, order_id: 999 }), // different order — filtered out
        ];
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    const fills = await adapter.getOrderFills('555');

    const mt = mytradesCalls(calls);
    assert.equal(mt.length, 1);
    assert.equal(mt[0].payload.symbol, 'ethusd');
    assert.equal(mt[0].payload.limit_trades, 500);
    // Timestamp bound: order creation minus 60s pad, in seconds
    assert.equal(mt[0].payload.timestamp, Math.floor((createdMs - 60000) / 1000));

    assert.equal(fills.length, 1);
    assert.equal(fills[0].orderId, '555');
    assert.equal(fills[0].side, 'BUY');
    assert.equal(fills[0].netFee, 1.25);
    assert.equal(fills[0].liquidityIndicator, 'MAKER');
  });

  it('stitches multiple <=500-trade slices so >500-fill windows are fully reachable (issue #130)', async () => {
    // Gemini /v1/mytrades is since-lower-bound; when more than limit_trades
    // match it returns the OLDEST limit_trades at-or-after `since` (live-probed
    // 2026-06-11). So advancing `since` to the newest timestamp of each full
    // page walks forward through the whole window. The target order's fill sits
    // in the SECOND slice — only reachable if the adapter pages forward — and
    // the boundary trade (shared between slices) must be deduped by tid.
    const adapter = createGeminiAdapter(keysPath);
    const createdMs = 1750000000000;

    // Slice 0: 500 trades, oldest-first window of other-order trades.
    // 1s spacing → newest of slice 0 is createdMs + 499_000.
    const slice0 = Array.from({ length: 500 }, (_, i) =>
      makeTrade({ tid: 10000 + i, order_id: 111, symbol: 'btcusd', timestampms: createdMs + i * 1000 }));
    const boundaryMs = createdMs + 499 * 1000; // newest of slice 0
    // Slice 1 (since = boundaryMs): the boundary trade reappears (tid 10499)
    // plus the target fill and one more, all at/after boundaryMs. Partial page.
    const targetFill = makeTrade({ tid: 99999, order_id: 777, symbol: 'btcusd', timestampms: boundaryMs + 5000 });
    const slice1 = [
      makeTrade({ tid: 10499, order_id: 111, symbol: 'btcusd', timestampms: boundaryMs }), // duplicate boundary
      targetFill,
      makeTrade({ tid: 88888, order_id: 222, symbol: 'btcusd', timestampms: boundaryMs + 9000 }),
    ];

    const { calls } = installFetchMock((endpoint, payload) => {
      if (endpoint === '/v1/order/status') {
        return { order_id: 777, symbol: 'BTCUSD', timestampms: createdMs };
      }
      if (endpoint === '/v1/mytrades') {
        const sinceMs = payload.timestamp * 1000;
        // First slice requested at the creation-time bound; second at the
        // newest timestamp from slice 0.
        return sinceMs >= boundaryMs ? slice1 : slice0;
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    const fills = await adapter.getOrderFills('777');

    const mt = mytradesCalls(calls);
    assert.equal(mt.length, 2, 'pages forward into a second slice after a full page');
    assert.equal(mt[0].payload.symbol, 'btcusd');
    assert.equal(mt[0].payload.timestamp, Math.floor((createdMs - 60000) / 1000));
    // Second request advances `since` to the newest second seen in slice 0.
    assert.equal(mt[1].payload.timestamp, Math.floor(boundaryMs / 1000));

    // The target fill lives in slice 1 and is only found via stitching.
    assert.equal(fills.length, 1);
    assert.equal(fills[0].tradeId, '99999');
    assert.equal(fills[0].orderId, '777');
  });

  it('terminates and warns when >500 trades share the same second (no older-than cursor)', async () => {
    // Pathological: a full page whose trades all share one timestamp. Advancing
    // `since` cannot move past it (Gemini timestamp is second-granular), so the
    // adapter must stop after re-requesting the same second once, warn, and not
    // loop forever.
    const adapter = createGeminiAdapter(keysPath);
    const createdMs = 1750000000000;
    const warnings = [];
    const origLog = console.log;
    const origWarn = console.warn;
    const captureSameSecond = (msg) => { if (typeof msg === 'string' && msg.includes('same second')) warnings.push(msg); };
    console.log = captureSameSecond;
    console.warn = captureSameSecond;
    let fills;
    try {
      const { calls } = installFetchMock((endpoint) => {
        if (endpoint === '/v1/order/status') {
          return { order_id: 777, symbol: 'BTCUSD', timestampms: createdMs };
        }
        if (endpoint === '/v1/mytrades') {
          // 500 trades all at the same millisecond, including the target.
          const rows = Array.from({ length: 499 }, (_, i) =>
            makeTrade({ tid: 20000 + i, order_id: 111, symbol: 'btcusd', timestampms: createdMs }));
          rows.push(makeTrade({ tid: 99999, order_id: 777, symbol: 'btcusd', timestampms: createdMs }));
          return rows;
        }
        throw new Error(`unexpected endpoint ${endpoint}`);
      });

      fills = await adapter.getOrderFills('777');

      const mt = mytradesCalls(calls);
      // Two requests max: initial + one retry at the same second, then it bails.
      assert.ok(mt.length <= 2, `must not loop forever, got ${mt.length} requests`);
    } finally {
      console.log = origLog;
      console.warn = origWarn;
    }

    assert.equal(fills.length, 1);
    assert.equal(fills[0].tradeId, '99999');
    assert.equal(warnings.length, 1, 'same-second saturation must emit a visible warning');
  });

  it('marks reconciliation fills incomplete when the same-second cluster is unreachable', async (t) => {
    // Placement evidence reads an ordinary array as the whole fill history, so
    // the scan's unreachable tail must be flagged rather than only logged.
    const adapter = createGeminiAdapter(keysPath);
    const at = 1750000000000;
    const clock = useVirtualClock(t, { now: at + 3 * 60 * 60 * 1000 }); // scan pacing runs on virtual time
    const origLog = console.log;
    const origWarn = console.warn;
    console.log = () => {};
    console.warn = () => {};
    let saturated;
    let complete;
    try {
      installFetchMock((endpoint) => {
        if (endpoint !== '/v1/mytrades') throw new Error(`unexpected endpoint ${endpoint}`);
        return Array.from({ length: 500 }, (_, i) => makeTrade({ tid: 30000 + i, symbol: 'btcusd', timestampms: at }));
      });
      saturated = await clock.run(adapter.getReconciliationFills('BTCUSD', at));
      installFetchMock(() => [makeTrade({ tid: 1, symbol: 'btcusd', timestampms: at })]);
      complete = await clock.run(adapter.getReconciliationFills('BTCUSD', at));
    } finally {
      console.log = origLog;
      console.warn = origWarn;
    }
    installFetchMock(() => ({ result: 'error', reason: 'Maintenance' }));
    const malformed = await clock.run(adapter.getReconciliationFills('BTCUSD', at));
    assert.equal(malformed.length, 0);
    assert.equal(malformed.incomplete, true, 'a non-array body is not an empty fill history');
    assert.equal(saturated.length, 500);
    assert.equal(saturated.incomplete, true);
    assert.equal(complete.length, 1);
    assert.equal(complete.incomplete, undefined);
  });

  it('preserves order_id/tid exceeding MAX_SAFE_INTEGER as exact strings', async () => {
    const adapter = createGeminiAdapter(keysPath);
    const bigOrderId = '9223372036854775807';
    const bigTid = '9223372036854775901';
    installFetchMock((endpoint) => {
      if (endpoint === '/v1/order/status') {
        // Raw JSON with unquoted big ints — the string-guard must preserve them
        return `{"order_id":${bigOrderId},"symbol":"ETHUSD","timestampms":1750000000000}`;
      }
      if (endpoint === '/v1/mytrades') {
        return `[{"tid":${bigTid},"order_id":${bigOrderId},"symbol":"ethusd","type":"Sell","price":"2500.00","amount":"0.5","fee_amount":"1.25","timestampms":1750000001000,"is_maker":false}]`;
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    const fills = await adapter.getOrderFills(bigOrderId);

    assert.equal(fills.length, 1);
    assert.equal(fills[0].orderId, bigOrderId);
    assert.equal(fills[0].tradeId, bigTid);
  });

  it('rejects instead of falling back to a 1h all-symbol scan when the order-status lookup fails (issue #679)', async () => {
    // A failed order-status lookup means the window can't be bounded AND
    // completeness can't be verified against executed_amount — silently
    // scanning the last hour risks booking a fully-filled sell with only
    // part of its proceeds. The call must reject instead.
    const adapter = createGeminiAdapter(keysPath);
    let mytradesCalled = false;
    installFetchMock((endpoint) => {
      if (endpoint === '/v1/order/status') {
        return { __error: true, status: 400 };
      }
      if (endpoint === '/v1/mytrades') {
        mytradesCalled = true;
        return [makeTrade({ tid: 5, order_id: 555 })];
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    await assert.rejects(adapter.getOrderFills('555'), (err) => {
      assert.match(err.message, /order-status lookup failed/);
      // The wrapped error must still carry the original HTTP status —
      // health-monitor's isAuthDeniedError reads err.status directly, and a
      // fresh plain Error() here would silently discard it.
      assert.equal(err.status, 400);
      return true;
    });
    assert.equal(mytradesCalled, false, 'must not fall back to scanning trades when the order lookup failed');
  });

  it('preserves the original error\'s status/responseData when rethrowing an order-status lookup failure, so auth denials are still detectable (issue #679)', async () => {
    const adapter = createGeminiAdapter(keysPath);
    installFetchMock((endpoint) => {
      if (endpoint === '/v1/order/status') {
        return { __error: true, status: 401 };
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    await assert.rejects(adapter.getOrderFills('555'), (err) => {
      assert.equal(err.status, 401, 'status must survive the rethrow so isAuthDeniedError can classify it');
      assert.match(err.message, /order-status lookup failed/);
      return true;
    });
  });

  it('rejects when matched fills fall short of the order\'s own executed_amount (issue #679)', async (t) => {
    const clock = useVirtualClock(t); // fill-scan retry pacing runs on virtual time
    const adapter = createGeminiAdapter(keysPath);
    const createdMs = Date.now() - 3 * 60 * 60 * 1000;
    installFetchMock((endpoint) => {
      if (endpoint === '/v1/order/status') {
        return { order_id: 555, symbol: 'ETHUSD', timestampms: createdMs, executed_amount: '1.5' };
      }
      if (endpoint === '/v1/mytrades') {
        // Only 0.5 of the 1.5 executed_amount is represented in trade history.
        return [makeTrade({ tid: 1, order_id: 555, amount: '0.5' })];
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    await assert.rejects(clock.run(adapter.getOrderFills('555')), (err) => {
      assert.match(err.message, /fills incomplete for 555: 0\.5 of 1\.5/);
      assert.equal(err.incompleteFills, true);
      return true;
    });
  });
});

// ---------------------------------------------------------------------------
// Heartbeat refcount (issue #101)
// ---------------------------------------------------------------------------

describe('gemini heartbeat refcount', () => {
  it('keeps the heartbeat alive until the last owner stops', async () => {
    // 'Date' is mocked alongside setInterval so tick() advances the clock the
    // REST throttle reads (issue #193) — otherwise a 60s-apart heartbeat looks
    // simultaneous to the throttle and gets spaced out.
    mock.timers.enable({ apis: ['setInterval', 'Date'] });
    const adapter = createGeminiAdapter(keysPath);
    const { calls } = installFetchMock(() => ({ result: 'ok' }));

    adapter.startHeartbeat('gemini/BTC-USD');
    adapter.startHeartbeat('gemini/ETH-USD');
    assert.equal(heartbeatCalls(calls).length, 1); // immediate send on first arm only

    // Fund A stops — fund B still needs the heartbeat
    adapter.stopHeartbeat('gemini/BTC-USD');
    mock.timers.tick(60000);
    assert.equal(heartbeatCalls(calls).length, 2); // still ticking

    // Last fund stops — timer cleared
    adapter.stopHeartbeat('gemini/ETH-USD');
    mock.timers.tick(60000 * 5);
    assert.equal(heartbeatCalls(calls).length, 2); // no further sends

    mock.timers.reset();
  });

  it('is idempotent per owner: double-start does not require double-stop', async () => {
    // 'Date' is mocked alongside setInterval so tick() advances the clock the
    // REST throttle reads (issue #193) — otherwise a 60s-apart heartbeat looks
    // simultaneous to the throttle and gets spaced out.
    mock.timers.enable({ apis: ['setInterval', 'Date'] });
    const adapter = createGeminiAdapter(keysPath);
    const { calls } = installFetchMock(() => ({ result: 'ok' }));

    adapter.startHeartbeat('gemini/BTC-USD');
    adapter.startHeartbeat('gemini/BTC-USD'); // duplicate start from same engine
    adapter.stopHeartbeat('gemini/BTC-USD'); // single stop fully releases

    mock.timers.tick(60000 * 5);
    assert.equal(heartbeatCalls(calls).length, 1); // only the immediate send

    // Double-stop is harmless
    adapter.stopHeartbeat('gemini/BTC-USD');

    // A later restart re-arms the timer
    adapter.startHeartbeat('gemini/BTC-USD');
    assert.equal(heartbeatCalls(calls).length, 2);
    mock.timers.tick(60000);
    assert.equal(heartbeatCalls(calls).length, 3);
    adapter.stopHeartbeat('gemini/BTC-USD');

    mock.timers.reset();
  });

  it('attributes timer failures to the current owner set after a fund stops', async () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'] });
    const original = { log: console.log, warn: console.warn, error: console.error };
    const lines = [];
    let heartbeatAttempt = 0;

    try {
      console.log = line => lines.push(line);
      console.warn = line => lines.push(line);
      console.error = line => lines.push(line);
      const adapter = createGeminiAdapter(keysPath);
      installFetchMock((endpoint) => {
        if (endpoint !== '/v1/heartbeat') return { result: 'ok' };
        heartbeatAttempt++;
        return heartbeatAttempt === 1
          ? { result: 'ok' }
          : { __error: true, status: 500 };
      });

      adapter.startHeartbeat('gemini/BTC-USD');
      adapter.startHeartbeat('gemini/ETH-USD');
      adapter.stopHeartbeat('gemini/BTC-USD');
      mock.timers.tick(60000);
      await new Promise(resolve => setImmediate(resolve));
      adapter.stopHeartbeat('gemini/ETH-USD');

      const failureLine = lines.find(line => line.startsWith('⚠️ [gemini] Heartbeat failed:'));
      assert.ok(failureLine);
      assert.deepEqual(logContext(failureLine), {
        exchange: 'gemini',
        owners: ['gemini/ETH-USD'],
        consumers: 1,
        error: 'Gemini API 500: Bad Request (simulated error)',
      });
    } finally {
      console.log = original.log;
      console.warn = original.warn;
      console.error = original.error;
      mock.timers.reset();
    }
  });
});

// ---------------------------------------------------------------------------
// REST throttle + 429 retry (issue #193)
// ---------------------------------------------------------------------------

describe('createRestThrottle', () => {
  it('lets the first request through with no wait, then spaces the rest by minIntervalMs', async () => {
    const sleeps = [];
    let clock = 1000;
    const acquire = createRestThrottle({
      minIntervalMs: 200,
      now: () => clock,
      sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    });
    await acquire(); // first slot: no prior reservation → no wait
    await acquire();
    await acquire();
    assert.deepEqual(sleeps, [200, 200]);
  });

  it('does not over-wait when callers are already naturally spaced', async () => {
    const sleeps = [];
    let clock = 0;
    const acquire = createRestThrottle({
      minIntervalMs: 200,
      now: () => clock,
      sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    });
    await acquire();      // reserves up to t=200
    clock = 5000;         // caller idles well past the slot
    await acquire();      // already past → no wait
    assert.deepEqual(sleeps, []);
  });
});

describe('isRetryableRateLimit', () => {
  it('retries a 429 while attempts remain', () => {
    assert.equal(isRetryableRateLimit(429, 0, 2), true);
    assert.equal(isRetryableRateLimit(429, 1, 2), true);
  });
  it('stops retrying a 429 once attempts are exhausted', () => {
    assert.equal(isRetryableRateLimit(429, 2, 2), false);
  });
  it('never retries non-429 statuses (would risk double-placing on 5xx)', () => {
    assert.equal(isRetryableRateLimit(500, 0, 2), false);
    assert.equal(isRetryableRateLimit(400, 0, 2), false);
  });
});

describe('makeRestRequest 429 handling (issue #193)', () => {
  it('retries a 429 then succeeds, regenerating the payload (fresh nonce) each attempt', async () => {
    const waits = [];
    const adapter = createGeminiAdapter(keysPath, { sleep: async (ms) => { waits.push(ms); } });
    const nonces = [];
    const { calls } = installFetchMock((endpoint, payload, allCalls) => {
      nonces.push(payload.nonce);
      // First balances call gets rate-limited, the retry succeeds.
      if (allCalls.filter(c => c.endpoint === '/v1/balances').length === 1) {
        return { __error: true, status: 429 };
      }
      return [{ currency: 'USD', available: '100.00', amount: '100.00' }];
    });
    const bal = await adapter.getAccountBalance('USD');
    assert.equal(calls.filter(c => c.endpoint === '/v1/balances').length, 2);
    assert.equal(bal.available, 100);
    // Two attempts → two distinct, increasing nonces (no reuse).
    assert.equal(nonces.length, 2);
    assert.notEqual(nonces[0], nonces[1]);
    assert.deepEqual(waits, [500]);
  });

  it('gives up after RATE_LIMIT_MAX_RETRIES and throws the 429', async () => {
    const waits = [];
    const adapter = createGeminiAdapter(keysPath, { sleep: async (ms) => { waits.push(ms); } });
    const { calls } = installFetchMock(() => ({ __error: true, status: 429 }));
    await assert.rejects(() => adapter.getAccountBalance('USD'), (err) => err.status === 429 && /429/.test(err.message));
    // 1 initial + 2 retries = 3 attempts total.
    assert.equal(calls.filter(c => c.endpoint === '/v1/balances').length, 3);
    assert.deepEqual(waits, [500, 1000]);
  });

  it('does NOT retry a 429 on order placement — fails fast to avoid a double-place', async () => {
    const adapter = createGeminiAdapter(keysPath);
    // Stub product details so placeLimitSell reaches the order/new call.
    adapter.getProductDetails = async () => ({
      baseIncrement: '0.00000001',
      quoteIncrement: '0.01',
      baseMinSize: '0.00001',
      quoteMinSize: '0.1',
      price: 2500,
    });
    const { calls } = installFetchMock(() => ({ __error: true, status: 429 }));
    await assert.rejects(
      () => adapter.placeLimitSell('ETH-USD', 0.5, 2500),
      (err) => err.status === 429
    );
    // Exactly one attempt: order/new opts out of 429 retry (retryRateLimit:false).
    assert.equal(calls.filter(c => c.endpoint === '/v1/order/new').length, 1);
  });
});

describe('Gemini shared limit-order placement', () => {
  it('preserves buy/sell sides and optional maker-or-cancel behavior', async () => {
    const adapter = createGeminiAdapter(keysPath);
    adapter.getProductDetails = async () => ({
      baseIncrement: '0.001',
      quoteIncrement: '0.01',
      baseMinSize: '0.01',
      quoteMinSize: '1',
      price: 100,
    });
    const { calls } = installFetchMock((endpoint) => {
      assert.equal(endpoint, '/v1/order/new');
      return { order_id: '123', is_cancelled: false };
    });

    const buy = await adapter.placeLimitBuy('BTC-USD', 0.0199, 100.019, { clientOrderId: 'caller-id-1058' });
    await adapter.placeLimitSell('BTC-USD', 0.0199, 100.019, { postOnly: false });

    const orders = calls.filter(call => call.endpoint === '/v1/order/new').map(call => call.payload);
    assert.deepEqual(orders.map(order => order.side), ['buy', 'sell']);
    assert.deepEqual(orders.map(order => order.amount), ['0.019', '0.019']);
    assert.deepEqual(orders.map(order => order.price), ['100.01', '100.01']);
    assert.deepEqual(orders[0].options, ['maker-or-cancel']);
    assert.deepEqual(orders[1].options, []);
    // A caller-supplied client id is sent verbatim (issue #1058); otherwise one is generated.
    assert.equal(orders[0].client_order_id, 'caller-id-1058');
    assert.equal(buy.clientOrderId, 'caller-id-1058');
    assert.match(orders[1].client_order_id, /^[0-9a-f]{32}$/);
  });
});

// ---------------------------------------------------------------------------
// placeMarketBuy — tick sizing (issue #208B) + partial-IOC success (issue #208A)
// ---------------------------------------------------------------------------

describe('gemini placeMarketBuy tick sizing (issue #208B)', () => {
  const stubProduct = (adapter, overrides = {}) => {
    adapter.getProductDetails = async () => ({
      baseIncrement: '0.000001', // 1e-6 tick, like ETH-USD
      quoteIncrement: '0.01',
      baseMinSize: '0.0001',
      quoteMinSize: '0.1',
      price: 2500,
      ...overrides,
    });
  };

  it('floors amount to the symbol tick and price to the quote increment (not hardcoded toFixed(8)/(2))', async () => {
    const adapter = createGeminiAdapter(keysPath);
    stubProduct(adapter);
    const { calls } = installFetchMock((endpoint) => {
      if (endpoint === '/v1/order/new') {
        return { order_id: '123', is_cancelled: false, executed_amount: '0.0398', avg_execution_price: '2510.00' };
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    const res = await adapter.placeMarketBuy('ETH-USD', 100);

    const order = calls.find(c => c.endpoint === '/v1/order/new');
    // 100 / (2500 * 1.005) = 0.039800995... → floored to 1e-6 = 0.039800
    assert.equal(order.payload.amount, '0.039800');
    // amount must be an exact multiple of the 1e-6 tick (no finer digits)
    const amt = parseFloat(order.payload.amount);
    assert.ok(Math.abs(Math.round(amt / 1e-6) * 1e-6 - amt) < 1e-12, 'amount not a tick multiple');
    // slippage price 2512.5 floored to 0.01
    assert.equal(order.payload.price, '2512.50');
    assert.equal(res.success, true);
  });

  it('rejects (success:false, no order sent) when the rounded amount is below min order size', async () => {
    const adapter = createGeminiAdapter(keysPath);
    stubProduct(adapter, { baseMinSize: '0.1' }); // force below-min
    const { calls } = installFetchMock((endpoint) => {
      if (endpoint === '/v1/order/new') return { order_id: '1', is_cancelled: false };
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    const res = await adapter.placeMarketBuy('ETH-USD', 100); // ~0.0398 < 0.1

    assert.equal(res.success, false);
    assert.match(res.errorMessage, /below minimum/);
    assert.equal(calls.filter(c => c.endpoint === '/v1/order/new').length, 0, 'must not place an under-min order');
  });
});

describe('gemini placeMarketBuy partial-IOC handling (issue #208A)', () => {
  const stubProduct = (adapter) => {
    adapter.getProductDetails = async () => ({
      baseIncrement: '0.000001',
      quoteIncrement: '0.01',
      baseMinSize: '0.0001',
      quoteMinSize: '0.1',
      price: 2500,
    });
  };

  it('reports success with the real filled size/price when a partially-filled IOC comes back is_cancelled', async () => {
    const adapter = createGeminiAdapter(keysPath);
    stubProduct(adapter);
    installFetchMock((endpoint) => {
      if (endpoint === '/v1/order/new') {
        // IOC cancelled the remainder, but part executed.
        return { order_id: '777', is_cancelled: true, executed_amount: '0.02', avg_execution_price: '2510.00' };
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    const res = await adapter.placeMarketBuy('ETH-USD', 100);

    assert.equal(res.success, true, 'a partial fill must not be reported as total failure');
    assert.equal(res.orderId, '777');
    assert.equal(res.filledSize, 0.02);
    assert.equal(res.filledPrice, 2510);
    assert.match(res.errorMessage, /Partially filled/);
  });

  it('still reports failure when an IOC is cancelled with zero executed_amount', async () => {
    const adapter = createGeminiAdapter(keysPath);
    stubProduct(adapter);
    installFetchMock((endpoint) => {
      if (endpoint === '/v1/order/new') {
        return { order_id: '778', is_cancelled: true, executed_amount: '0', avg_execution_price: '0' };
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    const res = await adapter.placeMarketBuy('ETH-USD', 100);

    assert.equal(res.success, false);
    assert.equal(res.filledSize, 0);
    assert.match(res.errorMessage, /cancelled/i);
  });
});

describe('Gemini client-id array lookup', () => {
  const order = { order_id: '73771292061492539', client_order_id: 'client-1', symbol: 'ethusd', side: 'sell', is_live: false, is_cancelled: true, executed_amount: '0', original_amount: '0.033715', timestampms: 1789786336550 };
  it('normalizes the real client-id response without losing order id precision', async () => {
    installFetchMock(() => [order]);
    const found = await createGeminiAdapter(keysPath).findOrderByClientOrderId('client-1', 'ETHUSD');
    assert.equal(found.orderId, order.order_id);
    assert.equal(found.status, 'CANCELLED');
    assert.equal(found.filledSize, 0);
  });
  for (const [name, response] of [['missing fill amount', [{ ...order, executed_amount: undefined }]], ['invalid fill amount', [{ ...order, executed_amount: 'invalid' }]], ['empty', []], ['wrong client', [{ ...order, client_order_id: 'other' }]], ['duplicate', [order, order]], ['wrong product', [{ ...order, symbol: 'btcusd' }]], ['missing id', [{ ...order, order_id: undefined }]]]) {
    it(`retains uncertainty for ${name} responses`, async () => {
      installFetchMock(() => response);
      await assert.rejects(createGeminiAdapter(keysPath).findOrderByClientOrderId('client-1', 'ETHUSD'), /unresolved/);
    });
  }
});

describe('Gemini transport failures', () => {
  it('classifies an undecodable private response as a network error', async () => {
    installFetchMock(() => '<html>Bad Gateway</html>');
    const adapter = createGeminiAdapter(keysPath);

    await assert.rejects(() => adapter.getAccountBalance('USD'), (err) => {
      assert.equal(err.status, 'network');
      assert.equal(err.endpoint, 'POST /v1/balances');
      assert.ok(err.cause instanceof SyntaxError);
      return true;
    });
  });

  it('preserves the status and endpoint of a public HTTP failure', async () => {
    global.fetch = async () => new Response(null, { status: 429, statusText: 'Too Many Requests' });
    const adapter = createGeminiAdapter(keysPath);

    await assert.rejects(() => adapter.getCurrentPrice('BTC-USD'), {
      message: 'Gemini API 429: Too Many Requests',
      status: 429,
      endpoint: '/v1/pubticker/btcusd',
    });
  });

  it('preserves the fetch cause and endpoint for private and public requests', async () => {
    const cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const failure = new TypeError('fetch failed', { cause });
    global.fetch = async () => { throw failure; };
    const adapter = createGeminiAdapter(keysPath);

    for (const [request, endpoint] of [
      [() => adapter.getAccountBalance('USD'), 'POST /v1/balances'],
      [() => adapter.getCurrentPrice('BTC-USD'), '/v1/pubticker/btcusd'],
    ]) {
      await assert.rejects(request, (err) => {
        assert.equal(err.status, 'network');
        assert.equal(err.endpoint, endpoint);
        assert.equal(err.cause, failure);
        assert.match(err.message, /fetch failed: read ECONNRESET$/);
        return true;
      });
    }
  });
});
