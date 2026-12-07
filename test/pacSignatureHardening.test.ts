import "./helpers/setup.js";
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import http from "node:http";
import { signPacUrlParams, verifyPacUrlParams, assertPacSignatureEnv } from "../src/pacSigner.js";
import { createCredsRouter } from "../src/routes/credsRoutes.js";

/**
 * AUDIT-SEC-VERDICT (b): PAC HMAC hardening.
 * - PAC_REQUIRE_SIGNATURE=true without PAC_SIGNING_SECRET degrades the key to
 *   the public fleet token -> startup must fail fast.
 * - The HMAC must cover every delivered URL parameter (profileId, proxyId,
 *   instanceId, exp); tampering with any of them must invalidate the signature.
 */

type AddressInfo = { port: number };

test("PAC fail-fast: PAC_REQUIRE_SIGNATURE=true requires PAC_SIGNING_SECRET", () => {
  // Missing / empty / whitespace secret with the requirement on -> fatal
  assert.throws(() => assertPacSignatureEnv({ PAC_REQUIRE_SIGNATURE: "true" }), /PAC_REQUIRE_SIGNATURE=true requires PAC_SIGNING_SECRET/);
  assert.throws(() => assertPacSignatureEnv({ PAC_REQUIRE_SIGNATURE: "1" }), /PAC_REQUIRE_SIGNATURE=true requires PAC_SIGNING_SECRET/);
  assert.throws(() => assertPacSignatureEnv({ PAC_REQUIRE_SIGNATURE: "true", PAC_SIGNING_SECRET: "   " }), /requires PAC_SIGNING_SECRET/);

  // Secret present -> passes
  assert.doesNotThrow(() => assertPacSignatureEnv({ PAC_REQUIRE_SIGNATURE: "true", PAC_SIGNING_SECRET: "real-secret" }));
  assert.doesNotThrow(() => assertPacSignatureEnv({ PAC_REQUIRE_SIGNATURE: "1", PAC_SIGNING_SECRET: "real-secret" }));

  // Requirement off -> no secret needed (unsigned legacy mode)
  assert.doesNotThrow(() => assertPacSignatureEnv({}));
  assert.doesNotThrow(() => assertPacSignatureEnv({ PAC_REQUIRE_SIGNATURE: "false" }));
  assert.doesNotThrow(() => assertPacSignatureEnv({ PAC_REQUIRE_SIGNATURE: "0" }));
});

test("PAC full-parameter signing: round-trip and canonical separation", () => {
  const secret = "pac-hardening-secret";
  // Legacy profile-only form still round-trips
  const legacy = signPacUrlParams("prof", secret, 3600);
  assert.equal(verifyPacUrlParams("prof", String(legacy.exp), legacy.sig, secret).valid, true);
  // The extended form must not collide with the legacy byte-format
  const full = signPacUrlParams("prof", secret, 3600, { proxyId: "node1", instanceId: "inst_x" });
  assert.notEqual(full.sig, legacy.sig, "extras must change the digest");
  assert.equal(verifyPacUrlParams("prof", String(full.exp), full.sig, secret, { proxyId: "node1", instanceId: "inst_x" }).valid, true);
  // Verifying extended sig as profile-only (dropped params) must fail
  assert.equal(verifyPacUrlParams("prof", String(full.exp), full.sig, secret).valid, false);
});

test("PAC tamper matrix: every URL parameter is covered by the signature", async () => {
  const sharedToken = "hardening-fleet-token";
  const pacSecret = "hardening-pac-secret";
  const origReqSig = process.env.PAC_REQUIRE_SIGNATURE;
  const origSecret = process.env.PAC_SIGNING_SECRET;
  process.env.PAC_REQUIRE_SIGNATURE = "1";
  process.env.PAC_SIGNING_SECRET = pacSecret;

  const app = express();
  app.use(createCredsRouter(() => sharedToken));
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const get = (path: string) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}${path}`, (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode || 0, text: data }));
      }).on("error", reject);
    });

  try {
    const profileId = "profile_default_split";
    const params = { proxyId: "node-a", instanceId: "inst-hardening" };
    const { exp, sig } = signPacUrlParams(profileId, pacSecret, 3600, params);
    const q = (p: string, i: string) =>
      `&proxyId=${encodeURIComponent(p)}&instanceId=${encodeURIComponent(i)}`;

    // Baseline: exact parameter set -> 200
    const ok = await get(`/proxy.pac?profileId=${profileId}&exp=${exp}&sig=${sig}${q(params.proxyId, params.instanceId)}`);
    assert.equal(ok.status, 200, "untampered signed URL must pass");
    assert.ok(ok.text.includes("FindProxyForURL"));

    // Tamper each parameter -> 403
    const cases: Array<[string, string]> = [
      ["proxyId swapped", `/proxy.pac?profileId=${profileId}&exp=${exp}&sig=${sig}${q("node-b", params.instanceId)}`],
      ["proxyId dropped", `/proxy.pac?profileId=${profileId}&exp=${exp}&sig=${sig}&instanceId=${encodeURIComponent(params.instanceId)}`],
      ["instanceId swapped", `/proxy.pac?profileId=${profileId}&exp=${exp}&sig=${sig}${q(params.proxyId, "inst-other")}`],
      ["instanceId dropped", `/proxy.pac?profileId=${profileId}&exp=${exp}&sig=${sig}&proxyId=${encodeURIComponent(params.proxyId)}`],
      ["profileId swapped", `/proxy.pac?profileId=profile_other&exp=${exp}&sig=${sig}${q(params.proxyId, params.instanceId)}`],
      ["exp shifted", `/proxy.pac?profileId=${profileId}&exp=${exp + 1}&sig=${sig}${q(params.proxyId, params.instanceId)}`],
      ["sig forged", `/proxy.pac?profileId=${profileId}&exp=${exp}&sig=${"a".repeat(64)}${q(params.proxyId, params.instanceId)}`],
    ];
    for (const [label, path] of cases) {
      const res = await get(path);
      assert.equal(res.status, 403, `${label} must be rejected with 403`);
    }
  } finally {
    if (origReqSig !== undefined) process.env.PAC_REQUIRE_SIGNATURE = origReqSig;
    else delete process.env.PAC_REQUIRE_SIGNATURE;
    if (origSecret !== undefined) process.env.PAC_SIGNING_SECRET = origSecret;
    else delete process.env.PAC_SIGNING_SECRET;
    server.close();
  }
});
