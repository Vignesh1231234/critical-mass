// @ts-check
/**
 * URL Validator — SSRF Defence
 *
 * Validates external RSS URLs for Sentinel configuration and polling. Rejects:
 *   - Non-http/https schemes
 *   - Private IPv4 ranges (RFC 1918, loopback, link-local, unspecified, and other reserved)
 *   - Non-global-unicast IPv6 addresses, plus IPv4-mapped addresses whose embedded IPv4 is private
 *   - localhost (including trailing-dot variants like 'localhost.')
 *   - Hostnames that DNS-resolve to any of the above private addresses
 */

'use strict';

const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');

// Resolve through dns.lookup at call time (not a promisified copy captured at
// load) so the connect-time hook and this pre-flight check share one resolver.
/** @param {string} hostname @param {import('dns').LookupAllOptions} options @returns {Promise<import('dns').LookupAddress[]>} */
const dnsLookup = (hostname, options) => new Promise((resolve, reject) => {
  dns.lookup(hostname, options, (err, addresses) => (err ? reject(err) : resolve(addresses)));
});

/**
 * Private / reserved IPv4 CIDR ranges to block.
 * Each entry is [networkInt, maskInt].
 */
const BLOCKED_IPV4_RANGES = [
  // 0.0.0.0/8 — unspecified / "this" network
  [0x00000000, 0xff000000],
  // 10.0.0.0/8 — RFC 1918
  [0x0a000000, 0xff000000],
  // 100.64.0.0/10 — Shared address space (carrier-grade NAT)
  [0x64400000, 0xffc00000],
  // 127.0.0.0/8 — loopback
  [0x7f000000, 0xff000000],
  // 169.254.0.0/16 — link-local / cloud metadata (AWS/GCP/Azure)
  [0xa9fe0000, 0xffff0000],
  // 172.16.0.0/12 — RFC 1918
  [0xac100000, 0xfff00000],
  // 192.0.0.0/24 — IETF Protocol Assignments
  [0xc0000000, 0xffffff00],
  // 192.168.0.0/16 — RFC 1918
  [0xc0a80000, 0xffff0000],
  // 198.18.0.0/15 — Benchmark testing
  [0xc6120000, 0xfffe0000],
  // 198.51.100.0/24 — TEST-NET-2 (documentation)
  [0xc6336400, 0xffffff00],
  // 203.0.113.0/24 — TEST-NET-3 (documentation)
  [0xcb007100, 0xffffff00],
  // 240.0.0.0/4 — Reserved
  [0xf0000000, 0xf0000000],
  // 255.255.255.255/32 — Limited broadcast
  [0xffffffff, 0xffffffff],
];

/**
 * Convert a dotted-decimal IPv4 string to a 32-bit unsigned integer.
 * Returns null if the input is not a valid IPv4 address.
 * @param {string} ip
 * @returns {number | null}
 */
function ipv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    const byte = parseInt(part, 10);
    if (!Number.isInteger(byte) || byte < 0 || byte > 255 || String(byte) !== part) return null;
    n = (n << 8) | byte;
  }
  // Shift to unsigned 32-bit
  return n >>> 0;
}

/**
 * Return true if the IPv4 address falls within any blocked range.
 * @param {string} ip
 * @returns {boolean}
 */
function isBlockedIPv4(ip) {
  const n = ipv4ToInt(ip);
  if (n === null) return false;
  for (const [network, mask] of BLOCKED_IPV4_RANGES) {
    if ((n & mask) >>> 0 === network) return true;
  }
  return false;
}

/**
 * Parse an IPv6 address into eight 16-bit words. IPv4 dotted-decimal tails
 * are converted first so compressed and mixed representations share the same
 * binary classification.
 * @param {string} ip
 * @returns {number[] | null}
 */
