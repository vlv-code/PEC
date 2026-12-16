import "./helpers/setup.js";
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createInstancesRouter } from "../src/routes/instancesRoutes.js";
import { createAppSyncRouter } from "../src/routes/appSyncRoutes.js";
import { getAuditLogs } from "../src/audit.js";
import {
  registerHeartbeat,
  registerDesktopHeartbeat,
  clearInstances,
  getActiveInstances,
  getInstanceMeta,
  _clearPersistentMetaForTesting,
  _setPersistentMetaEntryForTesting,
  gcStaleInstanceMeta,
  clampMetaGcStaleDays,
  getMetaGcStaleDays,
  runMetaGcSweep,
} from "../src/instances.js";

/**
 * APP-REPAIR-POLICY guards (INC-APP401-014, verdict 2 ANAMNESIS):
 *  Guard-1 — deletion of a recently ACTIVE instance (lastSeen < 24h) is
 *    refused with 409 on ALL THREE delete routes unless ?force=1 / force:true;
 *    bulk-delete skips active ids without force and reports `skipped`.
 *  Guard-1 store helpers — fail-open on records WITHOUT lastSeen (never
 *    heartbeated; blocking them would make legacy records undeletable).
 *  GC — POST /api/instances/gc-stale removes persistentMeta older than
 *    META_GC_STALE_DAYS (default 90, clamp 1..3650), max 500 per pass,
 *    audit summary WITHOUT ids; records without lastSeen are never removed.
 */

const FLEET_TOKEN_GUARD = "test-fleet-token-guard";
const ADMIN_TOKEN_GUARD = "test-admin-token-guard";

