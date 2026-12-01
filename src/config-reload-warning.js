// @ts-check
const { createContextLogger } = require('./console-logger');

const configReloadLogger = createContextLogger({ module: 'config-utils' });

/**
 * @param {ReturnType<typeof import('./json-diagnostics').jsonReadError>} diagnostic
 * @param {string} configFile
 */
const reportReloadFailure = (diagnostic, configFile) => {
  configReloadLogger.warn(`⚠️ [config] reload failed (${diagnostic.message}) — STILL USING LAST-GOOD CONFIG; repair ${configFile}`, {
    error: diagnostic.message,
    code: diagnostic.code,
    configFile,
    usingLastGoodConfig: true,
  });
};

module.exports = { reportReloadFailure };
