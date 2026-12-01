// @ts-check
/**
 * Orphan gate: the fund's record of its own orphaned sells that may still be
 * live, or that sold without being booked to a body.
 *
 * Each entry names the bodies the orphan's size matched (`matchedBodyIds`,
 * its candidate bodies). An entry blocks only those bodies: no TP is placed,
 * cancelled for replacement or re-priced for them, and they are never merged,
 * because a TP for a candidate beside the orphan could sell the same asset
 * twice. Every other body in the fund trades normally. A zero-candidate entry
 * blocks nothing; it exists so the orphan's cancel is retried and logged.
 *
 * State, persisted with live state:
 *   positionState.orphanGate = { orders: { [orderId]: {matchedBodyIds, maxExecuted, reason, since} } }
 * Each order keeps its own entry; `maxExecuted` is a high-water mark that
 * never decreases.
 *
 * Release (`recheck`, every reconcile tick). An entry leaves only once its
 * order is terminal AND a complete open-orders listing confirms it is not
 * open (an eventually-consistent getOrder can read CANCELLED for a live
 * order), and:
 *   - nothing ever executed; or
 *   - it has no candidate body (its sale reduced no body), with a warning
 *     naming the unbooked quantity; or
 *   - the fund now tracks the order as a TP and nothing executed before that.
 * An entry with a candidate body that executed stays, blocking only those
 * bodies, and warns hourly with the manual remedy. While an untracked order is
 * live its cancel is retried every CANCEL_RETRY_EVERY_RECHECKS rechecks.
 *
 * The sentinel (`unknown:<ms>`) stands for orphans a failed rectification
 * pass could not classify. It blocks the bodies that were without a TP when
 * that pass began, and is removed when a later pass succeeds.
 */

const { isTerminalStatus, isOrderNotFoundError } = require('./shared-utils');

