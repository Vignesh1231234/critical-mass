// @ts-check

const { readBooleanFlag } = require('./shared-utils');
const { isPlainObject } = require('./value-guards');

const MAX_NOTE_LENGTH = 500;
const MAX_DISMISS_ORDERS = 500;
const DECIMAL_PRICE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

const invalid = (error) => ({ error });
const isRequestObject = (body) => isPlainObject(body)
  && [Object.prototype, null].includes(Object.getPrototypeOf(body));

/** @param {unknown} value @returns {value is string} */
const isOrderId = (value) => typeof value === 'string' && value.trim().length > 0;

const noteError = (note) => note !== undefined && (typeof note !== 'string' || note.length > MAX_NOTE_LENGTH)
  ? `note must be a string of at most ${MAX_NOTE_LENGTH} characters`
  : null;

/** @param {Object} body */
const parseSellImport = (body) => {
  if (!isRequestObject(body)) return invalid('Request body must be a plain object');
  const { sellOrderId, recoveryBuyPrice, existingBuyOrderId, note } = body;
  if (sellOrderId === undefined) return invalid('sellOrderId is required');
  if (!isOrderId(sellOrderId)) return invalid('sellOrderId must be a non-blank string');
  if (existingBuyOrderId !== undefined && !isOrderId(existingBuyOrderId)) {
    return invalid('existingBuyOrderId must be a non-blank string');
  }
  const error = noteError(note);
  if (error) return invalid(error);

  let price;
  if (recoveryBuyPrice !== undefined && recoveryBuyPrice !== null && recoveryBuyPrice !== '') {
    if (existingBuyOrderId !== undefined) return invalid('Provide only one of recoveryBuyPrice or existingBuyOrderId');
    price = typeof recoveryBuyPrice === 'string' && DECIMAL_PRICE.test(recoveryBuyPrice.trim())
      ? Number(recoveryBuyPrice)
      : recoveryBuyPrice;
    if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
      return invalid('Invalid recoveryBuyPrice');
    }
  }
  return { payload: {
    sellOrderId: sellOrderId.trim(),
    ...(note !== undefined && { note }),
    ...(existingBuyOrderId !== undefined && { existingBuyOrderId: existingBuyOrderId.trim() }),
    ...(price !== undefined && { recoveryBuyPrice: price }),
  } };
};

/** @param {Object} body */
const parseBuyImport = (body) => {
  if (!isRequestObject(body)) return invalid('Request body must be a plain object');
  const { buyOrderId, note } = body;
  if (buyOrderId === undefined) return invalid('buyOrderId is required');
  if (!isOrderId(buyOrderId)) return invalid('buyOrderId must be a non-blank string');
  const error = noteError(note);
  if (error) return invalid(error);
  const createBody = readBooleanFlag(body, 'createBody', true);
  if (createBody.error) return invalid(createBody.error);
  return { payload: { buyOrderId: buyOrderId.trim(), createBody: createBody.value, ...(note !== undefined && { note }) } };
};

/** @param {Object} body */
const parsePairImport = (body) => {
  if (!isRequestObject(body)) return invalid('Request body must be a plain object');
  const { buyOrderId, sellOrderId, note } = body;
  if (buyOrderId === undefined || sellOrderId === undefined) return invalid('Both buyOrderId and sellOrderId are required');
  if (!isOrderId(buyOrderId)) return invalid('buyOrderId must be a non-blank string');
  if (!isOrderId(sellOrderId)) return invalid('sellOrderId must be a non-blank string');
  const buyId = buyOrderId.trim();
  const sellId = sellOrderId.trim();
  if (buyId === sellId) return invalid('buyOrderId and sellOrderId must be different');
  const error = noteError(note);
  if (error) return invalid(error);
  return { payload: { buyOrderId: buyId, sellOrderId: sellId, ...(note !== undefined && { note }) } };
};

/** @param {Object} body */
const parseDismissFills = (body) => {
  if (body === undefined) return invalid('orderIds array is required');
  if (!isRequestObject(body)) return invalid('Request body must be a plain object');
  const { orderIds } = body;
  if (!Array.isArray(orderIds) || !orderIds.length) return invalid('orderIds array is required');
  if (orderIds.length > MAX_DISMISS_ORDERS) {
    return invalid(`orderIds must contain at most ${MAX_DISMISS_ORDERS} order IDs`);
  }
  const normalized = [];
  for (const id of orderIds) {
    if (!isOrderId(id)) return invalid('Every orderIds element must be a non-blank string');
    normalized.push(id.trim());
  }
  return { payload: { orderIds: normalized } };
};

module.exports = { parseSellImport, parseBuyImport, parsePairImport, parseDismissFills };
