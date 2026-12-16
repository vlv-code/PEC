import "./helpers/setup.js";
import test from "node:test";
import assert from "node:assert";
import crypto from "node:crypto";
import express from "express";
import http from "node:http";
import { AddressInfo } from "node:net";
import { createAppSyncRouter } from "../src/routes/appSyncRoutes.js";
import { adSyncService } from "../src/adSync.js";
import { logger } from "../src/logger.js";
import { getAuditLogs } from "../src/audit.js";
import {
  clearInstances,
  _clearPersistentMetaForTesting,
  _setPersistentMetaEntryForTesting,
  getInstanceMeta,
  revokeInstanceToken,
} from "../src/instances.js";

/**
 * APP-SYNC-MATRIX-TAILS (INC-APP401-014, Assignment 3 Step 15, qa-engineer tails):
 *
 * T-a — reason-logging: every auth rejection in the POST /api/app/sync decision
 *       tree emits exactly one "[appSync] 401/403 reason=..." warn line
 *       (401: revoked, enrolled-no-instance-token, invalid-instance-token,
 *       invalid-fleet-token; 403: ad-identity-required, ad-not-allowed).
 *       APP-SYNC-401-REASON/REASON-403 pins the existence of the diagnostics;
 *       nothing pinned the warn strings themselves.
 * T-b — /api/app/sync matrix gaps not covered by the re-enrollment contract
 *       matrix: anti-spoofing 403, AD kill-switch 403 (+revoke), x-ext-token
 *       alias, admin-token path, healthy sync with a matching instance token,
 *       presence-but-invalid fleet, missing appInstanceId -> 400 without
 *       credentials, rate limiter -> 429.
 *       Overlaps (deliberate, self-containment of the matrix): anti-spoofing
 *       and AD kill-switch are also pinned in test/adKillSwitch.test.ts;
 *       no-record invalid-fleet also in appSyncReenroll T5-add-2.
 *
 * Tests-as-spec: pins CURRENT server behavior; no implementation code changed.
 */

const FLEET_TOKEN = "test-fleet-token-matrix-tails";
const ADMIN_TOKEN = "test-admin-token-matrix-tails";

