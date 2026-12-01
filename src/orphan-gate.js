// @ts-check
/**
 * Fund-level orphan gate.
 *
 * While any fund-tagged orphan sell may still be live, or one sold without
 * being booked to a body, the fund places NO new take-profit for a body that
 * lacks one and merges nothing: a TP placed beside such an orphan could sell
 * the same asset twice. Bodies that already have a TP keep it, and their
 * fills book normally.
 *
 * State, persisted with live state:
 *   positionState.orphanGate = { orders: { [orderId]: {matchedBodyIds, maxExecuted, reason, since} } }
 * Each order keeps its own entry (never overwritten); `maxExecuted` is a
 * high-water mark that never decreases. An entry leaves the gate only when its
 * order is positively terminal AND maxExecuted is 0 — or, for a zero-candidate
 * entry (empty matchedBodyIds: sized for no body, so its sale reduced no
 * body's quantity), once terminal whatever it executed, with a warning naming
 * the unbooked quantity. An entry with a candidate body that executed stays
 * and escalates hourly; an order the exchange cannot find (and does not list
 * open) on two consecutive checks escalates too. Nothing is released silently. A sentinel entry (`unknown:<ms>`) stands for orphans a failed
 * rectification pass could not classify; the next startup re-plans them.
 */

const { isTerminalStatus, isOrderNotFoundError } = require('./shared-utils');

const ESCALATION_INTERVAL_MS = 60 * 60 * 1000;
const UNKNOWN_PREFIX = 'unknown:';

/**
 * @typedef {{matchedBodyIds: string[], maxExecuted: number, reason: string, since: number}} GateEntry
 */

/**
 * @param {Object} deps
 * @param {Object} deps.positionState - The fund's position state (one identity for the engine's life)
 * @param {{info: Function, warn: Function}} deps.logger
 * @param {string} deps.exchange
 * @param {string} deps.productId
 * @param {string} deps.baseCurrency
 * @param {() => number} [deps.now]
 */
