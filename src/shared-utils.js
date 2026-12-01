// @ts-check
/**
 * Shared Utilities
 *
 * Pure utility functions extracted from server.js so they can be imported
 * by both the gateway and engine processes without duplicating code.
 */

const fs = require('fs');
const path = require('path');
const { atomicWriteSync } = require('./durable-write');
const { createContextLogger } = require('./logger');
const { resolveFundDataDir } = require('./fund-paths');
const { jsonReadError } = require('./json-diagnostics');
const { getFibonacciBuyAmount } = require('./fibonacci-utils');
const {
  normalizeConfig,
  getNextExecutionTime,
  hasRunThisInterval,
  formatInterval,
  getTimeUntilNext,
} = require('./interval-utils');

const sharedUtilsLogger = createContextLogger({ module: 'shared-utils' });

// ============ Numeric Constants ============

/**
 * Divisor for converting basis points to a fractional multiplier
 * (e.g. offsetBps / BASIS_POINTS_DIVISOR). 1 bps = 0.01% = 1/10000.
 */
const BASIS_POINTS_DIVISOR = 10000;

/**
 * Reason both executors return (`notAdmitted: true`) when an entry is refused
 * because the engine stopped or the fund began draining while it was being
 * prepared (#1009), or a flash move began cancelling reactive entries (#1028).
 * Nothing reached the exchange.
 */
const ENTRY_NOT_ADMITTED = 'Entry admission closed (engine stopped, fund draining, or flash-move entry cancel)';

// ============ JSON / TSV Helpers ============

/**
 * Read and parse a JSON file, returning a default value on error
 * @param {string} filepath
 * @param {*} [defaultValue]
 * @returns {*}
 */
const readJSON = (filepath, defaultValue = {}) => {
  if (!fs.existsSync(filepath)) return defaultValue;
  const content = fs.readFileSync(filepath, 'utf8');
  if (!content || content.trim() === '') return defaultValue;
  try {
    return JSON.parse(content);
  } catch (err) {
    const file = path.basename(filepath);
    const diagnostic = jsonReadError(err, file);
    sharedUtilsLogger.error(`Error parsing JSON from ${file}: ${diagnostic.message}`, {
      file,
      error: diagnostic.message,
      code: diagnostic.code,
    });
    return defaultValue;
  }
};

/**
 * Write JSON atomically (write .tmp then rename)
 * @param {string} filepath
 * @param {*} data
 */
const writeJSON = (filepath, data) => {
  const dir = path.dirname(filepath);
  fs.mkdirSync(dir, { recursive: true });
  atomicWriteSync(filepath, JSON.stringify(data, null, 2));
};

/**
 * Parse a TSV file into an array of records
 * @param {string} filepath
 * @returns {Object[]}
 */
const parseTSV = (filepath) => {
  if (!fs.existsSync(filepath)) return [];
  const content = fs.readFileSync(filepath, 'utf8');
  const lines = content.trim().split('\n');
  if (lines.length <= 1) return [];

  const headers = lines[0].split('\t');
  return lines.slice(1).map((line) => {
    const values = line.split('\t');
    const record = {};
    headers.forEach((header, i) => {
      const value = values[i] || '';
      if (header === 'Date' || header === 'Timestamp') {
        record[header] = value;
      } else {
        const num = parseFloat(value);
        record[header] = isNaN(num) ? value : num;
      }
    });
    return record;
  });
};

// ============ Cost Basis ============

/**
 * Calculate cost basis from orders and transactions
 * @param {Object} state
 * @param {Object[]} transactions
 * @returns {Object}
 */
