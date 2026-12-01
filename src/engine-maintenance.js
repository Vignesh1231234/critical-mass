// @ts-check
/**
 * Engine-side Maintenance Window
 *
 * The gateway's maintenance lock only guards the gateway's own `/api` boundary.
 * An engine process is a separate writer with its own IPC surface, so during a
 * backup restore it can still be told to start a fund, rebuild a ladder or
 * import a trade — each of which writes the very files being replaced.
 *
 * The gateway opens a window here (over the built-in `engine:maintenance` IPC
 * channel) once it has taken the maintenance lock, and closes it when the
 * restore finishes. Backup and restore windows also block reads while writers
 * are paused. Generic maintenance still permits the safe channels below.
 *
 * The window ALWAYS expires on its own. A gateway that crashes mid-restore must
 * not leave an engine permanently unable to trade, and an in-memory flag cannot
 * be cleaned up by anyone else. The durable restore journal independently
 * blocks mutations until recovery, even after this window expires.
 */

const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./paths');
const { IPC_CHANNELS } = require('./ipc/ipc-protocol');
const { JOURNAL_FILENAME } = require('./restore-apply');
const { createContextLogger } = require('./logger');

const maintenanceLog = createContextLogger({ component: 'engine-maintenance' });

const DEFAULT_MAINTENANCE_TTL_MS = 15 * 60_000;
const MAX_MAINTENANCE_TTL_MS = 60 * 60_000;

/**
 * Channels that stay available while the window is open: read-only queries, the
 * shutdown path the restore itself depends on, and the window control channel.
 *
 * This is an allowlist on purpose. A denylist silently admits every channel
 * added later, and the failure mode of getting it wrong here is a lost recovery
 * rather than a temporarily unavailable dashboard panel.
 */
const MAINTENANCE_SAFE_CHANNELS = new Set([
  IPC_CHANNELS.ENGINE_MAINTENANCE,
  IPC_CHANNELS.ENGINE_BACKUP_PAUSE,
  IPC_CHANNELS.ENGINE_BACKUP_RESUME,
  IPC_CHANNELS.REGIME_STOP,
  IPC_CHANNELS.REGIME_STOP_ALL,
  IPC_CHANNELS.REGIME_STATUS,
  IPC_CHANNELS.REGIME_CONFIG,
  IPC_CHANNELS.REGIME_CHART_DATA,
  IPC_CHANNELS.REGIME_FILLS,
  IPC_CHANNELS.REGIME_FILLS_CYCLES,
  IPC_CHANNELS.REGIME_OPEN_ORDERS,
  IPC_CHANNELS.REGIME_UNACCOUNTED_FILLS,
  IPC_CHANNELS.REGIME_UNACCOUNTED_FILLS_STATUS,
  IPC_CHANNELS.REGIME_MANUAL_TRADES,
  IPC_CHANNELS.REGIME_PREVIEW_LADDER,
  IPC_CHANNELS.REGIME_DRY_RUN_LOG,
  IPC_CHANNELS.REGIME_DRY_RUN_PNL,
  IPC_CHANNELS.REGIME_DRY_RUN_STATE,
]);

/** @typedef {'backup' | 'restore' | 'generic'} MaintenanceKind */
const MAINTENANCE_KINDS = ['backup', 'restore', 'generic'];

/** @typedef {{kind: MaintenanceKind, reason: string, startedAt: number, expiresAt: number}} MaintenanceWindow */

let legacyKindLogged = false;

/**
 * Compatibility for one release: an older gateway sends only a `reason` whose
 * prefix encoded the kind. New callers send `kind`; `reason` is display text.
 *
 * @param {string} reason - Human-readable reason
 * @returns {MaintenanceKind} Derived kind
 */
const deriveLegacyKind = (reason) => {
  if (!legacyKindLogged) {
    legacyKindLogged = true;
    maintenanceLog.warn('maintenance request omitted "kind"; deriving it from the legacy reason prefix (deprecated)');
  }
  const prefix = /^(restore|backup) /.exec(reason)?.[1];
  return prefix === 'restore' || prefix === 'backup' ? prefix : 'generic';
};

/** @type {MaintenanceWindow | null} */
let window_ = null;
// Monotonic fence even when two windows open in the same millisecond.
let generation = 0;
// A confirmed backup pause survives the IPC window TTL: stopped producers
// cannot safely accept new mutations until resume finishes or the process restarts.
let backupPaused = false;
// Unlike the gateway window, an accepted stop-all cannot be reopened by a
// timed-out gateway until its own drain finishes.
let restoreQuiescing = false;

/**
 * @returns {MaintenanceWindow | null} The active window, or null
 */
const getEngineMaintenance = () => {
  if (window_ && Date.now() >= window_.expiresAt) window_ = null;
  return window_ ? { ...window_ } : null;
};

