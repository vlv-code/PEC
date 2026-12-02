import "./helpers/setup.js";
import test from "node:test";
import assert from "node:assert";
import { validateSafeEndpointUrlAsync } from "../src/rotate.js";

// 3XUI-SSRF-HINT: private-network rejections carry the ALLOW_INTERNAL_PANEL
// remedy in their error payload so panel owners can self-serve. The cloud
// metadata branch is unconditional by design and must NOT advertise the flag.
test("SSRF hint: private-network errors include ALLOW_INTERNAL_PANEL remedy; metadata branch does not", async () => {
  const oldVal = process.env.ALLOW_INTERNAL_PANEL;
  try {
    delete process.env.ALLOW_INTERNAL_PANEL;

    // DNS-resolves-to-private branch (the live 3x-ui LAN panel case)
    const dnsRes = await validateSafeEndpointUrlAsync("http://172.31.254.8.nip.io:2053/xui");
    assert.strictEqual(dnsRes.valid, false);
    assert.match(dnsRes.error || "", /ALLOW_INTERNAL_PANEL=true/, "DNS-branch error must carry the remedy");

    // literal private IP branch
    const literalRes = await validateSafeEndpointUrlAsync("http://172.31.254.8:2053/xui");
    assert.strictEqual(literalRes.valid, false);
    assert.match(literalRes.error || "", /ALLOW_INTERNAL_PANEL=true/, "literal-private error must carry the remedy");

    // loopback branch
    const loopbackRes = await validateSafeEndpointUrlAsync("http://localhost:2053/xui");
    assert.strictEqual(loopbackRes.valid, false);
    assert.match(loopbackRes.error || "", /ALLOW_INTERNAL_PANEL=true/, "loopback error must carry the remedy");

    // unconditional cloud-metadata branch: blocked even with the flag, no flag advertisement
    process.env.ALLOW_INTERNAL_PANEL = "true";
    const metadataRes = await validateSafeEndpointUrlAsync("http://169.254.169.254/latest/meta-data");
    assert.strictEqual(metadataRes.valid, false, "metadata endpoints stay blocked regardless of the flag");
    assert.doesNotMatch(metadataRes.error || "", /ALLOW_INTERNAL_PANEL/, "metadata error must not advertise the flag");
  } finally {
    if (oldVal === undefined) {
      delete process.env.ALLOW_INTERNAL_PANEL;
    } else {
      process.env.ALLOW_INTERNAL_PANEL = oldVal;
    }
  }
});