const calculateCostBasis = (state, transactions) => {
  const orders = state.orders || [];
  const buys = transactions.filter((t) => t.Type === 'BUY');

  let totalCostBasis = 0;
  let totalAssetFromOrders = 0;
  let reservesCostBasis = 0;
  let pendingCostBasis = 0;
  let pendingAsset = 0;
  let unsoldAsset = 0;
  let unsoldCostBasis = 0;

  orders.forEach((order) => {
    // The consolidated order carries its sources' summed cost, quantity and
    // holdback; the sources remain only as history in orderBreakdown.
    if (order.status === 'consolidated') return;
    const costBasis =
      order.buyCostBasis || order.buyUSDC || (order.buyQuantity || order.buyQuantityBTC || 0) * order.buyPrice;
    const assetAmount = order.buyQuantity || order.buyQuantityBTC || 0;
    const holdback = order.holdbackAsset || order.holdbackBTC || 0;
    const sellQuantity = order.sellQuantity || order.sellQuantityBTC || 0;
    const costPerAsset = assetAmount > 0 ? costBasis / assetAmount : 0;

    reservesCostBasis += holdback * costPerAsset;

    if (order.status === 'pending') {
      pendingCostBasis += sellQuantity * costPerAsset;
      pendingAsset += sellQuantity;
    } else if (order.status === 'awaiting_sell' || order.status === 'sell_failed') {
      // Bought and still held, but no sell is resting on the exchange for it.
      unsoldCostBasis += sellQuantity * costPerAsset;
      unsoldAsset += sellQuantity;
    }

    totalCostBasis += costBasis;
    totalAssetFromOrders += assetAmount;
  });

  if (orders.length === 0 && buys.length > 0) {
    buys.forEach((buy) => {
      const cost = Math.abs(buy['USDC Amount'] || 0) + (buy['Net Fees'] || 0);
      const asset = buy['BTC Amount'] || 0;
      totalCostBasis += cost;
      totalAssetFromOrders += asset;
    });

    const avgCost = totalAssetFromOrders > 0 ? totalCostBasis / totalAssetFromOrders : 0;
    reservesCostBasis = (state.assetReserves || state.btcReserves || 0) * avgCost;
    pendingCostBasis = (state.outstandingOrdersAsset || state.outstandingOrdersBTC || 0) * avgCost;
    pendingAsset = state.outstandingOrdersAsset || state.outstandingOrdersBTC || 0;
  }

  const avgCostPerAsset = totalAssetFromOrders > 0 ? totalCostBasis / totalAssetFromOrders : 0;
  const assetReserves = state.assetReserves || state.btcReserves || 0;
  const reservesAvgCost =
    assetReserves > 0 ? reservesCostBasis / assetReserves : avgCostPerAsset;

  return {
    totalCostBasis,
    totalAssetBought: totalAssetFromOrders,
    avgCostPerAsset,
    reservesAsset: assetReserves,
    reservesCostBasis,
    reservesAvgCost,
    pendingAsset,
    pendingCostBasis,
    pendingAvgCost: pendingAsset > 0 ? pendingCostBasis / pendingAsset : 0,
    unsoldAsset,
    unsoldCostBasis,
    orderBreakdown: orders.map((order) => {
      const costBasis =
        order.buyCostBasis || order.buyUSDC || (order.buyQuantity || order.buyQuantityBTC || 0) * order.buyPrice;
      const assetAmount = order.buyQuantity || order.buyQuantityBTC || 0;
      const costPerAsset = assetAmount > 0 ? costBasis / assetAmount : 0;
      return {
        date: order.createdAt ? order.createdAt.split('T')[0] : 'Unknown',
        buyPrice: order.buyPrice,
        assetBought: assetAmount,
        executedSellQuantity: order.executedSellQuantity || 0,
        costBasis,
        costPerAsset,
        fees: order.buyFees || 0,
        rebates: order.buyRebates || 0,
        netFees: order.buyNetFees || 0,
        holdback: order.holdbackAsset || order.holdbackBTC || 0,
        holdbackCost: (order.holdbackAsset || order.holdbackBTC || 0) * costPerAsset,
        sellQuantity: order.sellQuantity || order.sellQuantityBTC || 0,
        sellPrice: order.sellPrice,
        status: order.status,
        realizedPnL:
          order.status === 'filled'
            ? (order.netProceeds ?? order.actualFillValue ?? 0) -
              (order.sellQuantity || order.sellQuantityBTC || 0) * costPerAsset
            : null,
      };
    }),
  };
};

// ============ Next Trade Info ============

/**
 * Calculate next trade info for an exchange
 * @param {Object} config
 * @param {Object} state
 * @returns {Object}
 */
