// @ts-check
/**
 * Settings Routes: Aggressiveness Presets, Notifications, Backups
 */

const { getNotificationConfig, updateNotificationConfig, getAggressivenessPresets, updateAggressivenessPresets, DEFAULT_AGGRESSIVENESS_PRESETS, getBackupConfig, updateBackupConfig, maskSecret, isMaskedSecret, getConfiguredExchanges, invalidateConfigCache } = require('../config-utils');
const {
  createBackup,
  listBackups,
  listFundStateBackups,
  deleteBackup,
  pruneBackups,
  restoreBackup,
  restoreFundStateBackup,
  checkRestorePreconditions,
  checkFundStateRestorePreconditions,
  inspectBackup,
} = require('../backup-service');
const { createContextLogger } = require('../logger');
const { performRestore } = require('../restore-coordinator');
const { drainPendingWrites } = require('../pending-writes');
const { validateConfigUpdate, AGGRESSIVENESS_SCHEMA, BACKUP_CONFIG_SCHEMA, validateNotificationConfigUpdate } = require('../config-validator');
const { PresetValidationError } = require('../config-settings/aggressiveness');
const { asyncRoute } = require('./route-utils');

/**
 * Context logger for the settings routes. These endpoints are global (presets,
 * notifications, backups) rather than market-scoped, so `route` is the
 * distinguishing context and no exchange/pair is fabricated.
 * @param {string} route - Express route pattern being served
 * @returns {{info: (message: string, data?: Object) => void, warn: (message: string, data?: Object) => void, error: (message: string, data?: Object) => void}} Context logger
 */
const settingsLogger = (route) => createContextLogger({
  module: 'settings-routes',
  route,
});

/**
 * @param {import('express').Express} app
 * @param {{notifier: Object, exchangeIPCMap: Object, rescheduleBackupTimer: Function, runBackup: Function, updownService?: Object, sentinelService?: Object, arbitrageService?: Object, upDipPaper?: Object, upDipShadow?: Object, btcFeedService?: any, candleCache?: Object, getBackupSchedulerStatus?: Function, createRecoveryPoint?: Function, checkRestorePreconditions?: Function}} deps
 */
