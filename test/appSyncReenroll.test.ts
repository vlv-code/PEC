import "./helpers/setup.js";
import test from "node:test";
import assert from "node:assert";
import crypto from "node:crypto";
import fs from "node:fs";
import express from "express";
import http from "node:http";
import { AddressInfo } from "node:net";
import { createAppSyncRouter } from "../src/routes/appSyncRoutes.js";
import { adSyncService } from "../src/adSync.js";
import { getAuditLogs } from "../src/audit.js";
import { getInstancesMetaPath } from "../src/storage.js";
import {
  clearInstances,
  _clearPersistentMetaForTesting,
  getInstanceMeta,
  revokeInstanceToken,
  _setLastSeenPersistIntervalForTesting,
  LASTSEEN_PERSIST_INTERVAL_MS,
  clampRepairStaleDays,
  getAppRepairStaleDays,
} from "../src/instances.js";

/**
 * APP-REENROLL-CONTRACT-TESTS (INC-APP401-014, prevention-by-code): contract
 * matrix for POST /api/app/sync re-enrollment auth, pinned against
 * src/routes/appSyncRoutes.ts (decision tree) and the bareName()
 * normalization (APP-RECOVERY-DOMAIN-FIX).
 *
 * Tests-as-spec: T1-T4 pin CURRENT server behavior and are NOT modified by
 * APP-REPAIR-POLICY. T4/T5-era pins are deliberate KNOWN-LIMITATION
 * documentation, not endorsements. The former monolithic T5 (fleet-only vs
 * live tokenHash -> 401) is SPLIT per APP-REPAIR-POLICY verdict 2 into:
 *   T5a live record (fresh lastSeen) + fleet-only            -> 401 (anti-hijack pin, was T5)
 *   T5b stale record + fleet + bareName match + AD-allowed   -> 200 re-pair
 *   T5c stale + foreign user                                 -> 401
 *   T5d stale + revoked(manual)                              -> 401
 *   T5e stale instance-token mismatch + fleet + match        -> 200 re-pair (.14 reinstall case)
 *   T5f repair cap exceeded (3 per 30d)                      -> 409
 *   T5g lastSeen missing                                     -> 401 (fail-closed)
 * plus AD-disabled, invalid-fleet, env-clamp and R3 lastSeen disk-freshness.
 */

const FLEET_TOKEN = "test-fleet-token-app-reenroll";

