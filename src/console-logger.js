// @ts-check
/** Console logging shared by modules that do not write transaction logs. */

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

module.exports = { log, createContextLogger };