const ESCALATION_INTERVAL_MS = 60 * 60 * 1000;
const CANCEL_RETRY_EVERY_RECHECKS = 5;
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
  /** @type {Map<string, number>} orderId -> rechecks seen live, for the cancel retry */
  const liveChecks = new Map();

  /** @returns {Record<string, GateEntry>} */
  const orders = () => positionState.orphanGate?.orders || {};
  const write = (next) => {
    if (Object.keys(next).length > 0) positionState.orphanGate = { orders: next };
    else delete positionState.orphanGate;
  };

  const isUnknown = (orderId) => String(orderId).startsWith(UNKNOWN_PREFIX);
  /** @returns {GateEntry|null} */
  const get = (orderId) => (Object.hasOwn(orders(), orderId) ? orders()[orderId] : null);
  /** @returns {Array<GateEntry & {orderId: string}>} */
  const entries = () => Object.entries(orders()).map(([orderId, entry]) => ({ orderId, ...entry }));
  const shortIds = (bodyIds) => bodyIds.map(id => id.slice(-8)).join(', ') || 'none';

  /** Whether some entry (the sentinel included) names `bodyId` as a candidate. */
  const blocks = (bodyId) => entries().some(e => e.matchedBodyIds.includes(bodyId));
  /**
   * For the legacy single-TP path (no bodies): whether any entry may be
   * selling the core position — one with a candidate body, or the sentinel
   * (unclassified orphans). Zero-candidate entries block nothing.
   */
  const hasBlockingEntries = () => entries().some(e => e.matchedBodyIds.length > 0 || isUnknown(e.orderId));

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
        `🚧 [${exchange}] Orphan gate: ${isUnknown(orderId) ? 'unclassified orphans' : `order ${orderId.slice(0, 8)}`} on ${productId} (${reason}) — ${entry.matchedBodyIds.length > 0 ? `blocks TP placement, TP replacement and merges for bodies ${shortIds(entry.matchedBodyIds)} until it is resolved; the rest of the fund trades normally` : isUnknown(orderId) ? 'no body was without a TP, so no body is held; the rectification pass is retried' : 'sized for no body, so it blocks nothing; its cancel is retried until the order is closed'}`,
        { orderId, reason, matchedBodyIds: entry.matchedBodyIds, maxExecuted: entry.maxExecuted }
      );
    }
  };

  /** @returns {string|null} */
  const unknownId = () => entries().find(e => isUnknown(e.orderId))?.orderId ?? null;

  /**
   * Record that a rectification pass failed while this fund had an untracked
   * tagged sell: the sentinel blocks `matchedBodyIds` (the bodies without a TP
   * when the pass began). A second failure widens the same sentinel.
   * @param {string} reason
   * @param {string[]} matchedBodyIds
   * @returns {string}
   */
  const addUnknown = (reason, matchedBodyIds) => {
    const orderId = unknownId() ?? `${UNKNOWN_PREFIX}${now()}`;
    add(orderId, { matchedBodyIds, reason });
    return orderId;
  };

  /** @param {string} orderId @param {string} why */
  const remove = (orderId, why) => {
    if (!get(orderId)) return;
    const { [orderId]: _removed, ...rest } = orders();
    write(rest);
    escalatedAt.delete(orderId);
    absentStreak.delete(orderId);
    liveChecks.delete(orderId);
    const remaining = entries().length;
    logger.info(
      `🚦 [${exchange}] Orphan ${isUnknown(orderId) ? 'sentinel' : orderId.slice(0, 8)} left the gate: ${why}${remaining > 0 ? ` (${remaining} still gated)` : ' — gate empty'}`,
      { orderId, why, remaining }
    );
  };

  /** Drop the sentinel once a rectification pass has re-planned every orphan. */
  const removeUnknown = (why) => {
    const id = unknownId();
    if (id) remove(id, why);
  };

  /**
   * Whether `bodyId` may be what another gated order is selling. The
   * sentinel is ignored: it stands for exactly the orphans the pass asking
   * this is about to classify.
   */
  const isCandidate = (bodyId, exceptOrderId) => entries()
    .some(e => e.orderId !== exceptOrderId && !isUnknown(e.orderId) && e.matchedBodyIds.includes(bodyId));

  const escalate = (orderId, message, context) => {
    if (now() - (escalatedAt.get(orderId) ?? -Infinity) < ESCALATION_INTERVAL_MS) return;
    escalatedAt.set(orderId, now());
    logger.warn(message, context);
  };

  const remedy = (orderId) => 'Manual remedy: drain the gateway, stop the engine, correct each candidate body\'s assetQty/costBasis for the executed quantity, '
    + `remove orders["${orderId}"] from position.orphanGate (positionState.orphanGate) in regime-state.json, then restart (see UPGRADE.md, "Orphan Gate: Releasing an Entry by Hand").`;

  /**
   * Re-check every gated order. Never throws per entry.
   * @param {Object} args
   * @param {(orderId: string) => Promise<Object>} args.getOrder - Raw lookup: throws on failure, not-found included
   * @param {() => Promise<Array<{orderId: string}> & {incomplete?: boolean}>} args.getOpenOrders - A listing marked `incomplete` proves nothing absent
   * @param {(orderId: string) => Promise<{cancelled?: boolean, filled?: boolean, filledSize?: number}>} [args.cancel] - Confirmed cancel (safeCancelOrder); omitted, cancels are not retried
   * @param {(orderId: string) => boolean} [args.isTracked] - Whether the fund now tracks the order as one of its TPs
   * @param {(entry: GateEntry & {orderId: string}) => boolean} [args.skip]
   */
  const recheck = async ({ getOrder, getOpenOrders, cancel, isTracked = () => false, skip = () => false }) => {
    /** @type {Set<string>|null|undefined} */
    let openIds;
    /** @returns {Promise<boolean|null>} null when no complete listing is available */
    const listedOpen = async (orderId) => {
      if (openIds === undefined) {
        try {
          const listing = await getOpenOrders();
          openIds = Array.isArray(listing) && !listing.incomplete ? new Set(listing.map(o => o.orderId)) : null;
        } catch {
          openIds = null;
        }
      }
      return openIds === null ? null : openIds.has(orderId);
    };

    const retryCancel = async (orderId) => {
      if (!cancel) return;
      const seen = (liveChecks.get(orderId) || 0) + 1;
      liveChecks.set(orderId, seen);
      if (seen % CANCEL_RETRY_EVERY_RECHECKS !== 0) return;
      try {
        const result = await cancel(orderId);
        const executed = Number(result?.filledSize) || 0;
        if (executed > (get(orderId)?.maxExecuted || 0)) add(orderId, { executed, reason: 'cancel retry found execution' });
        logger.info(
          `🔁 [${exchange}] Retried the cancel of gated orphan ${orderId.slice(0, 8)} on ${productId}: ${result?.cancelled ? 'confirmed' : result?.filled ? 'it filled' : 'not confirmed — retrying later'}${executed > 0 ? ` (${executed} ${baseCurrency} executed)` : ''}`,
          { orderId, cancelled: !!result?.cancelled, filled: !!result?.filled, filledSize: executed }
        );
      } catch (err) {
        logger.warn(`⚠️ [${exchange}] Retrying the cancel of gated orphan ${orderId.slice(0, 8)} on ${productId} failed: ${err.message} — retrying later`, { orderId, error: err.message });
      }
    };

    for (const entry of entries()) {
      const { orderId } = entry;
      if (isUnknown(orderId) || skip(entry)) continue;
      // An order the fund now tracks is that TP's own: never cancel it. With
      // nothing executed before it was tracked, its fills book normally.
      if (isTracked(orderId)) {
        if (!(entry.maxExecuted > 0)) remove(orderId, 'the fund now tracks it as a TP');
        continue;
      }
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
            `🚨 [${exchange}] Gated orphan ${orderId.slice(0, 8)} on ${productId} is not found on the exchange and not listed open (${streak} consecutive checks) — kept; manual review required (candidate bodies: ${shortIds(entry.matchedBodyIds)})${entry.matchedBodyIds.length > 0 && !(entry.maxExecuted > 0) ? `. Nothing is recorded as executed, so no body correction is needed: once the exchange confirms the order never sold, remove orders["${orderId}"] from position.orphanGate in regime-state.json with the engine stopped (UPGRADE.md, "Orphan Gate: Releasing an Entry by Hand", step 4).` : ''}`,
            { orderId, absentChecks: streak, matchedBodyIds: entry.matchedBodyIds });
        }
        continue;
      }
      absentStreak.delete(orderId);
      const filledNow = Number(status?.filledSize) || 0;
      if (filledNow > entry.maxExecuted) add(orderId, { executed: filledNow, reason: entry.reason });
      let terminal = !!status && isTerminalStatus(status);
      let open = null;
      if (terminal) {
        open = await listedOpen(orderId);
        if (open === true) terminal = false; // a false terminal read: still live
      }
      if (!terminal) await retryCancel(orderId);
      const maxExecuted = get(orderId)?.maxExecuted || 0;
      if (entry.matchedBodyIds.length > 0 && maxExecuted > 0) {
        escalate(orderId,
          `🚨 [${exchange}] Gated orphan ${orderId.slice(0, 8)} on ${productId} has ${maxExecuted} ${baseCurrency} executed (${status?.status ?? 'unknown'}) that no body booked. It blocks only bodies ${shortIds(entry.matchedBodyIds)} (no TP, TP replacement or merge for them); the rest of the fund trades normally. ${remedy(orderId)}`,
          { orderId, maxExecuted, status: status?.status, matchedBodyIds: entry.matchedBodyIds });
        continue;
      }
      if (!terminal || open !== false) continue; // live, or not confirmed absent
      if (entry.matchedBodyIds.length === 0 && maxExecuted > 0) {
        logger.warn(
          `⚠️ [${exchange}] Gated orphan ${orderId.slice(0, 8)} on ${productId} is ${status.status} with ${maxExecuted} ${baseCurrency} executed while no body owned it — not booked and attributed to no body; manual review of that sale required`,
          { orderId, maxExecuted, status: status.status }
        );
      }
      remove(orderId, `${status.status}${maxExecuted > 0 ? '; sized for no body' : ' with nothing executed'}`);
    }
  };

  /**
   * One-line description of the entries (those naming `bodyId` when given),
   * for summaries and operator messages.
   * @param {Array<GateEntry & {orderId: string}>} list
   */
  const describeEntries = (list) => list
    .map(e => `${isUnknown(e.orderId) ? 'unclassified orphans' : e.orderId.slice(0, 8)} (${e.reason}${e.maxExecuted > 0 ? `, ${e.maxExecuted} ${baseCurrency} executed` : ''}${e.matchedBodyIds.length ? `, bodies ${e.matchedBodyIds.map(id => id.slice(-8)).join('/')}` : ', no body'})`)
    .join('; ');
  const describe = () => describeEntries(entries());
  /** @param {string} bodyId */
  const describeFor = (bodyId) => describeEntries(entries().filter(e => e.matchedBodyIds.includes(bodyId)));

  return {
    get, entries, add, addUnknown, remove, removeUnknown, isUnknown,
    blocks, hasBlockingEntries, isCandidate, recheck, describe, describeFor,
  };
};

module.exports = { createOrphanGate, ESCALATION_INTERVAL_MS, CANCEL_RETRY_EVERY_RECHECKS };
