import "./helpers/setup.js";
import dns from "node:dns";
import test from "node:test";
import assert from "node:assert/strict";

/**
 * AUDIT-SEC-VERDICT (c): NAT64 translation literals (RFC 6052 64:ff9b::/96,
 * RFC 8215 64:ff9b:1::/48) and reserved IPv4 ranges must not slip past the
 * SSRF guard. The embedded IPv4 (hex or RFC 6052 §2.2 dotted-quad tail) is
 * decoded before the private/reserved verdict. TEST-NET ranges (192.0.2/24,
 * 203.0.113/24) intentionally stay allowed - live parser-differential tests
 * use them as public targets.
 */

test("SSRF NAT64: embedded loopback/metadata literals are blocked before any connection", async () => {
  const prevAllow = process.env.ALLOW_INTERNAL_PANEL;
  delete process.env.ALLOW_INTERNAL_PANEL;
  try {
    const { validateSafeEndpointUrl } = await import("../src/rotate.js");

    const blocked: Array<[string, string]> = [
      ["hex-tail loopback", "http://[64:ff9b::7f00:1]/"],
      ["dotted-tail loopback", "http://[64:ff9b::127.0.0.1]/"],
      ["expanded dotted loopback", "http://[64:ff9b:0:0:0:0:127.0.0.1]/"],
      ["NAT64 metadata service", "http://[64:ff9b::a9fe:a9fe]/"],
      ["NAT64 metadata dotted", "http://[64:ff9b::169.254.169.254]/"],
      ["RFC8215 local-use metadata", "http://[64:ff9b:1:0:a9fe:a9fe:0:0]/"],
      ["NAT64 RFC1918", "http://[64:ff9b::c0a8:1]/"],
      ["bare NAT64 prefix", "http://[64:ff9b::]/"],
    ];
    for (const [label, url] of blocked) {
      const res = validateSafeEndpointUrl(url);
      assert.equal(res.valid, false, `${label} (${url}) must be blocked, got: ${res.error}`);
      assert.match(res.error || "", /SSRF/, `${label} must name SSRF as the reason`);
    }
  } finally {
    if (prevAllow !== undefined) process.env.ALLOW_INTERNAL_PANEL = prevAllow;
  }
});

test("SSRF NAT64: public embedded IPv4 stays reachable (no over-blocking)", async () => {
  const prevAllow = process.env.ALLOW_INTERNAL_PANEL;
  delete process.env.ALLOW_INTERNAL_PANEL;
  try {
    const { validateSafeEndpointUrl } = await import("../src/rotate.js");

    const allowed: Array<[string, string]> = [
      ["public via NAT64 hex", "http://[64:ff9b::cb00:7105]/"],
      ["public via NAT64 dotted", "http://[64:ff9b::203.0.113.5]/"],
      ["TEST-NET canary direct", "http://192.0.2.1/"],
      ["TEST-NET canary via NAT64", "http://[64:ff9b::c000:201]/"],
      ["regular public IPv6", "http://[2001:db8::10]/"],
      ["non-NAT64 64: prefix", "http://[64:ff9a::1]/"],
    ];
    for (const [label, url] of allowed) {
      const res = validateSafeEndpointUrl(url);
      assert.equal(res.valid, true, `${label} (${url}) must stay allowed, got: ${res.error}`);
    }
  } finally {
    if (prevAllow !== undefined) process.env.ALLOW_INTERNAL_PANEL = prevAllow;
  }
});

test("SSRF reserved ranges: multicast/reserved/benchmark are blocked, TEST-NET not caught", async () => {
  const prevAllow = process.env.ALLOW_INTERNAL_PANEL;
  delete process.env.ALLOW_INTERNAL_PANEL;
  try {
    const { validateSafeEndpointUrl } = await import("../src/rotate.js");

    const blocked: Array<[string, string]> = [
      ["multicast start", "http://224.0.0.1/"],
      ["SSDP/multicast end", "http://239.255.255.250/"],
      ["reserved start", "http://240.0.0.1/"],
      ["broadcast", "http://255.255.255.255/"],
      ["benchmark start", "http://198.18.0.1/"],
      ["benchmark end", "http://198.19.255.255/"],
      ["benchmark via NAT64", "http://[64:ff9b::c612:1]/"],
    ];
    for (const [label, url] of blocked) {
      const res = validateSafeEndpointUrl(url);
      assert.equal(res.valid, false, `${label} (${url}) must be blocked, got: ${res.error}`);
    }

    // Differential guard: ranges adjacent to the new blocks must stay public
    const allowed: Array<[string, string]> = [
      ["above benchmark block", "http://198.20.0.1/"],
      ["below benchmark block", "http://198.17.0.1/"],
      ["TEST-NET-2 canary", "http://198.51.100.7/"],
    ];
    for (const [label, url] of allowed) {
      const res = validateSafeEndpointUrl(url);
      assert.equal(res.valid, true, `${label} (${url}) must stay allowed, got: ${res.error}`);
    }
  } finally {
    if (prevAllow !== undefined) process.env.ALLOW_INTERNAL_PANEL = prevAllow;
  }
});

test("SSRF NAT64 async path: DNS-resolved NAT64 literal is rejected with the decoded address named", async () => {
  const prevAllow = process.env.ALLOW_INTERNAL_PANEL;
  delete process.env.ALLOW_INTERNAL_PANEL;
  const realLookup = dns.promises.lookup.bind(dns.promises);
  try {
    (dns.promises as any).lookup = async () => [{ address: "64:ff9b::7f00:1", family: 6 }];
    const { validateSafeEndpointUrlAsync } = await import("../src/rotate.js");
    const res = await validateSafeEndpointUrlAsync("http://nat64.corp.test/");
    assert.equal(res.valid, false, "NAT64-resolved address must be blocked");
    assert.match(res.error || "", /SSRF/);
  } finally {
    (dns.promises as any).lookup = realLookup;
    if (prevAllow !== undefined) process.env.ALLOW_INTERNAL_PANEL = prevAllow;
  }
});
