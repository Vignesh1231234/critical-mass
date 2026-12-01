// @ts-check
const path = require('path');
const crypto = require('crypto');
const { createAuthenticatedRequest } = require('./auth');
const {
  createBaseAdapter, createAmbiguousPlacementError, isUsableOrderId, defaultSleep, awaitAndAccountQueuedTime,
  collectOrderFillsWithRetry, buildFill, createPriceUnavailableError,
} = require('../base-adapter');
const { withAbortTimeout, createNetworkError, createPublicNetworkError, describeTransportError } = require('../http');
const { validateStandardExchangeKeys, createKeyFileLoader } = require('../key-validation');
const { incrementToDecimals, floorToIncrement, finiteFloat } = require('../../shared-utils');
const { createContextLogger } = require('../../logger');
const { DATA_DIR } = require('../../paths');

/**
 * @typedef {import('../../types').AccountBalance} AccountBalance
 * @typedef {import('../../types').ProductDetails} ProductDetails
 * @typedef {import('../../types').MarketBuyResult} MarketBuyResult
 * @typedef {import('../../types').LimitSellResult} LimitSellResult
 * @typedef {import('../../types').OrderDetails} OrderDetails
 * @typedef {import('../../types').OpenOrder} OpenOrder
 * @typedef {import('../../types').CancelResult} CancelResult
 * @typedef {import('../../types').OrderFill} OrderFill
 * @typedef {import('../../types').Candle} Candle
 * @typedef {import('../../types').ApiCredentials} ApiCredentials
 * @typedef {import('../../types').ExchangeAdapter} ExchangeAdapter
 */

const REST_BASE_URL = 'https://api.crypto.com/exchange/v1';

// The only method that can create an order. A transport or response-decoding
// failure here is AMBIGUOUS (Crypto.com may already hold the order), so it
// surfaces as an unknown outcome carrying the client_oid instead of a plain
// network error a caller would read as "it never happened". (#427)
const ORDER_PLACEMENT_METHOD = 'private/create-order';
const TRADE_SCAN_INTERVAL_MS = 200;
const TRADE_SCAN_MAX_PAGES = 64;
const FILL_SCAN_RETRY_DELAY_MS = 750; // paces reconciliation-scan page retries (fill-scan retries use base-adapter's default)
// Consecutive transient page failures a reconciliation scan retries in place
// (its cursor never moves on a failed page) before rejecting (issue #966).
const RECONCILIATION_SCAN_MAX_RETRIES = 3;

/**
 * Custom JSON parser that converts large integers to strings to avoid precision loss.
 * Order IDs from Crypto.com exceed JavaScript's MAX_SAFE_INTEGER (9007199254740991).
 * @param {string} data - Raw JSON string
 * @returns {any} Parsed object with large integers preserved as strings
 */
const safeParseBigInt = (data) => {
  // Match integers larger than MAX_SAFE_INTEGER and wrap them in quotes
  // This regex finds standalone integers (not already in quotes) that are 16+ digits
  const processed = data.replace(/:(\s*)(\d{16,})(\s*[,}\]])/g, ':$1"$2"$3');
  return JSON.parse(processed);
};

/**
 * Quote-denominated execution fee: `fees` uses the exchange's cash-flow sign
 * (charges negative, rebates positive); legacy `fee` already uses cost sign.
 * An explicit zero in `fees` must take precedence over the legacy field.
 * @param {Object} trade
 * @returns {number}
 */
const normalizeTradeFee = (trade) => trade.fees !== undefined
  ? -parseFloat(trade.fees || 0)
  : parseFloat(trade.fee || 0);

/**
 * Create a Crypto.com adapter instance
 * @param {string|null} [keysPath] - Path to keys file (defaults to data/cryptocom-keys.json)
 * @returns {ExchangeAdapter} Crypto.com adapter with all required methods
 */