const getNextTradeInfo = (config, state) => {
  const normalized = normalizeConfig(config);
  const { intervalType, intervalsToSpread, totalAllocation } = normalized;

  const ranThisInterval = hasRunThisInterval(state.lastRunId, intervalType);
  const nextExecutionTime = getNextExecutionTime(intervalType);
  const timeUntilNext = getTimeUntilNext(intervalType);

  const remaining = (totalAllocation || 0) - (state.totalAllocated || 0);
  const intervalAmount = Math.min(
    config.dcaStrategy === 'fibonacci'
      ? getFibonacciBuyAmount(state.fibPosition || 0, config.fibBaseAmount)
      : (totalAllocation || 0) / (intervalsToSpread || 1),
    remaining
  );

  const fullyAllocated = remaining <= 0;

  return {
    nextTradeTime: new Date(nextExecutionTime).toISOString(),
    nextTradeAmount: fullyAllocated ? 0 : intervalAmount,
    timeUntilNext: timeUntilNext.formatted,
    intervalType,
    intervalLabel: formatInterval(intervalType),
    ranThisInterval,
    fullyAllocated,
    remaining,
    enabled: config.enabled !== false,
    dryRun: config.dryRun === true,
  };
};

// ============ Fund Identity Helpers ============

/**
 * Compose a stable key for a (exchange, pair) fund used by Maps and event
 * routing across the engine, market data service, chart buffer, and
 * dry-run state. Always uses '::' as the separator.
 * @param {string} exchange
 * @param {string} pair
 * @returns {string}
 */
const fundKey = (exchange, pair) => `${exchange}::${pair}`;

/**
 * Human-readable label for a fund used in log lines and event payloads.
 * @param {string} exchange
 * @param {string} pair
 * @returns {string}
 */
const fundLabel = (exchange, pair) => `${exchange}/${pair}`;

// ============ Regime Engine Flag Helpers ============

/**
 * Get the file path for a regime engine running flag.
 * Per-fund (exchange + pair). Falls back to the exchange's default pair when
 * pair is not provided (preserves backwards compat).
 * Read-only path resolution — does NOT create the directory. The save
 * function below mkdirs before writing.
 *
 * @param {string} exchange
 * @param {string} [pair]
 * @returns {string}
 */
const getRegimeRunningFlagPath = (exchange, pair) => {
  return path.join(resolveFundDataDir(exchange, pair), 'regime-engine-running.json');
};

/**
 * Save or remove the regime engine running flag for a fund.
 * @param {string} exchange
 * @param {boolean|string} isRunningOrPair - 2-arg form: isRunning. 3-arg form: pair name.
 * @param {boolean} [maybeIsRunning] - 3-arg form: isRunning
 */
const saveRegimeRunningFlag = (exchange, isRunningOrPair, maybeIsRunning) => {
  let pair;
  let isRunning;
  if (typeof isRunningOrPair === 'string') {
    pair = isRunningOrPair;
    isRunning = maybeIsRunning;
  } else {
    pair = undefined;
    isRunning = isRunningOrPair;
  }
  const flagPath = getRegimeRunningFlagPath(exchange, pair);
  const dir = path.dirname(flagPath);
  fs.mkdirSync(dir, { recursive: true });
  if (isRunning) {
    fs.writeFileSync(
      flagPath,
      JSON.stringify({ running: true, startedAt: new Date().toISOString() })
    );
  } else if (fs.existsSync(flagPath)) {
    fs.unlinkSync(flagPath);
  }
};

/**
 * Check if a regime engine should auto-resume on startup
 * @param {string} exchange
 * @param {string} [pair]
 * @returns {boolean}
 */
const shouldAutoResumeRegime = (exchange, pair) => {
  const flagPath = getRegimeRunningFlagPath(exchange, pair);
  return fs.existsSync(flagPath);
};

/**
 * Derive decimal precision from an increment/tick-size value.
 * Handles non-power-of-10 increments (e.g. 0.0025 → 4) by inspecting
 * the string representation rather than using log10.
 */
const incrementToDecimals = (increment) => {
  const s = String(increment);
  // Handle scientific notation (e.g. 1e-8 → 8 decimals)
  const sci = s.match(/^[\d.]+e[+-]?(\d+)$/i);
  if (sci) return parseInt(sci[1], 10);
  const dot = s.indexOf('.');
  return dot === -1 ? 0 : s.length - dot - 1;
};