async function startRouter(router: express.Router) {
  const app = express();
  app.use(express.json());
  app.use(router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function ageMeta(instanceId: string, days: number): void {
  const meta = getInstanceMeta(instanceId);
  assert.ok(meta, `precondition: meta for '${instanceId}' must exist`);
  meta.lastSeen = Date.now() - days * 86400_000;
}

test("Guard-1 suite: delete protection on all three routes + stale-meta GC", async (t) => {
  t.afterEach(() => {
    clearInstances();
    _clearPersistentMetaForTesting();
  });

  await t.test("Guard-1a: DELETE /api/instances/:id — active (lastSeen < 24h) -> 409 + audit; ?force=1 -> 200", async () => {
    const { baseUrl, close } = await startRouter(createInstancesRouter());
    try {
      const id = "guard-ext-active";
      registerHeartbeat({ instanceId: id, ip: "10.0.0.9", version: "1.0.0" });
      assert.ok(getInstanceMeta(id)?.lastSeen, "precondition: heartbeat wrote lastSeen");

      const res = await fetch(`${baseUrl}/api/instances/${id}`, { method: "DELETE" });
      assert.equal(res.status, 409, `Guard-1a: expected 409 for an active instance, got ${res.status}`);
      const body = await res.json();
      assert.equal(body.ok, false);
      assert.match(body.error, /active within the last 24 hours/i);
      assert.ok(getActiveInstances().some((i) => i.instanceId === id), "Guard-1a: a refused delete must keep the record");
      const audit409 = getAuditLogs().find((a) => a.status === 409 && (a.details || "").includes(id));
      assert.ok(audit409, "Guard-1a: a refused delete must be audited");

      const resForce = await fetch(`${baseUrl}/api/instances/${id}?force=1`, { method: "DELETE" });
      assert.equal(resForce.status, 200, "Guard-1a: forced delete must succeed");
      const bodyForce = await resForce.json();
      assert.equal(bodyForce.ok, true);
      assert.equal(bodyForce.removed, true);
      assert.ok(!getActiveInstances().some((i) => i.instanceId === id), "Guard-1a: forced delete removes the record");
    } finally {
      await close();
    }
  });

  await t.test("Guard-1b: DELETE /api/instances/:id — stale (> 24h) and no-lastSeen records delete without force", async () => {
    const { baseUrl, close } = await startRouter(createInstancesRouter());
    try {
      const staleId = "guard-ext-stale";
      registerHeartbeat({ instanceId: staleId, ip: "10.0.0.10", version: "1.0.0" });
      ageMeta(staleId, 2);

      const resStale = await fetch(`${baseUrl}/api/instances/${staleId}`, { method: "DELETE" });
      assert.equal(resStale.status, 200, "Guard-1b: a stale instance deletes without force");
      assert.equal((await resStale.json()).removed, true);

      const noSeenId = "guard-ext-nolastseen";
      _setPersistentMetaEntryForTesting(noSeenId, { tokenHash: "x".repeat(64) });
      const resNoSeen = await fetch(`${baseUrl}/api/instances/${noSeenId}`, { method: "DELETE" });
      assert.equal(resNoSeen.status, 200, "Guard-1b: a record without lastSeen deletes without force (fail-open on absent lastSeen)");
      assert.equal((await resNoSeen.json()).removed, true);
    } finally {
      await close();
    }
  });

  await t.test("Guard-1c: DELETE /api/app/instances/:id — active desktop instance -> 409; ?force=1 -> 200", async () => {
    const { baseUrl, close } = await startRouter(
      createAppSyncRouter(() => FLEET_TOKEN_GUARD, () => ADMIN_TOKEN_GUARD)
    );
    try {
      const appId = "guard-app-active";
      registerDesktopHeartbeat({
        appInstanceId: appId,
        hostname: "WS-GUARD",
        username: "guard.user",
        version: "1.0.8",
        ip: "10.0.0.11",
      });
      assert.ok(getInstanceMeta(appId)?.lastSeen, "precondition: desktop heartbeat wrote lastSeen");

      const res = await fetch(`${baseUrl}/api/app/instances/${appId}`, {
        method: "DELETE",
        headers: { "X-Admin-Token": ADMIN_TOKEN_GUARD },
      });
      assert.equal(res.status, 409, `Guard-1c: expected 409 for an active desktop instance, got ${res.status}`);
      const body = await res.json();
      assert.equal(body.ok, false);
      assert.match(body.error, /active within the last 24 hours/i);

      const resForce = await fetch(`${baseUrl}/api/app/instances/${appId}?force=1`, {
        method: "DELETE",
        headers: { "X-Admin-Token": ADMIN_TOKEN_GUARD },
      });
      assert.equal(resForce.status, 200, "Guard-1c: forced delete must succeed");
      assert.equal((await resForce.json()).ok, true);
      assert.equal(getInstanceMeta(appId), undefined, "Guard-1c: forced delete removes the meta record");
    } finally {
      await close();
    }
  });

  await t.test("Guard-1d: POST /api/instances/bulk-delete — active ids skipped without force, `skipped` reported; force:true deletes all", async () => {
    const { baseUrl, close } = await startRouter(createInstancesRouter());
    try {
      const activeId = "guard-bulk-active";
      const staleId = "guard-bulk-stale";
      registerHeartbeat({ instanceId: activeId, ip: "10.0.0.12", version: "1.0.0" });
      registerHeartbeat({ instanceId: staleId, ip: "10.0.0.13", version: "1.0.0" });
      ageMeta(staleId, 3);

      const res = await fetch(`${baseUrl}/api/instances/bulk-delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instanceIds: [activeId, staleId] }),
      });
      assert.equal(res.status, 200, "Guard-1d: bulk-delete answers 200 with skips, not 409");
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.count, 1, "Guard-1d: only the stale id deleted");
      assert.equal(body.skipped, 1, "Guard-1d: the active id counted as skipped");
      assert.ok(getActiveInstances().some((i) => i.instanceId === activeId), "Guard-1d: active record survives without force");
      assert.ok(!getActiveInstances().some((i) => i.instanceId === staleId), "Guard-1d: stale record deleted");

      const resForce = await fetch(`${baseUrl}/api/instances/bulk-delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instanceIds: [activeId], force: true }),
      });
      assert.equal(resForce.status, 200);
      const bodyForce = await resForce.json();
      assert.equal(bodyForce.count, 1, "Guard-1d: force deletes the active id");
      assert.equal(bodyForce.skipped, 0);
      assert.ok(!getActiveInstances().some((i) => i.instanceId === activeId), "Guard-1d: active record removed with force");
    } finally {
      await close();
    }
  });

  await t.test("GC route: POST /api/instances/gc-stale removes stale meta only; audit summary without ids", async () => {
    const { baseUrl, close } = await startRouter(createInstancesRouter());
    try {
      const now = Date.now();
      _setPersistentMetaEntryForTesting("gc-old-1", { lastSeen: now - 100 * 86400_000, tokenHash: "a" });
      _setPersistentMetaEntryForTesting("gc-old-2", { lastSeen: now - 95 * 86400_000 });
      _setPersistentMetaEntryForTesting("gc-fresh", { lastSeen: now });
      _setPersistentMetaEntryForTesting("gc-no-lastseen", { tokenHash: "b" });

      const res = await fetch(`${baseUrl}/api/instances/gc-stale`, { method: "POST" });
      assert.equal(res.status, 200, `GC route: expected 200, got ${res.status}`);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.removed, 2, "GC: both stale records removed");

      assert.equal(getInstanceMeta("gc-old-1"), undefined, "GC: stale record gone");
      assert.equal(getInstanceMeta("gc-old-2"), undefined, "GC: stale record gone");
      assert.ok(getInstanceMeta("gc-fresh"), "GC: fresh record kept");
      assert.ok(getInstanceMeta("gc-no-lastseen"), "GC: record without lastSeen NEVER removed (fail-closed)");

      const audit = getAuditLogs().find((a) => a.endpoint === "/api/instances/gc-stale");
      assert.ok(audit, "GC: audit summary entry must exist");
      assert.ok(!/gc-old-1|gc-old-2/.test(audit!.details || ""), "GC: audit summary must NOT list instance ids");
      assert.match(audit!.details || "", /removed 2/, "GC: audit carries the removed count");
    } finally {
      await close();
    }
  });

  await t.test("GC store: gcStaleInstanceMeta clamps days, honors the batch cap, keeps lastSeen-less records", () => {
    const now = Date.now();
    for (let i = 0; i < 5; i++) {
      _setPersistentMetaEntryForTesting(`gc-cap-${i}`, { lastSeen: now - (200 + i) * 86400_000 });
    }
    _setPersistentMetaEntryForTesting("gc-cap-nolast", {});

    const capped = gcStaleInstanceMeta(90, 2);
    assert.equal(capped.removed, 2, "GC cap: at most `cap` records per pass");
    assert.equal(capped.scanned, 2, "GC scanned counter covers the examined candidates");
    assert.ok(!getInstanceMeta("gc-cap-0"), "GC cap: the first stale records are removed first");
    assert.ok(getInstanceMeta("gc-cap-2"), "GC cap: untouched records remain");
    assert.ok(getInstanceMeta("gc-cap-nolast"), "GC: lastSeen-less record survives");

    const full = gcStaleInstanceMeta(90);
    assert.equal(full.removed, 3, "GC: default cap 500 removes the remaining stale records");
    assert.ok(!getInstanceMeta("gc-cap-4"), "GC: all stale removed with default cap");
  });

  await t.test("GC env: META_GC_STALE_DAYS default 90, clamp 1..3650, garbage -> default; sweep honors env", () => {
    assert.equal(clampMetaGcStaleDays(undefined), 90);
    assert.equal(clampMetaGcStaleDays("garbage"), 90);
    assert.equal(clampMetaGcStaleDays(0), 1);
    assert.equal(clampMetaGcStaleDays(-5), 1);
    assert.equal(clampMetaGcStaleDays(3.9), 3);
    assert.equal(clampMetaGcStaleDays(99999), 3650);
    assert.equal(clampMetaGcStaleDays("120"), 120);

    const orig = process.env.META_GC_STALE_DAYS;
    try {
      process.env.META_GC_STALE_DAYS = "200";
      assert.equal(getMetaGcStaleDays(), 200, "env value honored");
      process.env.META_GC_STALE_DAYS = "junk";
      assert.equal(getMetaGcStaleDays(), 90, "env garbage -> default");

      // runMetaGcSweep (the periodic-sweep single pass) uses the env threshold.
      process.env.META_GC_STALE_DAYS = "200";
      _clearPersistentMetaForTesting();
      _setPersistentMetaEntryForTesting("gc-sweep-old", { lastSeen: Date.now() - 250 * 86400_000 });
      _setPersistentMetaEntryForTesting("gc-sweep-keep", { lastSeen: Date.now() - 100 * 86400_000 });
      const summary = runMetaGcSweep();
      assert.equal(summary.removed, 1, "sweep at threshold 200d removes only the 250d-old record");
      assert.ok(getInstanceMeta("gc-sweep-keep"), "sweep kept the record younger than the threshold");
      assert.ok(getInstanceMeta("gc-sweep-old") === undefined, "sweep removed the stale record");
    } finally {
      if (orig === undefined) delete process.env.META_GC_STALE_DAYS;
      else process.env.META_GC_STALE_DAYS = orig;
    }
  });
});