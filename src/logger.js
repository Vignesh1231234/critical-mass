// @ts-check
const fs = require('fs');
const { atomicWriteSync } = require('./durable-write');
const path = require('path');
const { resolveFundDataDir } = require('./fund-paths');

/**
 * @typedef {import('./types').BotState} BotState
 * @typedef {import('./types').BuyResult} BuyResult
 * @typedef {import('./types').SellOrder} SellOrder
 * @typedef {import('./types').FilledSellOrder} FilledSellOrder
 * @typedef {import('./types').TransactionType} TransactionType
 * @typedef {import('./types').TransactionDetails} TransactionDetails
 * @typedef {import('./types').TransactionRecord} TransactionRecord
 * @typedef {import('./types').ConsolidationResult} ConsolidationResult
 * @typedef {import('./types').FibonacciFillDetails} FibonacciFillDetails
 * @typedef {import('./types').FibonacciCycleInfo} FibonacciCycleInfo
 */

/**
 * Get log file path for a fund (exchange + pair).
 * @param {string} [exchange] - Exchange name (default: coinbase)
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {string} Path to transactions log file
 */
const getLogFile = (exchange = 'coinbase', pair) => {
  return path.join(resolveFundDataDir(exchange, pair), 'transactions.tsv');
};

const HEADERS = [
  'Timestamp',
  'Date',
  'Type',
  'Price',
  'BTC Amount',
  'USDC Amount',
  'Fees',
  'Rebates',
  'Net Fees',
  'Order ID',
  'Fund Size',
  'BTC Reserves',
  'Outstanding USDC',
  'Outstanding BTC',
  'Total Fees',
  'Total Rebates',
];

/**
 * Ensure log file exists with headers, migrate old schema if needed
 * @param {string} [exchange] - Exchange name
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {void}
 */
