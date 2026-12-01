// @ts-check
/**
 * AI provider security policy.
 *
 * Pure helpers shared by the owned AI provider/run routes, Sentinel and
 * UpDown: secret redaction for provider JSON, the outbound origin allowlist
 * (AI_ALLOWED_ENDPOINTS), provider eligibility and an allowlisted fetch that
 * re-checks every redirect hop.
 */

const REDACTED = '[REDACTED]';
const SECRET_KEYS = /(api[-_]?key|authorization|credential|password|private[-_]?key|secret|token)$/i;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;

/**
 * Remove configured credentials and recognizable tokens from diagnostics.
 * @param {unknown} text
 * @param {unknown[]} [secrets]
 */
const scrubSecretText = (text, secrets = []) => {
  if (typeof text !== 'string') return '';
  let scrubbed = text;
  const literals = secrets.flatMap((secret) => typeof secret === 'string' && secret.length >= 4
    ? [secret, JSON.stringify(secret).slice(1, -1)]
    : []);
  if (literals.length) {
    const pattern = [...new Set([REDACTED, ...literals])]
      .sort((a, b) => b.length - a.length)
      .map((literal) => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('|');
    scrubbed = text.replace(new RegExp(pattern, 'g'), REDACTED);
  }
  // Preserve the authorization scheme and delimiters around the token in JSON or quoted text.
  return scrubbed
    .replace(/\b(Bearer(?:\s|\\[tnr])+)[^\s"'<>\\,;}]+/gi, `$1${REDACTED}`)
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, REDACTED);
};

/**
 * Remove complete reasoning blocks, preserving any unmatched opening tag.
 * @param {unknown} text
 */
const stripThinkBlocks = (text) => {
  if (typeof text !== 'string') return '';

  const open = '<think>';
  const close = '</think>';
  const parts = [];
  let offset = 0;
  for (;;) {
    const start = text.indexOf(open, offset);
    if (start === -1) break;
    const end = text.indexOf(close, start + open.length);
    // No later opening tag can have a closing tag either.
    if (end === -1) break;
    if (start > offset) parts.push(text.slice(offset, start));
    offset = end + close.length;
  }
  if (offset === 0) return text;
  parts.push(text.slice(offset));
  return parts.join('');
};

/**
 * Slice from the first opening brace to the last closing brace.
 * @param {unknown} text
 */
const extractJsonObject = (text) => {
  if (typeof text !== 'string') return null;
  const start = text.indexOf('{');
  if (start === -1) return null;
  const end = text.lastIndexOf('}');
  return end > start ? text.slice(start, end + 1) : null;
};

/**
 * Replace secret-looking values (and declared secretEnvVars) with REDACTED.
 * @param {any} value
 * @returns {any}
 */
const redactSecrets = (value) => {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (!value || typeof value !== 'object') return value;
  const declaredSecrets = new Set(Array.isArray(value.secretEnvVars) ? value.secretEnvVars : []);
  return Object.fromEntries(Object.entries(value).map(([key, nested]) => [
    key,
    key === 'envVars' && nested && typeof nested === 'object'
      ? Object.fromEntries(Object.entries(nested).map(([envKey, envValue]) => [
        envKey,
        (declaredSecrets.has(envKey) || SECRET_KEYS.test(envKey)) && envValue ? REDACTED : redactSecrets(envValue),
      ]))
      : SECRET_KEYS.test(key) && nested ? REDACTED : redactSecrets(nested),
  ]));
};

/**
 * Put stored values back wherever a client echoed REDACTED.
 * @param {any} incoming
 * @param {any} existing
 * @returns {any}
 */
const restoreRedactedValues = (incoming, existing) => {
  if (incoming === REDACTED) return existing;
  if (Array.isArray(incoming)) return incoming.map((value, index) => restoreRedactedValues(value, existing?.[index]));
  if (!incoming || typeof incoming !== 'object') return incoming;
  return Object.fromEntries(Object.entries(incoming).map(([key, value]) => [
    key,
    restoreRedactedValues(value, existing?.[key]),
  ]));
};

/**
 * @param {string} [value] - comma-separated origins (defaults to AI_ALLOWED_ENDPOINTS)
 * @returns {Set<string>}
 */
const parseAllowedOrigins = (value = process.env.AI_ALLOWED_ENDPOINTS || '') => new Set(
  value.split(',').map((entry) => entry.trim()).filter(Boolean).map((entry) => new URL(entry).origin)
);

/**
 * @param {URL} endpoint
 * @param {Set<string>} allowedOrigins
 */
const validateOrigin = (endpoint, allowedOrigins) => {
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') return 'must use http or https';
  if (endpoint.username || endpoint.password) return 'must not contain credentials';
  if (!allowedOrigins.has(endpoint.origin)) return `origin is not allowlisted: ${endpoint.origin}`;
  return null;
};

class AiEndpointError extends Error {}

/**
 * Why a provider may not be stored or contacted, or null when it may.
 * @param {any} provider
 * @param {Set<string>} allowedOrigins
 * @returns {string | null}
 */
const validateProvider = (provider, allowedOrigins) => {
  if (provider?.type === 'cli') return 'CLI providers are not supported; configure an API provider';
  if (provider?.type !== 'api') return 'Provider type must be api';
  const endpoint = typeof provider.endpoint === 'string' ? URL.parse(provider.endpoint) : null;
  if (!endpoint) return 'Provider endpoint must be a valid URL';
  const error = validateOrigin(endpoint, allowedOrigins);
  return error ? `Provider endpoint ${error}` : null;
};

/**
 * Bound bytes before any text/JSON decoding or SSE buffering. Content-Length
 * is only a peer claim, so the streamed count is always authoritative.
 * @param {Response} response
 * @param {AbortSignal | null | undefined} signal
 * @returns {Response}
 */
const boundResponse = (response, signal) => {
  if (!response.body) return response;
  const reader = response.body.getReader();
  let bytes = 0;
  let finished = false;
  let onAbort;
  const finish = () => {
    finished = true;
    signal?.removeEventListener('abort', onAbort);
  };
  // Cancellation must not delay the bounded failure if the peer stalls while
  // closing. Release the lock after an outstanding read/cancel has settled.
  const cancel = (reason) => {
    finish();
    void reader.cancel(reason).catch(() => {}).finally(() => reader.releaseLock());
  };
  const body = new ReadableStream({
    start(controller) {
      onAbort = () => {
        if (finished) return;
        const error = signal?.reason || new DOMException('The operation was aborted', 'AbortError');
        controller.error(error);
        cancel(error);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (finished) return;
        if (done) {
          finish();
          reader.releaseLock();
          controller.close();
          return;
        }
        bytes += value.byteLength;
        if (bytes > MAX_RESPONSE_BYTES) {
          const error = new Error(`AI provider response exceeded ${MAX_RESPONSE_BYTES} bytes (20 MiB)`);
          controller.error(error);
          cancel(error);
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        if (finished) return;
        controller.error(error);
        cancel(error);
      }
    },
    cancel(reason) { cancel(reason); },
  }, { highWaterMark: 0 });
  const bounded = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  for (const key of ['url', 'redirected', 'type']) {
    Object.defineProperty(bounded, key, { value: response[key] });
  }
  return bounded;
};

/**
 * A fetch that only contacts allowlisted origins and follows redirects
 * manually, re-checking each hop and dropping Authorization across origins.
 * @param {Set<string>} allowedOrigins
 * @param {typeof fetch} [fetchImpl]
 * @returns {(input: string | URL, init?: RequestInit) => Promise<Response>}
 */
const createAllowlistedFetch = (allowedOrigins, fetchImpl = globalThis.fetch) => async (input, init = {}) => {
  let url = new URL(input);
  /** @type {RequestInit} */
  let options = { ...init, redirect: 'manual' };
  for (let redirects = 0; ; redirects += 1) {
    options.signal?.throwIfAborted();
    const error = validateOrigin(url, allowedOrigins);
    if (error) throw new AiEndpointError(`AI provider ${redirects ? 'redirect ' : ''}${error}`);
    const response = await fetchImpl(url, options);
    if (!REDIRECT_STATUSES.has(response.status)) return boundResponse(response, options.signal);
    const location = response.headers.get('location');
    if (!location) return boundResponse(response, options.signal);
    void response.body?.cancel().catch(() => {});
    if (redirects === MAX_REDIRECTS) throw new Error('AI provider exceeded the redirect limit');

    const nextUrl = URL.parse(location, url);
    if (!nextUrl) throw new AiEndpointError('AI provider redirect must be a valid URL');
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && options.method === 'POST')) {
      options = { ...options, method: 'GET' };
      delete options.body;
    }
    if (nextUrl.origin !== url.origin && options.headers) {
      const headers = new Headers(options.headers);
      headers.delete('authorization');
      options = { ...options, headers };
    }
    url = nextUrl;
  }
};

module.exports = {
  AiEndpointError,
  MAX_RESPONSE_BYTES,
  REDACTED,
  createAllowlistedFetch,
  extractJsonObject,
  parseAllowedOrigins,
  redactSecrets,
  restoreRedactedValues,
  scrubSecretText,
  stripThinkBlocks,
  validateProvider,
};
