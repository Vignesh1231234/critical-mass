const crypto = require('crypto');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { atomicWriteSync } = require('./durable-write');
const { signJwt, verifyHs256Jwt } = require('./jwt');
const { jsonReadError } = require('./json-diagnostics');
const { isLoopbackHost } = require('./gateway-listen');
const { log } = require('./logger');

const COOKIE_NAME = 'critical_mass_operator';
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_BYTES = 256;
const ATTEMPT_WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 5;
const MAX_TRACKED_PEERS = 1024;
const MAX_PASSWORD_HASH_JOBS = 16;
const MIN_BOOTSTRAP_SECRET_LENGTH = 32;
const BOOTSTRAP_HEADER = 'x-operator-bootstrap';
const PROXY_HEADERS = ['x-forwarded-for', 'forwarded', 'via', 'x-real-ip', 'x-forwarded-proto', 'x-forwarded-port', 'x-forwarded-server'];

const parseCookies = (header = '') => Object.fromEntries(
  header.split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
    const separator = part.indexOf('=');
    return separator === -1
      ? [part, '']
      : [part.slice(0, separator), part.slice(separator + 1)];
  })
);

const readBearerToken = (header = '') => {
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1] || null;
};

const timingSafeEqual = (left, right) => {
  const leftBuffer = Buffer.from(String(left || ''));
  const rightBuffer = Buffer.from(String(right || ''));
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
};

const requestOriginMatches = (req) => {
  const getHeader = (name) => (typeof req?.get === 'function' ? req.get(name) : req?.headers?.[name]) || '';
  const origin = getHeader('origin');
  if (!origin) return true;
  const hostHeader = getHeader('x-forwarded-host') || getHeader('host');
  const expectedHost = hostHeader.split(',')[0].trim();
  const forwardedProto = getHeader('x-forwarded-proto').split(',')[0].trim().toLowerCase();
  const expectedProtocol = forwardedProto || req?.protocol || (req?.socket?.encrypted ? 'https' : 'http');
  if (!URL.canParse(origin)) return false;
  const parsed = new URL(origin);
  return parsed.origin === origin
    && parsed.protocol === `${expectedProtocol}:`
    && parsed.host.toLowerCase() === expectedHost.toLowerCase();
};

const isLoopbackRequest = (req) => {
  if (!requestOriginMatches(req)) return false;
  if (!isLoopbackHost(req?.socket?.remoteAddress)) return false;
  const getHeader = (name) => (typeof req?.get === 'function' ? req.get(name) : req?.headers?.[name]) || '';
  const hasHeader = (name) => (req?.headers ? name in req.headers : Boolean(getHeader(name)));
  const isLoopbackHostHeader = (hostHeader) => {
    const host = hostHeader.trim();
    const hostname = host.startsWith('[')
      ? host.slice(1, host.indexOf(']'))
      : host.split(':')[0];
    return isLoopbackHost(hostname);
  };
  const host = getHeader('host');
  const forwardedHost = getHeader('x-forwarded-host');
  if (!host || !host.split(',').every(isLoopbackHostHeader)) return false;
  if (forwardedHost && !forwardedHost.split(',').every(isLoopbackHostHeader)) return false;

  // A loopback proxy may preserve the original client. Forwarding headers can
  // only downgrade trust: every reported hop must also be loopback.
  const forwarded = getHeader('x-forwarded-for')
    .split(',')
    .map((address) => address.trim())
    .filter(Boolean);
  if (forwarded.length > 0) return forwarded.every(isLoopbackHost);
  // Any other proxy marker (including an empty X-Forwarded-For) means a proxy
  // is in front and the real client is unknown, so it is not a local browser.
  if (PROXY_HEADERS.some(hasHeader)) return false;
  // Residual limit: a proxy that adds no headers at all (e.g. bare nginx
  // proxy_pass) is indistinguishable from a direct local browser. Such
  // deployments must set X-Forwarded-For or use OPERATOR_BOOTSTRAP_SECRET.
  return true;
};