const ensureLogFile = (exchange = 'coinbase', pair) => {
  const logFile = getLogFile(exchange, pair);
  const dir = path.dirname(logFile);

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  if (!fs.existsSync(logFile)) {
    fs.writeFileSync(logFile, HEADERS.join('\t') + '\n', { mode: 0o600 });
    return;
  }

  // Check if migration is needed (old schema missing Timestamp column)
  const original = fs.readFileSync(logFile);
  const lines = original.toString('utf8').split('\n');
  const existingHeaders = lines[0].split('\t');

  if (existingHeaders[0] !== 'Timestamp' && existingHeaders[0] === 'Date') {
    // Migrate: add Timestamp column to headers and blank values to existing rows
    const expectedColumnCount = existingHeaders.length;
    const newLines = lines.map((line, i) => {
      if (i === 0) {
        return 'Timestamp\t' + line;
      }
      if (line.trim() === '') return line;
      // Validate row has expected column count before prepending
      const columns = line.split('\t');
      if (columns.length !== expectedColumnCount) return line;
      // For existing data rows, add empty Timestamp (we don't have that info)
      return '\t' + line;
    });
    // One-time backup of the original before the swap (never overwritten once present)
    const backupFile = `${logFile}.pre-timestamp-migration`;
    if (!fs.existsSync(backupFile)) {
      try {
        atomicWriteSync(backupFile, original, { exclusive: true });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
    atomicWriteSync(logFile, newLines.join('\n'));
  }
};

/**
 * Format a number for TSV output
 * @param {number|null|undefined} value - Value to format
 * @param {number} [decimals] - Decimal places
 * @returns {string}
 */
const formatNumber = (value, decimals = 8) => {
  if (value === null || value === undefined) return '';
  return parseFloat(String(value)).toFixed(decimals);
};

/**
 * Log a transaction to the TSV file (includes fee tracking)
 * @param {TransactionType} type - Transaction type (BUY, SELL_ORDER, SELL_FILLED)
 * @param {TransactionDetails} details - Transaction details including fees
 * @param {BotState} state - Current state after transaction
 * @param {string} [exchange] - Exchange name (default: coinbase)
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {void}
 */
const logTransaction = (type, details, state, exchange = 'coinbase', pair) => {
  ensureLogFile(exchange, pair);
  const logFile = getLogFile(exchange, pair);

  const now = new Date();
  const row = [
    now.toISOString(),
    now.toISOString().split('T')[0],
    type,
    formatNumber(details.price, 2),
    formatNumber(details.assetAmount, 8),
    formatNumber(details.usdcAmount, 2),
    formatNumber(details.fees || 0, 4),
    formatNumber(details.rebates || 0, 4),
    formatNumber(details.netFees || 0, 4),
    details.orderId || '',
    formatNumber(state.usdcFundSize, 2),
    formatNumber(state.assetReserves, 8),
    formatNumber(state.outstandingOrdersUSDC, 2),
    formatNumber(state.outstandingOrdersAsset, 8),
    formatNumber(state.totalFees || 0, 4),
    formatNumber(state.totalRebates || 0, 4),
  ];

  fs.appendFileSync(logFile, row.join('\t') + '\n', { mode: 0o600 });
};

/**
 * Log a buy transaction (includes fee details)
 * @param {BuyResult} buyDetails - Buy order details with fees
 * @param {BotState} state - Current state
 * @param {string} [exchange] - Exchange name (default: coinbase)
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {void}
 */
const logBuy = (buyDetails, state, exchange = 'coinbase', pair) => {
  logTransaction('BUY', {
    price: buyDetails.price,
    assetAmount: buyDetails.assetAmount,
    usdcAmount: -buyDetails.usdcAmount,
    fees: buyDetails.fees || 0,
    rebates: buyDetails.rebates || 0,
    netFees: buyDetails.netFees || 0,
    orderId: buyDetails.orderId,
  }, state, exchange, pair);
};

/**
 * Log a sell order placement
 * @param {SellOrder} sellOrder - Sell order details
 * @param {BotState} state - Current state
 * @param {string} [exchange] - Exchange name (default: coinbase)
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {void}
 */
const logSellOrder = (sellOrder, state, exchange = 'coinbase', pair) => {
  logTransaction('SELL_ORDER', {
    price: sellOrder.limitPrice,
    assetAmount: -sellOrder.baseSize,
    usdcAmount: sellOrder.baseSize * sellOrder.limitPrice,
    orderId: sellOrder.orderId,
  }, state, exchange, pair);
};

/**
 * Log a filled sell order (includes fee details)
 * @param {FilledSellOrder} fillDetails - Fill details with fees
 * @param {BotState} state - Current state
 * @param {string} [exchange] - Exchange name (default: coinbase)
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {void}
 */
const logSellFilled = (fillDetails, state, exchange = 'coinbase', pair) => {
  logTransaction('SELL_FILLED', {
    price: fillDetails.averageFilledPrice,
    assetAmount: -fillDetails.filledSize,
    usdcAmount: fillDetails.netProceeds || fillDetails.fillValue,
    fees: fillDetails.fees || 0,
    rebates: fillDetails.rebates || 0,
    netFees: fillDetails.netFees || 0,
    orderId: fillDetails.orderId,
  }, state, exchange, pair);
};

/**
 * Load transaction history from TSV
 * @param {string} [exchange] - Exchange name (default: coinbase)
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {Partial<TransactionRecord>[]} Transaction records indexed by the TSV's headers
 */
const loadTransactionHistory = (exchange = 'coinbase', pair) => {
  const logFile = getLogFile(exchange, pair);

  if (!fs.existsSync(logFile)) {
    return [];
  }

  const content = fs.readFileSync(logFile, 'utf8');
  const lines = content.trim().split('\n');

  if (lines.length <= 1) {
    return [];
  }

  const headers = lines[0].split('\t');
  return lines.slice(1).map(line => {
    const values = line.split('\t');
    /** @type {Partial<TransactionRecord>} */
    const record = {};
    headers.forEach((header, i) => {
      record[header] = values[i] || '';
    });
    return record;
  });
};

const LOG_EMOJI = {
  INFO: 'ℹ️',
  WARN: '⚠️',
  ERROR: '❌',
};

// Route each level to the console channel PM2 (and node) treat as
// stdout/stderr, so error-file-only inspection still sees WARN/ERROR.
// Looked up by name (not by reference) at call time so tests that stub
// console.log/warn/error after this module loads are still honored.
const LOG_CHANNEL = {
  INFO: 'log',
  WARN: 'warn',
  ERROR: 'error',
};

/**
 * Log a message to console with emoji prefix (pm2 handles timestamps).
 * INFO goes to stdout (console.log); WARN and ERROR go to stderr
 * (console.warn / console.error) so PM2's error-file routing and any
 * stdout/stderr-splitting consumer see the correct severity.
 * @param {'INFO' | 'WARN' | 'ERROR'} level - Log level
 * @param {string} message - Log message
 * @param {Object|null} [data] - Optional data to include
 * @param {{preserveMessage?: boolean}} [options] - Formatting options
 * @returns {void}
 */
const log = (level, message, data = null, options = {}) => {
  const emoji = LOG_EMOJI[level] || 'ℹ️';
  const formattedMessage = options.preserveMessage ? message : `${emoji} ${message}`;
  const output = data ? `${formattedMessage} ${JSON.stringify(data)}` : formattedMessage;
  const channel = LOG_CHANNEL[level] || 'log';
  console[channel](output);
};

/**
 * Create a structured logger that merges stable module context into every event.
 * preserveMessage keeps existing operator-facing prefixes intact during migrations.
 *
 * @param {Object} baseContext - Stable context such as exchange and pair
 * @returns {{
 *   info: (message: string, data?: Object) => void,
 *   warn: (message: string, data?: Object) => void,
 *   error: (message: string, data?: Object) => void,
 * }} Context-aware logger
 */
const createContextLogger = (baseContext = {}) => {
  /**
   * @param {'INFO' | 'WARN' | 'ERROR'} level
   * @param {string} message
   * @param {Object} [data]
   * @returns {void}
   */
  const write = (level, message, data = {}) => {
    log(level, message, { ...baseContext, ...data }, { preserveMessage: true });
  };

  return {
    info: (message, data) => write('INFO', message, data),
    warn: (message, data) => write('WARN', message, data),
    error: (message, data) => write('ERROR', message, data),
  };
};

/**
 * Log a consolidation transaction
 * @param {ConsolidationResult} consolidation - Consolidation result
 * @param {BotState} state - Current state after consolidation
 * @param {string} [exchange] - Exchange name (default: coinbase)
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {void}
 */
const logConsolidation = (consolidation, state, exchange = 'coinbase', pair) => {
  logTransaction('CONSOLIDATE', {
    price: consolidation.consolidatedPrice,
    assetAmount: consolidation.consolidatedAsset,
    usdcAmount: consolidation.consolidatedAsset * consolidation.consolidatedPrice,
    orderId: consolidation.newOrderId,
  }, state, exchange, pair);
};

/**
 * Log a Fibonacci buy transaction
 * @param {BuyResult} buyDetails - Buy order details with fees
 * @param {BotState} state - Current state
 * @param {FibonacciCycleInfo} cycleInfo - Fibonacci cycle information
 * @param {string} [exchange] - Exchange name (default: coinbase)
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {void}
 */
const logFibBuy = (buyDetails, state, cycleInfo, exchange = 'coinbase', pair) => {
  logTransaction('FIB_BUY', {
    price: buyDetails.price,
    assetAmount: buyDetails.assetAmount,
    usdcAmount: -buyDetails.usdcAmount,
    fees: buyDetails.fees || 0,
    rebates: buyDetails.rebates || 0,
    netFees: buyDetails.netFees || 0,
    orderId: buyDetails.orderId,
  }, state, exchange, pair);

  log('INFO', `[${exchange}] Fib position ${cycleInfo.position}: bought ${buyDetails.assetAmount.toFixed(8)} @ $${buyDetails.price.toFixed(2)}, cycle total: ${cycleInfo.cumulativeAsset.toFixed(8)} BTC, avg cost: $${cycleInfo.avgCostBasis.toFixed(2)}`);
};

/**
 * Log a Fibonacci sell order placement
 * @param {SellOrder} sellOrder - Sell order details
 * @param {BotState} state - Current state
 * @param {FibonacciCycleInfo} cycleInfo - Fibonacci cycle information
 * @param {string} [exchange] - Exchange name (default: coinbase)
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {void}
 */
const logFibSellOrder = (sellOrder, state, cycleInfo, exchange = 'coinbase', pair) => {
  logTransaction('FIB_SELL_ORDER', {
    price: sellOrder.limitPrice,
    assetAmount: -sellOrder.baseSize,
    usdcAmount: sellOrder.baseSize * sellOrder.limitPrice,
    orderId: sellOrder.orderId,
  }, state, exchange, pair);

  log('INFO', `[${exchange}] Fib cycle sell order: ${sellOrder.baseSize.toFixed(8)} BTC @ $${sellOrder.limitPrice.toFixed(2)} (position ${cycleInfo.position})`);
};

/**
 * Log a filled Fibonacci cycle sell order
 * @param {FibonacciFillDetails} fillDetails - Fill details with fees
 * @param {BotState} state - Current state
 * @param {number} cyclePosition - Final position of the cycle
 * @param {string} [exchange] - Exchange name (default: coinbase)
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {void}
 */
const logFibSellFilled = (fillDetails, state, cyclePosition, exchange = 'coinbase', pair) => {
  logTransaction('FIB_SELL_FILLED', {
    price: fillDetails.averageFilledPrice,
    assetAmount: -fillDetails.filledSize,
    usdcAmount: fillDetails.netProceeds || fillDetails.fillValue,
    fees: fillDetails.fees || 0,
    rebates: fillDetails.rebates || 0,
    netFees: fillDetails.netFees || 0,
    orderId: fillDetails.orderId,
  }, state, exchange, pair);

  log('INFO', `[${exchange}] Fib cycle complete! Sold ${fillDetails.filledSize.toFixed(8)} BTC @ $${fillDetails.averageFilledPrice.toFixed(2)} for $${fillDetails.netProceeds.toFixed(2)} (${cyclePosition} buys in cycle)`);
};

module.exports = {
  logTransaction,
  logBuy,
  logSellOrder,
  logSellFilled,
  logConsolidation,
  loadTransactionHistory,
  log,
  createContextLogger,
  getLogFile,
  ensureLogFile,
  // Fibonacci logging
  logFibBuy,
  logFibSellOrder,
  logFibSellFilled,
};
