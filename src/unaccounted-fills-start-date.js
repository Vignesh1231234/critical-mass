// @ts-check

const DAY_MS = 24 * 60 * 60 * 1000;
// Preserve the existing year-scale operator workflow (including the documented
// 252-day Crypto.com scan) without admitting unbounded browser-requested work.
const MAX_UNACCOUNTED_FILLS_LOOKBACK_DAYS = 366;
const MAX_UNACCOUNTED_FILLS_LOOKBACK_MS = MAX_UNACCOUNTED_FILLS_LOOKBACK_DAYS * DAY_MS;

/**
 * Validate the operator-selected lower bound before an IPC scan reserves a
 * job slot or reaches an authenticated exchange adapter.
 * @param {unknown} startDate
 * @param {number} [now]
 * @returns {{success: true, startTimestampMs: number}|{success: false, error: string}}
 */
const validateUnaccountedFillsStartDate = (startDate, now = Date.now()) => {
  if (typeof startDate !== 'string' || !startDate.trim()) {
    return { success: false, error: 'startDate is required' };
  }
  const startTimestampMs = new Date(startDate).getTime();
  if (!Number.isFinite(startTimestampMs)) {
    return { success: false, error: 'Invalid startDate format' };
  }
  if (startTimestampMs < now - MAX_UNACCOUNTED_FILLS_LOOKBACK_MS) {
    return { success: false, error: `startDate must be within the last ${MAX_UNACCOUNTED_FILLS_LOOKBACK_DAYS} days` };
  }
  return { success: true, startTimestampMs };
};

module.exports = {
  MAX_UNACCOUNTED_FILLS_LOOKBACK_DAYS,
  validateUnaccountedFillsStartDate,
};