async function createTestServer() {
  const app = express();
  app.use(express.json());
  app.use(createAppSyncRouter(() => FLEET_TOKEN));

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

/** Push the persisted record's lastSeen `days` into the past (stale gate). */
function ageRecord(appId: string, days: number): void {
  const meta = getInstanceMeta(appId);
  assert.ok(meta, `precondition: record '${appId}' must exist`);
  meta.lastSeen = Date.now() - days * 86400_000;
}

test("APP-REENROLL-CONTRACT matrix (INC-APP401-014): POST /api/app/sync re-enrollment auth T1-T5", async (t) => {
  const initialAdConfig = adSyncService.getConfig();

  t.afterEach(() => {
    adSyncService.updateConfig(initialAdConfig);
    adSyncService.setMockAllowedUsers([]);
    clearInstances();
    _clearPersistentMetaForTesting();
  });

  await t.test("T1: no record + stale X-Instance-Token + valid X-Fleet-Token -> 200 + fresh instanceToken", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });

      const appId = "app-reenroll-t1";
      assert.strictEqual(getInstanceMeta(appId), undefined, "precondition: no record for the T1 app id");
      // Token carried over from the pre-reinstall installation (server record is gone).
      const staleToken = crypto.randomBytes(24).toString("hex");

      const res = await appSyncCall(
        baseUrl,
        { "X-Instance-Token": staleToken, "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WORKSTATION-T1", username: "reenroll.user", version: "1.0.8" }
      );

      assert.strictEqual(res.status, 200, `T1: expected 200 re-enroll over the no-record fleet branch, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.strictEqual(data.ok, true);
      assert.ok(
        typeof data.instanceToken === "string" && data.instanceToken.length > 0,
        "T1: 200 must carry a fresh instanceToken"
      );
      assert.notStrictEqual(data.instanceToken, staleToken, "T1: re-enroll must issue a NEW token, not echo the stale one");

      // The fresh token is bound to the record (sha256); the stale one is dead weight.
      const meta = getInstanceMeta(appId);
      assert.ok(meta?.tokenHash, "T1: record must now carry a tokenHash");
      assert.strictEqual(meta.tokenHash, sha256Hex(data.instanceToken), "T1: tokenHash must be sha256 of the issued token");
    } finally {
      await close();
    }
  });

  await t.test("T2: ad_killswitch-revoked record (DOMAIN\\user) + bare-name request + AD-allowed user + valid fleet token -> 200 + instanceToken", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      const appId = "app-reenroll-t2";
      const boundDomainUser = "CORP\\reinstall.user";

      // Setup (AD off): first enrollment binds the record to the DOMAIN\user form.
      adSyncService.updateConfig({ enabled: false });
      const enrollRes = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WORKSTATION-T2", username: boundDomainUser, version: "1.0.8" }
      );
      assert.strictEqual(enrollRes.status, 200, "T2 setup: initial enrollment must succeed");
      const enrollData = (await enrollRes.json()) as any;
      assert.ok(enrollData.instanceToken, "T2 setup: initial enrollment must issue a token");

      const metaBound = getInstanceMeta(appId);
      assert.strictEqual(metaBound?.domainUser, boundDomainUser, "T2 precondition: record bound to DOMAIN\\user");
      assert.strictEqual(metaBound?.revoked, false, "T2 precondition: record not revoked yet");
      assert.strictEqual(metaBound?.tokenHash, sha256Hex(enrollData.instanceToken), "T2 precondition: tokenHash bound");

      // Revoke via the AD kill-switch (the same public store call the route makes
      // at appSyncRoutes.ts:185/:196). Revocation deletes the tokenHash, so the
      // revoked branch (:84) precedes the tokenHash branch (:105).
      assert.strictEqual(revokeInstanceToken(appId, "ad_killswitch"), true, "T2 setup: kill-switch revocation must apply");
      const metaRevoked = getInstanceMeta(appId);
      assert.strictEqual(metaRevoked?.revoked, true);
      assert.strictEqual(metaRevoked?.revokedReason, "ad_killswitch");
      assert.strictEqual(metaRevoked?.tokenHash, undefined, "T2 setup: revocation deletes the tokenHash");

      // AD on + the user allowed by its bare SAM name.
      adSyncService.updateConfig({ enabled: true, rejectUnknownUsers: true });
      adSyncService.setMockAllowedUsers(["reinstall.user"]);

      // The reinstalled app presents the BARE SAM name (GetUserNameW) + fleet token,
      // no instance token (the old one died with the reinstall).
      const res = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WORKSTATION-T2", username: "reinstall.user", version: "0.0.0.0" }
      );

      assert.strictEqual(res.status, 200, `T2: expected 200 bareName auto-recovery, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.strictEqual(data.ok, true);
      assert.ok(typeof data.instanceToken === "string" && data.instanceToken.length > 0, "T2: auto-recovery must issue a fresh instanceToken");
      assert.notStrictEqual(data.instanceToken, enrollData.instanceToken, "T2: recovery must issue a NEW token");

      const metaAfter = getInstanceMeta(appId);
      assert.strictEqual(metaAfter?.revoked, false, "T2: auto-recovery clears the revocation");
      assert.strictEqual(metaAfter?.revokedReason, undefined, "T2: auto-recovery clears the revocation reason");
      assert.strictEqual(metaAfter?.tokenHash, sha256Hex(data.instanceToken), "T2: auto-recovery re-enrolls the record");
      assert.strictEqual(metaAfter?.domainUser, boundDomainUser, "T2: the DOMAIN\\user binding survives (store-level overwrite guard)");
    } finally {
      await close();
    }
  });

  await t.test("T3: live tokenHash + foreign X-Instance-Token + valid fleet token -> 401 invalid-instance-token", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });

      // Two healthy enrolled instances: a foreign token is one that belongs to ANOTHER record.
      const owner = "app-reenroll-t3-owner";
      const intruder = "app-reenroll-t3-intruder";
      const enrollOwner = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: owner, hostname: "WS-OWNER", username: "t3.owner", version: "1.0.8" }
      );
      assert.strictEqual(enrollOwner.status, 200, "T3 setup: owner enrollment must succeed");
      const ownerToken = ((await enrollOwner.json()) as any).instanceToken;
      assert.ok(ownerToken, "T3 setup: owner token issued");

      const enrollIntruder = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: intruder, hostname: "WS-INTRUDER", username: "t3.intruder", version: "1.0.8" }
      );
      assert.strictEqual(enrollIntruder.status, 200, "T3 setup: intruder enrollment must succeed");
      const intruderToken = ((await enrollIntruder.json()) as any).instanceToken;
      assert.ok(intruderToken, "T3 setup: intruder token issued");
      assert.notStrictEqual(intruderToken, ownerToken);

      const metaOwner = getInstanceMeta(owner);
      assert.ok(metaOwner?.tokenHash, "T3 precondition: owner record has a live tokenHash");
      const hashBefore = metaOwner.tokenHash;

      // Owner's app id, but the INTRUDER's instance token + a valid fleet token:
      // the tokenHash branch answers before any fleet fallback - 401 stands.
      // APP-REPAIR-POLICY: the record is FRESH (lastSeen seconds ago), so the
      // re-pair gate must NOT fire - the anti-hijack pin of T3/T5 holds.
      const res = await appSyncCall(
        baseUrl,
        { "X-Instance-Token": intruderToken, "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: owner, hostname: "WS-OWNER", username: "t3.owner", version: "1.0.8" }
      );

      assert.strictEqual(res.status, 401, `T3: expected 401 invalid-instance-token, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.strictEqual(data.ok, false);
      assert.match(data.error, /Invalid instance token/, "T3: 401 must name the invalid-instance-token reason");
      assert.strictEqual(getInstanceMeta(owner)?.tokenHash, hashBefore, "T3: a rejected sync must not touch the live record");
    } finally {
      await close();
    }
  });

  await t.test("T4: only stale X-Instance-Token + no record -> 401 (KNOWN-LIMITATION: legacy client without fleet token cannot re-enroll)", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });

      const appId = "app-reenroll-t4";
      assert.strictEqual(getInstanceMeta(appId), undefined, "T4 precondition: no record");

      // KNOWN-LIMITATION: an old client whose profile carries ONLY x-instance-token
      // (no fleet token) can never re-enroll after its record is wiped - it lands on
      // the invalid-fleet-token branch. Pinned as current behavior, not desired.
      const res = await appSyncCall(
        baseUrl,
        { "X-Instance-Token": crypto.randomBytes(24).toString("hex") },
        { appInstanceId: appId, hostname: "WORKSTATION-T4", username: "legacy.client", version: "1.0.7" }
      );

      assert.strictEqual(res.status, 401, `T4: expected 401 (no fleet credential), got ${res.status}`);
      const data = (await res.json()) as any;
      assert.strictEqual(data.ok, false);
      assert.match(data.error, /Invalid fleet token/, "T4: 401 must name the invalid-fleet-token reason");
      assert.strictEqual(getInstanceMeta(appId), undefined, "T4: a rejected sync must not create a record");
    } finally {
      await close();
    }
  });

  // ---------------- T5 split (APP-REPAIR-POLICY verdict 2) ----------------

  await t.test("T5a: live record (fresh lastSeen) + fleet-only -> 401 already-enrolled (anti-hijack pin, was monolithic T5)", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });

      const appId = "app-reenroll-t5";
      const enrollRes = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-T5", username: "t5.user", version: "1.0.8" }
      );
      assert.strictEqual(enrollRes.status, 200, "T5a setup: enrollment must succeed");
      assert.ok(((await enrollRes.clone().json()) as any).instanceToken, "T5a setup: token issued");
      const metaEnrolled = getInstanceMeta(appId);
      assert.ok(metaEnrolled?.tokenHash, "T5a precondition: live tokenHash");
      const hashBefore = metaEnrolled.tokenHash;
      assert.ok(
        typeof metaEnrolled.lastSeen === "number" && Date.now() - metaEnrolled.lastSeen < 60_000,
        "T5a precondition: record lastSeen must be fresh (heartbeat during enrollment)"
      );

      // A LIVE station must never be repairable by a fleet-token holder: the
      // re-pair gate demands a stale lastSeen; fresh record -> the pre-existing
      // 401 already-enrolled stands (T5 anti-hijack semantics preserved).
      const res = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-T5", username: "t5.user", version: "0.0.0.0" }
      );

      assert.strictEqual(res.status, 401, `T5a: expected 401 already-enrolled, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.strictEqual(data.ok, false);
      assert.match(data.error, /already enrolled/i, "T5a: 401 must name the already-enrolled reason");
      assert.strictEqual(getInstanceMeta(appId)?.tokenHash, hashBefore, "T5a: the rejected fleet-only sync must not disturb the enrollment");
      assert.ok(!getInstanceMeta(appId)?.repairs?.length, "T5a: a live record must NOT consume a repair");
    } finally {
      await close();
    }
  });

  await t.test("T5b: stale record + fleet + bareName match + AD-allowed -> 200 re-pair (token rotated, bindings kept, audit present)", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });

      const appId = "app-reenroll-t5b";
      const boundDomainUser = "CORP\\t5b.user";
      const enrollRes = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-T5B", username: boundDomainUser, version: "1.0.8" }
      );
      assert.strictEqual(enrollRes.status, 200, "T5b setup: enrollment must succeed");
      const enrollData = (await enrollRes.json()) as any;
      assert.ok(enrollData.instanceToken, "T5b setup: token issued");

      const meta = getInstanceMeta(appId)!;
      meta.assignedProxyId = "proxy-sticky";
      ageRecord(appId, 10); // stale beyond the 7-day default gate

      // AD on + the bare SAM name allowed.
      adSyncService.updateConfig({ enabled: true, rejectUnknownUsers: true });
      adSyncService.setMockAllowedUsers(["t5b.user"]);

      // The reinstalled app presents the BARE SAM name + fleet token only.
      const res = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-T5B", username: "t5b.user", version: "0.0.0.0" }
      );

      assert.strictEqual(res.status, 200, `T5b: expected 200 re-pair, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.strictEqual(data.ok, true);
      assert.ok(typeof data.instanceToken === "string" && data.instanceToken.length === 48, "T5b: re-pair must issue a 48-hex instanceToken (same shape as enroll)");
      assert.notStrictEqual(data.instanceToken, enrollData.instanceToken, "T5b: re-pair token must differ from the old one");

      const metaAfter = getInstanceMeta(appId)!;
      assert.strictEqual(metaAfter.tokenHash, sha256Hex(data.instanceToken), "T5b: new tokenHash bound");
      assert.strictEqual(metaAfter.domainUser, boundDomainUser, "T5b: DOMAIN\\user binding preserved");
      assert.strictEqual(metaAfter.assignedProxyId, "proxy-sticky", "T5b: assignedProxyId preserved");
      assert.strictEqual(metaAfter.revoked, false, "T5b: record stays unrevoked");
      assert.strictEqual(metaAfter.repairs?.length, 1, "T5b: exactly one repair recorded");

      // Audit: re-pair recorded with hash prefixes only - never full tokens.
      const entry = getAuditLogs().find(
        (a) => a.endpoint === "/api/app/sync" && a.status === 200 && (a.details || "").includes(appId) && /re-paired/i.test(a.details || "")
      );
      assert.ok(entry, "T5b: re-pair audit entry must exist");
      assert.ok(!entry!.details!.includes(data.instanceToken), "T5b: audit must NOT contain the new full token");
      assert.ok(!entry!.details!.includes(enrollData.instanceToken), "T5b: audit must NOT contain the old full token");
      assert.ok(entry!.details!.includes(sha256Hex(data.instanceToken).slice(0, 8)), "T5b: audit carries the NEW tokenHash 8-hex prefix");
      assert.ok(entry!.details!.includes(sha256Hex(enrollData.instanceToken).slice(0, 8)), "T5b: audit carries the OLD tokenHash 8-hex prefix");
    } finally {
      await close();
    }
  });

  await t.test("T5c: stale record + fleet + foreign user -> 401 (identity mismatch blocks re-pair)", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });

      const appId = "app-reenroll-t5c";
      const boundDomainUser = "CORP\\t5c.user";
      const enrollRes = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-T5C", username: boundDomainUser, version: "1.0.8" }
      );
      assert.strictEqual(enrollRes.status, 200, "T5c setup: enrollment must succeed");
      const enrollData = (await enrollRes.json()) as any;
      const hashBefore = getInstanceMeta(appId)?.tokenHash;
      ageRecord(appId, 10);

      adSyncService.updateConfig({ enabled: true, rejectUnknownUsers: true });
      adSyncService.setMockAllowedUsers(["t5c.user", "mallory.user"]);

      // Fleet token is valid and mallory is AD-allowed, but mallory is NOT the
      // bound user: bareName mismatch -> no re-pair, the 401 stands.
      const res = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-T5C", username: "mallory.user", version: "0.0.0.0" }
      );

      assert.strictEqual(res.status, 401, `T5c: expected 401, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.strictEqual(data.ok, false);
      assert.match(data.error, /already enrolled/i);
      assert.strictEqual(getInstanceMeta(appId)?.tokenHash, hashBefore, "T5c: a foreign user must not re-pair the record");
      assert.ok(!getInstanceMeta(appId)?.repairs?.length, "T5c: no repair consumed");
    } finally {
      await close();
    }
  });

  await t.test("T5d: stale record + revoked(manual) + fleet + AD-allowed -> 401 (manual revocation is never self-healed)", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });

      const appId = "app-reenroll-t5d";
      const boundDomainUser = "CORP\\t5d.user";
      const enrollRes = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-T5D", username: boundDomainUser, version: "1.0.8" }
      );
      assert.strictEqual(enrollRes.status, 200, "T5d setup: enrollment must succeed");
      assert.strictEqual(revokeInstanceToken(appId, "manual"), true, "T5d setup: manual revocation must apply");
      ageRecord(appId, 10);

      // AD on and the bound user allowed - the manual revoke must STILL hold.
      adSyncService.updateConfig({ enabled: true, rejectUnknownUsers: true });
      adSyncService.setMockAllowedUsers(["t5d.user"]);

      const res = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-T5D", username: "t5d.user", version: "0.0.0.0" }
      );

      assert.strictEqual(res.status, 401, `T5d: expected 401 revoked, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.strictEqual(data.ok, false);
      assert.match(data.error, /Instance revoked/i);
      const metaAfter = getInstanceMeta(appId)!;
      assert.strictEqual(metaAfter.revoked, true, "T5d: manual revocation must survive the repair attempt");
      assert.strictEqual(metaAfter.revokedReason, "manual");
      assert.strictEqual(metaAfter.tokenHash, undefined, "T5d: no token reissued over a manual revoke");
      assert.ok(!metaAfter.repairs?.length, "T5d: no repair consumed");
    } finally {
      await close();
    }
  });

  await t.test("T5e: stale instance-token mismatch + fleet + match -> 200 re-pair (the .14 reinstall case)", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });

      const appId = "app-reenroll-t5e";
      const boundDomainUser = "CORP\\t5e.user";
      const enrollRes = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-T5E", username: boundDomainUser, version: "1.0.8" }
      );
      assert.strictEqual(enrollRes.status, 200, "T5e setup: enrollment must succeed");
      const enrollData = (await enrollRes.json()) as any;
      const hashBefore = getInstanceMeta(appId)?.tokenHash;
      ageRecord(appId, 10);

      adSyncService.updateConfig({ enabled: true, rejectUnknownUsers: true });
      adSyncService.setMockAllowedUsers(["t5e.user"]);

      // Reinstalled app: fresh instance_id, OLD instance_token.txt is gone but a
      // WRONG token lingers in some profiles; the mismatch branch (:117) is the
      // main .14 entry point - with fleet + identity + stale it must re-pair.
      const wrongToken = crypto.randomBytes(24).toString("hex");
      const res = await appSyncCall(
        baseUrl,
        { "X-Instance-Token": wrongToken, "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-T5E", username: "t5e.user", version: "0.0.0.0" }
      );

      assert.strictEqual(res.status, 200, `T5e: expected 200 re-pair over the token-mismatch branch, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.strictEqual(data.ok, true);
      assert.ok(typeof data.instanceToken === "string" && data.instanceToken.length === 48, "T5e: fresh 48-hex instanceToken");
      assert.notStrictEqual(data.instanceToken, enrollData.instanceToken, "T5e: token must be new");
      assert.notStrictEqual(data.instanceToken, wrongToken, "T5e: token must not echo the wrong one");
      const metaAfter = getInstanceMeta(appId)!;
      assert.notStrictEqual(metaAfter.tokenHash, hashBefore, "T5e: tokenHash rotated");
      assert.strictEqual(metaAfter.tokenHash, sha256Hex(data.instanceToken), "T5e: new tokenHash bound");
      assert.strictEqual(metaAfter.domainUser, boundDomainUser, "T5e: DOMAIN\\user binding preserved");
      assert.strictEqual(metaAfter.repairs?.length, 1, "T5e: one repair recorded");
    } finally {
      await close();
    }
  });

  await t.test("T5f: repair cap exceeded (3 per 30 days) -> 409 repair cap exceeded + audit", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });

      const appId = "app-reenroll-t5f";
      const boundDomainUser = "CORP\\t5f.user";
      const enrollRes = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-T5F", username: boundDomainUser, version: "1.0.8" }
      );
      assert.strictEqual(enrollRes.status, 200, "T5f setup: enrollment must succeed");
      const enrollData = (await enrollRes.json()) as any;
      const hashBefore = getInstanceMeta(appId)?.tokenHash;
      const meta = getInstanceMeta(appId)!;
      ageRecord(appId, 10);
      // Three repairs already consumed inside the 30-day window.
      const now = Date.now();
      meta.repairs = [now - 86400_000, now - 5 * 86400_000, now - 20 * 86400_000];

      adSyncService.updateConfig({ enabled: true, rejectUnknownUsers: true });
      adSyncService.setMockAllowedUsers(["t5f.user"]);

      const res = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-T5F", username: "t5f.user", version: "0.0.0.0" }
      );

      assert.strictEqual(res.status, 409, `T5f: expected 409 repair cap exceeded, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.strictEqual(data.ok, false);
      assert.match(data.error, /repair cap exceeded/i, "T5f: 409 must name the cap");
      assert.strictEqual(getInstanceMeta(appId)?.tokenHash, hashBefore, "T5f: cap refusal must not rotate the token");
      assert.strictEqual(getInstanceMeta(appId)?.repairs?.length, 3, "T5f: cap refusal must not append a repair");

      const entry = getAuditLogs().find(
        (a) => a.endpoint === "/api/app/sync" && a.status === 409 && (a.details || "").includes(appId)
      );
      assert.ok(entry, "T5f: cap-exceeded audit entry must exist");
      assert.ok(!(entry!.details || "").includes(enrollData.instanceToken), "T5f: audit must NOT contain full tokens");
    } finally {
      await close();
    }
  });

  await t.test("T5g: stale attempt with lastSeen MISSING -> 401 (fail-closed: absent lastSeen is NOT stale)", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });

      const appId = "app-reenroll-t5g";
      const boundDomainUser = "CORP\\t5g.user";
      const enrollRes = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-T5G", username: boundDomainUser, version: "1.0.8" }
      );
      assert.strictEqual(enrollRes.status, 200, "T5g setup: enrollment must succeed");
      const enrollData = (await enrollRes.json()) as any;
      const hashBefore = getInstanceMeta(appId)?.tokenHash;
      const meta = getInstanceMeta(appId)!;
      delete meta.lastSeen; // a record that never heartbeated (or lost its lastSeen)
      assert.strictEqual(meta.lastSeen, undefined, "T5g precondition: lastSeen absent");

      adSyncService.updateConfig({ enabled: true, rejectUnknownUsers: true });
      adSyncService.setMockAllowedUsers(["t5g.user"]);

      const res = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-T5G", username: "t5g.user", version: "0.0.0.0" }
      );

      assert.strictEqual(res.status, 401, `T5g: expected 401 fail-closed, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.strictEqual(data.ok, false);
      assert.match(data.error, /already enrolled/i);
      assert.strictEqual(getInstanceMeta(appId)?.tokenHash, hashBefore, "T5g: fail-closed must not rotate the token");
      assert.ok(!getInstanceMeta(appId)?.repairs?.length, "T5g: no repair consumed");
    } finally {
      await close();
    }
  });

  await t.test("T5-add-1: stale + fleet + match but AD DISABLED -> 401 (re-pair requires AD on)", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });

      const appId = "app-reenroll-t5-adoff";
      const boundDomainUser = "CORP\\t5adoff.user";
      const enrollRes = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-T5AD", username: boundDomainUser, version: "1.0.8" }
      );
      assert.strictEqual(enrollRes.status, 200, "T5-add-1 setup: enrollment must succeed");
      const hashBefore = getInstanceMeta(appId)?.tokenHash;
      ageRecord(appId, 10);

      // AD stays DISABLED: isUserAllowed would return true for anyone, but the
      // re-pair gate demands an ACTIVE AD - no directory, no repair.
      const res = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-T5AD", username: "t5adoff.user", version: "0.0.0.0" }
      );

      assert.strictEqual(res.status, 401, `T5-add-1: expected 401 with AD disabled, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.strictEqual(data.ok, false);
      assert.match(data.error, /already enrolled/i);
      assert.strictEqual(getInstanceMeta(appId)?.tokenHash, hashBefore, "T5-add-1: no rotation with AD disabled");
    } finally {
      await close();
    }
  });

  await t.test("T5-add-2: invalid fleet token -> pre-existing 401s unchanged (stale record: already-enrolled; no record: invalid-fleet-token)", async () => {
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });

      const appId = "app-reenroll-t5-badfleet";
      const boundDomainUser = "CORP\\t5bad.user";
      const enrollRes = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-T5BAD", username: boundDomainUser, version: "1.0.8" }
      );
      assert.strictEqual(enrollRes.status, 200, "T5-add-2 setup: enrollment must succeed");
      const hashBefore = getInstanceMeta(appId)?.tokenHash;
      ageRecord(appId, 10);

      adSyncService.updateConfig({ enabled: true, rejectUnknownUsers: true });
      adSyncService.setMockAllowedUsers(["t5bad.user"]);

      // Stale record + WRONG fleet token: the repair gate must reject (condition
      // 1) and the pre-existing 401 already-enrolled stands.
      const res = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": "wrong-fleet-token" },
        { appInstanceId: appId, hostname: "WS-T5BAD", username: "t5bad.user", version: "0.0.0.0" }
      );
      assert.strictEqual(res.status, 401, `T5-add-2: expected 401, got ${res.status}`);
      const data = (await res.json()) as any;
      assert.match(data.error, /already enrolled/i);
      assert.strictEqual(getInstanceMeta(appId)?.tokenHash, hashBefore, "T5-add-2: wrong fleet must not re-pair");

      // No record + WRONG fleet token: the untouched no-record branch answers
      // with the pre-existing invalid-fleet-token 401.
      const resNoRecord = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": "wrong-fleet-token" },
        { appInstanceId: "app-reenroll-t5-badfleet-norecord", hostname: "WS-T5BAD", username: "t5bad.user", version: "0.0.0.0" }
      );
      assert.strictEqual(resNoRecord.status, 401, `T5-add-2: expected 401 for no-record, got ${resNoRecord.status}`);
      const dataNoRecord = (await resNoRecord.json()) as any;
      assert.match(dataNoRecord.error, /Invalid fleet token/i);
    } finally {
      await close();
    }
  });

  await t.test("env clamp: APP_REPAIR_STALE_DAYS default 7, clamp 1..365, garbage -> default (R2/F7 pattern)", () => {
    assert.strictEqual(clampRepairStaleDays(undefined), 7, "undefined -> default 7");
    assert.strictEqual(clampRepairStaleDays(""), 7, "empty -> default 7");
    assert.strictEqual(clampRepairStaleDays("garbage"), 7, "garbage -> default 7");
    assert.strictEqual(clampRepairStaleDays(NaN), 7, "NaN -> default 7");
    assert.strictEqual(clampRepairStaleDays(0), 1, "0 clamps to min 1");
    assert.strictEqual(clampRepairStaleDays(-10), 1, "negative clamps to min 1");
    assert.strictEqual(clampRepairStaleDays(3.9), 3, "fractional floors");
    assert.strictEqual(clampRepairStaleDays(9999), 365, "huge clamps to max 365");
    assert.strictEqual(clampRepairStaleDays("45"), 45, "numeric string parses");

    const orig = process.env.APP_REPAIR_STALE_DAYS;
    try {
      process.env.APP_REPAIR_STALE_DAYS = "14";
      assert.strictEqual(getAppRepairStaleDays(), 14, "env value honored");
      process.env.APP_REPAIR_STALE_DAYS = "junk";
      assert.strictEqual(getAppRepairStaleDays(), 7, "env garbage -> default");
      delete process.env.APP_REPAIR_STALE_DAYS;
      assert.strictEqual(getAppRepairStaleDays(), 7, "env absent -> default");
    } finally {
      if (orig === undefined) delete process.env.APP_REPAIR_STALE_DAYS;
      else process.env.APP_REPAIR_STALE_DAYS = orig;
    }
  });

  await t.test("R3 lastSeen freshness: heartbeat refreshes the on-disk copy; throttle suppresses rapid rewrites", async () => {
    // Deterministic persistence for this subtest only (interval 0 = write every heartbeat).
    _setLastSeenPersistIntervalForTesting(0);
    const { baseUrl, close } = await createTestServer();
    try {
      adSyncService.updateConfig({ enabled: false });

      const appId = "app-reenroll-r3";
      const metaPath = getInstancesMetaPath();
      const enrollRes = await appSyncCall(
        baseUrl,
        { "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-R3", username: "r3.user", version: "1.0.8" }
      );
      assert.strictEqual(enrollRes.status, 200, "R3 setup: enrollment must succeed");
      const enrollData = (await enrollRes.json()) as any;
      const instanceToken = enrollData.instanceToken as string;

      // Simulate the post-restart state: the server was down longer than the
      // stale window, so the DISK copy (and the memory loaded from it) is old.
      const aged = Date.now() - 10 * 86400_000;
      const disk1 = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
      disk1[appId].lastSeen = aged;
      fs.writeFileSync(metaPath, JSON.stringify(disk1));
      getInstanceMeta(appId)!.lastSeen = aged;

      // Heartbeat with the valid instance token (this path performs no other
      // store write: same username, no proxy selection).
      const res = await appSyncCall(
        baseUrl,
        { "X-Instance-Token": instanceToken, "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-R3", username: "r3.user", version: "1.0.9" }
      );
      assert.strictEqual(res.status, 200, "R3: heartbeat sync must succeed");

      const disk2 = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
      assert.ok(
        typeof disk2[appId]?.lastSeen === "number" && Date.now() - disk2[appId].lastSeen < 60_000,
        "R3: a heartbeat must refresh the on-disk lastSeen (a restarted server must not see a live instance as stale)"
      );

      // Throttle: with a huge interval a rapid second heartbeat must NOT rewrite
      // the disk copy (write amplification guard, R3 minimal solution).
      _setLastSeenPersistIntervalForTesting(1e15);
      disk2[appId].lastSeen = aged;
      fs.writeFileSync(metaPath, JSON.stringify(disk2));
      const res2 = await appSyncCall(
        baseUrl,
        { "X-Instance-Token": instanceToken, "X-Fleet-Token": FLEET_TOKEN },
        { appInstanceId: appId, hostname: "WS-R3", username: "r3.user", version: "1.0.9" }
      );
      assert.strictEqual(res2.status, 200, "R3: second heartbeat must succeed");
      const disk3 = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
      assert.strictEqual(disk3[appId].lastSeen, aged, "R3: throttle must suppress rapid lastSeen rewrites");
    } finally {
      _setLastSeenPersistIntervalForTesting(LASTSEEN_PERSIST_INTERVAL_MS);
      await close();
    }
  });
});