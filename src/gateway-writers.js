// @ts-check

/** @typedef {{stop: () => unknown, start: () => unknown}} Lifecycle */
/** @typedef {Lifecycle & {getStatus: () => {running: boolean}, reloadState: () => void}} StatefulService */
/** @typedef {Lifecycle & {isRunning: () => boolean, reload: () => void}} PaperBook */
/**
 * @typedef {object} GatewayServices
 * @property {StatefulService} [updownService]
 * @property {StatefulService} [sentinelService]
 * @property {StatefulService & {stop: (options?: {preserveAlerts: boolean}) => unknown}} [arbitrageService]
 * @property {PaperBook} [upDipPaper]
 * @property {PaperBook} [upDipShadow]
 * @property {{pauseHistory: () => unknown, resumeHistory: () => unknown, pauseSeconds: () => unknown, resumeSeconds: () => unknown}} [btcFeedService]
 */

/**
 * Create a fresh set of writer descriptors for one maintenance operation.
 * @param {GatewayServices} services
 * @param {{reloadOnResume: boolean}} options
 */
const createGatewayWriters = (services, { reloadOnResume }) => {
  const { updownService, sentinelService, arbitrageService, upDipPaper, upDipShadow, btcFeedService } = services;

  /**
   * @param {string} name
   * @param {{stop: () => unknown, start: () => unknown, isRunning: () => boolean, reload: (wasRunning: boolean) => void, configGated?: boolean}} hooks
   */
  const statefulWriter = (name, { stop, isRunning, reload, start, configGated = false }) => {
    let wasRunning = false;
    return {
      name,
      stop: () => {
        // Engine quiescence can take time. Sample the writer just before stopping it.
        wasRunning = isRunning();
        return stop();
      },
      resume: () => {
        if (reloadOnResume) reload(wasRunning);
        // Configuration restored from disk can enable a previously disabled monitor.
        if (wasRunning || (reloadOnResume && configGated)) return start();
      },
    };
  };

  /** @param {string} name @param {PaperBook} book */
  const paperWriter = (name, book) => statefulWriter(name, {
    stop: () => book.stop(),
    isRunning: () => book.isRunning(),
    reload: () => book.reload(),
    start: () => book.start(),
  });

  return [
    updownService && statefulWriter('UpDown', {
      stop: () => updownService.stop(),
      isRunning: () => updownService.getStatus().running,
      // A running UpDown reloads its state as the first step of start().
      reload: (wasRunning) => { if (!wasRunning) updownService.reloadState(); },
      start: () => updownService.start(),
    }),
    sentinelService && statefulWriter('Sentinel', {
      stop: () => sentinelService.stop(),
      isRunning: () => sentinelService.getStatus().running,
      reload: () => sentinelService.reloadState(),
      start: () => sentinelService.start(),
      configGated: true,
    }),
    arbitrageService && statefulWriter('Arbitrage', {
      stop: () => arbitrageService.stop({ preserveAlerts: true }),
      isRunning: () => arbitrageService.getStatus().running,
      reload: () => arbitrageService.reloadState(),
      start: () => arbitrageService.start(),
      configGated: true,
    }),
    upDipPaper && paperWriter('UpDown paper book', upDipPaper),
    upDipShadow && paperWriter('UpDown shadow book', upDipShadow),
    // Append-only files hold new lines while the directory is replaced.
    btcFeedService && {
      name: 'BTC index history',
      stop: () => btcFeedService.pauseHistory(),
      resume: () => btcFeedService.resumeHistory(),
    },
    btcFeedService && {
      name: 'BTC second recorder',
      stop: () => btcFeedService.pauseSeconds(),
      resume: () => btcFeedService.resumeSeconds(),
    },
  ].filter(Boolean);
};

module.exports = { createGatewayWriters };