const createOrphanGate = ({ positionState, logger, exchange, productId, baseCurrency, now = () => Date.now() }) => {
  /** @type {Map<string, number>} orderId -> last escalation */
  const escalatedAt = new Map();
  /** @type {Map<string, number>} orderId -> consecutive not-found-and-not-open checks */
  const absentStreak = new Map();

  /** @returns {Record<string, GateEntry>} */
  const orders = () => positionState.orphanGate?.orders || {};
  const write = (next) => {
    if (Object.keys(next).length > 0) positionState.orphanGate = { orders: next };
    else delete positionState.orphanGate;
  };

  const isUnknown = (orderId) => String(orderId).startsWith(UNKNOWN_PREFIX);
  const isClosed = () => Object.keys(orders()).length > 0;
  /** @returns {GateEntry|null} */
  const get = (orderId) => (Object.hasOwn(orders(), orderId) ? orders()[orderId] : null);
  /** @returns {Array<GateEntry & {orderId: string}>} */
  const entries = () => Object.entries(orders()).map(([orderId, entry]) => ({ orderId, ...entry }));

  /**
   * Gate an order, or widen its entry: candidate bodies are unioned and the
   * executed quantity only ever rises.
   * @param {string} orderId
   * @param {{matchedBodyIds?: string[], executed?: number, reason: string}} details
   */
  const add = (orderId, { matchedBodyIds = [], executed = 0, reason }) => {
    const prior = get(orderId);
    const entry = {
      matchedBodyIds: [...new Set([...(prior?.matchedBodyIds || []), ...matchedBodyIds])],
      maxExecuted: Math.max(prior?.maxExecuted || 0, Number(executed) || 0),
      reason: prior?.reason ?? reason,
      since: prior?.since ?? now(),
    };
    write({ ...orders(), [orderId]: entry });
    if (!prior) {
      logger.warn(
        `🚧 [${exchange}] Orphan gate closed by ${isUnknown(orderId) ? 'an unclassified orphan' : `order ${orderId.slice(0, 8)}`} on ${productId} (${reason}) — no new TP for a body without one, and no merges, until it is resolved`,
        { orderId, reason, matchedBodyIds: entry.matchedBodyIds, maxExecuted: entry.maxExecuted }
      );
    }
  };

  /** A sentinel entry for orphans a failed pass could not classify. @returns {string} */
  const addUnknown = (reason) => {
    const orderId = `${UNKNOWN_PREFIX}${now()}`;
    add(orderId, { reason });
    return orderId;
  };

  /** @param {string} orderId @param {string} why */
  const remove = (orderId, why) => {
    if (!get(orderId)) return;
    const { [orderId]: _removed, ...rest } = orders();
    write(rest);
    escalatedAt.delete(orderId);
    absentStreak.delete(orderId);
    logger.info(
      `🚦 [${exchange}] Orphan ${isUnknown(orderId) ? 'sentinel' : orderId.slice(0, 8)} left the gate: ${why}${isClosed() ? ` (${entries().length} still gated)` : ' — gate open'}`,
      { orderId, why, remaining: entries().length }
    );
  };

  /** Drop sentinels: the startup pass about to run re-plans every orphan. */
  const clearUnknown = () => {
    for (const { orderId } of entries()) if (isUnknown(orderId)) remove(orderId, 're-planned at startup');
  };

  /** Whether `bodyId` may be what another gated order is selling. */
  const isCandidate = (bodyId, exceptOrderId) => entries()
    .some(e => e.orderId !== exceptOrderId && (isUnknown(e.orderId) || e.matchedBodyIds.includes(bodyId)));

  /** Move round-2 per-body holds (positionState.tpHolds) into the gate. */
  const migrateLegacyHolds = () => {
    const legacy = positionState.tpHolds;
    if (!legacy || typeof legacy !== 'object') return;
    delete positionState.tpHolds;
    for (const [bodyId, held] of Object.entries(legacy)) {
      if (held?.orderId) add(held.orderId, { matchedBodyIds: [bodyId], reason: held.reason || 'migrated TP hold' });
      else if (!entries().some(e => isUnknown(e.orderId))) addUnknown(held?.reason || 'migrated TP hold');
    }
  };

  const escalate = (orderId, message, context) => {
    if (now() - (escalatedAt.get(orderId) ?? -Infinity) < ESCALATION_INTERVAL_MS) return;
    escalatedAt.set(orderId, now());
    logger.warn(message, context);
  };

  /**
   * Re-check every gated order. Never throws per entry.
   * @param {Object} args
   * @param {(orderId: string) => Promise<Object>} args.getOrder - Raw lookup: throws on failure, not-found included
   * @param {() => Promise<Array<{orderId: string}>>} args.getOpenOrders
   * @param {(entry: GateEntry & {orderId: string}) => boolean} [args.skip]
   */
  const recheck = async ({ getOrder, getOpenOrders, skip = () => false }) => {
    let openIds = null;
    const listedOpen = async (orderId) => {
      if (!openIds) {
        try {
          openIds = new Set((await getOpenOrders()).map(o => o.orderId));
        } catch {
          return null;
        }
      }
      return openIds.has(orderId);
    };
    for (const entry of entries()) {
      const { orderId } = entry;
      if (isUnknown(orderId) || skip(entry)) continue;
      let status = null;
      try {
        status = await getOrder(orderId);
      } catch (err) {
        if (!isOrderNotFoundError(err)) continue; // could not check: change nothing
        const open = await listedOpen(orderId);
        if (open === null) continue;
        const streak = open ? 0 : (absentStreak.get(orderId) || 0) + 1;
        absentStreak.set(orderId, streak);
        if (streak >= 2) {
          escalate(orderId,
            `🚨 [${exchange}] Gated orphan ${orderId.slice(0, 8)} on ${productId} is not found on the exchange and not listed open (${streak} consecutive checks) — the gate stays closed; manual review required (candidate bodies: ${entry.matchedBodyIds.map(id => id.slice(-8)).join(', ') || 'none'})`,
            { orderId, absentChecks: streak, matchedBodyIds: entry.matchedBodyIds });
        }
        continue;
      }
      absentStreak.delete(orderId);
      const maxExecuted = Math.max(entry.maxExecuted, Number(status?.filledSize) || 0);
      if (maxExecuted > entry.maxExecuted) add(orderId, { executed: maxExecuted, reason: entry.reason });
      const terminal = !!status && isTerminalStatus(status);
      if (entry.matchedBodyIds.length === 0) {
        // Zero candidates: nothing to protect once the order can no longer sell.
        if (!terminal) continue;
        if (maxExecuted > 0) {
          logger.warn(
            `⚠️ [${exchange}] Gated orphan ${orderId.slice(0, 8)} on ${productId} is ${status.status} with ${maxExecuted} ${baseCurrency} executed while no body owned it — not booked and attributed to no body; manual review of that sale required`,
            { orderId, maxExecuted, status: status.status }
          );
        }
        remove(orderId, `${status.status}; sized for no body`);
        continue;
      }
      if (maxExecuted > 0) {
        escalate(orderId,
          `🚨 [${exchange}] Gated orphan ${orderId.slice(0, 8)} on ${productId} has ${maxExecuted} ${baseCurrency} executed (${status?.status ?? 'unknown'}) that no body booked — the gate stays closed; manual review required (candidate bodies: ${entry.matchedBodyIds.map(id => id.slice(-8)).join(', ') || 'none'})`,
          { orderId, maxExecuted, status: status?.status, matchedBodyIds: entry.matchedBodyIds });
        continue;
      }
      if (terminal) remove(orderId, `${status.status} with nothing executed`);
    }
  };

  /** One-line description for summaries and operator messages. */
  const describe = () => entries()
    .map(e => `${isUnknown(e.orderId) ? 'unclassified orphan' : e.orderId.slice(0, 8)} (${e.reason}${e.maxExecuted > 0 ? `, ${e.maxExecuted} ${baseCurrency} executed` : ''}${e.matchedBodyIds.length ? `, bodies ${e.matchedBodyIds.map(id => id.slice(-8)).join('/')}` : ''})`)
    .join('; ');

  return { isClosed, get, entries, add, addUnknown, remove, clearUnknown, isUnknown, isCandidate, migrateLegacyHolds, recheck, describe };
};

module.exports = { createOrphanGate, ESCALATION_INTERVAL_MS };
