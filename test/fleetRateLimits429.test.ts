import "./helpers/setup.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createAppSyncRouter } from "../src/routes/appSyncRoutes.js";
import { createAppBuilderRouter } from "../src/routes/appBuilderRoutes.js";
import { createReleasesRouter } from "../src/routes/releasesRoutes.js";
import { TEST_TOKEN, TEST_ADMIN_TOKEN } from "./helpers/setup.js";

/**
 * AUDIT-QA-ISOLATION (d): the fleet-facing rate limits had no 429 asserts —
 * a silently dropped limiter (middleware reorder, route refactor) would not
 * fail any test. This matrix pins status 429 AND the Retry-After contract
 * (header + retryAfterSec body field) on:
 *   - POST /api/app/sync          (120/min, appSyncRoutes.ts)
 *   - /api/releases/*             (120/min, releasesRoutes.ts router.use)
 *   - GET /api/app-builder/download/:platform (10/min, appBuilderRoutes.ts)
 * The limiter counts by client IP BEFORE authentication, so deliberately
 * unauthenticated requests are enough to exhaust the window.
 */

async function withApp(fn: (baseUrl: string) => Promise<void>): Promise<void> {
  const app = express();
  app.use(express.json({ limit: "4mb" }));
  app.use(createAppSyncRouter(() => TEST_TOKEN, () => TEST_ADMIN_TOKEN));
  app.use(createAppBuilderRouter(() => TEST_TOKEN, () => TEST_ADMIN_TOKEN));
  app.use(createReleasesRouter(() => TEST_ADMIN_TOKEN, undefined, () => TEST_TOKEN));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await fn(base);
  } finally {
    if (typeof (server as any).closeAllConnections === "function") (server as any).closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function fire(base: string, path: string, init?: any): Promise<{ status: number; retryAfter: string | undefined; body: any }> {
  const res = await fetch(`${base}${path}`, init);
  const retryAfter = res.headers.get("retry-after") ?? undefined;
  const body: any = await res.json().catch(() => ({}));
  return { status: res.status, retryAfter, body };
}

test("429 matrix: /api/app/sync throttles the 121st request per minute with Retry-After", async () => {
  await withApp(async (base) => {
    let lastOk: { status: number; retryAfter: string | undefined } | null = null;
    let throttled: { status: number; retryAfter: string | undefined; body: any } | null = null;
    for (let i = 0; i < 121; i++) {
      const res = await fire(base, "/api/app/sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ appInstanceId: "rl-probe", hostname: "H", username: "u", version: "2.2.0" }),
      });
      if (res.status === 429) {
        throttled = res;
        break;
      }
      lastOk = { status: res.status, retryAfter: res.retryAfter };
    }
    assert.ok(throttled, "the 121st request within the window must be throttled");
    assert.equal(throttled!.status, 429);
    assert.ok(lastOk, "the first 120 requests must pass the limiter");
    assert.notEqual(lastOk!.status, 429, "requests 1..120 must not be throttled");
    assert.ok(!lastOk!.retryAfter, "passing requests must not carry Retry-After");
    assert.ok(
      Number.isFinite(Number(throttled!.retryAfter)) && Number(throttled!.retryAfter) >= 1,
      `429 must set a positive Retry-After header, got: ${throttled!.retryAfter}`
    );
    assert.equal(throttled!.body.ok, false);
    assert.ok(
      Number.isFinite(throttled!.body.retryAfterSec) && throttled!.body.retryAfterSec >= 1,
      "429 body must carry a positive retryAfterSec"
    );
    assert.match(throttled!.body.error || "", /desktop app sync/, "429 message must name the exhausted limiter");
  });
});

test("429 matrix: /api/releases/* throttles the 121st request per minute with Retry-After", async () => {
  await withApp(async (base) => {
    let throttled: { status: number; retryAfter: string | undefined; body: any } | null = null;
    let passed = 0;
    for (let i = 0; i < 121; i++) {
      const res = await fire(base, "/api/releases", { headers: { "x-admin-token": TEST_ADMIN_TOKEN } });
      if (res.status === 429) {
        throttled = res;
        break;
      }
      passed++;
    }
    assert.ok(throttled, "the 121st /api/releases request within the window must be throttled");
    assert.equal(throttled!.status, 429);
    assert.equal(passed, 120, "exactly the first 120 requests pass");
    assert.ok(
      Number.isFinite(Number(throttled!.retryAfter)) && Number(throttled!.retryAfter) >= 1,
      `429 must set a positive Retry-After header, got: ${throttled!.retryAfter}`
    );
    assert.equal(throttled!.body.ok, false);
    assert.match(throttled!.body.error || "", /release manager/, "429 message must name the releases limiter");
  });
});

test("429 matrix: app-builder download throttles the 11th request per minute with Retry-After", async () => {
  // Pre-seed dummy MSIs at EVERY findMsi candidate path (all inside the
  // per-run tmp: releases/, updates/, templates copy): without them the
  // handler falls through to packageApp() — a full synchronous build per
  // passing request. First candidate hit keeps the probe cheap.
  const { getAppUpdatesDir, getTemplatesAppDir, getAppBuildConfig } = await import("../src/appPackager.js");
  const { getReleasesDir } = await import("../src/storage.js");
  const dummy = Buffer.alloc(2048, 7);
  const ver = String(getAppBuildConfig().version || "").trim();
  const releasesDir = path.join(getReleasesDir(), "apps", ver);
  const msiSeeds = [
    path.join(releasesDir, `PEC-App-${ver}.msi`),
    path.join(releasesDir, "PEC-App.msi"),
    path.join(getAppUpdatesDir(), `PEC-App-${ver}.msi`),
    path.join(getAppUpdatesDir(), "PEC-App.msi"),
    path.join(getTemplatesAppDir(), "windows", "PEC-App.msi"),
  ];
  for (const seedPath of msiSeeds) {
    fs.mkdirSync(path.dirname(seedPath), { recursive: true });
    fs.writeFileSync(seedPath, dummy);
  }
  const dummyMsi = msiSeeds[0];

  await withApp(async (base) => {
    let throttled: { status: number; retryAfter: string | undefined; body: any } | null = null;
    let passed = 0;
    for (let i = 0; i < 11; i++) {
      const res = await fire(base, "/api/app-builder/download/msi", {});
      if (res.status === 429) {
        throttled = res;
        break;
      }
      passed++;
    }
    assert.equal(passed, 10, "exactly the first 10 downloads pass");
    assert.ok(throttled, "the 11th download request within the window must be throttled");
    assert.equal(throttled!.status, 429);
    assert.equal(passed, 10, "exactly the first 10 downloads pass");
    assert.ok(
      Number.isFinite(Number(throttled!.retryAfter)) && Number(throttled!.retryAfter) >= 1,
      `429 must set a positive Retry-After header, got: ${throttled!.retryAfter}`
    );
    assert.equal(throttled!.body.ok, false);
    assert.match(throttled!.body.error || "", /app package download/, "429 message must name the download limiter");
  });
  try {
    fs.rmSync(dummyMsi, { force: true });
  } catch {}
});
