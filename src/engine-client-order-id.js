// @ts-check
/**
 * Fund-scoped client order ids for regime-engine placements.
 *
 * Every order the regime engine places (entry bids, ladder rungs, legacy and
 * body TPs) carries `cm<code>-<random>`, where `<code>` is the first 6 hex
 * chars of sha256("<exchange>:<pair>") and `<random>` is 24 hex chars (96
 * bits). Startup recovery uses the tag to prove an open order was placed by
 * THIS fund before it adopts or cancels it, and leaves every other order —
 * another fund's, DCA's, manual trades', the user's, and engine orders placed
 * before tagging existed — alone.
 *
 * Format constraints: at most 36 characters (Crypto.com's `client_oid` cap,
 * the strictest of the three exchanges) and only [a-z0-9-], which Coinbase
 * `client_order_id` and Gemini `client_order_id` also accept. The id is 33
 * characters for every fund, however long its pair name. The `cm` prefix is
 * not hex, so no UUID-shaped id (random adapter default, DCA, manual
 * recovery) can ever match.
 */

const crypto = require('crypto');

const PREFIX = 'cm';
const CODE_LENGTH = 6;
const RANDOM_BYTES = 12;
const ENGINE_CLIENT_ORDER_ID_MAX_LENGTH = 36;
const ENGINE_CLIENT_ORDER_ID_PATTERN = new RegExp(`^${PREFIX}([0-9a-f]{${CODE_LENGTH}})-[0-9a-f]{${RANDOM_BYTES * 2}}$`);

/**
 * Stable short code for one fund.
 * @param {string} exchange - Exchange name (e.g. 'coinbase')
 * @param {string} pair - Fund pair name (the data/<exchange>/<pair>/ directory)
 * @returns {string} 6 lowercase hex chars
 */
const engineFundCode = (exchange, pair) =>
  crypto.createHash('sha256').update(`${exchange}:${pair}`).digest('hex').slice(0, CODE_LENGTH);

/**
 * New client order id for one regime-engine placement on this fund.
 * @param {string} exchange
 * @param {string} pair
 * @returns {string}
 */
const createEngineClientOrderId = (exchange, pair) =>
  `${PREFIX}${engineFundCode(exchange, pair)}-${crypto.randomBytes(RANDOM_BYTES).toString('hex')}`;

/**
 * Whether `id` is a client order id this fund's regime engine placed.
 * @param {unknown} id - Client order id reported by the exchange
 * @param {string} exchange
 * @param {string} pair
 * @returns {boolean}
 */
const isEngineClientOrderId = (id, exchange, pair) => {
  if (typeof id !== 'string') return false;
  const match = ENGINE_CLIENT_ORDER_ID_PATTERN.exec(id);
  return !!match && match[1] === engineFundCode(exchange, pair);
};

module.exports = {
  createEngineClientOrderId,
  isEngineClientOrderId,
  engineFundCode,
  ENGINE_CLIENT_ORDER_ID_MAX_LENGTH,
};