function ipv6ToWords(ip) {
  let addr = ip.replace(/^\[|\]$/g, '').toLowerCase();

  // Zone identifiers are meaningful only with a local interface and must not
  // be accepted as public destinations.
  if (addr.includes('%')) return null;

  const lastColon = addr.lastIndexOf(':');
  const dottedTail = addr.slice(lastColon + 1);
  if (dottedTail.includes('.')) {
    if (lastColon < 0) return null;
    const ipv4 = ipv4ToInt(dottedTail);
    if (ipv4 === null) return null;
    addr = `${addr.slice(0, lastColon + 1)}${(ipv4 >>> 16).toString(16)}:${(ipv4 & 0xffff).toString(16)}`;
  }

  if (!/^[0-9a-f:]+$/.test(addr)) return null;
  const halves = addr.split('::');
  if (halves.length > 2) return null;

  /** @param {string} half @returns {number[] | null} */
  const parseHalf = (half) => {
    if (!half) return [];
    const fields = half.split(':');
    if (fields.some(field => !/^[0-9a-f]{1,4}$/.test(field))) return null;
    return fields.map(field => parseInt(field, 16));
  };

  const left = parseHalf(halves[0]);
  const right = parseHalf(halves[1] || '');
  if (!left || !right) return null;

  const wordCount = left.length + right.length;
  if (halves.length === 1) return wordCount === 8 ? left : null;
  if (wordCount >= 8) return null;
  return [...left, ...Array(8 - wordCount).fill(0), ...right];
}

/**
 * Return true unless the address is IPv6 global unicast (2000::/3), or an
 * IPv4-mapped address whose embedded IPv4 address passes the public-address
 * policy. Parsing before classification covers compressed, expanded, and
 * mixed IPv6 representations without relying on textual prefix fragments.
 * @param {string} ip
 * @returns {boolean}
 */
function isBlockedIPv6(ip) {
  const words = ipv6ToWords(ip);
  if (!words) return true;

  const ipv4Mapped = words.slice(0, 5).every(word => word === 0) && words[5] === 0xffff;
  if (ipv4Mapped) {
    const dotted = `${words[6] >>> 8}.${words[6] & 0xff}.${words[7] >>> 8}.${words[7] & 0xff}`;
    return isBlockedIPv4(dotted);
  }

  return (words[0] & 0xe000) !== 0x2000;
}

/**
 * Run textual checks on a URL hostname (after URL parsing, brackets stripped).
 * Covers bare IPs and localhost variants before DNS resolution.
 * @param {string} hostname — lower-cased hostname from parsed URL
 * @returns {{ blocked: boolean, reason?: string }}
 */
function checkHostnameTextual(hostname) {
  // Strip trailing dot (FQDN notation) — e.g. "localhost." → "localhost"
  const h = hostname.replace(/\.$/, '');

  // Reject localhost in all forms (with or without trailing dot)
  if (h === 'localhost') {
    return { blocked: true, reason: 'Endpoint hostname resolves to a private address (localhost)' };
  }

  // Bare IPv4 address
  if (net.isIPv4(h)) {
    if (isBlockedIPv4(h)) {
      return { blocked: true, reason: `Endpoint IP address is in a private/reserved range: ${h}` };
    }
    return { blocked: false };
  }

  // Bare IPv6 address (Node's URL parser strips brackets; net.isIPv6 handles unbracketed form)
  if (net.isIPv6(h)) {
    if (isBlockedIPv6(h)) {
      return { blocked: true, reason: `Endpoint IPv6 address is in a private/reserved range: ${h}` };
    }
    return { blocked: false };
  }

  return { blocked: false };
}

/**
 * Bound the validation lookup even though the OS resolver cannot be cancelled.
 * Both late outcomes remain observed, but can no longer advance the operation.
 * @param {string} hostname
 * @param {AbortSignal | undefined} signal
 * @param {number} timeoutMs
 */
function lookupForValidation(hostname, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, addresses) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(addresses);
    };
    const onAbort = () => finish(signal.reason);
    const timer = setTimeout(() => finish(new Error(`DNS validation timed out after ${timeoutMs}ms`)), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    dnsLookup(hostname, { all: true }).then(
      addresses => finish(null, addresses),
      error => finish(error),
    );
  });
}

/**
 * Validate an AI provider endpoint URL for SSRF safety.
 *
 * Rules:
 *  1. Must parse as a valid URL.
 *  2. Scheme must be `http` or `https`.
 *  3. Hostname must not be a private/reserved name or IP (textual check).
 *  4. Hostname must DNS-resolve without errors, and all resolved addresses
 *     must be public (mitigates basic DNS-based SSRF).
 *
 * @param {string} url
 * @param {{ signal?: AbortSignal, dnsTimeoutMs?: number }} [options]
 * @returns {Promise<{ valid: boolean, error?: string }>}
 */