module.exports = (app, deps) => {
  const { notifier, exchangeIPCMap, rescheduleBackupTimer, updownService, sentinelService, arbitrageService, upDipPaper, upDipShadow, btcFeedService, candleCache, runBackup, getBackupSchedulerStatus } = deps;
  // Both restore paths archive the live data (writers already stopped) before
  // replacing it, so a wrong restore can be undone from the Backups page.
  // Not pruned here: the next scheduled backup applies the retention count.
  const createRecoveryPoint = deps.createRecoveryPoint || (() => createBackup());
  const checkArchiveRestore = deps.checkRestorePreconditions || checkRestorePreconditions;

  /**
   * Gateway services that own files inside the archive. Each is stopped before
   * the copy and reloaded from the restored files afterwards, so its surviving
   * in-memory snapshot can never be written back over the recovery (issue #429).
   * @returns {Array<{name: string, stop: Function, resume: Function}>} Writer descriptors
   */
  const gatewayWriters = () => [
    updownService && {
      name: 'UpDown',
      stop: () => updownService.stop(),
      resume: () => updownService.start(),
    },
    sentinelService && {
      name: 'Sentinel',
      stop: () => sentinelService.stop(),
      // reloadState is separate from start(): the sentinel persists from the
      // API surface (dismiss/clear) even when it is disabled and never starts.
      resume: () => {
        sentinelService.reloadState?.();
        sentinelService.start();
      },
    },
    arbitrageService && {
      name: 'Arbitrage',
      stop: () => arbitrageService.stop({ preserveAlerts: true }),
      resume: () => {
        arbitrageService.reloadState();
        arbitrageService.start();
      },
    },
    // The paper books keep their whole state in memory and rewrite it on every bar,
    // so a restored up-dip-paper*.json is lost unless they stop and reload from it.
    ...[['UpDown paper book', upDipPaper], ['UpDown shadow book', upDipShadow]].map(([name, book]) => book && {
      name,
      stop: () => book.stop(),
      resume: () => {
        book.reload();
        book.start();
      },
    }),
    // Append-only files: hold new lines while the directory is replaced.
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

  // ============ Aggressiveness Presets ============

  app.get('/api/presets/aggressiveness', (req, res) => {
    const presets = getAggressivenessPresets();
    res.json({ success: true, presets });
  });

  app.put('/api/presets/aggressiveness', (req, res) => {
    const updates = req.body;
    if (typeof updates !== 'object' || updates === null || Array.isArray(updates)) {
      return res.status(400).json({ success: false, errors: ['Request body must be an object'] });
    }

    const validLevels = Object.keys(DEFAULT_AGGRESSIVENESS_PRESETS);
    const errors = [];
    const sanitized = {};

    for (const [level, params] of Object.entries(updates)) {
      if (!validLevels.includes(level)) { errors.push(`Unknown level: ${level}`); continue; }
      if (typeof params !== 'object' || params === null) { errors.push(`${level}: params must be an object`); continue; }
      const { value: validParams, errors: paramErrors } = validateConfigUpdate(AGGRESSIVENESS_SCHEMA, params);
      for (const err of paramErrors) errors.push(`${level}.${err}`);
      sanitized[level] = validParams;
    }

    if (errors.length > 0) {
      return res.status(400).json({ success: false, errors });
    }

    try {
      updateAggressivenessPresets(sanitized);
    } catch (err) {
      if (!(err instanceof PresetValidationError)) throw err;
      return res.status(400).json({ success: false, errors: err.errors });
    }
    settingsLogger('/api/presets/aggressiveness').info('ℹ️ 🔧 Aggressiveness presets updated', {
      action: 'update-presets',
      levels: Object.keys(sanitized),
    });
    const presets = getAggressivenessPresets();
    res.json({ success: true, presets });
  });

  // ============ Notifications ============

  app.get('/api/notifications/config', (req, res) => {
    const config = getNotificationConfig();
    const masked = {
      ...config,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      telegram: {
        ...config.telegram,
        botToken: maskSecret(config.telegram.botToken),
      },
    };
    res.json(masked);
  });

  app.put('/api/notifications/config', (req, res) => {
    const updates = { ...req.body };
    // Server timezone is read-only response metadata, never configuration.
    delete updates.timezone;
    // Round-trip guard: GET /api/notifications/config masks the bot token.
    // If a client echoes the masked value back, drop it so the stored token
    // is preserved instead of being overwritten with the mask.
    if (updates.telegram && isMaskedSecret(updates.telegram.botToken)) {
      const telegram = { ...updates.telegram };
      delete telegram.botToken;
      updates.telegram = telegram;
    }

    const { errors } = validateNotificationConfigUpdate(updates);
    if (errors.length > 0) {
      return res.status(400).json({ success: false, errors });
    }

    updateNotificationConfig(updates);
    notifier.updateConfig(updates);
    res.json({ success: true });
  });

  app.post('/api/notifications/test', (req, res, next) => {
    notifier.sendTest()
      .then(result => res.json(result))
      .catch(next);
  });

  app.get('/api/notifications/stats', (req, res) => {
    res.json(notifier.getStats());
  });

  // ============ Backups ============

  app.get('/api/backups', asyncRoute(async (req, res) => {
    const backups = await listBackups();
    const fundStateBackups = listFundStateBackups();
    const config = getBackupConfig();
    res.json({ success: true, backups, fundStateBackups, config, schedulerStatus: getBackupSchedulerStatus?.() ?? null });
  }));

  app.get('/api/backups/config', (req, res) => {
    const config = getBackupConfig();
    res.json({ success: true, config });
  });

  app.put('/api/backups/config', (req, res) => {
    const { value: updates, errors } = validateConfigUpdate(BACKUP_CONFIG_SCHEMA, req.body);
    if (errors.length > 0) return res.status(400).json({ success: false, errors });

    updateBackupConfig(updates);
    rescheduleBackupTimer();
    settingsLogger('/api/backups/config').info(`ℹ️ 💾 Backup config updated: enabled=${updates.enabled !== undefined ? updates.enabled : 'unchanged'}`, {
      action: 'update-backup-config',
      enabled: updates.enabled,
    });
    const config = getBackupConfig();
    res.json({ success: true, config });
  });

  app.post('/api/backups', asyncRoute(async (req, res) => {
    const logger = settingsLogger('/api/backups');
    const config = getBackupConfig();
    logger.info('ℹ️ 💾 Manual backup triggered', { action: 'create-backup' });

    const result = await runBackup('manual archive', async () => {
      const archive = await createBackup({ includePriceCache: config.includePriceCache });
      if (!archive.success) return archive;

      const sizeMB = (archive.sizeBytes / 1024 / 1024).toFixed(1);
      logger.info(`ℹ️ 💾 Manual backup created: ${archive.filename} (${sizeMB} MB)`, {
        action: 'create-backup',
        filename: archive.filename,
        sizeBytes: archive.sizeBytes,
      });

      try {
        const pruneResult = await pruneBackups(config.maxBackups);
        if (pruneResult.pruned > 0) {
          logger.info(`ℹ️ 💾 Pruned ${pruneResult.pruned} old backups, ${pruneResult.remaining} remaining`, {
            action: 'prune-backups',
            pruned: pruneResult.pruned,
            remaining: pruneResult.remaining,
          });
        }
      } catch (err) {
        logger.error(`❌ 💾 Backup created but retention pruning failed: ${err.message}`, { action: 'prune-backups' });
      }
      return archive;
    });
    if (!result.success) {
      const status = ['maintenance-in-progress', 'writers-not-quiesced'].includes(result.code) ? 409 : 500;
      return res.status(status).json(result);
    }

    res.json(result);
  }));

  // Pre-flight for the restore confirmation UI: reports whether the archive
  // carries a configuration manifest, which funds it would restore, and whether
  // reconstruction against THIS machine's base config succeeds — all without
  // touching a single destination file (issue #430).
  app.get('/api/backups/:filename/compatibility', (req, res) => {
    const result = inspectBackup(req.params.filename);
    res.status(result.success ? 200 : 400).json(result);
  });

  app.delete('/api/backups/:filename', (req, res) => {
    const { filename } = req.params;
    const result = deleteBackup(filename);
    if (!result.success) {
      return res.status(400).json(result);
    }
    settingsLogger('/api/backups/:filename').info(`ℹ️ 💾 Backup deleted: ${filename}`, {
      action: 'delete-backup',
      filename,
    });
    res.json({ success: true });
  });

  // Fund-state snapshots contain only the non-reconstructable per-fund files
  // and are restored through the same writer-quiescence/transaction gate as a
  // full archive. The pair is explicit so an hourly snapshot cannot overwrite
  // another fund by accident.
  app.post('/api/backups/fund-state/:snapshotId/:exchange/:pair/restore', asyncRoute(async (req, res) => {
    const logger = settingsLogger('/api/backups/fund-state/:snapshotId/:exchange/:pair/restore');
    const { snapshotId, exchange, pair } = req.params;
    const filename = `${snapshotId}/${exchange}/${pair}`;
    const acceptMissingPlacementIntents = req.body?.acceptMissingPlacementIntents === true;
    const { status, body } = await performRestore({
      filename,
      force: req.body?.force === true,
      exchangeIPCMap,
      configuredExchanges: getConfiguredExchanges().filter((name) => exchangeIPCMap[name]),
      // Refuse a missing or malformed snapshot before any engine is stopped (#1384).
      preflight: () => checkFundStateRestorePreconditions(snapshotId, exchange, pair, { acceptMissingPlacementIntents }),
      restore: () => restoreFundStateBackup(snapshotId, exchange, pair, { logger, acceptMissingPlacementIntents }),
      gatewayWriters: gatewayWriters(),
      drainPendingWrites,
      createRecoveryPoint,
      invalidateCaches: () => {
        invalidateConfigCache();
        candleCache?.invalidate();
      },
      logger,
    });
    res.status(status).json(body);
  }));

  // Restoring overwrites live data files in place, so it is gated on CONFIRMED
  // writer shutdown: every configured engine process must positively
  // acknowledge `regime:stop-all`, gateway work already in flight must finish,
  // and the gateway's own writers (UpDown, Sentinel) are drained and reloaded
  // around the copy. A rejection, timeout, disconnect, negative or malformed
  // acknowledgement — or work still running after the drain window — blocks the
  // restore with zero destination file changes (issue #429). `force: true` is an
  // explicit operator override for recovering an install whose engine is dead.
  //
  // The application itself is transactional (issue #431): a failure part-way
  // through reverts every destination to its pre-restore bytes, and a failure to
  // revert returns `code: 'restore-incomplete-recovery'` with the retained
  // rollback artifacts so the operator can retry rather than guess.
  app.post('/api/backups/:filename/restore', asyncRoute(async (req, res) => {
    const logger = settingsLogger('/api/backups/:filename/restore');
    const { filename } = req.params;
    logger.info(`ℹ️ 💾 Restore requested: ${filename}`, { action: 'restore-backup', filename });
    const restoreOptions = {
      // The source machine's base config.json makes a legacy archive portable
      // (UPGRADE.md); anything that is not an object is rejected.
      legacyBaseConfig: req.body?.legacyBaseConfig ?? null,
      // A legacy (manifest-less) archive is refused unless the operator has
      // explicitly accepted a data-only restore in the confirmation UI (#430).
      acceptLegacyWithoutBase: req.body?.acceptLegacyWithoutBase === true,
      // Explicit operator acknowledgement that the archive would remove
      // funds this machine currently runs from its configuration (#533).
      acceptFundRemoval: req.body?.acceptFundRemoval === true,
      ...(req.body?.acknowledgedRemovedFunds !== undefined && {
        acknowledgedRemovedFunds: Array.isArray(req.body.acknowledgedRemovedFunds) ? req.body.acknowledgedRemovedFunds : [],
      }),
    };

    const { status, body } = await performRestore({
      filename,
      force: req.body?.force === true,
      exchangeIPCMap,
      // Only exchanges this gateway actually proxies can own a live engine
      // process; a config key with no IPC client has no writer to drain.
      configuredExchanges: getConfiguredExchanges().filter((name) => exchangeIPCMap[name]),
      // The archive and acknowledgement checks run before any engine is
      // stopped, so a request that would be refused leaves every fund running
      // (#1384); the applier repeats them once writers are quiescent.
      preflight: () => checkArchiveRestore(filename, restoreOptions),
      restore: (name) => restoreBackup(name, { ...restoreOptions, logger }),
      gatewayWriters: gatewayWriters(),
      drainPendingWrites,
      createRecoveryPoint,
      invalidateCaches: () => {
        invalidateConfigCache();
        // Reseeding is network work — kick it off, don't hold the lock on it.
        candleCache?.invalidate();
      },
      logger,
    });
    res.status(status).json(body);
  }));
};
