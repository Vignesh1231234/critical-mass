// @ts-check
const fs = require('fs');
const path = require('path');
const fundPaths = require('./fund-paths');

/**
 * Detect retained accounting files before a removed pair is re-added.
 * @param {string} exchange
 * @param {string} pair - Validated fund identifier
 */
const getRetainedFundStateConflict = (exchange, pair) => {
  const fundDir = fundPaths.resolveFundDataDir(exchange, pair);
  if (!fundPaths.FUND_STATE_FILENAMES.some((name) => fs.existsSync(path.join(fundDir, name)))) return null;
  const message = `Fund data for ${exchange}/${pair} already exists at data/${exchange}/${pair}/. Move or archive that directory (or choose another pair) before re-adding.`;
  return Object.assign(new Error(message), { code: 'FUND_STATE_EXISTS' });
};

module.exports = { getRetainedFundStateConflict };