/**
 * Floor a value to an exchange increment, guarding against float dust.
 *
 * `Math.floor(value / increment) * increment` steps a FULL increment down for
 * many exactly-representable inputs — e.g. Math.floor(0.29/0.01)*0.01 === 0.28,
 * Math.floor(8.2/0.1)*0.1 === 8.1 — because 0.29/0.01 computes to 28.999….
 * That costs a tick on every TP (selling cheaper) and shaves a full increment
 * off order sizes (dust that never gets swept).
 *
 * We correct ONLY genuine machine error: if the quotient is within a small
 * RELATIVE tolerance of an integer, snap to that integer; otherwise floor
 * normally. A blanket `+epsilon` before flooring would round a value that is
 * legitimately just-below a tick (e.g. 1.99999999999) UP to the next tick —
 * dangerous on a sell-size / limit-price path. Relative tolerance keeps the
 * correction correct across magnitudes (price ~1e5, size ~1e-4).
 *
 * @param {number} value - Value to floor
 * @param {number} increment - Exchange increment / tick size (must be > 0)
 * @returns {number} Floored value (NOT precision-formatted — callers toFixed via incrementToDecimals)
 */
const floorToIncrement = (value, increment) => {
  if (!(increment > 0)) return value;
  // Floor the quotient, then candidate the NEXT tick up and snap to it ONLY
  // when `value` is within a tiny RELATIVE tolerance below that next tick —
  // i.e. the gap is pure double-rounding dust, not a real sub-tick remainder.
  //   0.29/0.01 = 28.9999999996 → floor 28 → next tick 0.29; |0.29-0.29|≈4e-18
  //     ≤ tol → snap up to 0.29 (the dust we must absorb).
  //   1.99999999999/0.01 = 199.999999999 → floor 199 → next tick 2.00;
  //     2.00-1.99999999999 = 1e-11, tol ≈ 2e-9 → NOT within tol → stays 1.99
  //     (a genuine sub-tick value is never rounded up on a sell/price path).
  // Comparing in VALUE space with a value-relative tolerance keeps this correct
  // across magnitudes AND fine increments (price ~1e5, 1e-8 BTC ticks) where a
  // quotient-space toPrecision/epsilon breaks (e.g. 99999.99999999 / 1e-8).
  const flooredUnits = Math.floor(value / increment);
  const nextTick = (flooredUnits + 1) * increment;
  // Snap to the next tick ONLY when `value` sits below it by no more than a few
  // ULPs of `value` — i.e. the gap is genuine IEEE-754 rounding error from the
  // value/increment*increment round-trip, never a real sub-tick remainder.
  // Float dust is ≈ value·2.2e-16; we use 8·EPSILON (~1.8e-15 relative) as a
  // safe ceiling. This GUARANTEES the result never exceeds the input by more
  // than a few ULPs (critical for a sell-size / limit-price floor): a value a
  // genuine fraction-of-a-tick below the next tick (1.99999999999 @ 0.01, gap
  // 1e-11 ≫ ULP) floors down; only true dust (0.29 @ 0.01, gap ~4e-18) snaps up.
  const tol = Math.max(Math.abs(value), increment) * Number.EPSILON * 8;
  if (nextTick - value >= 0 && nextTick - value <= tol) return nextTick;
  return flooredUnits * increment;
};

/**
 * Format a price for display: >= $1 shows 2 decimals, < $1 shows up to 6 significant digits
 * @param {number} p
 * @returns {string}
 */
const fmtPrice = (p) => {
  if (p == null || isNaN(p)) return '?.??';
  if (p >= 1) return p.toFixed(2);
  const s = p.toPrecision(6);
  return parseFloat(s).toString();
};

/**
 * Format a price as a currency string with magnitude-scaled precision.
 * Used by the order executors for log lines: large prices show 2 decimals,
 * sub-dollar prices show more digits. Returns '-' for missing/NaN values.
 * @param {number} p - Price value
 * @returns {string} e.g. "$1234.56", "$0.04321", or "-"
 */
const fmtCurrency = (p) => {
  if (p == null || isNaN(p)) return '-';
  if (Math.abs(p) >= 100) return `$${p.toFixed(2)}`;
  if (Math.abs(p) >= 1) return `$${p.toFixed(4)}`;
  return `$${p.toFixed(5)}`;
};

// ============ Order Status Helpers ============

