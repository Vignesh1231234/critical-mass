// @ts-check
/**
 * Tests for src/url-validator.js
 *
 * Covers:
 *  - Allowed and blocked schemes
 *  - Blocked IPv4 private/reserved ranges (including 0.0.0.0, carrier-grade NAT, etc.)
 *  - localhost and trailing-dot variants
 *  - Non-global IPv6 ranges (::, ::1, ULA, link-local, site-local, multicast)
 *  - IPv4-mapped IPv6 (::ffff:127.0.0.1, ::ffff:7f00:0001)
 *  - Public URLs accepted (DNS stubbed — no real network calls)
 *  - DNS failure causes rejection
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const dns = require('dns');

const { validateEndpointUrl, isBlockedIPv4, isBlockedIPv6, checkHostnameTextual } = require('../src/url-validator');

// ---------------------------------------------------------------------------
// DNS stub helpers
// ---------------------------------------------------------------------------

/** Replace dns.lookup with a controlled stub for the duration of a test block. */
let _origDnsLookup;
function stubDnsLookup(impl) {
  _origDnsLookup = dns.lookup;
  dns.lookup = impl;
}
function restoreDnsLookup() {
  if (_origDnsLookup) dns.lookup = _origDnsLookup;
  _origDnsLookup = null;
}

// ============================================================================
// isBlockedIPv4
// ============================================================================

describe('isBlockedIPv4 — blocked ranges', () => {
  const blocked = [
    '0.0.0.0',          // unspecified
    '0.0.0.1',          // 0.x.x.x
    '10.0.0.1',         // RFC 1918
    '10.255.255.255',
    '100.64.0.1',       // carrier-grade NAT
    '127.0.0.1',        // loopback
    '127.255.255.255',
    '169.254.0.1',      // link-local / AWS metadata
    '169.254.169.254',
    '172.16.0.1',       // RFC 1918
    '172.31.255.255',
    '192.0.0.1',        // IETF protocol
    '192.168.0.1',      // RFC 1918
    '192.168.255.255',
    '198.18.0.1',       // benchmark
    '198.51.100.1',     // TEST-NET-2
    '203.0.113.1',      // TEST-NET-3
    '240.0.0.1',        // reserved
    '255.255.255.255',  // broadcast
  ];

  for (const ip of blocked) {
    it(`blocks ${ip}`, () => {
      assert.equal(isBlockedIPv4(ip), true);
    });
  }
});

describe('isBlockedIPv4 — allowed public IPs', () => {
  const allowed = [
    '1.1.1.1',
    '8.8.8.8',
    '104.21.0.1',
    '208.67.222.222',
  ];

  for (const ip of allowed) {
    it(`allows ${ip}`, () => {
      assert.equal(isBlockedIPv4(ip), false);
    });
  }
});

// ============================================================================
// isBlockedIPv6
// ============================================================================

describe('isBlockedIPv6 — blocked addresses', () => {
  const blocked = [
    '::',                           // unspecified
    '::1',                          // loopback
    'fc00::1',                      // ULA
    'fd00::1',                      // ULA
    'fe80::1',                      // link-local
    'fe89::1',                      // link-local
    'feab::1',                      // link-local
    'fec0::1',                      // deprecated site-local
    'fec0:0:0:0:0:0:0:1',         // deprecated site-local, expanded
    'feff:ffff:ffff:ffff::1',       // deprecated site-local upper boundary
    'ff02::1',                      // multicast
    '100::1',                       // discard-only, not global unicast
    '4000::1',                      // outside the global-unicast allocation
    '::ffff:127.0.0.1',            // IPv4-mapped loopback (dotted)
    '::ffff:10.0.0.1',             // IPv4-mapped RFC1918 (dotted)
    '::ffff:7f00:0001',            // IPv4-mapped loopback (hex)
    '::ffff:c0a8:0001',            // IPv4-mapped 192.168.0.1 (hex)
  ];

  for (const ip of blocked) {
    it(`blocks ${ip}`, () => {
      assert.equal(isBlockedIPv6(ip), true);
    });
  }
});

describe('isBlockedIPv6 — allowed global-unicast and mapped addresses', () => {
  const allowed = [
    '2001:db8::1',     // documentation range within 2000::/3
    '2606:4700::1',    // Cloudflare
    '::ffff:1.1.1.1',  // IPv4-mapped public IP
  ];

  for (const ip of allowed) {
    it(`allows ${ip}`, () => {
      assert.equal(isBlockedIPv6(ip), false);
    });
  }
});

// ============================================================================
// checkHostnameTextual
// ============================================================================

describe('checkHostnameTextual — localhost variants', () => {
  const localHosts = ['localhost', 'localhost.'];

  for (const h of localHosts) {
    it(`blocks ${h}`, () => {
      const result = checkHostnameTextual(h);
      assert.equal(result.blocked, true);
    });
  }
});

describe('checkHostnameTextual — bare private IPs', () => {
  it('blocks bare 127.0.0.1', () => {
    assert.equal(checkHostnameTextual('127.0.0.1').blocked, true);
  });
  it('blocks bare ::1', () => {
    assert.equal(checkHostnameTextual('::1').blocked, true);
  });
  it('allows public IPv4', () => {
    assert.equal(checkHostnameTextual('1.1.1.1').blocked, false);
  });
  it('allows public hostname', () => {
    assert.equal(checkHostnameTextual('api.example.com').blocked, false);
  });
});