async function validateEndpointUrl(url, { signal, dnsTimeoutMs = 15000 } = {}) {
  signal?.throwIfAborted();
  if (!Number.isFinite(dnsTimeoutMs) || dnsTimeoutMs <= 0) {
    return { valid: false, error: 'DNS validation timeout must be a positive finite number' };
  }
  if (!url || typeof url !== 'string') {
    return { valid: false, error: 'Endpoint URL is required' };
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { valid: false, error: `Invalid URL: ${url}` };
  }

  // Rule 1: scheme must be http or https
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, error: `Endpoint scheme must be http or https, got: ${parsed.protocol}` };
  }

  // URL's hostname getter retains brackets on an IPv6 literal (e.g. "[::1]",
  // not "::1") — but net.isIP/isIPv4/isIPv6 and dns.lookup all require the
  // unbracketed form. Left bracketed, every IPv6-literal check below silently
  // no-ops: the textual address policy never matches (private literals fall
  // through to a DNS lookup that throws ENOTFOUND, "failing closed" for the
  // wrong reason) AND legitimate public IPv6-literal endpoints are wrongly
  // rejected as unresolvable.
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  // Rule 2: fast textual checks (localhost, bare IPs) before DNS round-trip
  const textCheck = checkHostnameTextual(hostname);
  if (textCheck.blocked) {
    return { valid: false, error: textCheck.reason };
  }

  // Rule 3: DNS resolution — reject if ANY resolved address is private/reserved.
  // Skip DNS lookup for bare IP addresses (already checked textually above).
  if (!net.isIP(hostname)) {
    try {
      const resolved = await lookupForValidation(hostname, signal, dnsTimeoutMs);
      signal?.throwIfAborted();
      for (const { address, family } of resolved) {
        if (family === 4 && isBlockedIPv4(address)) {
          return { valid: false, error: 'Endpoint hostname resolves to a private/reserved IPv4 address' };
        }
        if (family === 6 && isBlockedIPv6(address)) {
          return { valid: false, error: 'Endpoint hostname resolves to a private/reserved IPv6 address' };
        }
      }
    } catch (err) {
      signal?.throwIfAborted();
      // DNS lookup failed — treat as invalid to avoid SSRF via unresolvable hosts.
      return { valid: false, error: `Endpoint hostname could not be resolved: ${/** @type {Error} */(err).message}` };
    }
  }

  return { valid: true };
}

/**
 * Build a `dns.lookup`-compatible function to pass as the `lookup` option
 * on an `http.request`/`https.request` call.
 *
 * Why this exists: `validateEndpointUrl()` resolves DNS once, up front.
 * The actual outbound connection resolves DNS again, independently,
 * milliseconds later. A hostname whose record flips public -> private
 * between those two round trips (DNS rebinding) would sail through the
 * validator and then connect to the private address anyway (TOCTOU).
 *
 * This lookup function is invoked by Node's own connection machinery at
 * the moment the socket is actually opened, so re-checking the resolved
 * address here closes that gap — the address that gets checked is the
 * address that gets connected to.
 *
 * @returns {(hostname: string, options: object, callback: Function) => void}
 */
function createSafeLookup() {
  return (hostname, options, callback) => {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    dns.lookup(hostname, options, (err, address, family) => {
      if (err) return callback(err);
      // Node's family autoselection requests all addresses and changes the
      // callback to (err, addresses). Validate the entire set before Node can
      // try any of them, including a private fallback after a public address.
      const addresses = Array.isArray(address) ? address : [{ address, family }];
      for (const resolved of addresses) {
        if (resolved.family === 4 && isBlockedIPv4(resolved.address)) {
          return callback(new Error(`Blocked private/reserved IPv4 address for ${hostname}: ${resolved.address}`));
        }
        if (resolved.family === 6 && isBlockedIPv6(resolved.address)) {
          return callback(new Error(`Blocked private/reserved IPv6 address for ${hostname}: ${resolved.address}`));
        }
      }
      callback(null, address, family);
    });
  };
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_RESPONSE_BYTES = 20 * 1024 * 1024; // 20MB

/**
 * Strip Authorization headers (any casing) from a headers object. Used
 * whenever a redirect crosses origins so credentials are never re-sent
 * to a host the caller didn't configure.
 * @param {Record<string,string>} headers
 * @returns {Record<string,string>}
 */
function stripAuthHeaders(headers) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'authorization') continue;
    out[key] = headers[key];
  }
  return out;
}