const createCryptocomAdapter = (keysPath = null) => {
  // Resolve keys path
  const resolvedKeysPath = keysPath || path.join(DATA_DIR, 'cryptocom-keys.json');

  // Start with base adapter
  const adapter = createBaseAdapter('cryptocom');
  const logger = createContextLogger({ exchange: 'cryptocom' });
  let nextTradeRequestAt = 0;

  const waitForTradeRequest = async () => {
    const now = Date.now();
    const waitMs = Math.max(0, nextTradeRequestAt - now);
    nextTradeRequestAt = Math.max(now, nextTradeRequestAt) + TRADE_SCAN_INTERVAL_MS;
    if (waitMs > 0) await awaitAndAccountQueuedTime(defaultSleep(waitMs));
  };

  const keyLoader = createKeyFileLoader({
    keysPath: resolvedKeysPath,
    label: 'Crypto.com',
    validate: validateStandardExchangeKeys,
    pick: (keys) => ({ apiKey: keys.apiKey || keys.key, apiSecret: keys.apiSecret || keys.secret }),
    requiredMessage: 'Invalid API keys. Both API key and secret are required.',
  });
  adapter.hasValidKeys = keyLoader.hasValidKeys;
  adapter.loadCredentials = keyLoader.loadCredentials;

  /**
   * Crypto.com's positive "this order does not exist" signal: HTTP 404, the
   * 40401 NOT_FOUND / 316 NO_ORDER reject codes, or a not-found message.
   * Anything else (auth, rate limit, transport) is an INCONCLUSIVE lookup and
   * must NOT read as absent — that reading is what permits a double-place.
   * @param {any} err
   * @returns {boolean}
   */
  const isOrderNotFound = (err) =>
    err?.status === 404
    || Number(err?.code) === 40401
    || Number(err?.code) === 316
    || /order\s*not\s*found|no\s*order\s*found/i.test(err?.message ?? '');

  /**
   * Make authenticated REST request to Crypto.com API
   * @param {string} method - API method (e.g., 'private/user-balance')
   * @param {Object} [params] - Request parameters
   * @returns {Promise<any>} API response result
   */
  const makePrivateRequest = async (method, params = {}) => {
    const { apiKey, apiSecret } = adapter.loadCredentials();
    const body = createAuthenticatedRequest(method, params, apiKey, apiSecret);

    let response;
    let rawText;
    try {
      ({ response, rawText } = await withAbortTimeout(async (signal) => {
        const res = await fetch(`${REST_BASE_URL}/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal,
        });
        return { response: res, rawText: await res.text() };
      }));
    } catch (err) {
      // Placement must not degrade to a plain network error: the request may
      // have reached the matching engine, so the outcome is unknown and must
      // stay reconcilable by client_oid rather than look like a clean failure.
      if (method === ORDER_PLACEMENT_METHOD) {
        throw createAmbiguousPlacementError('Crypto.com', method, params?.client_oid, err.message);
      }
      throw createNetworkError(`Crypto.com API network: ${describeTransportError(err)}`, method, err);
    }

    if (!response.ok) {
      // A 5xx may originate after the order reached the matching engine.
      // Preserve the client id so the owner reconciles before placing again.
      if (method === ORDER_PLACEMENT_METHOD && response.status >= 500) {
        throw createAmbiguousPlacementError('Crypto.com', method, params?.client_oid, `HTTP ${response.status}`);
      }
      let errData;
      try { errData = safeParseBigInt(rawText); } catch { errData = {}; }
      const detail = errData?.message || errData?.description || '';
      const cleanError = new Error(`Crypto.com API ${response.status}: ${response.statusText}${detail ? ` (${detail})` : ''}`);
      cleanError.status = response.status;
      cleanError.endpoint = method;
      cleanError.responseData = errData;
      cleanError.code = errData?.code;
      cleanError.orderNotFound = isOrderNotFound(cleanError);
      throw cleanError;
    }

    // A 2xx whose body we cannot decode is the same ambiguity as a lost
    // response: Crypto.com accepted something we can't read. A try/catch is
    // required here — JSON.parse signals only by throwing.
    let data;
    try {
      data = safeParseBigInt(rawText);
    } catch (err) {
      if (method === ORDER_PLACEMENT_METHOD) {
        throw createAmbiguousPlacementError('Crypto.com', method, params?.client_oid, `undecodable response: ${err.message}`);
      }
      throw createNetworkError(`Crypto.com API undecodable response on ${method}: ${err.message}`, method, err);
    }

    if (method === ORDER_PLACEMENT_METHOD) {
      const rejected = typeof data?.code === 'number' && Number.isInteger(data.code) && data.code !== 0;
      // Missing/invalid codes and success envelopes without an identified order
      // are inconclusive, unlike an explicit non-zero exchange rejection.
      if (!rejected && (data?.code !== 0 || !isUsableOrderId(data?.result?.order_id))) {
        throw createAmbiguousPlacementError('Crypto.com', method, params?.client_oid, 'malformed order acknowledgement');
      }
    }

    // A non-zero code is a DEFINITIVE exchange rejection (the order was read and
    // refused), so it stays an ordinary error — only transport/decode ambiguity
    // becomes an unknown outcome.
    if (data.code !== 0) {
      const cleanError = new Error(`Crypto.com API error: ${data.message || 'Unknown error'} (code: ${data.code})`);
      cleanError.code = data.code;
      cleanError.responseData = data;
      cleanError.endpoint = method;
      cleanError.orderNotFound = isOrderNotFound(cleanError);
      throw cleanError;
    }

    return data.result;
  };

  /**
   * Make public REST request (no auth)
   * @param {string} method - API method
   * @param {Object} [params] - Query parameters
   * @returns {Promise<any>} API response result
   */
  const makePublicRequest = async (method, params = {}) => {
    const queryString = Object.entries(params)
      .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
      .join('&');

    const url = queryString
      ? `${REST_BASE_URL}/${method}?${queryString}`
      : `${REST_BASE_URL}/${method}`;

    let response;
    let rawText;
    try {
      ({ response, rawText } = await withAbortTimeout(async (signal) => {
        const res = await fetch(url, {
          headers: { 'Content-Type': 'application/json' },
          signal,
        });
        return { response: res, rawText: await res.text() };
      }));
    } catch (err) {
      throw createPublicNetworkError('Crypto.com', method, err);
    }

    if (!response.ok) {
      throw Object.assign(new Error(`Crypto.com API ${response.status}: ${response.statusText}`), {
        status: response.status,
        endpoint: method,
      });
    }

    let data;
    try {
      data = safeParseBigInt(rawText);
    } catch (err) {
      throw createPublicNetworkError('Crypto.com', method, err);
    }

    if (data.code !== 0) {
      throw new Error(`Crypto.com API error: ${data.message || 'Unknown error'} (code: ${data.code})`);
    }

    return data.result;
  };

  /**
   * Convert product ID to Crypto.com instrument format
   * Standard: BTC-USDC -> Crypto.com: BTC_USDC (underscore, uppercase)
   * @param {string} productId - Product ID in standard format
   * @returns {string} Crypto.com instrument name
   */
  const toCryptocomSymbol = (productId) => {
    // Replace dash with underscore, ensure uppercase
    return productId.toUpperCase().replace('-', '_');
  };

  /**
   * Extract quote currency from product ID
   * @param {string} productId - Product ID (e.g., 'BTC-USDC' or 'BTC_USDT')
   * @returns {string} Quote currency
   */
  const getQuoteCurrency = (productId) => {
    const parts = productId.replace('_', '-').split('-');
    return parts[1] || 'USDT';
  };

  /**
   * Get account balance for a specific currency
   * @param {string} currency - Currency code (e.g., 'USDT', 'BTC')
   * @returns {Promise<AccountBalance>}
   */
  adapter.getAccountBalance = async (currency) => {
    const normalizedCurrency = currency.toUpperCase();

    const result = await makePrivateRequest('private/user-balance', {});

    // Find position balance for the currency
    const data = result.data?.[0];
    if (!data || !data.position_balances) {
      return { available: 0, hold: 0, total: 0 };
    }

    const position = data.position_balances.find(
      p => p.instrument_name?.toUpperCase() === normalizedCurrency
    );

    if (!position) {
      return { available: 0, hold: 0, total: 0 };
    }

    const total = parseFloat(position.quantity || 0);
    const available = parseFloat(position.max_withdrawal_balance || position.quantity || 0);
    const hold = total - available;

    return { available, hold: Math.max(0, hold), total };
  };

  /**
   * Get current price for a product
   * @param {string} productId - Product ID (e.g., 'BTC-USDT' or 'BTC_USDT')
   * @returns {Promise<number>} Current price
   */
  adapter.getCurrentPrice = async (productId) => {
    const instrument = toCryptocomSymbol(productId);
    const result = await makePublicRequest('public/get-tickers', {
      instrument_name: instrument,
    });

    const ticker = result.data?.find(t => t.i === instrument);
    if (!ticker) {
      throw new Error(`Ticker not found for ${instrument}`);
    }

    // 'a' is the last trade price
    const price = parseFloat(ticker.a || ticker.b);
    if (!Number.isFinite(price) || price <= 0) {
      throw createPriceUnavailableError('cryptocom', productId, ticker.a || ticker.b);
    }
    return price;
  };

  /**
   * Get current bid/ask for a product
   * @param {string} productId - Product ID (e.g., 'BTC-USDT' or 'BTC_USDT')
   * @returns {Promise<{bid: number, ask: number}>} Bid and ask prices
   */
  adapter.getBidAsk = async (productId) => {
    const instrument = toCryptocomSymbol(productId);
    const result = await makePublicRequest('public/get-tickers', {
      instrument_name: instrument,
    });

    const ticker = result.data?.find(t => t.i === instrument);
    if (!ticker) {
      throw new Error(`Ticker not found for ${instrument}`);
    }

    // 'b' is best bid, 'k' is best ask
    return {
      bid: parseFloat(ticker.b || 0),
      ask: parseFloat(ticker.k || 0),
    };
  };

  /**
   * Get product details
   * @param {string} productId - Product ID
   * @returns {Promise<ProductDetails>} Product details
   */
  adapter.getProductDetails = async (productId) => {
    const instrument = toCryptocomSymbol(productId);
    const result = await makePublicRequest('public/get-instruments', {});

    const instrumentData = result.data?.find(i => i.symbol === instrument);
    if (!instrumentData) {
      throw new Error(`Instrument not found: ${instrument}`);
    }

    // Limit placements only need the increments; a ticker without a usable
    // price must not block them, so it is reported as null here and rejected
    // by the one caller that prices off it (placeMarketBuy).
    const price = await adapter.getCurrentPrice(productId).catch((err) => {
      if (err?.code === 'PRICE_UNAVAILABLE') return null;
      throw err;
    });

    // Crypto.com uses qty_tick_size for base increment and price_tick_size for quote
    const baseIncrement = instrumentData.qty_tick_size?.toString() || '0.00000001';
    const quoteIncrement = instrumentData.price_tick_size?.toString() || '0.01';
    const baseMinSize = instrumentData.min_quantity?.toString() || '0.00001';

    return {
      baseIncrement,
      quoteIncrement,
      baseMinSize,
      quoteMinSize: (parseFloat(baseMinSize) * price).toString(),
      price,
    };
  };

  /**
   * Place a market buy order using notional (quote amount)
   * @param {string} productId - Product ID
   * @param {number} quoteAmount - Amount in quote currency to spend
   * @param {{clientOrderId?: string}} [options] - Client order id to send (random when omitted)
   * @returns {Promise<MarketBuyResult>} Order result
   */
  adapter.placeMarketBuy = async (productId, quoteAmount, options = {}) => {
    const instrument = toCryptocomSymbol(productId);
    const clientOrderId = options.clientOrderId || crypto.randomUUID().replace(/-/g, '');

    // Get product details for quantity precision
    const details = await adapter.getProductDetails(productId);
    const qtyTickSize = parseFloat(details.baseIncrement) || 1;
    const price = details.price;
    if (!(price > 0)) throw createPriceUnavailableError('cryptocom', productId, price);

    // Calculate quantity from notional, round down to tick size
    const rawQuantity = quoteAmount / price;
    const roundedQuantity = floorToIncrement(rawQuantity, qtyTickSize);
    // Format to the instrument's decimal precision: floorToIncrement returns a
    // mathematically-correct tick but can carry binary float artifacts
    // (e.g. 8.200000000000001), and raw toString() would send over-precision
    // digits that Crypto.com rejects. The limit paths already toFixed; match them.
    const qtyDecimals = incrementToDecimals(details.baseIncrement);
    const quantityStr = roundedQuantity.toFixed(qtyDecimals);

    // Use quantity for more control over rounding
    const orderParams = {
      instrument_name: instrument,
      side: 'BUY',
      type: 'MARKET',
      quantity: quantityStr,
      client_oid: clientOrderId,
      spot_margin: 'SPOT',
    };

    logger.info(`Crypto.com market buy: ${quoteAmount} USD -> ${roundedQuantity} ${instrument.split('_')[0]} @ ${price}`, {
      pair: productId,
      clientOrderId,
      side: 'BUY',
      quoteAmount,
      baseAmount: roundedQuantity,
      price,
    });

    const result = await makePrivateRequest('private/create-order', orderParams);

    const success = !!result.order_id;

    return {
      orderId: result.order_id?.toString() || '',
      clientOrderId,
      success,
      errorMessage: success ? undefined : 'Order placement failed',
    };
  };

  /**
   * Place a limit buy or sell order through Crypto.com's shared create-order shape.
   * @param {'BUY'|'SELL'} side
   * @param {string} productId
   * @param {number} baseAmount
   * @param {number} price
   * @param {{postOnly?: boolean, clientOrderId?: string}} [options]
   * @returns {Promise<LimitSellResult|Object>}
   */
  const placeLimitOrder = async (side, productId, baseAmount, price, options = {}) => {
    const instrument = toCryptocomSymbol(productId);
    // A caller-supplied id makes the placement reconcilable from its own
    // durable record (manual recovery buys, issue #1058).
    const clientOrderId = options.clientOrderId || crypto.randomUUID().replace(/-/g, '');
    const postOnly = options.postOnly !== false; // Default to true

    // Get product details for proper rounding
    const details = await adapter.getProductDetails(productId);
    const baseIncrement = parseFloat(details.baseIncrement);
    const priceTickSize = parseFloat(details.quoteIncrement);

    const priceDecimals = incrementToDecimals(details.quoteIncrement);
    const qtyDecimals = incrementToDecimals(details.baseIncrement);

    const roundedAmount = floorToIncrement(baseAmount, baseIncrement);
    const roundedPrice = floorToIncrement(price, priceTickSize);

    const minQty = parseFloat(details.baseMinSize) || baseIncrement;
    if (roundedAmount < minQty) {
      logger.warn(`⚠️ Crypto.com order qty ${roundedAmount} (from ${baseAmount}) below minimum ${minQty} (tick_size=${baseIncrement})`, {
        pair: productId,
        side,
        requestedAmount: baseAmount,
        roundedAmount,
        minimumAmount: minQty,
        baseIncrement,
      });
      return {
        orderId: '',
        clientOrderId: '',
        success: false,
        errorMessage: `Order quantity ${baseAmount} rounds to ${roundedAmount}, below minimum ${minQty}`,
        baseSize: roundedAmount,
        limitPrice: roundedPrice,
      };
    }

    const orderParams = {
      instrument_name: instrument,
      side,
      type: 'LIMIT',
      quantity: roundedAmount.toFixed(qtyDecimals),
      price: roundedPrice.toFixed(priceDecimals),
      client_oid: clientOrderId,
      spot_margin: 'SPOT',
      time_in_force: 'GOOD_TILL_CANCEL',
      exec_inst: postOnly ? ['POST_ONLY'] : [],
    };

    logger.info(`Crypto.com limit ${side.toLowerCase()}: ${orderParams.quantity} ${instrument.split('_')[0]} @ ${orderParams.price}`, {
      pair: productId,
      clientOrderId,
      side,
      baseAmount: roundedAmount,
      price: roundedPrice,
      postOnly,
    });

    const result = await makePrivateRequest('private/create-order', orderParams);

    const success = !!result.order_id;

    return {
      orderId: result.order_id?.toString() || '',
      clientOrderId,
      success,
      errorMessage: success ? undefined : 'Order placement failed',
      baseSize: roundedAmount,
      limitPrice: roundedPrice,
    };
  };

  /**
   * Place a limit sell order
   * @param {string} productId - Product ID
   * @param {number} baseAmount - Amount of base currency to sell
   * @param {number} price - Limit price
   * @returns {Promise<LimitSellResult>} Order result
   */
  adapter.placeLimitSell = (productId, baseAmount, price, options = {}) =>
    placeLimitOrder('SELL', productId, baseAmount, price, options);

  /**
   * Place a limit buy order
   * @param {string} productId - Product ID
   * @param {number} baseAmount - Amount of base currency to buy
   * @param {number} price - Limit price
   * @param {Object} [options] - Order options
   * @param {boolean} [options.postOnly] - Whether to use post-only mode (default: true)
   * @returns {Promise<Object>} Order result
   */
  adapter.placeLimitBuy = (productId, baseAmount, price, options = {}) =>
    placeLimitOrder('BUY', productId, baseAmount, price, options);

  /**
   * Get order status
   * @param {string} orderId - Order ID
   * @returns {Promise<OrderDetails>} Order details
   */
  adapter.getOrder = async (orderId) => {
    const result = await makePrivateRequest('private/get-order-detail', {
      order_id: orderId,
    });

    const order = extractOrderInfo(result);
    if (!order) {
      throw new Error(`No order data returned for order ${orderId}`);
    }

    return normalizeOrderDetail(order, orderId);
  };

  /**
   * Find an order on the exchange by the deterministic client_oid we sent.
   * Resolves an ambiguous placement outcome (#427): get-order-detail accepts
   * client_oid in place of order_id, so this is an authoritative point lookup.
   *
   * Returns null ONLY when Crypto.com positively reports no such order — i.e.
   * the placement never landed and is safe to re-place. Any other lookup
   * failure propagates: "we could not check" must never be read as "it isn't
   * there", which is exactly how a live order gets double-placed.
   * @param {string} clientOrderId - Deterministic client order id we submitted
   * @param {string|null} [_productId] - Unused; the lookup is global by id
   * @returns {Promise<OrderDetails|null>} Normalized order details, or null if absent
   */
  adapter.findOrderByClientOrderId = async (clientOrderId, _productId = null) => {
    if (!clientOrderId) return null;

    const notFound = Symbol('order-not-found');
    const result = await makePrivateRequest('private/get-order-detail', { client_oid: clientOrderId })
      .catch((err) => {
        if (isOrderNotFound(err)) return notFound;
        throw err;
      });

    if (result === notFound) return null;

    // A decoded response that carries no order_id is INCONCLUSIVE, not absent.
    // Throwing keeps the placement unresolved (the caller re-raises rather than
    // re-placing); returning null here would invite a double-place, and
    // adopting it would register the client_oid as if it were an exchange id.
    const order = extractOrderInfo(result);
    if (!order?.order_id) {
      throw new Error(`Crypto.com order lookup for client_oid ${clientOrderId} returned no order id — outcome still unresolved`);
    }

    // A client-id lookup is used to decide whether an ambiguous placement is
    // safe to retry. Missing or malformed execution evidence cannot mean zero:
    // that would release the durable intent for a possibly partial fill.
    const quantityField = Object.prototype.hasOwnProperty.call(order, 'cumulative_quantity')
      ? 'cumulative_quantity'
      : 'filled_quantity';
    const rawFilledQuantity = order[quantityField];
    const validNumericString = typeof rawFilledQuantity === 'string'
      && /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(rawFilledQuantity.trim())
      && Number.isFinite(Number(rawFilledQuantity))
      // A positive decimal smaller than Number's range must not collapse to
      // zero and release the placement intent as though it were unfilled.
      && !(Number(rawFilledQuantity) === 0 && /[1-9]/.test(rawFilledQuantity.trim().split(/[eE]/, 1)[0]));
    if (!((typeof rawFilledQuantity === 'number' && Number.isFinite(rawFilledQuantity)) || validNumericString)
      || Number(rawFilledQuantity) < 0) {
      throw new Error(`Crypto.com order lookup for client_oid ${clientOrderId} returned invalid ${quantityField} — outcome still unresolved`);
    }

    return normalizeOrderDetail({ ...order, cumulative_quantity: rawFilledQuantity }, clientOrderId);
  };

  /**
   * Unwrap the order payload, which the API nests under `order_info`.
   * @param {any} result
   * @returns {any|null}
   */
  const extractOrderInfo = (result) => {
    const order = result?.order_info || result;
    return order && typeof order === 'object' ? order : null;
  };

  /**
   * Normalize a get-order-detail payload into the shared OrderDetails shape.
   * Shared by getOrder and findOrderByClientOrderId so a reconcile lookup never
   * classifies the same order differently than the ordinary poll.
   * @param {any} order - Raw order payload
   * @param {string} fallbackId - Id to report when the payload omits order_id
   * @returns {OrderDetails}
   */
  const normalizeOrderDetail = (order, fallbackId) => {
    const filledQuantity = parseFloat(order.cumulative_quantity ?? order.filled_quantity ?? 0);
    const originalQuantity = parseFloat(order.quantity || order.order_value || 0);
    const avgPrice = parseFloat(order.avg_price || order.filled_price || 0);
    const filledValue = parseFloat(order.cumulative_value || 0) || filledQuantity * avgPrice;

    // Map status.
    //
    // Every order that is off the book MUST normalize to a terminal status
    // (mirrors the Gemini adapter's guard, issue #316): EXPIRED is a
    // documented Crypto.com Exchange v1 order status, and letting it fall
    // through to UNKNOWN means isTerminalStatus()/isCancelledStatus() never
    // fire, cancelPartialFillOrder never confirms terminal, and
    // NON_ADOPTABLE_STATUSES (order-manager.js) doesn't recognize it either,
    // so an expired order gets adopted as if it were still live (issue #682).
    let status = 'UNKNOWN';
    const orderStatus = (order.status || '').toUpperCase();
    if (orderStatus === 'FILLED' || orderStatus === 'COMPLETED') {
      status = 'FILLED';
    } else if (orderStatus === 'CANCELED' || orderStatus === 'CANCELLED' || orderStatus === 'REJECTED') {
      status = 'CANCELLED';
    } else if (orderStatus === 'EXPIRED') {
      status = 'EXPIRED';
    } else if (orderStatus === 'ACTIVE' || orderStatus === 'NEW' || orderStatus === 'PENDING') {
      status = filledQuantity > 0 ? 'PARTIALLY_FILLED' : 'OPEN';
    } else if (orderStatus === 'PARTIALLY_FILLED') {
      status = 'PARTIALLY_FILLED';
    } else if (orderStatus) {
      // Genuinely unrecognised — leave UNKNOWN, but log once so a new
      // exchange status doesn't silently orphan orders the way EXPIRED did.
      logger.warn(`Crypto.com order status not recognized, reporting UNKNOWN: ${orderStatus}`, {
        orderId: order.order_id || fallbackId,
      });
    }

    return {
      orderId: (order.order_id || fallbackId).toString(),
      productId: order.instrument_name || '',
      side: (order.side || '').toUpperCase(),
      status,
      filledSize: filledQuantity,
      filledValue,
      averageFilledPrice: avgPrice,
      completionPercentage: originalQuantity > 0 ? (filledQuantity / originalQuantity) * 100 : 0,
      totalFees: parseFloat(order.cumulative_fee || order.fee || order.total_fee || 0),
      createdTime: order.create_time
        ? new Date(order.create_time).toISOString()
        : new Date().toISOString(),
      clientOrderId: order.client_oid || null,
    };
  };

  /**
   * Get all open orders for a product
   * @param {string} productId - Product ID
   * @returns {Promise<OpenOrder[]>} List of open orders
   */
  adapter.getOpenOrders = async (productId) => {
    const instrument = toCryptocomSymbol(productId);
    const endpoint = 'private/get-open-orders';

    const result = await makePrivateRequest(endpoint, {
      instrument_name: instrument,
    });

    const orders = result?.data;
    if (!Array.isArray(orders)) {
      throw createNetworkError('Crypto.com open orders response is malformed: expected result.data to be an array', endpoint);
    }

    return orders.map(order => {
      // finiteFloat (not a bare `parseFloat(x || 0)`) guards a TRUTHY but
      // non-numeric field too — e.g. quantity: "N/A" — which would otherwise
      // parse to NaN and poison the size subtraction below (issue #684).
      const quantity = finiteFloat(order.quantity || order.order_value);
      const filledQty = finiteFloat(order.cumulative_quantity || order.filled_quantity);
      return {
        orderId: order.order_id?.toString(),
        productId: order.instrument_name,
        side: (order.side || '').toUpperCase(),
        status: filledQty > 0 ? 'PARTIALLY_FILLED' : 'OPEN',
        size: Math.max(0, quantity - filledQty), // Remaining unfilled size, clamped at 0 (issue #684 follow-up)
        originalSize: quantity,
        filledSize: filledQty,
        price: finiteFloat(order.price || order.limit_price),
        createdTime: order.create_time
          ? new Date(order.create_time).toISOString()
          : new Date().toISOString(),
        clientOrderId: order.client_oid || null,
      };
    });
  };

  /**
   * Cancel an order
   * @param {string} orderId - Order ID
   * @returns {Promise<CancelResult>} Cancel result
   */
  adapter.cancelOrder = async (orderId) => {
    await makePrivateRequest('private/cancel-order', {
      order_id: orderId,
    });

    // If no error thrown, cancellation was submitted successfully
    // Note: Crypto.com cancel is async, actual cancellation confirmed via order events
    return { success: true };
  };

  const NS_PER_MS = 1_000_000n;
  const DAY_NS = 24n * 60n * 60n * 1000n * NS_PER_MS;

  /**
   * Create a resumable backward walk of `private/get-trades` over the FIXED
   * nanosecond range [startNs, endNs]. All traversal state — the cursor, the
   * smaller window span after a saturated page, and the
   * trade_id dedup set — lives on this object, so a step that stops on its
   * page budget or on a request failure can be continued later from exactly
   * where it stopped instead of restarting at the newest day (issue #966).
   * @param {{instrument?: string, startNs: bigint, endNs: bigint}} params
   * @returns {import('../../types').CryptocomTradeScan}
   */
  const createTradeScan = ({ instrument, startNs, endNs }) => ({
    instrument,
    startNs,
    endNs,
    cursor: endNs,
    span: null,
    seen: new Set(),
    rawFills: [],
    pages: 0,
    done: endNs <= startNs,
  });

  /**
   * Advance a trade scan by at most `budget.remaining` paced requests,
   * halving any window that saturates the API's 100-row response cap and
   * throwing rather than accepting a bucket still saturated at 1ns. The
   * cursor only moves past a window after that window's below-cap response
   * has been accepted, so a thrown request error leaves the scan resumable
   * with no gap and no duplicate (rows are also deduped by trade_id).
   * @param {import('../../types').CryptocomTradeScan} scan
   * @param {{remaining: number}} budget - page budget for this step; decremented per request
   * @param {Object} [options]
   * @param {AbortSignal} [options.signal] - aborts between requests
   * @param {(scan: import('../../types').CryptocomTradeScan) => void} [options.onPage] - called after each accepted or split page
   * @returns {Promise<boolean>} true when the whole range has been walked; false when the step budget ran out first
   */
  const advanceTradeScan = async (scan, budget, { signal, onPage } = {}) => {
    const endpoint = 'private/get-trades';
    const baseParams = scan.instrument ? { instrument_name: scan.instrument } : {};
    while (scan.cursor > scan.startNs) {
      if (budget.remaining <= 0) return false;
      signal?.throwIfAborted();
      budget.remaining--;
      await waitForTradeRequest();
      signal?.throwIfAborted();
      const remainingNs = scan.cursor - scan.startNs;
      const span = scan.span ?? (remainingNs < DAY_NS ? remainingNs : DAY_NS);
      const ws = scan.cursor - span;
      const result = await makePrivateRequest(endpoint, {
        ...baseParams,
        start_time: String(ws),
        end_time: String(scan.cursor),
        limit: 100,
      });
      const trades = result?.data;
      if (!Array.isArray(trades)) {
        throw createNetworkError('Crypto.com trades response is malformed: expected result.data to be an array', endpoint);
      }
      scan.pages++;
      if (trades.length >= 100) {
        if (span <= 1n) {
          throw Object.assign(new Error(`Crypto.com trade scan is still saturated at 1ns for ${scan.instrument || 'all instruments'} in [${ws}, ${scan.cursor}]; refusing to return incomplete fills`), { incompleteFills: true });
        }
        scan.span = span / 2n;
        onPage?.(scan);
        continue;
      }
      for (const t of trades) {
        const tid = String(t.trade_id);
        if (scan.seen.has(tid)) continue;
        scan.seen.add(tid);
        scan.rawFills.push(t);
      }
      scan.cursor = ws;
      scan.span = null;
      onPage?.(scan);
    }
    scan.done = true;
    return true;
  };

  /**
   * One-shot, fail-closed walk used by `getOrderFills` (bounded to one
   * order's own lifetime). Requests are spaced and capped per call;
   * exhausting the shared budget throws `incompleteFills` rather than
   * returning a partial scan (issues #679, #787). Reconciliation uses the
   * resumable scan directly instead (issue #966).
   * @param {Object} params
   * @param {string} [params.instrument] - instrument_name filter, or every product when omitted
   * @param {bigint} params.startNs - lower bound, nanoseconds
   * @param {bigint} params.endNs - upper bound, nanoseconds
   * @param {{remaining:number}} [params.budget] - shared page budget across fill retries
   * @returns {Promise<any[]>} Raw trade rows in the window, deduped by trade_id
   */
  const walkTrades = async ({ instrument, startNs, endNs, budget = { remaining: TRADE_SCAN_MAX_PAGES } }) => {
    const scan = createTradeScan({ instrument, startNs, endNs });
    const complete = await advanceTradeScan(scan, budget);
    if (!complete) {
      throw Object.assign(new Error(`Crypto.com trade scan exceeded ${TRADE_SCAN_MAX_PAGES} pages; fills may be incomplete`), { incompleteFills: true });
    }
    return scan.rawFills;
  };

  /**
   * A reconciliation page failure worth retrying in place: transport errors,
   * rate limiting and server errors. Auth/validation rejections, saturation
   * (`incompleteFills`) and aborts stay fatal so they remain visible.
   * @param {any} err
   * @returns {boolean}
   */
  const isRetryableScanError = (err) => {
    if (!err || err.incompleteFills || err.name === 'AbortError') return false;
    if (err.status === 'network' || err.status === 429) return true;
    return typeof err.status === 'number' && err.status >= 500;
  };

  /**
   * Get fills for an order.
   *
   * Crypto.com has no per-order trades endpoint. `private/get-trades` returns
   * at most 100 trades and applies an implicit ~24h window when no time range
   * is set — so the naive "fetch recent trades and filter" approach silently
   * drops fills for orders whose partial fills span longer than the window or
   * happen after >100 other trades. That's how the May 2026 CRO partial-fill
   * leak happened (28k CRO across 32 fills on 14 orders went unrecorded).
   *
   * Fix: look up the order to bound the trade scan to its actual lifetime
   * (create_time → update_time, padded), scope by instrument_name, and walk
   * the window (via the shared `walkTrades`) in 24h buckets with halving if a
   * bucket hits the 100-trade cap — throwing rather than accepting a
   * still-saturated bucket. The scan is bounded by the order's own
   * `create_time`, not an artificial lookback cap; page-budget exhaustion
   * fails explicitly for unusually long or dense scans (issues #679, #787).
   *
   * A failed order-detail lookup, or a matched-fill total short of the
   * order's own `cumulative_quantity`, throws `{ incompleteFills: true }`
   * instead of returning a partial set with no error — callers already treat
   * a throw here as retryable (see `ingestNewFillsForOrder`).
   *
   * @param {string} orderId - Order ID
   * @returns {Promise<OrderFill[]>} List of fills
   */
  adapter.getOrderFills = async (orderId) => {
    // Step 1: locate the order so we can bound the scan and verify
    // completeness. A lookup failure means we can do neither — rethrow
    // instead of degrading to a short, instrument-agnostic fallback scan
    // that would silently under-report a fully-filled sell.
    let detail;
    try {
      detail = await makePrivateRequest('private/get-order-detail', { order_id: orderId });
    } catch (err) {
      // Prefix the message on the SAME error object rather than throwing a
      // fresh plain Error — makePrivateRequest attaches `status`/`code`/
      // `responseData` that health-monitor's isAuthDeniedError relies on to
      // route an auth rejection into non-self-healing AUTH_DENIED instead of
      // treating it as a retryable REST error; a new Error() would silently
      // discard that metadata.
      err.message = `Crypto.com getOrderFills: order-detail lookup failed for ${orderId}: ${err.message}`;
      throw err;
    }
    const orderInfo = detail?.order_info || detail || {};
    const instrument = orderInfo.instrument_name;
    const createTime = Number(orderInfo.create_time || 0);
    const updateTime = Number(orderInfo.update_time || 0);
    const cumulativeQuantity = parseFloat(orderInfo.cumulative_quantity || orderInfo.filled_quantity || 0);

    if (!(createTime > 0)) {
      throw new Error(`Crypto.com getOrderFills: order-detail for ${orderId} has no create_time — cannot bound the trade scan`);
    }

    // Keep the upper clock-skew pad even when the exchange is ahead of the host.
    const latestOrderMs = Math.max(updateTime, createTime);
    const windowStartMs = createTime - 60_000;
    const windowEndMs = Math.max(latestOrderMs + 60_000, Math.min(latestOrderMs + 5 * 60_000, Date.now()));

    // Step 2: walk the window, then filter to this order.
    // Step 3: verify the matched fills actually account for everything the
    // exchange says filled — a short sum is the "partial fill" case worth
    // guarding against (distinct from designed holdback, which is computed
    // downstream from the fills this function returns). The most common
    // cause of a short match right after a fill is Crypto.com's own
    // trade-history indexing lag (the fill just landed and
    // private/get-trades hasn't surfaced it yet), which normally clears
    // within a couple of seconds — retry briefly before rejecting. The
    // window itself does not need to move: updateTime already bounds it
    // past the trade's own timestamp, so a retry only needs to re-poll for
    // a record the backend hasn't indexed yet. This matters beyond this
    // call alone: order-executor's polling-based fill detection
    // (checkPendingOrderFills) removes a terminal order from tracking
    // BEFORE invoking its fill callback, so a reject here on a merely
    // transient gap can strand that fill with no automatic retry path.
    // One page budget shared by every retry so a persistently lagging index
    // cannot multiply the per-call request ceiling.
    const budget = { remaining: TRADE_SCAN_MAX_PAGES };
    const matching = await collectOrderFillsWithRetry({
      expected: cumulativeQuantity,
      label: 'Crypto.com',
      orderId,
      sumOf: (t) => parseFloat(t.traded_quantity || t.quantity || 0),
      fetchMatching: async () => {
        const rawTrades = await walkTrades({
          instrument,
          startNs: BigInt(Math.trunc(windowStartMs)) * NS_PER_MS,
          endNs: BigInt(Math.trunc(windowEndMs)) * NS_PER_MS,
          budget,
        });
        return rawTrades.filter(t => String(t.order_id) === String(orderId));
      },
    });

    return matching.map(trade => {
      const price = parseFloat(trade.traded_price || trade.price || 0);
      const size = parseFloat(trade.traded_quantity || trade.quantity || 0);
      const feeAmount = normalizeTradeFee(trade);

      return buildFill({
        tradeId: trade.trade_id?.toString(),
        orderId: trade.order_id?.toString(),
        productId: trade.instrument_name,
        side: (trade.side || '').toUpperCase(),
        price,
        size,
        commission: feeAmount,
        tradeTime: (trade.create_time || trade.trade_time)
          ? new Date(trade.create_time || trade.trade_time).toISOString()
          : new Date().toISOString(),
        liquidityIndicator: trade.liquidity_indicator || 'TAKER',
      });
    });
  };

  /**
   * Fetch and normalize every fill used by the ledger reconciliation tools.
   * Crypto.com's trade endpoint caps responses at 100 rows, so walk backward
   * in daily windows and halve any saturated window before accepting it.
   *
   * The walk runs as a sequence of bounded, paced steps over one fixed
   * [start, now] range (issue #966). A spent step budget means "work
   * remains", not failure: the next step resumes from the same cursor and
   * window span, so histories longer than one step's page budget (64 daily
   * windows) complete instead of failing every time. Transient page failures
   * are retried in place without losing progress; anything else (or too many
   * consecutive failures) rejects, and no partial result is ever returned.
   * @param {string|undefined} productId
   * @param {number} startTimestampMs
   * @param {import('../../types').ReconciliationScanOptions} [options]
   * @returns {Promise<import('../../types').ReconciliationFill[]>}
   */
  adapter.getReconciliationFills = async (productId, startTimestampMs, options = {}) => {
    const {
      signal,
      onProgress,
      stepPages = TRADE_SCAN_MAX_PAGES,
      maxConsecutiveFailures = RECONCILIATION_SCAN_MAX_RETRIES,
    } = options;
    const normalizedProductId = productId || 'BTC_USDT';
    const instrument = toCryptocomSymbol(normalizedProductId);
    const startTimestampNs = BigInt(Math.trunc(startTimestampMs)) * NS_PER_MS;
    const endTimestampNs = BigInt(Date.now()) * NS_PER_MS;
    const scan = createTradeScan({ instrument, startNs: startTimestampNs, endNs: endTimestampNs });
    const totalNs = scan.endNs > scan.startNs ? scan.endNs - scan.startNs : 0n;
    const report = () => {
      if (!onProgress) return;
      const scannedNs = scan.endNs - scan.cursor;
      onProgress({
        pages: scan.pages,
        fills: scan.rawFills.length,
        fraction: totalNs > 0n ? Number((scannedNs * 10_000n) / totalNs) / 10_000 : 1,
        cursorMs: Number(scan.cursor / NS_PER_MS),
        startMs: Number(scan.startNs / NS_PER_MS),
        endMs: Number(scan.endNs / NS_PER_MS),
        done: scan.done,
      });
    };

    const pagesPerStep = Math.max(1, Math.trunc(stepPages) || TRADE_SCAN_MAX_PAGES);
    let failures = 0;
    let pagesAtLastFailure = -1;
    while (!scan.done) {
      try {
        await advanceTradeScan(scan, { remaining: pagesPerStep }, { signal, onPage: report });
      } catch (err) {
        // Only failures with no accepted page in between count as consecutive.
        if (scan.pages > pagesAtLastFailure) failures = 0;
        pagesAtLastFailure = scan.pages;
        if (!isRetryableScanError(err) || signal?.aborted || ++failures > maxConsecutiveFailures) throw err;
        logger.warn(`Crypto.com reconciliation scan page failed; retrying from the same cursor (${failures}/${maxConsecutiveFailures}): ${err.message}`, {
          instrument, pages: scan.pages, error: err.message,
        });
        await awaitAndAccountQueuedTime(defaultSleep(FILL_SCAN_RETRY_DELAY_MS * failures));
      }
    }
    report();
    const rawFills = scan.rawFills;

    const seenTrades = new Set();
    const fills = rawFills.flatMap(raw => {
      const tradeId = String(raw.trade_id || '');
      if (!tradeId || seenTrades.has(tradeId)) return [];
      seenTrades.add(tradeId);
      const price = parseFloat(raw.traded_price || raw.price || 0);
      const size = parseFloat(raw.traded_quantity || raw.quantity || 0);
      const fee = normalizeTradeFee(raw);
      return [{
        tradeId,
        orderId: String(raw.order_id || ''),
        side: String(raw.side || '').toLowerCase(),
        price,
        size,
        quoteAmount: price * size,
        fee,
        feeCurrency: raw.fee_instrument_name || raw.fee_currency || getQuoteCurrency(normalizedProductId),
        timestamp: Number(raw.create_time || raw.trade_time || 0),
        liquidityIndicator: raw.taker_side || raw.liquidity_indicator || 'TAKER',
      }];
    });
    // The request range stops at scan start. The exchange may still be indexing
    // trades up to this bound. Keep it non-enumerable for array consumers.
    Object.defineProperty(fills, 'coveredThrough', { value: Number(scan.endNs / NS_PER_MS) });
    return fills;
  };

  adapter.capabilities.fillReconciliation = true;

  /**
   * Get historical price candles
   * @param {string} productId - Product ID
   * @param {number} start - Start timestamp (seconds)
   * @param {number} end - End timestamp (seconds)
   * @param {string} granularity - Candle granularity
   * @returns {Promise<Candle[]>} Array of candle data
   */
  adapter.getCandles = async (productId, start, end, granularity) => {
    const instrument = toCryptocomSymbol(productId);

    // Map standard granularity to Crypto.com format
    const granularityMap = {
      'ONE_MINUTE': '1m',
      'FIVE_MINUTE': '5m',
      'FIFTEEN_MINUTE': '15m',
      'THIRTY_MINUTE': '30m',
      'ONE_HOUR': '1h',
      'SIX_HOUR': '4h', // Crypto.com doesn't have 6h, use 4h
      'ONE_DAY': '1D',
    };

    // Granularity → seconds per candle, used to size the count parameter
    const granularitySeconds = {
      'ONE_MINUTE': 60,
      'FIVE_MINUTE': 300,
      'FIFTEEN_MINUTE': 900,
      'THIRTY_MINUTE': 1800,
      'ONE_HOUR': 3600,
      'SIX_HOUR': 14400,
      'ONE_DAY': 86400,
    };

    const timeframe = granularityMap[granularity] || '1D';
    const granSec = granularitySeconds[granularity] || 86400;

    // Crypto.com defaults count=25 and caps at 300. Without an explicit
    // count, large windows silently return only the 25 most recent candles
    // — which broke the long-term candle store. Compute a count that fills
    // the requested window, capped at the API's maximum.
    const windowSec = Math.max(0, end - start);
    const requestedCount = Math.min(300, Math.max(1, Math.ceil(windowSec / granSec)));

    const result = await makePublicRequest('public/get-candlestick', {
      instrument_name: instrument,
      timeframe,
      start_ts: start * 1000, // Convert to milliseconds
      end_ts: end * 1000,
      count: requestedCount,
    });

    const candles = result.data || [];

    return candles.map(c => ({
      timestamp: c.t,
      open: parseFloat(c.o),
      high: parseFloat(c.h),
      low: parseFloat(c.l),
      close: parseFloat(c.c),
      volume: parseFloat(c.v),
    }));
  };

  return adapter;
};

module.exports = {
  createCryptocomAdapter,
};