/**
 * Canonical "is this order fully filled?" predicate.
 *
 * An order counts as filled when its status is FILLED **or** its
 * completionPercentage has reached 100. Both signals are checked because
 * Coinbase can flip completionPercentage to 100 a tick before status flips to
 * FILLED (issue #107) — relying on status alone misses that window, which the
 * reconcile/offline backstops depend on (issue #155). The status comparison is
 * case-insensitive (some call sites already upper-case before comparing), and a
 * null/undefined order is never filled.
 *
 * @param {{status?: string, completionPercentage?: number}|null|undefined} order
 * @returns {boolean}
 */
const isFilledStatus = (order) =>
  !!order &&
  (String(order.status || '').toUpperCase() === 'FILLED' || order.completionPercentage >= 100);

/**
 * Statuses that mean an order left the book WITHOUT completing — the exchange
 * either cancelled it, expired it, or failed it. EXPIRED belongs here: it is a
 * terminal cancellation, not a fill (see order-manager.js:68 and
 * classifyTerminal in stopped-fund-order-tracker.js, which already classify
 * it that way). Gemini
 * normalizes any off-book, not-explicitly-cancelled order to EXPIRED, so every
 * consumer that acts on CANCELLED/FAILED must accept it too or the order is
 * never reconciled (issue #316).
 *
 * CANCELED (single L) is accepted alongside CANCELLED because exchange payloads
 * disagree on the spelling.
 */
const CANCELLED_ORDER_STATUSES = new Set(['CANCELLED', 'CANCELED', 'EXPIRED', 'FAILED']);

/**
 * True when an order is terminally off the book without having filled.
 * Case-insensitive; a null/undefined order is never cancelled.
 *
 * @param {{status?: string}|null|undefined} order
 * @returns {boolean}
 */
const isCancelledStatus = (order) =>
  !!order && CANCELLED_ORDER_STATUSES.has(String(order.status || '').toUpperCase());

/**
 * True when an order has reached ANY terminal state — filled or cancelled.
 * This is the evidence `cancelPartialFillOrder` requires before it is willing to
 * stop tracking a partially-filled sell (issue #316).
 *
 * @param {{status?: string, completionPercentage?: number}|null|undefined} order
 * @returns {boolean}
 */
const isTerminalStatus = (order) => isFilledStatus(order) || isCancelledStatus(order);

/**
 * True only when a getOrder failure definitively means the order does not
 * exist on the exchange. Network errors, 5xx, auth/IP-allowlist denials, and
 * rate limits all throw too — treating those as "order gone" orphans a live
 * order and lets the engine place a duplicate (2026-07-11 cryptocom incident:
 * a flaky-network startup nulled 4 live body TPs and duplicated 2 of them).
 *
 * Relies on `err.orderNotFound`, which the Gemini and Crypto.com adapters set
 * from their own exchange-specific not-found signals (HTTP 404, a reject
 * code, or a reason string) before throwing — see each adapter's private
 * `isOrderNotFound`. Coinbase deliberately never sets this flag: its
 * eventually-consistent history endpoint can briefly 404 on a live order, so
 * treating any Coinbase 404 as definitive would orphan tracking on a false
 * positive. The message fallback below is a narrow, adapter-agnostic
 * backstop, not a return of the old axios-shaped `.response` checks (no
 * adapter here uses axios or sets `.response`).
 *
 * @param {Error & {orderNotFound?: boolean}} err
 * @returns {boolean}
 */
const isOrderNotFoundError = (err) =>
  !!err && (err.orderNotFound === true || /\border [\w-]+ not found\b/.test(err.message || ''));

/**
 * True when an exchange rejection text means a post-only order was refused
 * because it would have crossed the book (price moved). Case-insensitive and
 * adapter-agnostic: Coinbase `POST_ONLY_REJ`/`INVALID_LIMIT_PRICE_POST_ONLY`,
 * Gemini "would cross"/"post only", Crypto.com "price is too aggressive".
 * Single matcher for the TP taker retry, the entry/buy retry and the DCA sell
 * retry so the call sites cannot drift apart.
 *
 * @param {string|Error|null|undefined} errorOrMessage
 * @returns {boolean}
 */
const isPostOnlyRejection = (errorOrMessage) => {
  const raw = errorOrMessage && typeof errorOrMessage === 'object' ? errorOrMessage.message : errorOrMessage;
  const msg = String(raw || '').toLowerCase();
  return msg.includes('post_only') ||
         msg.includes('post only') ||
         msg.includes('would cross') ||
         msg.includes('would immediately match') ||
         msg.includes('price is too aggressive');
};