/**
 * SSRF-safe HTTP transport for external RSS feeds.
 *
 * Unlike a plain `fetch(url, { headers })`, this:
 *  1. Runs every URL — including every redirect target — through
 *     `validateEndpointUrl()` before connecting (fixes redirect bypass).
 *  2. Never auto-follows a redirect to an origin different from the one
 *     that was validated without re-validating it first.
 *  3. Strips the `Authorization` header whenever a redirect changes
 *     origin (fixes credential leak on cross-origin redirect).
 *  4. Uses a connect-time DNS `lookup` hook that re-checks the resolved
 *     address against the public-address policy (fixes DNS-rebinding
 *     TOCTOU — see `createSafeLookup`).
 *  5. Caps the response body size to avoid unbounded memory growth from
 *     a malicious or misbehaving remote endpoint.
 *
 * Method/body handling on redirect mirrors the WHATWG fetch spec: a 303
 * always downgrades to GET with no body; a 301/302 downgrades POST to
 * GET with no body; 307/308 preserve the original method and body.
 *
 * @param {string} url
 * @param {{ method?: string, headers?: Record<string,string>, body?: string, signal?: AbortSignal, maxRedirects?: number, maxResponseBytes?: number }} [options]
 * @returns {Promise<{ ok: boolean, status: number, headers: { get: (name: string) => string | undefined }, text: () => Promise<string>, json: () => Promise<any> }>}
 */
async function safeFetch(url, options = {}) {
  options.signal?.throwIfAborted();
  const {
    method = 'GET',
    headers = {},
    body,
    signal,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  } = options;

  const originalOrigin = new URL(url).origin;
  let currentUrl = url;
  let currentMethod = method;
  let currentHeaders = { ...headers };
  let currentBody = body;

  for (let attempt = 0; attempt <= maxRedirects; attempt++) {
    const parsed = new URL(currentUrl);
    signal?.throwIfAborted();
    const validation = await validateEndpointUrl(currentUrl, { signal });
    signal?.throwIfAborted();
    if (!validation.valid) {
      throw new Error(`Blocked endpoint: ${validation.error}`);
    }

    if (parsed.origin !== originalOrigin) {
      currentHeaders = stripAuthHeaders(currentHeaders);
    }

    const reqHeaders = { ...currentHeaders };
    if (currentBody != null) {
      reqHeaders['Content-Length'] = String(Buffer.byteLength(currentBody));
    } else {
      delete reqHeaders['Content-Length'];
      delete reqHeaders['content-length'];
    }

    const lib = parsed.protocol === 'https:' ? https : http;
    /** @type {{ status: number, headers: Record<string, string | string[] | undefined>, buffer: Buffer }} */
    const result = await new Promise((resolve, reject) => {
      const req = lib.request(parsed, {
        method: currentMethod,
        headers: reqHeaders,
        lookup: createSafeLookup(),
        signal,
      }, (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > maxResponseBytes) {
            res.destroy();
            reject(new Error(`Response exceeded maximum size of ${maxResponseBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({ status: res.statusCode, headers: res.headers, buffer: Buffer.concat(chunks) });
        });
        res.on('error', reject);
      });
      req.on('error', reject);
      if (currentBody != null) req.write(currentBody);
      req.end();
    });

    const location = result.headers.location;
    if (REDIRECT_STATUSES.has(result.status) && location) {
      currentUrl = new URL(String(location), currentUrl).toString();
      if (result.status === 303 || ((result.status === 301 || result.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET';
        currentBody = undefined;
      }
      continue;
    }

    const responseHeaders = result.headers;
    return {
      ok: result.status >= 200 && result.status < 300,
      status: result.status,
      headers: { get: (name) => {
        const v = responseHeaders[name.toLowerCase()];
        return Array.isArray(v) ? v.join(', ') : v;
      } },
      text: async () => result.buffer.toString('utf-8'),
      json: async () => JSON.parse(result.buffer.toString('utf-8')),
    };
  }

  throw new Error(`Too many redirects (>${maxRedirects}) for ${url}`);
}

module.exports = {
  validateEndpointUrl,
  isBlockedIPv4,
  isBlockedIPv6,
  checkHostnameTextual,
  createSafeLookup,
  safeFetch,
};