async function createTestServer(withAdmin = false) {
  const app = express();
  app.use(express.json());
  app.use(createAppSyncRouter(() => FLEET_TOKEN, withAdmin ? () => ADMIN_TOKEN : undefined));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function appSyncCall(
  baseUrl: string,
  headers: Record<string, string>,
  body: Record<string, unknown>
) {
  return fetch(`${baseUrl}/api/app/sync`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function randomToken(): string {
  return crypto.randomBytes(24).toString("hex");
}

/** Enroll over the no-record fleet branch (AD off expected). */
async function enroll(baseUrl: string, appId: string, username: string): Promise<string> {
  const res = await appSyncCall(
    baseUrl,
    { "X-Fleet-Token": FLEET_TOKEN },
    { appInstanceId: appId, hostname: "WS-TAILS", username, version: "1.0.9" }
  );
  assert.strictEqual(res.status, 200, `enroll setup for '${appId}' must succeed`);
  const data = (await res.json()) as any;
  assert.ok(typeof data.instanceToken === "string" && data.instanceToken.length === 48, "enroll must issue a 48-hex token");
  return data.instanceToken;
}

/** Capture logger.warn calls made while `run` executes (singleton patch, restored after). */
async function withWarnCapture<T>(run: () => Promise<T>): Promise<{ result: T; warns: string[] }> {
  const warns: string[] = [];
  (logger as any).warn = (message: unknown) => {
    warns.push(typeof message === "string" ? message : String(message));
  };
  try {
    const result = await run();
    return { result, warns };
  } finally {
    delete (logger as any).warn; // restore the prototype method
  }
}

test("APP-SYNC-MATRIX-TAILS (INC-APP401-014 Step 15): reason-logging + /api/app/sync matrix gaps", async (t) => {
  const initialAdConfig = adSyncService.getConfig();

  t.afterEach(() => {
    adSyncService.updateConfig(initialAdConfig);
    adSyncService.setMockAllowedUsers([]);
    clearInstances();
    _clearPersistentMetaForTesting();
  });

  // ---------------- T-a: one warn line per rejection reason ----------------

  await t.test("T-a1: 401 revoked -> exactly one '[appSync] 401 reason=revoked' warn", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });
      const appId = "tails-ta-revoked";
      const token = await enroll(baseUrl, appId, "CORP\\tails.a");
      assert.strictEqual(revokeInstanceToken(appId, "manual"), true, "manual revocation applies");

      const { result: res, warns } = await withWarnCapture(() =>
        appSyncCall(
          baseUrl,
          { "X-Fleet-Token": FLEET_TOKEN, "X-Instance-Token": token },
          { appInstanceId: appId, hostname: "WS-TAILS", username: "tails.a", version: "1.0.9" }
        )
      );
      assert.strictEqual(res.status, 401, `T-a1: expected 401 revoked, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.match(data.error, /Instance revoked/);
      const lines = warns.filter((w) => w.includes("[appSync] 401 reason=revoked"));
      assert.strictEqual(lines.length, 1, "T-a1: exactly one revoked warn line");
      assert.match(lines[0], /revokedReason=manual/, "T-a1: warn names the revokedReason");
    } finally {
      await close();
    }
  });

  await t.test("T-a2: 401 enrolled-no-instance-token -> exactly one warn line", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });
      const appId = "tails-ta-noinst";
      await enroll(baseUrl, appId, "tails.b");

      // Fleet-only vs a live tokenHash: the record is FRESH (heartbeat seconds
      // ago), so the re-pair gate must not fire (same precondition as T5a).
      const { result: res, warns } = await withWarnCapture(() =>
        appSyncCall(
          baseUrl,
          { "X-Fleet-Token": FLEET_TOKEN },
          { appInstanceId: appId, hostname: "WS-TAILS", username: "tails.b", version: "1.0.9" }
        )
      );
      assert.strictEqual(res.status, 401, `T-a2: expected 401, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.match(data.error, /already enrolled/i);
      const lines = warns.filter((w) => w.includes("[appSync] 401 reason=enrolled-no-instance-token"));
      assert.strictEqual(lines.length, 1, "T-a2: exactly one enrolled-no-instance-token warn line");
    } finally {
      await close();
    }
  });

  await t.test("T-a3: 401 invalid-instance-token -> exactly one warn line", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });
      const appId = "tails-ta-invalid";
      await enroll(baseUrl, appId, "tails.c");
      const foreign = randomToken();

      const { result: res, warns } = await withWarnCapture(() =>
        appSyncCall(
          baseUrl,
          { "X-Instance-Token": foreign, "X-Fleet-Token": FLEET_TOKEN },
          { appInstanceId: appId, hostname: "WS-TAILS", username: "tails.c", version: "1.0.9" }
        )
      );
      assert.strictEqual(res.status, 401, `T-a3: expected 401, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.match(data.error, /Invalid instance token/);
      const lines = warns.filter((w) => w.includes("[appSync] 401 reason=invalid-instance-token"));
      assert.strictEqual(lines.length, 1, "T-a3: exactly one invalid-instance-token warn line");
      // The authDiag suffix never carries the token VALUE, only its length.
      assert.match(lines[0], /x-instance-token=len=48/, "T-a3: diag carries token length only");
      assert.ok(!lines[0].includes(foreign), "T-a3: diag never carries the token value");
    } finally {
      await close();
    }
  });

  await t.test("T-a4: 401 invalid-fleet-token -> exactly one warn line (no credentials at all)", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });
      const appId = "tails-ta-nofleet";

      const { result: res, warns } = await withWarnCapture(() =>
        appSyncCall(
          baseUrl,
          {},
          { appInstanceId: appId, hostname: "WS-TAILS", username: "tails.d", version: "1.0.9" }
        )
      );
      assert.strictEqual(res.status, 401, `T-a4: expected 401, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.match(data.error, /Invalid fleet token/);
      const lines = warns.filter((w) => w.includes("[appSync] 401 reason=invalid-fleet-token"));
      assert.strictEqual(lines.length, 1, "T-a4: exactly one invalid-fleet-token warn line");
      assert.match(lines[0], /x-fleet-token=absent/, "T-a4: diag marks the fleet token absent");
      assert.strictEqual(getInstanceMeta(appId), undefined, "T-a4: a rejected sync creates no record");
    } finally {
      await close();
    }
  });

  await t.test("T-a5: 403 ad-identity-required -> exactly one warn line + kill-switch revoke", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      const appId = "tails-ta-identity";
      const token = randomToken();
      // A record WITHOUT any username binding: effectiveUser is absent.
      _setPersistentMetaEntryForTesting(appId, { tokenHash: sha256Hex(token) });
      adSyncService.updateConfig({ enabled: true, rejectUnknownUsers: true });
      adSyncService.setMockAllowedUsers(["someone.else"]);

      const { result: res, warns } = await withWarnCapture(() =>
        appSyncCall(
          baseUrl,
          { "X-Instance-Token": token },
          { appInstanceId: appId, hostname: "WS-TAILS", version: "1.0.9" }
        )
      );
      assert.strictEqual(res.status, 403, `T-a5: expected 403, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.match(data.error, /AD identity required/);
      assert.strictEqual(data.action, "DISABLE_PROXY");
      const lines = warns.filter((w) => w.includes("[appSync] 403 reason=ad-identity-required"));
      assert.strictEqual(lines.length, 1, "T-a5: exactly one ad-identity-required warn line");
      const meta = getInstanceMeta(appId);
      assert.strictEqual(meta?.revoked, true, "T-a5: the route revoke-instance-token call applied");
    } finally {
      await close();
    }
  });

  await t.test("T-a6: 403 ad-not-allowed -> exactly one warn line (sanitized user) + kill-switch revoke", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      const appId = "tails-ta-notallowed";
      const token = await enroll(baseUrl, appId, "tails.e");
      adSyncService.updateConfig({ enabled: true, rejectUnknownUsers: true });
      adSyncService.setMockAllowedUsers(["allowed.other"]);

      const { result: res, warns } = await withWarnCapture(() =>
        appSyncCall(
          baseUrl,
          { "X-Instance-Token": token },
          { appInstanceId: appId, hostname: "WS-TAILS", username: "tails.e", version: "1.0.9" }
        )
      );
      assert.strictEqual(res.status, 403, `T-a6: expected 403, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.match(data.error, /Access revoked by Active Directory/);
      assert.strictEqual(data.action, "DISABLE_PROXY");
      const lines = warns.filter((w) => w.includes("[appSync] 403 reason=ad-not-allowed"));
      assert.strictEqual(lines.length, 1, "T-a6: exactly one ad-not-allowed warn line");
      assert.match(lines[0], /user=tails\.e/, "T-a6: warn names the user (single-line sanitized)");
      assert.strictEqual(getInstanceMeta(appId)?.revoked, true, "T-a6: kill-switch revoke applied");
    } finally {
      await close();
    }
  });

  // ---------------- T-b: matrix gaps of POST /api/app/sync ----------------

  await t.test("T-b1: anti-spoofing — username switch on a bound instance -> 403 + audit REJECTED_TOKEN", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });
      const appId = "tails-tb-spoof";
      const token = await enroll(baseUrl, appId, "CORP\\tails.spoofoff");
      const hashBefore = getInstanceMeta(appId)?.tokenHash;

      const res = await appSyncCall(
        baseUrl,
        { "X-Instance-Token": token, "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-TAILS", username: "mallory.x", version: "1.0.9" }
      );
      assert.strictEqual(res.status, 403, `T-b1: expected 403 anti-spoofing, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.match(data.error, /Username mismatch/);
      assert.strictEqual(data.action, "DISABLE_PROXY");
      const audit = getAuditLogs().find(
        (a) => a.endpoint === "/api/app/sync" && a.status === 403 && (a.details || "").includes(appId)
      );
      assert.ok(audit, "T-b1: spoofing attempt must be audited");
      assert.strictEqual(audit!.result, "REJECTED_TOKEN");
      assert.strictEqual(getInstanceMeta(appId)?.tokenHash, hashBefore, "T-b1: rejected switch must not rotate");
    } finally {
      await close();
    }
  });

  await t.test("T-b2: AD kill-switch — unauthorized presented user -> 403 + ad_killswitch revoke", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      const appId = "tails-tb-killswitch";
      const token = await enroll(baseUrl, appId, "tails.ks");
      adSyncService.updateConfig({ enabled: true, rejectUnknownUsers: true });
      adSyncService.setMockAllowedUsers(["allowed.other"]);

      const res = await appSyncCall(
        baseUrl,
        { "X-Instance-Token": token, "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-TAILS", username: "tails.ks", version: "1.0.9" }
      );
      assert.strictEqual(res.status, 403, `T-b2: expected 403 kill-switch, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.match(data.error, /Access revoked by Active Directory/);
      assert.strictEqual(data.action, "DISABLE_PROXY");
      const meta = getInstanceMeta(appId)!;
      assert.strictEqual(meta.revoked, true, "T-b2: record revoked by the kill-switch");
      assert.strictEqual(meta.revokedReason, "ad_killswitch");
      assert.strictEqual(meta.tokenHash, undefined, "T-b2: revocation deletes the tokenHash");
    } finally {
      await close();
    }
  });

  await t.test("T-b3: x-ext-token alias — valid fleet via X-Ext-Token on a no-record -> 200 enrollment", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });
      const appId = "tails-tb-alias";
      assert.strictEqual(getInstanceMeta(appId), undefined, "T-b3 precondition: no record");

      const res = await appSyncCall(
        baseUrl,
        { "X-Ext-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-TAILS", username: "tails.alias", version: "1.0.9" }
      );
      assert.strictEqual(res.status, 200, `T-b3: the alias must be accepted as the fleet token, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.strictEqual(data.ok, true);
      assert.ok(typeof data.instanceToken === "string" && data.instanceToken.length === 48, "T-b3: alias enrollment issues a token");
      assert.strictEqual(getInstanceMeta(appId)?.tokenHash, sha256Hex(data.instanceToken), "T-b3: alias enrollment binds the record");
    } finally {
      await close();
    }
  });

  await t.test("T-b4: admin path — valid X-Admin-Token authenticates without fleet/instance credentials", async () => {
    const { baseUrl, close } = await createTestServer(true);
    try {
      adSyncService.updateConfig({ enabled: false });

      // Valid admin token + appId: authenticated, but the admin path does NOT
      // enroll — no instanceToken is issued (shouldEnroll stays false).
      const appId = "tails-tb-admin";
      const res = await appSyncCall(
        baseUrl,
        { "X-Admin-Token": ADMIN_TOKEN },
        { appInstanceId: appId, hostname: "WS-TAILS", username: "tails.admin", version: "1.0.9" }
      );
      assert.strictEqual(res.status, 200, `T-b4: admin path must authenticate, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.strictEqual(data.ok, true);
      assert.ok(!("instanceToken" in data), "T-b4: the admin path must not issue an instance token");

      // Wrong admin token and no other credentials -> 401 (not a bypass).
      const resBad = await appSyncCall(
        baseUrl,
        { "X-Admin-Token": "wrong-admin-token" },
        { appInstanceId: "tails-tb-admin-bad", hostname: "WS-TAILS", username: "tails.admin", version: "1.0.9" }
      );
      assert.strictEqual(resBad.status, 401, `T-b4: a wrong admin token must not authenticate, got ${resBad.status}`);

      // Valid admin token but no appInstanceId anywhere -> 400 (not a pass).
      const resNoId = await appSyncCall(
        baseUrl,
        { "X-Admin-Token": ADMIN_TOKEN },
        { hostname: "WS-TAILS", username: "tails.admin", version: "1.0.9" }
      );
      assert.strictEqual(resNoId.status, 400, `T-b4: admin without appInstanceId must hit the 400, got ${resNoId.status}`);
    } finally {
      await close();
    }
  });

  await t.test("T-b5: healthy sync — matching instance token -> 200, hash unchanged, lastSeen fresh, no repairs", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });
      const appId = "tails-tb-healthy";
      const token = await enroll(baseUrl, appId, "tails.healthy");
      const hashBefore = getInstanceMeta(appId)?.tokenHash;

      const res = await appSyncCall(
        baseUrl,
        { "X-Instance-Token": token, "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-TAILS", username: "tails.healthy", version: "1.1.0" }
      );
      assert.strictEqual(res.status, 200, `T-b5: healthy sync must pass, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.strictEqual(data.ok, true);
      assert.ok(!("instanceToken" in data), "T-b5: a healthy sync must not re-issue the token");
      const meta = getInstanceMeta(appId)!;
      assert.strictEqual(meta.tokenHash, hashBefore, "T-b5: healthy sync must not rotate the tokenHash");
      assert.ok(!meta.repairs?.length, "T-b5: healthy sync consumes no repair");
      assert.ok(
        typeof meta.lastSeen === "number" && Date.now() - meta.lastSeen < 60_000,
        "T-b5: healthy sync refreshes lastSeen"
      );
    } finally {
      await close();
    }
  });

  await t.test("T-b6: presence-but-invalid fleet, no record -> 401 invalid-fleet-token", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });
      const appId = "tails-tb-badfleet";

      const res = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": "wrong-fleet-token-tails" },
        { appInstanceId: appId, hostname: "WS-TAILS", username: "tails.bad", version: "1.0.9" }
      );
      assert.strictEqual(res.status, 401, `T-b6: expected 401, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.strictEqual(data.ok, false);
      assert.match(data.error, /Invalid fleet token/);
      assert.strictEqual(getInstanceMeta(appId), undefined, "T-b6: an invalid fleet must not create a record");
    } finally {
      await close();
    }
  });

  await t.test("T-b7: missing appInstanceId + valid fleet -> 400 WITHOUT credentials in the body", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });

      const res = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { hostname: "WS-TAILS", username: "tails.noid", version: "1.0.9" }
      );
      assert.strictEqual(res.status, 400, `T-b7: expected 400 (dispatcher clarification: 400, not a credentials grant), got ${res.status}`);
      const data = (await res.json()) as any;
      assert.strictEqual(data.ok, false);
      assert.match(data.error, /appInstanceId is required/);
      assert.ok(!("instanceToken" in data), "T-b7: the 400 body must carry no instance token");
      assert.ok(!JSON.stringify(data).includes(FLEET_TOKEN), "T-b7: the 400 body must carry no fleet token");
    } finally {
      await close();
    }
  });

  await t.test("T-b8: rate limiter — request #121 within the window -> 429 + Retry-After", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });
      // The limiter is middleware BEFORE the auth tree: credentials do not
      // matter for counting. One server instance = one limiter store (IP-keyed).
      const statuses: number[] = [];
      let lastText = "";
      for (let i = 0; i < 121; i++) {
        const res = await fetch(`${baseUrl}/api/app/sync`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        statuses.push(res.status);
        lastText = await res.text();
        if (res.status === 429) {
          const retryAfter = Number(res.headers.get("retry-after"));
          assert.ok(Number.isFinite(retryAfter) && retryAfter > 0, "T-b8: Retry-After must be a positive integer");
          const data = JSON.parse(lastText) as any;
          assert.match(data.error, /Too many desktop app sync requests/);
          assert.strictEqual(data.ok, false);
          break;
        }
      }
      assert.strictEqual(statuses.length, 121, `T-b8: the 121st request must be throttled, last status seen at #${statuses.length}`);
      assert.strictEqual(statuses[120], 429, "T-b8: request #121 -> 429");
      assert.ok(statuses.slice(0, 120).every((s) => s !== 429), "T-b8: the first 120 requests must pass the limiter");
    } finally {
      await close();
    }
  });
});