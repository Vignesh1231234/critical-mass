// @ts-check
/**
 * TP holds: bodies whose take-profit must not be placed (nor the body merged)
 * while a fund-tagged orphan sized for them may still be live — the startup
 * cancel of that orphan could not be confirmed. A second TP beside it could
 * sell the same asset twice.
 *
 * Holds live in `positionState.tpHolds` ({bodyId: {orderId, reason, since}})
 * so they survive a restart: the next startup (and every reconcile tick)
 * re-checks the held order before releasing the body. A hold is released only
 * when the order is positively terminal with nothing executed, when the order
 * now belongs to a body, or when the body is gone. A held order that executed
 * keeps the hold — the body may no longer hold what it records — and warns at
 * most once an hour until an operator resolves it.
 */

const { isTerminalStatus } = require('./shared-utils');

const EXECUTED_WARN_INTERVAL_MS = 60 * 60 * 1000;

/**
 * @typedef {{orderId: string|null, reason: string, since: number}} TpHold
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
const createTpHolds = ({ positionState, logger, exchange, productId, baseCurrency, now = () => Date.now() }) => {
  /** @type {Map<string, number>} bodyId -> last executed-order warning */
  const executedWarnedAt = new Map();

  /** @returns {Record<string, TpHold>} */
  const holds = () => positionState.tpHolds || {};

  /** @param {string} bodyId */
  const has = (bodyId) => Object.hasOwn(holds(), bodyId);

  /** @param {string} bodyId @returns {TpHold|null} */
  const get = (bodyId) => (has(bodyId) ? holds()[bodyId] : null);

  /** @returns {Array<TpHold & {bodyId: string}>} */
  const list = () => Object.entries(holds()).map(([bodyId, hold]) => ({ bodyId, ...hold }));

  /**
   * @param {string} bodyId
   * @param {string|null} orderId - The orphan the hold waits on (null: unknown)
   * @param {string} reason
   */
  const hold = (bodyId, orderId, reason) => {
    positionState.tpHolds = { ...holds(), [bodyId]: { orderId, reason, since: get(bodyId)?.since ?? now() } };
  };

  /**
   * @param {string} bodyId
   * @param {string} why - Logged
   */
  const release = (bodyId, why) => {
    const held = get(bodyId);
    if (!held) return;
    const { [bodyId]: _released, ...rest } = holds();
    if (Object.keys(rest).length > 0) positionState.tpHolds = rest;
    else delete positionState.tpHolds;
    executedWarnedAt.delete(bodyId);
    logger.info(
      `🔓 [${exchange}] Released TP hold on body ${bodyId.slice(-8)} (orphan ${held.orderId ? held.orderId.slice(0, 8) : 'unknown'}): ${why}`,
      { bodyId, orderId: held.orderId, reason: held.reason, why }
    );
  };

  /** Release every hold waiting on `orderId`. */
  const releaseOrder = (orderId, why) => {
    for (const { bodyId } of list().filter(h => h.orderId === orderId)) release(bodyId, why);
  };

  /**
   * Re-check every hold against the exchange. Never throws per hold.
   * @param {Object} args
   * @param {Object[]} args.bodies - Current celestial bodies
   * @param {(orderId: string) => Promise<Object|null>} args.getOrderStatus - Null when unknown
   * @param {(hold: TpHold & {bodyId: string}) => boolean} [args.skip] - Leave a hold for another pass
   * @returns {Promise<void>}
   */
  const recheck = async ({ bodies, getOrderStatus, skip = () => false }) => {
    for (const held of list()) {
      if (skip(held)) continue;
      const { bodyId, orderId } = held;
      if (!bodies.some(b => b.id === bodyId)) {
        release(bodyId, 'the body no longer exists');
        continue;
      }
      if (!orderId) continue; // unknown orphan: only a fresh startup re-plans it
      if (bodies.some(b => b.tpOrderId === orderId)) {
        release(bodyId, 'the order now belongs to a body');
        continue;
      }
      let status = null;
      try {
        status = await getOrderStatus(orderId);
      } catch {
        status = null;
      }
      const executed = Number(status?.filledSize) || 0;
      if (status && executed > 0) {
        const lastWarned = executedWarnedAt.get(bodyId) ?? -Infinity;
        if (now() - lastWarned >= EXECUTED_WARN_INTERVAL_MS) {
          executedWarnedAt.set(bodyId, now());
          logger.warn(
            `🚨 [${exchange}] Held orphan ${orderId.slice(0, 8)} on ${productId} has ${executed} ${baseCurrency} executed (${status.status}) — body ${bodyId.slice(-8)} keeps its TP hold (held ${Math.round((now() - held.since) / 60000)} min); manual review required`,
            { bodyId, orderId, status: status.status, executedSize: executed, heldSince: held.since }
          );
        }
        continue;
      }
      if (status && isTerminalStatus(status)) {
        release(bodyId, `the orphan is ${status.status} with nothing executed`);
      }
    }
  };

  /** One-line description for summaries and operator messages. */
  const describe = () => list()
    .map(h => `${h.bodyId.slice(-8)} (orphan ${h.orderId ? h.orderId.slice(0, 8) : 'unknown'}: ${h.reason})`)
    .join(', ');

  return { has, get, list, hold, release, releaseOrder, recheck, describe };
};

module.exports = { createTpHolds, EXECUTED_WARN_INTERVAL_MS };