/**
 * Open or close the maintenance window.
 *
 * @param {{active?: boolean, kind?: MaintenanceKind, reason?: string, ttlMs?: number}} [payload] - Control payload from the gateway
 * @returns {{success: true, maintenance: MaintenanceWindow | null}} Acknowledgement
 */
const setEngineMaintenance = (payload = {}) => {
  if (payload?.active !== true) {
    window_ = null;
    return { success: true, maintenance: null };
  }
  generation++;
  const requested = Number(payload.ttlMs);
  const ttlMs = Number.isFinite(requested) && requested > 0
    ? Math.min(requested, MAX_MAINTENANCE_TTL_MS)
    : DEFAULT_MAINTENANCE_TTL_MS;
  const startedAt = Date.now();
  const reason = typeof payload.reason === 'string' && payload.reason ? payload.reason : 'gateway maintenance';
  window_ = {
    kind: MAINTENANCE_KINDS.includes(payload.kind) ? payload.kind : deriveLegacyKind(reason),
    reason,
    startedAt,
    expiresAt: startedAt + ttlMs,
  };
  return { success: true, maintenance: { ...window_ } };
};

/**
 * Decide whether a request may run right now.
 *
 * @param {string} channel - IPC request channel
 * @returns {{success: false, code: string, statusCode: number, error: string, heldBy: string, expiresAt: number} | null} Refusal, or null to allow
 */
const refuseDuringMaintenance = (channel) => {
  if (restoreQuiescing && ![IPC_CHANNELS.ENGINE_MAINTENANCE, IPC_CHANNELS.REGIME_STOP_ALL].includes(channel)) {
    return { success: false, code: 'maintenance-in-progress', statusCode: 503, error: 'Engine restore writers are still quiescing', heldBy: 'restore writer drain', expiresAt: 0 };
  }
  if (backupPaused && ![IPC_CHANNELS.ENGINE_MAINTENANCE, IPC_CHANNELS.ENGINE_BACKUP_PAUSE, IPC_CHANNELS.ENGINE_BACKUP_RESUME].includes(channel)) {
    return { success: false, code: 'maintenance-in-progress', statusCode: 503, error: 'Engine backup writers are paused', heldBy: 'backup writer pause', expiresAt: 0 };
  }
  const backupWindow = getEngineMaintenance();
  if (backupWindow?.kind === 'restore' && ![IPC_CHANNELS.ENGINE_MAINTENANCE, IPC_CHANNELS.REGIME_STOP_ALL].includes(channel)) {
    return { success: false, code: 'maintenance-in-progress', statusCode: 503, error: `Engine is paused for ${backupWindow.reason}`, heldBy: backupWindow.reason, expiresAt: backupWindow.expiresAt };
  }
  if (backupWindow?.kind === 'backup' && ![IPC_CHANNELS.ENGINE_MAINTENANCE, IPC_CHANNELS.ENGINE_BACKUP_PAUSE, IPC_CHANNELS.ENGINE_BACKUP_RESUME].includes(channel)) {
    return { success: false, code: 'maintenance-in-progress', statusCode: 503, error: 'Engine is paused for a backup', heldBy: backupWindow.reason, expiresAt: backupWindow.expiresAt };
  }
  if (MAINTENANCE_SAFE_CHANNELS.has(channel)) return null;
  // The in-memory window expires; an unfinished restore must not. Only startup
  // recovery may consume/remove this journal before trading mutations resume.
  if (fs.existsSync(path.join(DATA_DIR, JOURNAL_FILENAME))) {
    return {
      success: false,
      code: 'restore-incomplete-recovery',
      statusCode: 503,
      error: 'Restore recovery is pending; restart after resolving the retained restore journal.',
      heldBy: 'restore recovery',
      expiresAt: 0,
    };
  }
  const active = getEngineMaintenance();
  if (!active) return null;
  return {
    success: false,
    code: 'maintenance-in-progress',
    statusCode: 503,
    error: `Engine is in maintenance (${active.reason}); "${channel}" is blocked until it completes`,
    heldBy: active.reason,
    expiresAt: active.expiresAt,
  };
};

module.exports = {
  setEngineMaintenance,
  setEngineRestoreQuiescing: (active) => { restoreQuiescing = Boolean(active); },
  setEngineBackupPaused: (active) => { backupPaused = Boolean(active); },
  getEngineMaintenance,
  getEngineMaintenanceGeneration: () => generation,
  refuseDuringMaintenance,
  MAINTENANCE_SAFE_CHANNELS,
  MAINTENANCE_KINDS,
  DEFAULT_MAINTENANCE_TTL_MS,
  MAX_MAINTENANCE_TTL_MS,
};
