// @ts-check
// Fund-scoped client order ids for regime-engine placements. Startup recovery
// uses them to tell this fund's own orphaned orders apart from every other
// order on the account (another fund, DCA, manual trades, the user).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const {
  createEngineClientOrderId,
  isEngineClientOrderId,
  engineFundCode,
  ENGINE_CLIENT_ORDER_ID_MAX_LENGTH,
} = require('../src/engine-client-order-id');

// Same derivation as order-manager's createDcaClientOrderId and
// manual-trades' recoveryClientOrderId, reproduced so the test does not
// depend on those modules' internals.
const dcaClientOrderId = (exchange) => {
  const uuid = crypto.randomUUID();
  return exchange === 'coinbase' ? uuid : uuid.replace(/-/g, '');
};
const manualRecoveryClientOrderId = (tradeId, attempt) => {
  const hex = crypto.createHash('sha256').update(`manual-recovery:${tradeId}:${attempt}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

const FUNDS = [
  ['coinbase', 'BTC-USDC'],
  ['gemini', 'BTC-USD'],
  ['cryptocom', 'BTC-USD'],
  // Long pair names: the id length must not grow with the pair.
  ['coinbase', 'SUPERLONGTOKENNAME-USDC-EXPERIMENTAL-FUND-WITH-A-VERY-LONG-NAME'],
  ['gemini', 'A-VERY-LONG-GEMINI-PAIR-NAME-THAT-GOES-ON-AND-ON-AND-ON'],
  ['cryptocom', 'ANOTHER-EXTREMELY-LONG-CRYPTOCOM-INSTRUMENT-NAME_USD'],
];

describe('createEngineClientOrderId', () => {
  it('is cm<6-hex fund code>-<24 hex>, at most 36 characters, alphanumeric plus "-" on every exchange', () => {
    assert.equal(ENGINE_CLIENT_ORDER_ID_MAX_LENGTH, 36);
    for (const [exchange, pair] of FUNDS) {
      const id = createEngineClientOrderId(exchange, pair);
      assert.match(id, /^cm[0-9a-f]{6}-[0-9a-f]{24}$/, `${exchange}/${pair}: ${id}`);
      assert.ok(id.length <= 36, `${exchange}/${pair}: ${id} is ${id.length} chars`);
      assert.match(id, /^[A-Za-z0-9-]+$/);
      assert.equal(id.slice(2, 8), engineFundCode(exchange, pair));
    }
  });

  it('derives a stable per-fund code from sha256("exchange:pair") and a fresh random suffix per order', () => {
    const expected = crypto.createHash('sha256').update('coinbase:BTC-USDC').digest('hex').slice(0, 6);
    assert.equal(engineFundCode('coinbase', 'BTC-USDC'), expected);
    assert.equal(engineFundCode('coinbase', 'BTC-USDC'), engineFundCode('coinbase', 'BTC-USDC'));
    assert.notEqual(engineFundCode('coinbase', 'BTC-USDC'), engineFundCode('gemini', 'BTC-USDC'));
    assert.notEqual(engineFundCode('coinbase', 'BTC-USDC'), engineFundCode('coinbase', 'ETH-USDC'));

    const ids = new Set(Array.from({ length: 200 }, () => createEngineClientOrderId('coinbase', 'BTC-USDC')));
    assert.equal(ids.size, 200, 'every order gets its own id');
  });
});

describe('isEngineClientOrderId', () => {
  it('recognizes this fund\'s own ids', () => {
    for (const [exchange, pair] of FUNDS) {
      assert.equal(isEngineClientOrderId(createEngineClientOrderId(exchange, pair), exchange, pair), true);
    }
  });

  it('rejects another fund\'s ids — other pair, other exchange', () => {
    const own = createEngineClientOrderId('coinbase', 'BTC-USDC');
    assert.equal(isEngineClientOrderId(own, 'coinbase', 'ETH-USDC'), false);
    assert.equal(isEngineClientOrderId(own, 'gemini', 'BTC-USDC'), false);
    assert.equal(isEngineClientOrderId(createEngineClientOrderId('gemini', 'BTC-USD'), 'coinbase', 'BTC-USDC'), false);
  });

  it('rejects random UUIDs (pre-change engine orders), DCA ids, manual-trade ids, malformed and missing ids', () => {
    const [exchange, pair] = ['coinbase', 'BTC-USDC'];
    const code = engineFundCode(exchange, pair);
    const rejected = [
      crypto.randomUUID(),
      crypto.randomUUID().replace(/-/g, ''),
      dcaClientOrderId('coinbase'),
      dcaClientOrderId('gemini'),
      manualRecoveryClientOrderId('trade-1', 1),
      `cm${code}`, // no random suffix
      `cm${code}-`,
      `cm${code}-${'a'.repeat(23)}`, // short suffix
      `cm${code}-${'a'.repeat(25)}`, // long suffix
      `cm${code}-${'G'.repeat(24)}`, // not hex
      `CM${code}-${'a'.repeat(24)}`, // wrong prefix case
      ` cm${code}-${'a'.repeat(24)}`,
      `xx${code}-${'a'.repeat(24)}`,
      '',
      null,
      undefined,
      42,
    ];
    for (const id of rejected) {
      assert.equal(isEngineClientOrderId(/** @type {any} */ (id), exchange, pair), false, `must reject ${String(id)}`);
    }
  });
});
