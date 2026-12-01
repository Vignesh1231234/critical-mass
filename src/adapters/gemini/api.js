// @ts-check
const path = require('path');
const crypto = require('crypto');
const { getRestAuthHeaders } = require('./auth');
const {
  createBaseAdapter, createAmbiguousPlacementError, defaultSleep, awaitAndAccountQueuedTime,
  collectOrderFillsWithRetry, isUsableOrderId, buildFill, createPriceUnavailableError,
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
 * @typedef {import('../../types').LimitBuyResult} LimitBuyResult
 * @typedef {import('../../types').OrderDetails} OrderDetails
 * @typedef {import('../../types').OpenOrder} OpenOrder
 * @typedef {import('../../types').CancelResult} CancelResult
 * @typedef {import('../../types').OrderFill} OrderFill
 * @typedef {import('../../types').Candle} Candle
 * @typedef {import('../../types').ApiCredentials} ApiCredentials
 * @typedef {import('../../types').ExchangeAdapter} ExchangeAdapter
 */

const REST_BASE_URL = 'https://api.gemini.com';

// Gemini private REST limit is ~5 req/s. Spacing every 200ms keeps a reconcile
// burst (order/status × N + balances + mytrades) from tripping the rate limiter
// and 429-failing the heartbeat — the call that keeps resting orders alive
// (issue #193). Spacing is plain FIFO, not priority: the heartbeat can queue
// behind a burst, but the worst-case delay (~N×200ms) is negligible against
// both the 60s heartbeat cadence and Gemini's ~5-min order-cancel window.
const REST_MIN_INTERVAL_MS = 200;
const RATE_LIMIT_MAX_RETRIES = 2;   // attempts beyond the first, on HTTP 429 only
const RATE_LIMIT_BACKOFF_MS = 500;  // linear: 500ms, 1000ms

// The only endpoint that can create an order. A transport or response-decoding
// failure here is AMBIGUOUS (Gemini may already hold the order), so it surfaces
// as an unknown outcome carrying the client_order_id instead of a plain network
// error that a caller would read as "it never happened". (#427)
const ORDER_PLACEMENT_ENDPOINT = '/v1/order/new';

/**
 * Build a self-spacing gate that serializes callers to at most one request per
 * `minIntervalMs`. Each caller atomically reserves the next slot (no await
 * between reading and bumping `nextSlot`, so concurrent callers can't collide).
 * Returns the wait promise ONLY when a delay is needed, else `null` — so a
 * caller with an open slot proceeds synchronously (no microtask deferral of the
 * subsequent request). Pure aside from the injected clock/sleep.
 * @param {{minIntervalMs:number, now?:()=>number, sleep?:(ms:number)=>Promise<void>}} opts
 * @returns {()=>(Promise<void>|null)} acquire — await its result before each rate-limited request
 */
const createRestThrottle = ({ minIntervalMs, now = Date.now, sleep = defaultSleep } = {}) => {
  let nextSlot = 0;
  return () => {
    const current = now();
    const wait = Math.max(0, nextSlot - current);
    nextSlot = Math.max(current, nextSlot) + minIntervalMs;
    return wait > 0 ? sleep(wait) : null;
  };
};

/**
 * Whether an HTTP error should be retried. Only a 429 (rate limit) qualifies,
 * and only while attempts remain. Callers that place orders disable retry via
 * `retryRateLimit: false` (see makeRestRequest) — this predicate just decides
 * the 429-and-attempt-budget part.
 * @param {number} status
 * @param {number} attempt - zero-based attempt index already performed
 * @param {number} maxRetries
 * @returns {boolean}
 */
const isRetryableRateLimit = (status, attempt, maxRetries) =>
  status === 429 && attempt < maxRetries;

/**
 * Create a Gemini adapter instance
 * @param {string|null} [keysPath] - Path to keys file (defaults to data/gemini-keys.json)
 * @param {{sleep?: (ms: number) => Promise<void>}} [options] - Adapter options; `sleep` overrides the 429 retry backoff delay and defaults to the production sleep.
 * @returns {ExchangeAdapter} Gemini adapter with all required methods
 */
const createGeminiAdapter = (keysPath = null, { sleep = defaultSleep } = {}) => {
  // Resolve keys path
  const resolvedKeysPath = keysPath || path.join(DATA_DIR, 'gemini-keys.json');

  // Start with base adapter
  const adapter = createBaseAdapter('gemini');
  const logger = createContextLogger({ exchange: 'gemini' });

  // Serializes all private REST calls to ~5 req/s (issue #193).
  const acquireRestSlot = createRestThrottle({ minIntervalMs: REST_MIN_INTERVAL_MS });

  const keyLoader = createKeyFileLoader({
    keysPath: resolvedKeysPath,
    label: 'Gemini',
    validate: validateStandardExchangeKeys,
    pick: (keys) => ({ apiKey: keys.apiKey || keys.key, apiSecret: keys.apiSecret || keys.secret }),
    requiredMessage: 'Invalid API keys. Both API key and secret are required.',
  });
  adapter.hasValidKeys = keyLoader.hasValidKeys;
  adapter.loadCredentials = keyLoader.loadCredentials;

  /**
   * Gemini's "this order does not exist" signal: HTTP 404, or a reason code of
   * OrderNotFound on any status. Anything else is an inconclusive lookup.
   * @param {any} err
   * @returns {boolean}
   */
  const isOrderNotFound = (err) =>
    err?.status === 404 || /ordernotfound/i.test(err?.responseData?.reason ?? '');

  /**
   * Make authenticated REST request to Gemini API
   * Preserves large order IDs (exceeding JavaScript's MAX_SAFE_INTEGER) as strings
   * @param {string} endpoint - API endpoint (e.g., '/v1/balances')
   * @param {Object} [payload] - Request payload
   * @returns {Promise<any>} API response
   */
  const makeRestRequest = async (endpoint, payload = {}, opts = {}) => {
    // retryRateLimit defaults true. Order placement (/v1/order/new) opts OUT:
    // blind-retrying it on a 429 could double-place if the 429 originated from
    // an intermediary AFTER the order reached the matching engine (Gemini does
    // not dedupe by client_order_id). A missed placement is cheap — the engine
    // re-places on the next cycle — so order/new fails fast instead.
    const retryRateLimit = opts.retryRateLimit !== false;
    // attempt is zero-based; we may retry on 429 up to RATE_LIMIT_MAX_RETRIES.
    // Credentials/headers are regenerated per attempt so the nonce strictly
    // increases (Gemini rejects a reused/stale nonce).
    for (let attempt = 0; ; attempt++) {
      const slotWait = acquireRestSlot();
      // Preserve the original "no wait needed → no await at all" fast path:
      // an unconditional `await awaitAndAccountQueuedTime(slotWait)` would
      // add a microtask tick even when slotWait is null, which desyncs
      // callers (e.g. the heartbeat refcount tests) that assert immediately
      // after a call that expects to land synchronously when no throttle
      // wait is needed.
      if (slotWait) await awaitAndAccountQueuedTime(slotWait);
      const { apiKey, apiSecret } = adapter.loadCredentials();
      const headers = getRestAuthHeaders(apiKey, apiSecret, endpoint, payload);

      let response;
      let rawText;
      try {
        ({ response, rawText } = await withAbortTimeout(async (signal) => {
          const res = await fetch(`${REST_BASE_URL}${endpoint}`, {
            method: 'POST',
            headers,
            signal,
          });
          // Preserve big integers as strings using regex before JSON parse
          return { response: res, rawText: await res.text() };
        }));
      } catch (err) {
        // Network errors are NOT retried: the request may have reached the
        // matching engine, so a blind retry could double-place an order.
        // Placement specifically must not degrade to a plain network error —
        // its outcome is unknown and must stay reconcilable by client_order_id.
        if (endpoint === ORDER_PLACEMENT_ENDPOINT) {
          throw createAmbiguousPlacementError('Gemini', `POST ${endpoint}`, payload?.client_order_id, err.message);
        }
        throw createNetworkError(`Gemini API network: ${describeTransportError(err)}`, `POST ${endpoint}`, err);
      }

      if (!response.ok) {
        // A 5xx may originate after the order reached the matching engine.
        // Keep the sent id reconcilable; never retry the POST blindly.
        if (endpoint === ORDER_PLACEMENT_ENDPOINT && response.status >= 500) {
          throw createAmbiguousPlacementError('Gemini', `POST ${endpoint}`, payload?.client_order_id, `HTTP ${response.status}`);
        }
        if (retryRateLimit && isRetryableRateLimit(response.status, attempt, RATE_LIMIT_MAX_RETRIES)) {
          await awaitAndAccountQueuedTime(sleep(RATE_LIMIT_BACKOFF_MS * (attempt + 1)));
          continue;
        }
        let errData;
        try { errData = JSON.parse(rawText); } catch { errData = {}; }
        const detail = errData.reason || errData.message || '';
        const cleanError = new Error(`Gemini API ${response.status}: ${response.statusText}${detail ? ` (${detail})` : ''}`);
        cleanError.status = response.status;
        cleanError.endpoint = `POST ${endpoint}`;
        cleanError.responseData = errData;
        cleanError.orderNotFound = isOrderNotFound(cleanError);
        throw cleanError;
      }

      const preserved = rawText.replace(/"(order_id|tid)":\s*(\d{15,})/g, '"$1":"$2"');
      const requestEndpoint = `POST ${endpoint}`;
      let acknowledgement;
      try {
        acknowledgement = JSON.parse(preserved);
      } catch (err) {
        // An unreadable placement acknowledgement leaves the order outcome unknown.
        if (endpoint === ORDER_PLACEMENT_ENDPOINT) {
          throw createAmbiguousPlacementError('Gemini', requestEndpoint, payload?.client_order_id, `undecodable response: ${err.message}`);
        }
        throw createNetworkError(`Gemini API undecodable response on ${requestEndpoint}: ${err.message}`, requestEndpoint, err);
      }
      if (endpoint !== ORDER_PLACEMENT_ENDPOINT) return acknowledgement;

      const rejected = acknowledgement?.result === 'error' &&
        typeof acknowledgement.reason === 'string' && acknowledgement.reason.trim().length > 0;
      const cancelled = acknowledgement?.is_cancelled;
      const validCancellationFlag = cancelled === undefined || typeof cancelled === 'boolean';
      const executed = acknowledgement?.executed_amount;
      const confirmedCancellation = acknowledgement?.is_cancelled !== true ||
        (((typeof executed === 'string' && executed.trim().length > 0) || typeof executed === 'number') &&
          Number.isFinite(Number(executed)) && Number(executed) >= 0);
      // An identified IOC cancellation still needs a known fill amount: a
      // missing/invalid amount cannot establish that no money moved.
      if (!rejected && (!isUsableOrderId(acknowledgement?.order_id) || !validCancellationFlag || !confirmedCancellation)) {
        throw createAmbiguousPlacementError('Gemini', `POST ${endpoint}`, payload?.client_order_id, 'malformed order acknowledgement');
      }
      return acknowledgement;
    }
  };

  /**
   * Make public REST request (no auth)
   * @param {string} endpoint - API endpoint
   * @returns {Promise<any>} API response
   */
  const makePublicRequest = async (endpoint) => {
    try {
      return await withAbortTimeout(async (signal) => {
        const response = await fetch(`${REST_BASE_URL}${endpoint}`, { signal });
        if (!response.ok) {
          throw Object.assign(new Error(`Gemini API ${response.status}: ${response.statusText}`), {
            status: response.status,
            endpoint,
          });
        }
        return response.json();
      });
    } catch (err) {
      if (typeof err.status === 'number') throw err;
      throw createPublicNetworkError('Gemini', endpoint, err);
    }
  };

  /**
   * Convert product ID to Gemini symbol format
   * Coinbase: BTC-USDC -> Gemini: btcusd (lowercase, no dash)
   * @param {string} productId - Product ID in standard format
   * @returns {string} Gemini symbol
   */
  const toGeminiSymbol = (productId) => {
    // Handle common conversions
    const symbol = productId.toLowerCase().replace('-', '');
    // USDC on Gemini might be different
    return symbol.replace('usdc', 'usd');
  };

  /**
   * Get account balance for a specific currency
   * @param {string} currency - Currency code (e.g., 'USD', 'BTC')
   * @returns {Promise<AccountBalance>}
   */
  adapter.getAccountBalance = async (currency) => {
    // Map USDC to USD for Gemini
    const geminiCurrency = currency.toUpperCase() === 'USDC' ? 'USD' : currency.toUpperCase();

    const balances = await makeRestRequest('/v1/balances');

    const account = balances.find(b => b.currency.toUpperCase() === geminiCurrency);

    if (!account) {
      return { available: 0, hold: 0, total: 0 };
    }

    const available = parseFloat(account.available || 0);
    const total = parseFloat(account.amount || 0);
    const hold = total - available;

    return { available, hold, total };
  };

  /**
   * Get current price for a product
   * @param {string} productId - Product ID (e.g., 'BTC-USD' or 'BTCUSD')
   * @returns {Promise<number>} Current price
   */
  adapter.getCurrentPrice = async (productId) => {
    const symbol = toGeminiSymbol(productId);
    const ticker = await makePublicRequest(`/v1/pubticker/${symbol}`);
    const price = parseFloat(ticker?.last);
    if (!Number.isFinite(price) || price <= 0) {
      throw createPriceUnavailableError('gemini', productId, ticker?.last);
    }
    return price;
  };

  /**
   * Get current bid/ask for a product
   * @param {string} productId - Product ID (e.g., 'BTC-USD' or 'BTCUSD')
   * @returns {Promise<{bid: number, ask: number}>} Bid and ask prices
   */
  adapter.getBidAsk = async (productId) => {
    const symbol = toGeminiSymbol(productId);
    const ticker = await makePublicRequest(`/v1/pubticker/${symbol}`);
    return {
      bid: parseFloat(ticker.bid),
      ask: parseFloat(ticker.ask),
    };
  };

  /**
   * Get product details
   * @param {string} productId - Product ID
   * @returns {Promise<ProductDetails>} Product details
   */
  adapter.getProductDetails = async (productId) => {
    const symbol = toGeminiSymbol(productId);
    const details = await makePublicRequest(`/v1/symbols/details/${symbol}`);
    // Limit placements only need the increments; a ticker without a usable
    // price must not block them, so it is reported as null here and rejected
    // by the one caller that prices off it (placeMarketBuy).
    const price = await adapter.getCurrentPrice(productId).catch((err) => {
      if (err?.code === 'PRICE_UNAVAILABLE') return null;
      throw err;
    });

    return {
      baseIncrement: details.tick_size?.toString() || '0.00000001',
      quoteIncrement: details.quote_increment?.toString() || '0.01',
      baseMinSize: details.min_order_size?.toString() || '0.00001',
      quoteMinSize: (parseFloat(details.min_order_size || 0.00001) * price).toString(),
      price,
    };
  };

  /**
   * Place a market buy order
   * Gemini doesn't have true market orders, so we use IOC limit at slightly above market
   * @param {string} productId - Product ID
   * @param {number} quoteAmount - Amount in quote currency to spend
   * @param {{clientOrderId?: string}} [options] - Client order id to send (random when omitted)
   * @returns {Promise<MarketBuyResult>} Order result
   */
  adapter.placeMarketBuy = async (productId, quoteAmount, options = {}) => {
    const symbol = toGeminiSymbol(productId);
    const clientOrderId = options.clientOrderId || crypto.randomUUID().replace(/-/g, '');

    // Fetch product details so amount/price honor the symbol's tick sizes.
    // Gemini rejects (InvalidQuantity/InvalidPrice) any value finer than the
    // symbol's tick, so an un-floored amount like 0.03980002 fails on every
    // non-1e-8-tick symbol. Mirror the limit paths' floorToIncrement rounding
    // and min-size guard rather than the old hardcoded toFixed(8)/toFixed(2).
    // (issue #208B)
    const product = await adapter.getProductDetails(productId);
    const currentPrice = product.price;
    if (!(currentPrice > 0)) throw createPriceUnavailableError('gemini', productId, currentPrice);
    const baseIncrement = parseFloat(product.baseIncrement);
    const quoteIncrement = parseFloat(product.quoteIncrement);
    const baseDecimals = incrementToDecimals(product.baseIncrement);
    const quoteDecimals = incrementToDecimals(product.quoteIncrement);

    // Aggressive IOC limit above market to simulate a market buy.
    const slippagePrice = currentPrice * 1.005; // 0.5% slippage allowance
    const roundedPrice = floorToIncrement(slippagePrice, quoteIncrement);
    const roundedAmount = floorToIncrement(quoteAmount / slippagePrice, baseIncrement);

    const baseMinSize = parseFloat(product.baseMinSize) || baseIncrement;
    if (roundedAmount < baseMinSize) {
      return {
        orderId: '',
        clientOrderId,
        success: false,
        errorMessage: `Order quantity ${quoteAmount / slippagePrice} rounds to ${roundedAmount}, below minimum ${baseMinSize}`,
        filledSize: 0,
        filledPrice: 0,
      };
    }

    const orderPayload = {
      symbol,
      amount: roundedAmount.toFixed(baseDecimals),
      price: roundedPrice.toFixed(quoteDecimals),
      side: 'buy',
      type: 'exchange limit',
      client_order_id: clientOrderId,
      options: ['immediate-or-cancel'], // IOC to simulate market order
    };

    const result = await makeRestRequest('/v1/order/new', orderPayload, { retryRateLimit: false });

    // An IOC that fills partially before the remainder is cancelled comes back
    // is_cancelled:true WITH executed_amount > 0. Treat any real execution as a
    // success and report the actual filled size/price, so the caller records
    // the money that moved instead of throwing it away as a total failure —
    // the "money moved, engine recorded nothing" leak class. (issue #208A)
    const filledSize = parseFloat(result.executed_amount || 0);
    const filledPrice = parseFloat(result.avg_execution_price || 0);
    const success = !!result.order_id && (!result.is_cancelled || filledSize > 0);

    return {
      orderId: result.order_id,
      clientOrderId,
      success,
      filledSize,
      filledPrice,
      errorMessage: success
        ? (result.is_cancelled ? `Partially filled ${filledSize}; IOC remainder cancelled` : null)
        : (result.reason || (result.is_cancelled ? 'Order was cancelled' : null)),
    };
  };

  /**
   * Place a limit buy or sell order through Gemini's shared order/new shape.
   * @param {'buy'|'sell'} side
   * @param {string} productId
   * @param {number} baseAmount
   * @param {number} price
   * @param {{postOnly?: boolean, clientOrderId?: string}} [options]
   * @returns {Promise<LimitSellResult|LimitBuyResult>}
   */
  const placeLimitOrder = async (side, productId, baseAmount, price, options = {}) => {
    const symbol = toGeminiSymbol(productId);
    // A caller-supplied id makes the placement reconcilable from its own
    // durable record (manual recovery buys, issue #1058).
    const clientOrderId = options.clientOrderId || crypto.randomUUID().replace(/-/g, '');
    const postOnly = options.postOnly !== false; // Default to true

    // Get product details for proper rounding
    const product = await adapter.getProductDetails(productId);
    const baseIncrement = parseFloat(product.baseIncrement);
    const quoteIncrement = parseFloat(product.quoteIncrement);
    const baseDecimals = incrementToDecimals(product.baseIncrement);
    const quoteDecimals = incrementToDecimals(product.quoteIncrement);

    const roundedAmount = floorToIncrement(baseAmount, baseIncrement);
    const roundedPrice = floorToIncrement(price, quoteIncrement);

    const baseMinSize = parseFloat(product.baseMinSize) || baseIncrement;
    if (roundedAmount < baseMinSize) {
      return {
        orderId: '',
        clientOrderId,
        success: false,
        errorMessage: `Order quantity ${baseAmount} rounds to ${roundedAmount}, below minimum ${baseMinSize}`,
        baseSize: roundedAmount,
        limitPrice: roundedPrice,
      };
    }

    const orderPayload = {
      symbol,
      amount: roundedAmount.toFixed(baseDecimals),
      price: roundedPrice.toFixed(quoteDecimals),
      side,
      type: 'exchange limit',
      client_order_id: clientOrderId,
      options: postOnly ? ['maker-or-cancel'] : [],
    };

    const result = await makeRestRequest('/v1/order/new', orderPayload, { retryRateLimit: false });

    const success = !result.is_cancelled && result.order_id;

    return {
      orderId: result.order_id,
      clientOrderId,
      success,
      errorMessage: result.reason || (result.is_cancelled ? 'Order was cancelled (maker-or-cancel rejected)' : null),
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
    placeLimitOrder('sell', productId, baseAmount, price, options);

  /**
   * Place a post-only limit buy order (maker-prefer)
   * @param {string} productId - Product ID
   * @param {number} baseAmount - Amount of base currency to buy
   * @param {number} price - Limit price in quote currency
   * @param {Object} [options] - Order options
   * @param {boolean} [options.postOnly] - Whether to use post-only mode (default: true)
   * @returns {Promise<LimitBuyResult>} Order result
   */
  adapter.placeLimitBuy = (productId, baseAmount, price, options = {}) =>
    placeLimitOrder('buy', productId, baseAmount, price, options);

  /**
   * Normalize a /v1/order/status response into the shared OrderDetails shape.
   * Shared by getOrder and findOrderByClientOrderId so both lookups classify
   * status identically — a reconcile must not see a different verdict than the
   * ordinary poll for the same order.
   * @param {any} result - Raw order/status payload
   * @returns {OrderDetails}
   */
  const normalizeOrderStatus = (result) => {
    const executedAmount = parseFloat(result.executed_amount || 0);
    const originalAmount = parseFloat(result.original_amount || 0);
    const avgPrice = parseFloat(result.avg_execution_price || 0);

    // Map Gemini status to standard format.
    //
    // Every order that is off the book MUST normalize to a terminal status.
    // `cancelPartialFillOrder` (regime-engine) only removes a partial sell's
    // tracking once getOrder reports FILLED/CANCELLED/EXPIRED/FAILED, so a
    // closed order that fell through to 'UNKNOWN' could never be reconciled:
    // handleOrderFill would throw on every reconcile tick forever, the partial
    // fill would never be ingested, and the body would never be reprotected
    // (issue #316).
    //
    // FILLED additionally requires a positive original_amount. Without that
    // guard a response missing the field reads `0 >= 0` and reports a FILLED
    // order with filledSize 0 — a false terminal fill that the reconcile loop's
    // isFilledStatus() branch would act on.
    let status;
    if (result.is_cancelled) {
      status = 'CANCELLED';
    } else if (result.is_live) {
      status = executedAmount > 0 ? 'PARTIALLY_FILLED' : 'OPEN';
    } else if (result.is_live === false) {
      // Positively off the book and not flagged cancelled. A fill needs a real
      // original_amount to compare against; anything short of it is terminal
      // but NOT a fill.
      status = originalAmount > 0 && executedAmount >= originalAmount ? 'FILLED' : 'EXPIRED';
    } else {
      // is_live absent/unparseable: we have no evidence either way, so do not
      // fabricate a terminal verdict. Callers retain tracking and retry.
      status = 'UNKNOWN';
    }

    return {
      orderId: result.order_id?.toString(),
      productId: result.symbol,
      side: result.side?.toUpperCase(),
      status,
      filledSize: executedAmount,
      filledValue: executedAmount * avgPrice,
      averageFilledPrice: avgPrice,
      completionPercentage: originalAmount > 0 ? (executedAmount / originalAmount) * 100 : 0,
      totalFees: 0, // Gemini fees are deducted from proceeds, need to calculate separately
      createdTime: new Date(result.timestampms).toISOString(),
      clientOrderId: result.client_order_id || null,
    };
  };

  /**
   * Get order status
   * @param {string} orderId - Order ID (kept as string to preserve precision for large IDs)
   * @returns {Promise<OrderDetails>} Order details
   */
  adapter.getOrder = async (orderId) => {
    // Gemini order IDs can exceed JavaScript's MAX_SAFE_INTEGER
    // Pass as number but let JSON serialization handle it
    const result = await makeRestRequest('/v1/order/status', { order_id: orderId });
    return normalizeOrderStatus(result);
  };

  /**
   * Find an order on the exchange by the deterministic client_order_id we sent.
   * Resolves an ambiguous placement outcome (#427): Gemini's order/status
   * endpoint accepts client_order_id in place of order_id, so this is an
   * authoritative point lookup rather than a scan of recent history.
   *
   * Returns null ONLY when Gemini positively reports the order does not exist —
   * i.e. the placement never landed and is safe to re-place. Any other lookup
   * failure propagates: "we could not check" must never be read as "it isn't
   * there", which is exactly how a live order gets double-placed.
   * @param {string} clientOrderId - Deterministic client order id we submitted
   * @param {string|null} [productId] - Optional product identity check
   * @returns {Promise<OrderDetails|null>} Normalized order details, or null if absent
   */
  adapter.findOrderByClientOrderId = async (clientOrderId, productId = null) => {
    if (!clientOrderId) return null;

    const notFound = Symbol('order-not-found');
    let result = await makeRestRequest('/v1/order/status', { client_order_id: clientOrderId })
      .catch((err) => {
        if (isOrderNotFound(err)) return notFound;
        throw err;
      });

    if (result === notFound) return null;

    // Client-id lookups return an array in production. Select only an exact,
    // unique match; an empty or ambiguous array is not proof of absence.
    if (Array.isArray(result)) {
      const matches = result.filter(order => order?.client_order_id === clientOrderId);
      if (matches.length !== 1) {
        throw new Error(`Gemini client order lookup returned ${matches.length} matching orders — outcome still unresolved`);
      }
      result = matches[0];
    }
    if ((result?.client_order_id && result.client_order_id !== clientOrderId)
      || (productId && result?.symbol && result.symbol.toLowerCase() !== toGeminiSymbol(productId))) {
      throw new Error('Gemini client order lookup returned a different order — outcome still unresolved');
    }

    // A decoded response that carries no order_id is INCONCLUSIVE, not absent.
    // Throwing keeps the placement unresolved (the caller re-raises rather than
    // re-placing); returning null here would invite a double-place, and
    // adopting it would register an undefined order id into pending tracking.
    if (!result?.order_id) {
      throw new Error(`Gemini order lookup for client_order_id ${clientOrderId} returned no order id — outcome still unresolved`);
    }

    if (result.executed_amount == null || String(result.executed_amount).trim() === ''
      || !Number.isFinite(Number(result.executed_amount)) || Number(result.executed_amount) < 0) {
      throw new Error('Gemini client order lookup returned no valid fill amount — outcome still unresolved');
    }
    return normalizeOrderStatus(result);
  };

  /**
   * Get all open orders for a product
   * @param {string} productId - Product ID
   * @returns {Promise<OpenOrder[]>} List of open orders
   */
  adapter.getOpenOrders = async (productId) => {
    const orders = await makeRestRequest('/v1/orders');

    return orders
      .filter(order => toGeminiSymbol(productId) === order.symbol.toLowerCase())
      .map(order => {
        // finiteFloat (not a bare `parseFloat(x || 0)`) guards a TRUTHY but
        // non-numeric field too — e.g. original_amount: "N/A" — which would
        // otherwise parse to NaN and poison the fallback subtraction below.
        const originalSize = finiteFloat(order.original_amount);
        const filledSize = finiteFloat(order.executed_amount);
        // Gemini's /v1/orders response carries remaining_amount directly when
        // present; fall back to originalSize - filledSize so a payload that
        // omits it — or an older API shape — still yields a real number.
        // NaN would defeat this exact fix: the orphan-sell detector's
        // `o.size > 0` check treats `NaN > 0` as false, same as `undefined >
        // 0`, so Gemini's untracked-sell warning would silently never fire
        // (issue #684). Validate the parsed value is finite, not just that
        // the raw field is non-null — a present-but-unparseable value (e.g.
        // "", "N/A") would otherwise take this branch and still yield NaN.
        const remainingParsed = parseFloat(order.remaining_amount);
        // Clamp the fallback at zero too, same as Coinbase's getOpenOrders —
        // a payload missing/unparseable original_amount can leave
        // originalSize at its 0 fallback while executed_amount is still
        // reported nonzero, which would otherwise go negative.
        const size = Number.isFinite(remainingParsed)
          ? remainingParsed
          : Math.max(0, originalSize - filledSize);
        return {
          orderId: order.order_id?.toString(),
          productId: order.symbol,
          side: order.side?.toUpperCase(),
          status: order.is_live ? 'OPEN' : 'CLOSED',
          size,
          originalSize,
          price: finiteFloat(order.price),
          filledSize,
          createdTime: new Date(order.timestampms).toISOString(),
          clientOrderId: order.client_order_id || null,
        };
      });
  };

  /**
   * Cancel an order
   * @param {string} orderId - Order ID (kept as string to preserve precision for large IDs)
   * @returns {Promise<CancelResult>} Cancel result
   */
  adapter.cancelOrder = async (orderId) => {
    const result = await makeRestRequest('/v1/order/cancel', { order_id: orderId });

    return {
      success: result.is_cancelled === true,
    };
  };

  /**
   * Walk /v1/mytrades forward from a timestamp, paginating past the
   * per-request trade cap and stitching slices so the whole [since, now]
   * window is reachable even when it holds far more than one page of trades.
   * @param {string|null} symbol - Gemini symbol (e.g., 'ethusd'), or null for all symbols
   * @param {number} sinceTimestampMs - Start timestamp in milliseconds
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<Array>} Raw trade rows since the timestamp (deduped by tid)
   */
  const fetchTradesSince = async (symbol, sinceTimestampMs, { signal } = {}) => {
    const PAGE_SIZE = 500;

    // /v1/mytrades treats `timestamp` as a SINCE lower bound and, when more
    // than limit_trades match, returns the OLDEST limit_trades at-or-after it
    // (the page is rendered most-recent-first, which originally looked like a
    // "newest page", but live-probing 2026-06-11 with limit=1/5/50 against a
    // fixed early `since` showed the OLDEST trade is always retained while the
    // newest edge grows with the limit — i.e. the cap drops the NEWEST overflow,
    // not the oldest). symbol omitted (null) → all-symbol scan (also
    // live-verified: HTTP 200, trades across all symbols).
    //
    // Because the cap keeps the oldest matches, a forward-advancing `since`
    // cursor is the correct pagination idiom (Gemini has no upper-bound/
    // older-than param, but it doesn't need one here): each full page tells us
    // the newest timestamp it reached, and re-requesting with `since` set to
    // that timestamp walks forward into the next slice. The boundary trade(s)
    // at exactly that second reappear and are dropped by tid dedup. This
    // reaches EVERY trade in [since, now], so >500-fill orders are no longer
    // truncated (issue #130).
    const symbolLabel = symbol || 'all-symbols';
    const byTid = new Map();
    let sinceMs = sinceTimestampMs;
    let prevNewestMs = -1;

    // Each full page must advance `since` past at least one trade, so a finite
    // window yields finite pages. Cap iterations anyway to guarantee
    // termination against a pathological response.
    const MAX_PAGES = 10000;
    // Set only when the window was read to its end; an unreachable same-second
    // cluster or an exhausted page cap leaves the result incomplete.
    let complete = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      signal?.throwIfAborted();
      const params = { limit_trades: PAGE_SIZE, timestamp: Math.floor(sinceMs / 1000) };
      if (symbol) params.symbol = symbol;
      const trades = await makeRestRequest('/v1/mytrades', params);

      // Only a real empty array is an empty page; any other body leaves the scan incomplete.
      if (!Array.isArray(trades)) break;
      if (trades.length === 0) { complete = true; break; }

      let newestMs = -1;
      for (const trade of trades) {
        // tid is a big-int string (preserved by makeRestRequest); never Number() it.
        const tid = trade.tid?.toString();
        if (tid !== undefined && !byTid.has(tid)) byTid.set(tid, trade);
        const ts = Number(trade.timestampms || 0);
        if (ts > newestMs) newestMs = ts;
      }

      // Partial page → the whole window is covered, we're done.
      if (trades.length < PAGE_SIZE) { complete = true; break; }

      // Full page. Advance `since` to the newest timestamp reached so the next
      // slice starts where this one ended (boundary trades dedup by tid).
      if (newestMs <= sinceMs && newestMs === prevNewestMs) {
        // No forward progress is possible — >PAGE_SIZE trades share the same
        // second AND we already requested that second. Gemini's `timestamp` is
        // second-granular with no sub-second/older-than cursor, so the newest
        // of that same-second cluster is genuinely unreachable. Surface it
        // rather than loop forever.
        logger.warn(`⚠️ [gemini] mytrades has >${PAGE_SIZE} trades at the same second for ${symbolLabel} (${new Date(newestMs).toISOString()}); the newest of that cluster is unreachable via Gemini's API — fill recovery may be incomplete`, {
          symbol: symbol || undefined,
          pageSize: PAGE_SIZE,
          newestTimestamp: new Date(newestMs).toISOString(),
        });
        break;
      }
      prevNewestMs = newestMs;
      sinceMs = newestMs;
    }

    const result = Array.from(byTid.values());
    // Callers that must prove a fill is absent (placement-evidence) check this;
    // non-enumerable so the array still compares and serializes as before.
    if (!complete) Object.defineProperty(result, 'incomplete', { value: true });
    return result;
  };

  /**
   * Get fills for an order.
   * Gemini includes fees in the trade response.
   *
   * Gemini has no per-order trades endpoint — fills are synthesized from
   * /v1/mytrades. The old implementation hardcoded symbol 'btcusd' and the
   * most recent 100 trades with no time bound, so non-BTC funds always got
   * [] (fees lost, offline TP recovery corrupted) and even BTC orders became
   * unfindable once 100 newer trades occurred — the same failure mode as the
   * May 2026 Crypto.com CRO partial-fill leak (cryptocom/api.js getOrderFills).
   *
   * Fix (mirrors the Crypto.com approach): look up the order to learn its
   * symbol and creation time, then walk /v1/mytrades forward from that time
   * with pagination so fills are found regardless of product or trade volume.
   *
   * A failed order-status lookup, or a matched-fill total short of the
   * order's own `executed_amount`, throws `{ incompleteFills: true }` instead
   * of returning a partial set with no error (issue #679) — callers already
   * treat a throw here as retryable (see `ingestNewFillsForOrder`).
   * @param {string} orderId - Order ID
   * @returns {Promise<OrderFill[]>} List of fills
   */
  adapter.getOrderFills = async (orderId) => {
    // Step 1: locate the order so the trade scan uses the right symbol and
    // is bounded to the order's actual lifetime, and so completeness can be
    // verified against Gemini's own executed_amount. A lookup failure means
    // we can do neither — rethrow instead of degrading to a fixed 1h/
    // all-symbol scan that would silently under-report a fully-filled sell.
    let order;
    try {
      order = await makeRestRequest('/v1/order/status', { order_id: orderId });
    } catch (err) {
      // Prefix the message on the SAME error object rather than throwing a
      // fresh plain Error — makeRestRequest attaches `status`/`responseData`
      // that health-monitor's isAuthDeniedError relies on to route an auth
      // rejection into non-self-healing AUTH_DENIED instead of treating it
      // as a retryable REST error; a new Error() would silently discard
      // that metadata.
      err.message = `[gemini] getOrderFills: order-status lookup failed for ${orderId}: ${err.message}`;
      throw err;
    }
    const symbol = order?.symbol ? order.symbol.toLowerCase() : null;
    const createdMs = Number(order?.timestampms || (order?.timestamp ? Number(order.timestamp) * 1000 : 0));
    const sinceMs = createdMs > 0 ? createdMs - 60000 : Date.now() - 60 * 60 * 1000; // 60s pad, or last hour/all symbols when order carries no timestamp
    const executedAmount = parseFloat(order?.executed_amount || 0);

    // Step 2: paginate trades since order creation and filter by order.
    // Step 3: verify the matched fills actually account for everything the
    // exchange says executed — a short sum is the "partial fill" case worth
    // guarding against (distinct from designed holdback, which is computed
    // downstream from the fills this function returns). The most common
    // cause of a short match right after a fill is Gemini's own
    // trade-history eventual consistency (the fill just landed and
    // /v1/mytrades hasn't caught up yet), which normally clears within a
    // couple of seconds — retry briefly before rejecting. This matters
    // beyond this call alone: order-executor's polling-based fill detection
    // (checkPendingOrderFills) removes a terminal order from tracking
    // BEFORE invoking its fill callback, and Gemini has no order-event
    // WebSocket to rediscover it afterward, so a reject here on a merely
    // transient gap can strand that fill with no automatic retry path.
    return collectOrderFillsWithRetry({
      expected: executedAmount,
      label: '[gemini]',
      orderId,
      sumOf: (fill) => Number(fill.size || 0),
      fetchMatching: async () => {
        const trades = await fetchTradesSince(symbol, sinceMs);
        return trades
          .filter(trade => trade.order_id?.toString() === orderId.toString())
          .map(trade => {
            const price = parseFloat(trade.price || 0);
            const size = parseFloat(trade.amount || 0);
            const feeAmount = parseFloat(trade.fee_amount || 0);

            // Gemini doesn't have maker rebates in the same way (rebate 0).
            return buildFill({
              tradeId: trade.tid?.toString(),
              orderId: trade.order_id?.toString(),
              productId: trade.symbol,
              side: trade.type?.toUpperCase(),
              price,
              size,
              commission: feeAmount,
              tradeTime: new Date(trade.timestampms).toISOString(),
              liquidityIndicator: trade.is_maker ? 'MAKER' : 'TAKER',
            });
          });
      },
    });
  };

  /**
   * Get historical price candles
   * NOTE: Gemini's public candles API only returns ~500 most recent candles
   * and is limited to 7 calendar days of data. The start/end params are ignored.
   * For longer backtests, cached data should be used.
   * @param {string} productId - Product ID
   * @param {number} start - Start timestamp (seconds) - NOT USED by Gemini API
   * @param {number} end - End timestamp (seconds) - NOT USED by Gemini API
   * @param {string} granularity - Candle granularity (1m, 5m, 15m, 30m, 1hr, 6hr, 1day)
   * @returns {Promise<Candle[]>} Array of candle data (max ~500 candles)
   */
  adapter.getCandles = async (productId, start, end, granularity) => {
    const symbol = toGeminiSymbol(productId);

    // Map Coinbase granularity to Gemini
    const granularityMap = {
      'ONE_MINUTE': '1m',
      'FIVE_MINUTE': '5m',
      'FIFTEEN_MINUTE': '15m',
      'THIRTY_MINUTE': '30m',
      'ONE_HOUR': '1hr',
      'SIX_HOUR': '6hr',
      'ONE_DAY': '1day',
    };

    const geminiGranularity = granularityMap[granularity] || '1day';

    const endpoint = `/v2/candles/${symbol}/${geminiGranularity}`;
    const candles = await makePublicRequest(endpoint).catch(err => {
      logger.error(`Gemini candles API error for ${symbol}: ${err.message}`, {
        pair: productId,
        symbol,
        granularity: geminiGranularity,
        error: err.message,
      });
      throw err;
    });

    if (!Array.isArray(candles)) {
      const error = createPublicNetworkError('Gemini', endpoint, new Error('Unexpected response format (expected an array)'));
      logger.error(`Gemini candles API returned unexpected format for ${symbol}`, {
        pair: productId,
        symbol,
        granularity: geminiGranularity,
        responseType: typeof candles,
      });
      throw error;
    }

    // Gemini returns [timestamp, open, high, low, close, volume]
    return candles.map(c => ({
      timestamp: c[0],
      open: parseFloat(c[1]),
      high: parseFloat(c[2]),
      low: parseFloat(c[3]),
      close: parseFloat(c[4]),
      volume: parseFloat(c[5]),
    }));
  };

  /**
   * Start sending periodic heartbeats to keep orders alive.
   * Gemini API keys with "Requires Heartbeat" enabled will cancel
   * all open orders if no heartbeat is received within ~5 minutes.
   *
   * The adapter is a cached per-exchange singleton shared by every fund in
   * the process, so the single heartbeat timer is refcounted by owner key:
   * each consumer (fund) registers on start and deregisters on stop, and the
   * timer is only cleared when the last consumer stops. This prevents
   * stopping fund A from killing fund B's heartbeat (which would let Gemini
   * auto-cancel fund B's open orders ~5 minutes later).
   * Calls are idempotent per owner — double-start/double-stop from the same
   * engine cannot skew the refcount.
   */
  let heartbeatTimer = null;
  const heartbeatOwners = new Set();
  const heartbeatContext = (owner) => ({
    pair: owner.includes('/') ? owner.slice(owner.indexOf('/') + 1) : undefined,
    owner,
    consumers: heartbeatOwners.size,
  });
  const sharedHeartbeatContext = () => ({
    owners: Array.from(heartbeatOwners),
    consumers: heartbeatOwners.size,
  });
  adapter.startHeartbeat = (owner = 'default') => {
    heartbeatOwners.add(owner);
    if (heartbeatTimer) {
      logger.info(`💓 [gemini] Heartbeat already running — ${owner} registered (${heartbeatOwners.size} consumer(s))`, heartbeatContext(owner));
      return;
    }
    const HEARTBEAT_MS = 60000; // Send every 60s (well within 5-min timeout)
    const sendHeartbeat = () => {
      makeRestRequest('/v1/heartbeat')
        .then(res => {
          if (res?.result !== 'ok') {
            logger.warn(`⚠️ [gemini] Heartbeat response: ${JSON.stringify(res)}`, {
              ...sharedHeartbeatContext(),
              response: res,
            });
          }
        })
        .catch(err => {
          logger.warn(`⚠️ [gemini] Heartbeat failed: ${err.message}`, {
            ...sharedHeartbeatContext(),
            error: err.message,
          });
        });
    };
    sendHeartbeat(); // Send immediately
    heartbeatTimer = setInterval(sendHeartbeat, HEARTBEAT_MS);
    logger.info(`💓 [gemini] Heartbeat started by ${owner} (every ${HEARTBEAT_MS / 1000}s)`, {
      ...heartbeatContext(owner),
      intervalMs: HEARTBEAT_MS,
    });
  };

  adapter.stopHeartbeat = (owner = 'default') => {
    heartbeatOwners.delete(owner);
    if (heartbeatOwners.size > 0) {
      logger.info(`💓 [gemini] Heartbeat kept alive after ${owner} stopped (${heartbeatOwners.size} consumer(s) remain)`, heartbeatContext(owner));
      return;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      logger.info(`💔 [gemini] Heartbeat stopped by ${owner} (no consumers remain)`, heartbeatContext(owner));
    }
  };

  /**
   * Get all trades for a symbol since a timestamp (paginated)
   * @param {string} symbol - Trading pair symbol (e.g., 'btcusd')
   * @param {number} sinceTimestampMs - Start timestamp in milliseconds
   * @returns {Promise<Array>} All trades since the timestamp
   */
  adapter.getAllTrades = (symbol, sinceTimestampMs) => fetchTradesSince(symbol, sinceTimestampMs);

  /**
   * Fetch and normalize every fill used by the ledger reconciliation tools.
   * @param {string|undefined} productId
   * @param {number} startTimestampMs
   * @param {import('../../types').ReconciliationScanOptions} [options]
   * @returns {Promise<import('../../types').ReconciliationFill[]>}
   */
  adapter.getReconciliationFills = async (productId, startTimestampMs, { signal } = {}) => {
    const trades = await fetchTradesSince(productId ? toGeminiSymbol(productId) : 'btcusd', startTimestampMs, { signal });
    const seenTrades = new Set();
    const fills = trades.flatMap(raw => {
      const tradeId = String(raw.tid || '');
      if (!tradeId || seenTrades.has(tradeId)) return [];
      seenTrades.add(tradeId);
      const price = parseFloat(raw.price || 0);
      const size = parseFloat(raw.amount || 0);
      return [{
        tradeId,
        orderId: String(raw.order_id || ''),
        side: String(raw.type || '').toLowerCase(),
        price,
        size,
        quoteAmount: price * size,
        fee: parseFloat(raw.fee_amount || 0),
        feeCurrency: raw.fee_currency || 'USD',
        timestamp: Number(raw.timestampms || Number(raw.timestamp || 0) * 1000),
        liquidityIndicator: raw.is_maker ? 'MAKER' : 'TAKER',
      }];
    });
    if (trades.incomplete) Object.defineProperty(fills, 'incomplete', { value: true });
    return fills;
  };

  adapter.capabilities.fillReconciliation = true;

  return adapter;
};

module.exports = {
  createGeminiAdapter,
  createRestThrottle,
  isRetryableRateLimit,
};