const submittedSecret = (body = {}) => {
  const value = body.password ?? body.token;
  return typeof value === 'string' ? value : '';
};

// Keep one active KDF across all peers, with a bounded FIFO for concurrent requests.
let pendingPasswordHashes = 0;
let passwordHashTail = Promise.resolve();
const authError = (status, message, headers) => Object.assign(new Error(message), { status, headers });
const checkPasswordSize = (password) => {
  if (Buffer.byteLength(password) > MAX_PASSWORD_BYTES) {
    throw authError(400, `Password must be at most ${MAX_PASSWORD_BYTES} bytes`);
  }
};
const hashPassword = async (password, saltHex) => {
  checkPasswordSize(password);
  if (pendingPasswordHashes >= MAX_PASSWORD_HASH_JOBS) {
    throw authError(429, 'Password verification queue is full; retry later', { 'Retry-After': '1' });
  }
  pendingPasswordHashes += 1;
  const job = passwordHashTail.then(() => new Promise((resolve, reject) => {
    crypto.scrypt(password, Buffer.from(saltHex, 'hex'), 32, (error, key) => {
      if (error) return reject(error);
      resolve(key.toString('hex'));
    });
  }));
  // Preserve the job error for its caller and let the next queued job start.
  passwordHashTail = job.then(() => undefined, () => undefined);
  try {
    return await job;
  } finally {
    pendingPasswordHashes -= 1;
  }
};

const makeRecord = async (password) => {
  const salt = crypto.randomBytes(16).toString('hex');
  return {
    kdf: 'scrypt',
    salt,
    hash: await hashPassword(password, salt),
    sessionKey: crypto.randomBytes(32).toString('hex'),
    sessionEpoch: 1,
    updatedAt: new Date().toISOString(),
  };
};

/**
 * Operator auth starts in a fail-closed bootstrap state. The first password may
 * be enrolled from loopback, or remotely with an out-of-band bootstrap secret.
 * Once enrollment succeeds, that bootstrap secret cannot be reused.
 *
 * @param {Object} [opts]
 * @param {string} [opts.authFile]
 * @param {Function} [opts.readJSON]
 * @param {Function} [opts.writeJSON]
 * @param {string} [opts.bootstrapSecret]
 * @param {string} [opts.bootstrapSecretFile]
 * @param {string} [opts.localBootstrapSecretFile] While bootstrapping with no
 *   configured secret, a generated owner-only secret file that enrollment must
 *   present (X-Operator-Bootstrap). It never enables a remote listener.
 * @param {Function} [opts.onPasswordChanged] Called after successful credential persistence
 * @param {Function} [opts.onSessionsRevoked] Called after sign-out bumps the session epoch
 * @param {Function} [opts.onPasswordRemoved]
 * @param {() => number} [opts.now] Clock for the peer attempt window
 * @param {(req: import('express').Request) => boolean} [opts.isTrustedBootstrapRequest]
 */
const authFileUnreadableError = () => ({
  error: 'Operator auth file is unreadable; move data/operator-auth.json aside and restart the gateway to re-enroll',
});

/**
 * @param {string} file
 * @returns {string|null} Why the file is unreadable, or null when it is
 *   missing or holds a recognized record (a password, or the cleared
 *   `state: 'bootstrap'` marker). Anything else present is not "unset".
 */
const unreadableAuthFileReason = (file) => {
  let content;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return err.code === 'ENOENT' ? null : jsonReadError(err, path.basename(file)).message;
  }
  if (!content.trim()) return 'file is empty';
  try {
    const saved = JSON.parse(content);
    const recognized = (saved?.salt && saved?.hash) || saved?.state === 'bootstrap';
    return recognized ? null : 'no password record or bootstrap marker';
  } catch (err) {
    return jsonReadError(err, path.basename(file)).message;
  }
};

const loadOrCreateLocalSecret = (file) => {
  try {
    const existing = fs.readFileSync(file, 'utf8').split('\n')[0].trim();
    if (Buffer.byteLength(existing) >= MIN_BOOTSTRAP_SECRET_LENGTH) {
      fs.chmodSync(file, 0o600);
      return existing;
    }
  } catch { /* missing or unreadable: generate a fresh one */ }
  return createLocalSecret(file);
};

