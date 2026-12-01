// @ts-check
/**
 * IPC Server
 *
 * WebSocket server that runs inside each engine process.
 * - Receives requests from the gateway and dispatches to registered handlers
 * - Broadcasts events back to the gateway (for realtime bus forwarding)
 */

const { WebSocketServer, OPEN } = require('./ws-server');
const { MSG_TYPE, IPC_CHANNELS, IPC_REQUEST_LIMITS, ipcRequestLane, engineBusy, IPC_SECRET_HEADER, getIpcSecret, ipcSecretMatches, createMessage, serialize, deserialize } = require('./ipc-protocol');
const { createContextLogger } = require('../logger');
const { trackPendingWrite } = require('../pending-writes');
const { setEngineMaintenance, refuseDuringMaintenance } = require('../engine-maintenance');

/**
 * Context logger for the engine-side IPC server. `peer` is the engine process
 * the socket belongs to; `channel` rides along per call where the message
 * names one (JSON.stringify drops undefined keys).
 * @param {string} name - Engine process name owning this server
 * @returns {{info: (message: string, data?: Object) => void, warn: (message: string, data?: Object) => void, error: (message: string, data?: Object) => void}} Context logger
 */
const ipcServerLogger = (name) => createContextLogger({ module: 'ipc-server', peer: name });

// Events broadcast with `hold` while no gateway is connected (an engine boot
// that beats the gateway's reconnect backoff, a gateway restart) are kept for
// the next subscribing gateway instead of being dropped. Bounded: the oldest
// go first so a long gateway outage cannot grow engine memory.
const MAX_HELD_EVENTS = 200;
const MAX_PENDING_BYTES = 8 * 1024 * 1024;
const encodedFrameBytes = (data) => {
  const bytes = Buffer.byteLength(data);
  return bytes + (bytes < 126 ? 2 : bytes < 65536 ? 4 : 10);
};

/**
 * Create an IPC server for an engine process
 * @param {number} port - Port to listen on (localhost only)
 * @param {string} name - Human-readable name for logs (e.g. 'coinbase-engine')
 * @param {{ secret?: string }} [options] - `secret` overrides the shared env/file secret (tests)
 * @returns {Object}
 */