/**
 * True when `orderId` is present in an open-orders listing. Used to reject a
 * FALSE terminal status: a freshly-placed order can transiently read
 * CANCELLED/FAILED from an eventually-consistent getOrder endpoint while it is
 * still live on the book. Acting on that read clears tracking and re-places,
 * orphaning the live order and leaving a duplicate sell (2026-07-15 coinbase
 * incident: TP 0824cc36 read CANCELLED 6s after placement, stayed open for
 * days). Cross-check the authoritative open-orders list before trusting a
 * terminal status. A null/undefined/non-array listing (e.g. getOpenOrders
 * failed) is treated as inconclusive by the caller, never as "gone".
 *
 * @param {Array<{orderId?: string}>|null|undefined} openOrders - getOpenOrders result
 * @param {string} orderId
 * @returns {boolean}
 */
const isOrderStillOpen = (openOrders, orderId) =>
  Array.isArray(openOrders) && openOrders.some(o => o && o.orderId === orderId);

/**
 * Read a request/payload flag that must be a literal boolean when present,
 * rejecting everything else (issue #454) — strings like "false", numbers,
 * arrays, objects and null are NOT coerced. Used at both the gateway route
 * layer and the IPC handler layer for destructive-operation flags (apply,
 * preview, merge, createBody) that select a preview-vs-mutate branch:
 * silently coercing "false" to truthy has flipped destructive behavior
 * before (see the `dryRun` fund-config guard in regime-routes.js). Omitting
 * the flag keeps the documented default untouched.
 * @param {Object} body - Parsed request body / IPC payload
 * @param {string} field - Flag name to validate
 * @param {boolean} defaultValue - Value used when the flag is omitted
 * @returns {{ value: boolean, error?: undefined } | { value?: undefined, error: string }}
 */
const readBooleanFlag = (body, field, defaultValue) => {
  if (!(field in (body || {}))) return { value: defaultValue };
  const value = body[field];
  if (typeof value !== 'boolean') return { error: `${field} must be a boolean` };
  return { value };
};

/**
 * Parse a value to a float, falling back when the result isn't finite.
 * `parseFloat(x || 0)` alone only guards a falsy input (missing/empty/0) —
 * a TRUTHY but non-numeric value (an exchange API returning "N/A", "", or
 * any other unparseable string) still produces NaN, which then poisons any
 * arithmetic built on it (issue #684 — a getOpenOrders() `size` computed as
 * `originalSize - filledSize` silently becomes NaN, and NaN fails every
 * `> 0` gate the same way `undefined` does, defeating downstream safety
 * checks like the orphan-sell-order detector).
 * @param {*} value
 * @param {number} [fallback]
 * @returns {number}
 */
const finiteFloat = (value, fallback = 0) => {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : fallback;
};

/** Parse a finite number or a nonblank numeric string, returning NaN for invalid input.
 * @param {unknown} value
 */
const parseFiniteNumber = (value) => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value);
    return Number.isFinite(number) ? number : NaN;
  }
  return NaN;
};

/** Parse JSON, returning null on malformed input. */
const safeJsonParse = (data) => {
  try { return JSON.parse(data); } catch { return null; }
};

/**
 * Resolve after `ms` milliseconds.
 * @param {number} ms
 * @returns {Promise<void>}
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {string|Buffer} bytes */
const sha256Hex = (bytes) => require('crypto').createHash('sha256').update(bytes).digest('hex');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

module.exports = {
  safeJsonParse,
  sleep,
  sha256Hex,
  UUID_RE,
  BASIS_POINTS_DIVISOR,
  ENTRY_NOT_ADMITTED,
  isFilledStatus,
  isCancelledStatus,
  isTerminalStatus,
  isOrderNotFoundError,
  isPostOnlyRejection,
  isOrderStillOpen,
  readJSON,
  writeJSON,
  parseTSV,
  calculateCostBasis,
  getNextTradeInfo,
  fundKey,
  fundLabel,
  getRegimeRunningFlagPath,
  saveRegimeRunningFlag,
  shouldAutoResumeRegime,
  incrementToDecimals,
  floorToIncrement,
  fmtPrice,
  fmtCurrency,
  readBooleanFlag,
  finiteFloat,
  parseFiniteNumber,
};
