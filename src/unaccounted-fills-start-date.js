// @ts-check

/**
 * Validate the operator-selected lower bound before an IPC scan reserves a
 * job slot or reaches an authenticated exchange adapter. No lookback ceiling:
 * a long-running fund may legitimately scan more than a year of history, and
 * the scan route is POST-only so a cross-site page cannot start one.
 * @param {unknown} startDate
 * @returns {{success: true, startTimestampMs: number}|{success: false, error: string}}
 */
const validateUnaccountedFillsStartDate = (startDate) => {
  if (typeof startDate !== 'string' || !startDate.trim()) {
    return { success: false, error: 'startDate is required' };
  }
  const startTimestampMs = new Date(startDate).getTime();
  if (!Number.isFinite(startTimestampMs)) {
    return { success: false, error: 'Invalid startDate format' };
  }
  return { success: true, startTimestampMs };
};

module.exports = {
  validateUnaccountedFillsStartDate,
};
