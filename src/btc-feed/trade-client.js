// @ts-check
/**
 * Crypto.com public trade socket (`trade.<instrument>`). Market data only: no
 * keys, no user channel.
 *
 * Frame shape (confirmed live with scripts/check-cryptocom-trades.js; the first
 * frame after subscribe replays a snapshot of recent trades, listed newest first,
 * so its last row can be many seconds old; callers must not assume any order):
 *   {"result":{"channel":"trade","subscription":"trade.BTC_USD","data":[{"d":"id","t":ms,"p":"price","q":"qty","s":"BUY|SELL"}]}}
 */

const { createWebSocketLifecycle } = require('../websocket-lifecycle');
const { safeJsonParse } = require('../shared-utils');
const { createContextLogger } = require('../logger');

const CRYPTOCOM_WS_URL = 'wss://stream.crypto.com/exchange/v1/market';
const POST_CONNECT_DELAY = 1000; // the exchange rate-limits a subscribe sent on open

/**
 * @param {{instrument?: string, onTrade: (t: {price: number, qty: number, side: 'buy'|'sell', timestamp: number, id: string}) => void, onConnect?: () => void, onDisconnect?: () => void}} options
 */
const createTradeClient = ({ instrument = 'BTC_USD', onTrade, onConnect, onDisconnect }) => {
  const logger = createContextLogger({ exchange: 'cryptocom', instrument });
  let requestId = 1;

  const subscribe = (ws) => {
    ws.send(JSON.stringify({ id: requestId++, method: 'subscribe', params: { channels: [`trade.${instrument}`] } }));
  };

  const handleMessage = (data, ws) => {
    const message = safeJsonParse(data);
    if (!message) return;
    if (message.method === 'public/heartbeat') {
      ws.send(JSON.stringify({ id: message.id, method: 'public/respond-heartbeat' }));
      return;
    }
    if (message.method === 'subscribe' && message.code) {
      logger.error(`❌ [cryptocom] Trade subscription error: ${message.message || message.code}`, { code: message.code });
      return;
    }
    const result = message.result;
    if (result?.channel !== 'trade' || !Array.isArray(result.data)) return;
    for (const item of result.data) {
      const price = parseFloat(item?.p);
      const qty = parseFloat(item?.q);
      const side = String(item?.s).toLowerCase();
      if (!(price > 0) || !(qty > 0) || !Number.isFinite(item.t) || (side !== 'buy' && side !== 'sell')) continue;
      onTrade({ price, qty, side, timestamp: item.t, id: String(item.d) });
    }
  };

  return createWebSocketLifecycle({
    url: CRYPTOCOM_WS_URL, exchange: 'cryptocom', logger, config: { onConnect, onDisconnect }, subscribe, handleMessage,
    name: 'Crypto.com trade WebSocket', subscribeDelay: POST_CONNECT_DELAY,
  });
};

module.exports = { createTradeClient };