const createLocalSecret = (file) => {
  const secret = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteSync(file, `${secret}\n`);
  return secret;
};

const createOperatorAuth = ({
  authFile = null,
  readJSON = null,
  writeJSON = null,
  bootstrapSecret = '',
  bootstrapSecretFile = '',
  localBootstrapSecretFile = '',
  onPasswordChanged = null,
  onSessionsRevoked = null,
  onPasswordRemoved = null,
  isTrustedBootstrapRequest = isLoopbackRequest,
  now = Date.now,
  trustProxy = process.env.OPERATOR_TRUST_PROXY === 'true',
} = {}) => {
  const attempts = new Map();
  // Behind a reverse proxy every client shares the proxy's socket address, so
  // one party could lock the operator out. With OPERATOR_TRUST_PROXY the proxy
  // must append or overwrite X-Forwarded-For; the last hop (the one it wrote)
  // keys the budget, since earlier hops are client-controlled.
  const peerOf = (req) => {
    const socketPeer = req?.socket?.remoteAddress;
    if (!trustProxy) return socketPeer;
    const raw = req?.headers?.['x-forwarded-for'];
    const hops = (Array.isArray(raw) ? raw.join(',') : String(raw || '')).split(',');
    const last = hops[hops.length - 1].trim();
    return net.isIP(last) ? last : socketPeer;
  };
  // A successful credential check must not consume the failed-attempt budget.
  const refundAttempt = (req) => {
    const entry = req?.operatorAttemptEntry;
    if (!entry) return;
    req.operatorAttemptEntry = null;
    if (entry.count > 0) entry.count -= 1;
  };
  const reserveAttempt = (peer = 'unknown') => {
    const time = now();
    for (const [tracked, entry] of attempts) {
      if (time >= entry.expires) attempts.delete(tracked);
    }
    // Without a trusted proxy, forwarded headers never create a fresh budget. Unknown peers share one.
    let entry = attempts.get(peer);
    if (!entry && attempts.size < MAX_TRACKED_PEERS) {
      entry = { count: 0, expires: time + ATTEMPT_WINDOW_MS };
      attempts.set(peer, entry);
    }
    if (!entry || entry.count >= MAX_ATTEMPTS) {
      const retryAfter = String(Math.max(1, Math.ceil(((entry?.expires || time + ATTEMPT_WINDOW_MS) - time) / 1000)));
      throw authError(429, 'Too many authentication attempts; retry later', { 'Retry-After': retryAfter });
    }
    entry.count += 1;
    return entry;
  };
  const limitAttempts = (req, res, next) => {
    try {
      req.operatorAttemptEntry = reserveAttempt(peerOf(req));
      req.operatorAttemptReserved = true;
      next();
    } catch (error) {
      res.set('Retry-After', error.headers['Retry-After']);
      res.status(error.status).json({ error: error.message });
    }
  };
  const validatePasswords = (req, res, next) => {
    for (const value of [submittedSecret(req.body), req.body?.currentPassword, readBearerToken(req.headers.authorization)]) {
      if (typeof value === 'string') checkPasswordSize(value);
    }
    next();
  };
  let record = null;
  // A present-but-unreadable auth file must NOT look like "no password set":
  // that would reopen bootstrap enrollment. Fail closed until the operator
  // moves the file aside.
  let authFileUnreadable = false;
  if (authFile && readJSON) {
    const reason = unreadableAuthFileReason(authFile);
    if (reason) {
      authFileUnreadable = true;
      log('ERROR', `🔐 ${authFile} is present but unreadable (${reason}). Operator sign-in and enrollment are refused. Move that file aside (do not delete it if it holds a password you need) and restart to re-enroll.`);
    } else {
      const saved = readJSON(authFile, null);
      if ((saved?.salt && saved?.hash) || saved?.state === 'bootstrap') record = saved;
    }
  }

  if (bootstrapSecret && Buffer.byteLength(bootstrapSecret) < MIN_BOOTSTRAP_SECRET_LENGTH) {
    throw new Error(`OPERATOR_BOOTSTRAP_SECRET must be at least ${MIN_BOOTSTRAP_SECRET_LENGTH} bytes`);
  }

  const hasPassword = () => Boolean(record?.salt && record?.hash);
  const isBootstrapping = () => !hasPassword() && !authFileUnreadable;
  const isRequired = () => true;
  const bootstrapSecretHash = bootstrapSecret
    ? crypto.createHash('sha256').update(bootstrapSecret).digest('hex')
    : '';
  const hasRemoteBootstrap = () => Boolean(
    !authFileUnreadable && bootstrapSecretHash && bootstrapSecretHash !== record?.bootstrapConsumedHash
  );
  if (isBootstrapping() && !hasRemoteBootstrap() && !localBootstrapSecretFile) {
    log('WARN', '🔐 Operator bootstrap is open to loopback requests. A local reverse proxy must send X-Forwarded-For with the real client address; otherwise set OPERATOR_BOOTSTRAP_SECRET.');
  }

  // Locality cannot be proven from headers (a bare reverse proxy adds none), so
  // the generated file is the only proof a host operator can give.
  let localBootstrapSecret = '';
  if (localBootstrapSecretFile && !hasRemoteBootstrap() && isBootstrapping()) {
    localBootstrapSecret = loadOrCreateLocalSecret(localBootstrapSecretFile);
    log('WARN', `🔐 Operator enrollment requires the bootstrap secret in ${localBootstrapSecretFile} (owner-only; enter it in the setup screen).`);
  }

  // Sessions are signed with a random per-install key that is independent of the
  // password hash, and carry the epoch they were minted in. Bumping the epoch
  // (sign-out, password change) revokes every outstanding session.
  const sessionEpoch = () => (Number.isInteger(record?.sessionEpoch) ? record.sessionEpoch : 1);
  const sessionSecret = () => record?.sessionKey || '';

  // Lazy migration: records written before sessionKey existed get one on first
  // load. This signs out existing browser sessions exactly once.
  if (record?.salt && record?.hash && !record.sessionKey) {
    const migrated = { ...record, sessionKey: crypto.randomBytes(32).toString('hex'), sessionEpoch: 1 };
    try {
      if (authFile && writeJSON) writeJSON(authFile, migrated);
    } catch (error) {
      log('WARN', `🔐 Could not persist the new session key to ${authFile}: ${error.message}. Sessions will reset on restart.`);
    }
    record = migrated;
  }

  const createSession = () => signJwt(
    { sub: 'operator', role: 'operator', ep: sessionEpoch() },
    sessionSecret(),
    { algorithm: 'HS256', audience: 'critical-mass', issuer: 'critical-mass', expiresIn: SESSION_TTL_SECONDS }
  );

  const verifySession = (token) => {
    const claims = verifyHs256Jwt(token, sessionSecret(), { audience: 'critical-mass', issuer: 'critical-mass' });
    return Boolean(claims) && claims.ep === sessionEpoch();
  };

  const passwordMatches = async (password) => {
    if (!password || !record?.salt || !record?.hash) return false;
    const expected = record;
    const hash = await hashPassword(password, expected.salt);
    return record === expected && timingSafeEqual(hash, expected.hash);
  };

  const bootstrapSecretMatches = (req) => {
    const expected = hasRemoteBootstrap() ? bootstrapSecret : localBootstrapSecret;
    return Boolean(expected) && timingSafeEqual(req.get(BOOTSTRAP_HEADER), expected);
  };

  const canBootstrap = (req) => (
    (isTrustedBootstrapRequest(req) && requestOriginMatches(req)) || bootstrapSecretMatches(req)
  );

  const persist = (next) => {
    if (authFile && writeJSON) writeJSON(authFile, next);
    record = next;
  };

  const authenticate = async (headers = {}, peer, attemptReserved = false) => {
    if (!hasPassword()) return null;

    const bearer = readBearerToken(headers.authorization);
    if (bearer) {
      // Reserve before the KDF so every credential entry point shares the same
      // peer budget. Successful automation does not accumulate failed guesses.
      const attempt = attemptReserved ? null : reserveAttempt(peer);
      if (await passwordMatches(bearer)) {
        if (attempt) attempt.count -= 1;
        return { source: 'bearer' };
      }
    }

    const session = parseCookies(headers.cookie)[COOKIE_NAME];
    if (!session) return null;
    return verifySession(session) ? { source: 'session' } : null;
  };

  const requireAuth = async (req, res, next) => {
    const auth = await authenticate(req.headers, peerOf(req), req.operatorAttemptReserved);
    if (!auth) return res.status(401).json({ error: 'Operator authentication required' });
    if (auth.source === 'session' && !requestOriginMatches(req)) {
      return res.status(403).json({ error: 'Request origin is not authorized' });
    }
    req.operator = { role: 'operator', authSource: auth.source };
    next();
  };

  // Realtime bus upgrade check (src/realtime-bus.js): the same session cookie
  // or bearer password as requireAuth. A browser always sends Origin on a
  // WebSocket handshake, and it must name this gateway — the same rule as a
  // session-authenticated API request, so another page cannot ride the
  // operator's cookie.
  const authorizeUpgrade = async (req) => {
    if (!requestOriginMatches(req)) return false;
    return Boolean(await authenticate(req.headers, peerOf(req)));
  };

  const setSessionCookie = (req, res) => {
    const forwardedProto = (req.get('x-forwarded-proto') || '').split(',')[0].trim();
    const secure = req.secure || forwardedProto === 'https';
    res.cookie(COOKIE_NAME, createSession(), {
      httpOnly: true,
      sameSite: 'strict',
      secure,
      maxAge: SESSION_TTL_SECONDS * 1000,
      path: '/',
    });
  };

  const registerSessionRoutes = (app) => {
    app.get('/api/auth/session', async (req, res) => {
      const auth = await authenticate(req.headers, peerOf(req), req.operatorAttemptReserved);
      if (auth?.source === 'session' && !requestOriginMatches(req)) {
        return res.status(403).json({ error: 'Request origin is not authorized' });
      }
      if (auth?.source === 'session') setSessionCookie(req, res);
      res.json({
        authenticated: Boolean(auth),
        required: true,
        bootstrapRequired: isBootstrapping(),
        bootstrapSecretRequired: isBootstrapping() && !isTrustedBootstrapRequest(req),
        ...(authFileUnreadable && { authFileUnreadable: true }),
      });
    });

    app.post('/api/auth/session', validatePasswords, limitAttempts, async (req, res) => {
      if (authFileUnreadable) return res.status(503).json(authFileUnreadableError());
      if (isBootstrapping()) {
        return res.status(401).json({ error: 'Operator setup is required' });
      }
      if (!await passwordMatches(submittedSecret(req.body))) {
        return res.status(401).json({ error: 'Invalid operator password' });
      }
      refundAttempt(req);
      setSessionCookie(req, res);
      res.json({ authenticated: true, required: true });
    });

    app.put('/api/auth/password', validatePasswords, limitAttempts, async (req, res) => {
      if (authFileUnreadable) return res.status(503).json(authFileUnreadableError());
      const previousRecord = record;
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
      if (Buffer.byteLength(password) < MIN_PASSWORD_LENGTH) {
        return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` });
      }
      if (isBootstrapping() && !canBootstrap(req)) {
        return res.status(403).json({ error: 'Initial operator setup requires loopback access or a valid bootstrap secret' });
      }
      const auth = await authenticate(req.headers, peerOf(req), req.operatorAttemptReserved);
      if (auth?.source === 'session' && !requestOriginMatches(req)) {
        return res.status(403).json({ error: 'Request origin is not authorized' });
      }
      // A bearer token already proves knowledge of the current password (it IS the
      // password); a session cookie does not, so it must not exempt the caller from
      // the currentPassword check below.
      if (hasPassword() && auth?.source !== 'bearer') {
        if (!currentPassword) {
          return res.status(401).json({ error: 'Current password is required' });
        }
        if (!await passwordMatches(currentPassword)) {
          return res.status(401).json({ error: 'Current password is incorrect' });
        }
      }
      refundAttempt(req);
      const nextRecord = await makeRecord(password);
      if (record !== previousRecord) throw authError(409, 'Operator password changed; retry with current credentials');
      persist({
        ...nextRecord,
        sessionEpoch: sessionEpoch() + 1,
        bootstrapConsumedHash: bootstrapSecretHash || record?.bootstrapConsumedHash || null,
      });
      onPasswordChanged?.();
      localBootstrapSecret = '';
      for (const file of [bootstrapSecretFile, localBootstrapSecretFile]) {
        if (!file) continue;
        try { fs.unlinkSync(file); } catch { /* already consumed in the auth record */ }
      }
      setSessionCookie(req, res);
      log('INFO', '🔐 Operator password set — gateway sign-in is now required');
      res.json({ authenticated: true, required: true, bootstrapRequired: false });
    });

    app.delete('/api/auth/password', validatePasswords, limitAttempts, async (req, res) => {
      if (authFileUnreadable) return res.status(503).json(authFileUnreadableError());
      if (!hasPassword()) {
        return res.json({ authenticated: false, required: true, bootstrapRequired: true });
      }
      const previousRecord = record;
      if ((await authenticate(req.headers, peerOf(req), req.operatorAttemptReserved))?.source === 'session' && !requestOriginMatches(req)) {
        return res.status(403).json({ error: 'Request origin is not authorized' });
      }
      const currentPassword = submittedSecret(req.body);
      if (!await passwordMatches(currentPassword)) {
        return res.status(401).json({ error: 'Current password is required to reset it' });
      }
      refundAttempt(req);
      if (record !== previousRecord) throw authError(409, 'Operator password changed; retry with current credentials');
      const nextLocalSecret = localBootstrapSecretFile && !hasRemoteBootstrap()
        ? createLocalSecret(localBootstrapSecretFile)
        : '';
      persist({
        state: 'bootstrap',
        bootstrapConsumedHash: record.bootstrapConsumedHash || null,
        updatedAt: new Date().toISOString(),
      });
      localBootstrapSecret = nextLocalSecret;
      onPasswordRemoved?.();
      res.clearCookie(COOKIE_NAME, { httpOnly: true, sameSite: 'strict', path: '/' });
      log('INFO', '🔐 Operator password cleared — local bootstrap is required');
      res.json({ authenticated: false, required: true, bootstrapRequired: true });
    });

    app.delete('/api/auth/session', async (req, res) => {
      const auth = await authenticate(req.headers, peerOf(req), req.operatorAttemptReserved);
      if (auth?.source === 'session' && !requestOriginMatches(req)) {
        return res.status(403).json({ error: 'Request origin is not authorized' });
      }
      // Only a valid session may revoke: bump the epoch so a copied cookie dies too.
      if (auth?.source === 'session' && hasPassword()) {
        persist({ ...record, sessionEpoch: sessionEpoch() + 1 });
        onSessionsRevoked?.();
      }
      res.clearCookie(COOKIE_NAME, { httpOnly: true, sameSite: 'strict', path: '/' });
      res.status(204).send();
    });
  };

  return {
    authenticate,
    registerSessionRoutes,
    requireAuth,
    authorizeUpgrade,
    hasPassword,
    hasRemoteBootstrap,
    isBootstrapping,
    isRequired,
  };
};

module.exports = {
  COOKIE_NAME,
  BOOTSTRAP_HEADER,
  MIN_BOOTSTRAP_SECRET_LENGTH,
  MIN_PASSWORD_LENGTH,
  MAX_PASSWORD_BYTES,
  SESSION_TTL_SECONDS,
  createOperatorAuth,
  isLoopbackRequest,
  parseCookies,
  readBearerToken,
};