const createIPCServer = (port, name, options = {}) => {
  const logger = ipcServerLogger(name);
  // Resolved at start() so a missing/unwritable secret fails startup loudly
  // instead of silently leaving the socket open.
  const resolveSecret = options.secret ? () => options.secret : () => getIpcSecret();
  /** @type {WebSocketServer | null} */
  let wss = null;
  /** @type {Promise<void> | null} */
  let startPromise = null;
  /** @type {((error: Error) => void) | null} */
  let rejectStart = null;
  let initializing = false;
  let shuttingDown = false;
  /** @type {Set<import('./ws-server').WebSocketConnection>} */
  const clients = new Set();
  /** @type {Set<Promise<void>>} Outbound frames awaiting their send callback. */
  const pendingBroadcasts = new Set();
  /** @type {Map<string, (payload: any, exchange: string|null, pair: string|null) => Promise<any>>} */
  const requestHandlers = new Map();
  /** @type {Set<(remaining: number) => void>} Observers of a gateway socket closing. */
  const disconnectListeners = new Set();
  /** @type {string[]} Serialized held event frames, oldest first. */
  let heldFrames = [];
  let droppedHeldFrames = 0;
  // Server-wide, across every gateway connection. Only handler settlement
  // releases capacity; losing the requester does not cancel engine work.
  const activeRequests = { ordinary: 0, control: 0 };

  // Built-in, registered for every engine: the gateway opens a maintenance
  // window here before a backup restore so this process stops mutating the
  // files being replaced (issue #429). Registering it centrally keeps the three
  // engine entry points identical and impossible to forget.
  requestHandlers.set(IPC_CHANNELS.ENGINE_MAINTENANCE, async (payload) => {
    const ack = setEngineMaintenance(payload);
    logger.info(
      ack.maintenance
        ? `ℹ️ 🔗 [${name}] Maintenance window OPEN (${ack.maintenance.reason}), mutating requests blocked until ${new Date(ack.maintenance.expiresAt).toISOString()}`
        : `ℹ️ 🔗 [${name}] Maintenance window closed, mutating requests accepted again`,
      { channel: IPC_CHANNELS.ENGINE_MAINTENANCE, active: Boolean(ack.maintenance), kind: ack.maintenance?.kind, reason: ack.maintenance?.reason },
    );
    return ack;
  });

  const start = () => {
    if (startPromise) return startPromise;
    let server;
    try {
      const secret = resolveSecret();
      server = new WebSocketServer({
        port,
        host: '127.0.0.1',
        // Process IPC only: browsers always supply Origin, including opaque
        // ('null') origins. Check presence so an empty header is rejected too.
        // Then require the shared secret: loopback alone is not a credential.
        verifyClient: (req) => {
          if (shuttingDown || Object.prototype.hasOwnProperty.call(req.headers, 'origin')) return false;
          if (ipcSecretMatches(req.headers[IPC_SECRET_HEADER], secret)) return true;
          logger.warn(`⚠️ 🔗 [${name}] IPC connection refused: missing or invalid secret`, { event: 'refused', port });
          return false;
        },
      });
    } catch (err) {
      return Promise.reject(err);
    }
    wss = server;
    startPromise = new Promise((resolve, reject) => {
      const onListening = () => {
        rejectStart = null;
        logger.info(`ℹ️ 🔗 [${name}] IPC server listening on 127.0.0.1:${port}`, { event: 'listening', port });
        resolve();
      };
      rejectStart = (err) => {
        server.removeListener('listening', onListening);
        rejectStart = null;
        startPromise = null;
        wss = null;
        for (const client of clients) client.terminate();
        clients.clear();
        server.close(() => {});
        reject(err);
      };
      server.once('listening', onListening);
    });

    server.on('connection', (ws) => {
      clients.add(ws);
      logger.info(`ℹ️ 🔗 [${name}] IPC client connected (${clients.size} total)`, {
        event: 'connection',
        clients: clients.size,
        port,
      });

      ws.on('message', (data) => {
        let msg;
        try {
          msg = deserialize(data.toString());
        } catch (err) {
          logger.error(`❌ 🔗 [${name}] IPC message deserialize error: ${String(err)}`, {
            event: 'message',
            error: String(err),
          });
          return;
        }
        handleIncoming(ws, msg).catch((err) => {
          logger.error(`❌ 🔗 [${name}] IPC message handler error: ${String(err)}`, {
            event: 'message',
            channel: msg?.channel,
            error: String(err),
          });
        });
      });

      ws.on('close', () => {
        clients.delete(ws);
        logger.info(`ℹ️ 🔗 [${name}] IPC client disconnected (${clients.size} remaining)`, {
          event: 'close',
          clients: clients.size,
        });
        for (const listener of disconnectListeners) {
          try {
            listener(clients.size);
          } catch (err) {
            logger.error(`❌ 🔗 [${name}] IPC disconnect listener failed: ${err.message}`, { event: 'close', error: err.message });
          }
        }
      });

      ws.on('error', (err) => {
        logger.error(`❌ 🔗 [${name}] IPC client error: ${err.message}`, {
          event: 'client-error',
          error: err.message,
        });
      });
    });

    server.on('error', (err) => {
      logger.error(`❌ 🔗 [${name}] IPC server error: ${err.message}`, {
        event: 'server-error',
        port,
        error: err.message,
      });
      if (wss === server && rejectStart) rejectStart(err);
    });

    server.once('close', () => {
      if (wss === server && rejectStart) rejectStart(new Error('IPC server closed before listening'));
    });

    return startPromise;
  };

  /**
   * Handle an incoming message from the gateway
   * @param {import('./ws-server').WebSocketConnection} ws
   * @param {Object} msg
   */
  const handleIncoming = async (ws, msg) => {
    if (msg.type === MSG_TYPE.PING) {
      sendFrame(ws, serialize(createMessage(MSG_TYPE.PONG, 'ping', null)));
      return;
    }

    // Admitted while initializing: startup alerts are what the hold is for.
    if (msg.type === MSG_TYPE.SUBSCRIBE) {
      replayHeldFrames(ws);
      return;
    }

    // Even reads may lazily load a ledger. Admit only liveness probes until
    // restore recovery and migration have completed. Automatic fund starts
    // run after the gate opens, under the start supervisor (issue #1554).
    if (initializing && (msg.type === MSG_TYPE.REQUEST || msg.type === MSG_TYPE.CONFIG_UPDATE)) {
      const refusal = {
        success: false,
        code: 'engine-initializing',
        statusCode: 503,
        error: 'Engine is initializing; retry after startup recovery completes.',
      };
      sendFrame(ws, serialize(createMessage(MSG_TYPE.RESPONSE, msg.channel, refusal, { id: msg.id })));
      return;
    }

    if (shuttingDown) {
      if (msg.type === MSG_TYPE.REQUEST || msg.type === MSG_TYPE.CONFIG_UPDATE) {
        const refusal = {
          success: false,
          code: 'engine-shutting-down',
          statusCode: 503,
          error: 'Engine is shutting down; request rejected.',
        };
        try {
          sendFrame(ws, serialize(createMessage(MSG_TYPE.RESPONSE, msg.channel, refusal, { id: msg.id })));
        } catch { /* client disconnected */ }
      }
      return;
    }

    if (msg.type === MSG_TYPE.REQUEST || msg.type === MSG_TYPE.CONFIG_UPDATE) {
      const channel = msg.type === MSG_TYPE.CONFIG_UPDATE ? 'config_update' : msg.channel;
      const handler = requestHandlers.get(channel);
      if (!handler) {
        const response = createMessage(MSG_TYPE.RESPONSE, msg.channel, null, {
          id: msg.id,
          error: `No handler for channel: ${msg.channel}`,
        });
        sendFrame(ws, serialize(response));
        return;
      }

      // A restore in flight outranks every mutating request: answering one
      // would write the exact files the gateway is replacing.
      const refusal = refuseDuringMaintenance(channel);
      if (refusal) {
        logger.warn(`⚠️ 🔗 [${name}] Refused "${msg.channel}" during maintenance (${refusal.heldBy})`, {
          channel: msg.channel, exchange: msg.exchange, pair: msg.pair,
        });
        sendFrame(ws, serialize(createMessage(MSG_TYPE.RESPONSE, msg.channel, refusal, { id: msg.id })));
        return;
      }

      const lane = ipcRequestLane(channel);
      if (activeRequests[lane] >= IPC_REQUEST_LIMITS[lane]) {
        sendFrame(ws, serialize(createMessage(MSG_TYPE.RESPONSE, msg.channel, engineBusy(), { id: msg.id })));
        return;
      }
      activeRequests[lane]++;
      try {
        const run = () => handler(msg.payload, msg.exchange, msg.pair);
        const result = await ([IPC_CHANNELS.ENGINE_MAINTENANCE, IPC_CHANNELS.ENGINE_BACKUP_PAUSE, IPC_CHANNELS.ENGINE_BACKUP_RESUME].includes(channel) ? run() : trackPendingWrite(`ipc:${channel}`, run));
        const response = createMessage(MSG_TYPE.RESPONSE, msg.channel, result, { id: msg.id });
        sendFrame(ws, serialize(response));
      } catch (err) {
        const response = createMessage(MSG_TYPE.RESPONSE, msg.channel, null, {
          id: msg.id,
          error: err.message,
        });
        sendFrame(ws, serialize(response));
      } finally {
        activeRequests[lane]--;
      }
      return;
    }
  };

  /**
   * Send held frames to a gateway that asked for them, in their original
   * order. A client that never subscribes (an older gateway, an offline
   * maintenance tool) leaves them held.
   * @param {import('./ws-server').WebSocketConnection} ws
   */
  const replayHeldFrames = (ws) => {
    if (ws.readyState !== OPEN || (heldFrames.length === 0 && droppedHeldFrames === 0)) return;
    let delivered = 0;
    while (delivered < heldFrames.length && sendFrame(ws, heldFrames[delivered], 'replay')) delivered++;
    heldFrames = heldFrames.slice(delivered);
    const dropped = droppedHeldFrames;
    if (heldFrames.length === 0) droppedHeldFrames = 0;
    const log = dropped > 0 ? logger.warn : logger.info;
    log(`${dropped > 0 ? '⚠️' : 'ℹ️'} 🔗 [${name}] Delivered ${delivered} held event(s); ${heldFrames.length} remain${dropped > 0 ? `; ${dropped} older event(s) were dropped` : ''}`, {
      event: 'replay', delivered, dropped,
    });
  };

  /**
   * @param {import('./ws-server').WebSocketConnection} client
   * @param {string} data - Serialized frame
   * @param {string} channel - For the failure log
   */
  const sendFrame = (client, data, channel = 'response') => {
    if (client.readyState !== OPEN) return false;
    // bufferedAmount includes encoded WebSocket bytes, so include the next
    // frame's UTF-8 payload and unmasked framing header before queueing it.
    if (client.bufferedAmount + encodedFrameBytes(data) > MAX_PENDING_BYTES) {
      logger.warn(`⚠️ 🔗 [${name}] Disconnecting slow IPC client`, { channel, event: 'backpressure' });
      client.terminate();
      return false;
    }
    let complete;
    const sent = new Promise((resolve) => { complete = resolve; });
    pendingBroadcasts.add(sent);
    let settled = false;
    const onSent = (err) => {
      if (settled) return;
      settled = true;
      pendingBroadcasts.delete(sent);
      complete();
      if (err && client.readyState === OPEN) {
        client.terminate();
        logger.error(`❌ 🔗 [${name}] IPC event send failed: ${err.message}`, {
          channel, event: 'broadcast', error: err.message,
        });
      }
    };
    try {
      client.send(data, onSent);
    } catch (err) {
      onSent(err);
      client.terminate();
      return false;
    }
    return client.readyState === OPEN;
  };

  /**
   * Broadcast an event to all connected gateway clients
   * @param {string} channel - Event channel name
   * @param {*} payload - Event data
   * @param {{room?: string, exchange?: string, pair?: string, hold?: boolean}} [options] - Additional message options
   * `hold` keeps the event for the next subscribing gateway when none is connected.
   */
  const broadcast = (channel, payload, options = {}) => {
    const msg = createMessage(MSG_TYPE.EVENT, channel, payload, options);
    const data = serialize(msg);
    let delivered = false;
    for (const client of clients) {
      if (sendFrame(client, data, channel)) delivered = true;
    }
    if (!delivered && options.hold) {
      // A permanently oversized event can never be replayed. Do not let it
      // poison the head of the hold and disconnect every future subscriber.
      if (encodedFrameBytes(data) > MAX_PENDING_BYTES) {
        droppedHeldFrames++;
        logger.warn(`⚠️ 🔗 [${name}] Dropped oversized held IPC event`, { channel, event: 'oversized-held-event' });
        return;
      }
      heldFrames.push(data);
      if (heldFrames.length > MAX_HELD_EVENTS) {
        droppedHeldFrames += heldFrames.length - MAX_HELD_EVENTS;
        heldFrames = heldFrames.slice(-MAX_HELD_EVENTS);
      }
    }
  };

  // Fatal process guards wait for queued frames to leave the engine socket.
  // The guard owns the timeout, so a wedged socket cannot prevent exit(1).
  const flush = () => Promise.all([...pendingBroadcasts]);

  /**
   * Register a handler for incoming requests on a channel.
   * Handler signature: (payload, exchange, pair) => Promise<any>
   * The pair argument is optional — handlers that don't need it can ignore it
   * (existing handlers using the legacy 2-arg form continue to work since
   * extra arguments are silently ignored).
   *
   * @param {string} channel - Request channel name
   * @param {(payload: any, exchange: string|null, pair: string|null) => Promise<any>} handler
   */
  const onRequest = (channel, handler) => {
    requestHandlers.set(channel, handler);
  };

  /**
   * Observe gateway sockets closing. The engine owns state the gateway opened
   * (a backup pause); when its only client is gone, that state has no owner.
   * @param {(remaining: number) => void} listener - Receives the connected client count
   */
  const onClientDisconnect = (listener) => {
    disconnectListeners.add(listener);
  };

  const stop = () => {
    if (rejectStart) rejectStart(new Error('IPC server stopped before listening'));
    startPromise = null;
    for (const client of clients) {
      client.close();
    }
    clients.clear();
    if (wss) {
      wss.close();
      wss = null;
    }
    logger.info(`ℹ️ 🔗 [${name}] IPC server stopped`, { event: 'stopped', port });
  };

  return {
    start,
    stop,
    broadcast,
    flush,
    onRequest,
    onClientDisconnect,
    setInitializing: (value) => { initializing = Boolean(value); },
    setShuttingDown: (value) => { shuttingDown = Boolean(value); },
    isShuttingDown: () => shuttingDown,
    getClientCount: () => clients.size,
    getHeldEventCount: () => heldFrames.length,
  };
};

module.exports = { createIPCServer, MAX_HELD_EVENTS, MAX_PENDING_BYTES };