// ============================================================================
// validateEndpointUrl (async)
// ============================================================================

describe('validateEndpointUrl — invalid inputs', () => {
  it('rejects null/empty', async () => {
    assert.equal((await validateEndpointUrl('')).valid, false);
    assert.equal((await validateEndpointUrl(null)).valid, false);
  });

  it('rejects non-URL strings', async () => {
    const result = await validateEndpointUrl('not-a-url');
    assert.equal(result.valid, false);
    assert.match(result.error, /Invalid URL/i);
  });

  it('rejects non-http/https schemes', async () => {
    for (const url of ['ftp://example.com', 'file:///etc/passwd', 'data:text/html,evil']) {
      const result = await validateEndpointUrl(url);
      assert.equal(result.valid, false);
      assert.match(result.error, /scheme must be http or https/i);
    }
  });
});

describe('validateEndpointUrl — private/localhost URLs rejected', () => {
  const privateUrls = [
    'http://localhost/api',
    'http://localhost:11434/v1',
    'http://localhost./api',    // trailing dot
    'http://127.0.0.1/api',
    'http://0.0.0.0/api',
    'http://169.254.169.254/',   // AWS metadata
    'http://10.0.0.1/api',
    'http://192.168.1.1/api',
    'http://172.16.0.1/api',
    'http://[::1]/api',
    'http://[::]/api',
    'http://[fc00::1]/api',
    'http://[fec0::1]/api',
    'http://[::ffff:127.0.0.1]/api',
  ];

  for (const url of privateUrls) {
    it(`rejects ${url}`, async () => {
      const result = await validateEndpointUrl(url);
      assert.equal(result.valid, false, `Expected ${url} to be rejected but it was accepted`);
    });
  }

  // Regression: a bracketed IPv6-literal URL's hostname keeps its brackets
  // (new URL('http://[::1]/').hostname === '[::1]', not '::1'), which used to
  // make every IPv6 check below silently no-op — the private literal fell
  // through to a DNS lookup on the literal '[::1]' string, which throws
  // ENOTFOUND and "failed closed" for the wrong reason. Pin the actual reason
  // so a future regression (e.g. an unrelated tweak to hostname normalization)
  // that reintroduces the bracket bug is caught even though `valid: false`
  // alone wouldn't change.
  for (const url of ['http://[::1]/api', 'http://[::]/api', 'http://[fc00::1]/api', 'http://[fec0::1]/api', 'http://[::ffff:127.0.0.1]/api']) {
    it(`rejects ${url} via the textual address policy, not an accidental DNS failure`, async () => {
      const result = await validateEndpointUrl(url);
      assert.match(result.error, /private\/reserved range/i, `expected a textual-policy rejection, got: ${result.error}`);
    });
  }
});

describe('validateEndpointUrl — non-global IPv6 DNS answers rejected', () => {
  before(() => {
    stubDnsLookup((_hostname, options, callback) => {
      if (typeof options === 'function') { callback = options; }
      callback(null, [
        { address: '104.21.0.1', family: 4 },
        { address: 'fec0::1', family: 6 },
      ]);
    });
  });

  after(() => {
    restoreDnsLookup();
  });

  it('rejects a hostname when any answer is deprecated site-local IPv6', async () => {
    const result = await validateEndpointUrl('https://feeds.example.test/rss');
    assert.equal(result.valid, false);
    assert.match(result.error, /private\/reserved IPv6 address/i);
  });
});

describe('validateEndpointUrl — public URLs accepted (DNS stubbed)', () => {
  before(() => {
    // Stub dns.lookup to return a public IP so tests are deterministic and
    // do not depend on real network availability or external DNS.
    stubDnsLookup((hostname, options, callback) => {
      // Bare IPs never reach dns.lookup in the validator, but stub anyway.
      if (typeof options === 'function') { callback = options; }
      // Return a believable public IP for any hostname lookup.
      const results = [{ address: '104.21.0.1', family: 4 }];
      if (options && options.all) return callback(null, results);
      callback(null, results[0].address, results[0].family);
    });
  });

  after(() => {
    restoreDnsLookup();
  });

  const publicUrls = [
    'https://api.openai.com/v1',
    'https://api.anthropic.com',
    'http://1.1.1.1/api',
    'https://8.8.8.8',
    // Bracketed public IPv6 literal — regression guard for the hostname
    // bracket-stripping fix (a legitimate public IPv6 endpoint must not be
    // wrongly rejected as "could not be resolved").
    'http://[2606:4700:4700::1111]/',
  ];

  for (const url of publicUrls) {
    it(`accepts ${url}`, async () => {
      const result = await validateEndpointUrl(url);
      assert.equal(result.valid, true, `Expected ${url} to be accepted but got: ${result.error}`);
    });
  }
});

describe('validateEndpointUrl — DNS failure causes rejection', () => {
  before(() => {
    stubDnsLookup((hostname, options, callback) => {
      if (typeof options === 'function') { callback = options; }
      const err = new Error('getaddrinfo ENOTFOUND unresolvable.invalid');
      err.code = 'ENOTFOUND';
      callback(err);
    });
  });

  after(() => {
    restoreDnsLookup();
  });

  it('rejects a URL when DNS lookup fails', async () => {
    const result = await validateEndpointUrl('https://unresolvable.invalid/api');
    assert.equal(result.valid, false);
    assert.match(result.error, /could not be resolved/i);
  });
});
