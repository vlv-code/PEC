import "./helpers/setup.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { setupDashboardDom } from "./helpers/dashboardDom.js";
import { waitFor } from "./helpers/waitFor.js";
import { createRoutingRouter } from "../src/routes/routingRoutes.js";
import { TEST_TOKEN, TEST_ADMIN_TOKEN } from "./helpers/setup.js";

/**
 * QA-BUILDER-COVERAGE-TAILS (from VERIFY-BUILDER-QA): the three coverage
 * tails left after the UX-3/UX-4 builder iterations.
 *  (1) migrated flat preset renders in the constructor (GET-after-wrap shape)
 *  (2) the geo origin badge format is pinned («гео:x» next to the file/url/
 *      manual formats)
 *  (3) importing a pec-preset v2 with a live file layer onto a CLEAN server
 *      (no geofiles storage) keeps the snapshot entries end-to-end through
 *      the builder UI
 */

const FILE_ID = "c".repeat(64);

function click(win: any, el: Element): void {
  el.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }));
}

/**
 * The extension-studio preview iframe cannot postMessage inside JSDOM, which
 * logs a benign "Error in updateLivePreview" (studio.ts) on builder pages.
 * Everything else — especially builder-flow ReferenceErrors — must fail.
 */
function builderErrors(env: { loggedErrors: any[][] }): any[][] {
  return env.loggedErrors.filter(
    (args) => !args.some((a) => String(a).includes("Error in updateLivePreview"))
  );
}

async function openBuilder(win: any, document: Document, presetId: string): Promise<void> {
  await win.loadPresets();
  click(win, document.querySelector(`.btn-preset-menu[data-id="${presetId}"]`));
  click(win, document.querySelector(`.pm-edit[data-id="${presetId}"]`));
  await waitFor(() => document.getElementById("presetBuilderPage")?.style.display === "block", {
    label: "builder open",
  });
}

test("TAIL-1: migrated flat preset (GET-after-wrap) renders its manual layer and saves sources back", async () => {
  // Legacy flat preset as the old storage held it (no sources[] at all).
  const legacyFlat = {
    id: "tail:flat",
    name: "Legacy Flat",
    description: "flat entries from pre-layers storage",
    source: "manual",
    type: "domain",
    entries: ["legacy-a.example", "legacy-b.example", "legacy-c.example"],
  };
  // The server-migrated shape GET returns after the wrap: the flat entries
  // became a single manual layer (routingRoutes POST wraps them verbatim).
  const migrated = {
    ...legacyFlat,
    sources: [{ kind: "manual", entries: legacyFlat.entries }],
  };

  const savedBodies: any[] = [];
  const responses = {
    "/api/routing/presets": (init: any) => (init?.method === "POST" ? { ok: true, preset: migrated } : [migrated]),
    "/api/routing/presets/tail%3Aflat": migrated,
    "/api/routing/presets/resolve-layer": (init: any) => ({
      ok: true,
      source: (typeof init?.body === "string" ? JSON.parse(init.body) : init?.body || {}).source,
    }),
  };
  const env = setupDashboardDom({
    authenticated: true,
    customResponses: responses,
  });
  // Wrap fetch to capture the save POST.
  const originalFetch = env.window.fetch;
  env.window.fetch = async (input: any, init: any) => {
    const url = String(input);
    if (url.includes("/api/routing/presets") && init?.method === "POST" && !url.includes("resolve-layer") && !url.includes("import")) {
      savedBodies.push(JSON.parse(init.body));
    }
    return originalFetch(input, init);
  };

  try {
    const { window, document } = env;
    await openBuilder(window, document, "tail:flat");

    // The migrated flat preset renders exactly one manual layer, no errors.
    const rows = document.querySelectorAll(".builder-layer-row");
    assert.equal(rows.length, 1, "migrated flat preset renders one manual layer");
    assert.match(rows[0].querySelector(".builder-layer-status")!.textContent || "", /вручную/);
    await waitFor(() => document.querySelectorAll(".builder-entry-origin").length > 0, {
      label: "entry table to render origin badges",
    });
    const labels = Array.from(document.querySelectorAll(".builder-entry-origin")).map((b) => b.textContent);
    assert.equal(labels.length, 3, "one badge per entry row");
    assert.ok(labels.every((l) => l === "вручную"), `every entry originates from the manual layer, got: ${JSON.stringify(labels)}`);
    const totalLine = document.getElementById("builderEntriesTotal")!.textContent || "";
    assert.match(totalLine, /Всего по слоям: 3/);
    assert.equal(
      builderErrors(env).length,
      0,
      `render must be clean, got: ${JSON.stringify(builderErrors(env))}`
    );

    // Save carries the migrated sources back to the server.
    click(window, document.getElementById("btnBuilderSave"));
    await waitFor(() => savedBodies.length > 0, { label: "save POST" });
    const body = savedBodies[0];
    assert.ok(Array.isArray(body.sources) && body.sources.length === 1, "save must carry the layer payload");
    assert.equal(body.sources[0].kind, "manual");
    assert.deepEqual(
      body.sources[0].entries,
      ["legacy-a.example", "legacy-b.example", "legacy-c.example"],
      "save must preserve the migrated legacy entries"
    );
    assert.equal(
      builderErrors(env).length,
      0,
      "save must complete without errors"
    );
  } finally {
    env.teardown();
  }
});

test("TAIL-2: geo origin badge format «гео:x» is pinned next to file/url/manual badges", async () => {
  const preset = {
    id: "tail:geo",
    name: "Geo Badge Pin",
    description: "",
    source: "file",
    type: "domain",
    entries: ["t.me", "ads.example.com", "mail.ru", "hand.example"],
    sources: [
      { kind: "file", fileId: FILE_ID, fileName: "geosite (2).dat", tags: ["TELEGRAM"], entries: ["t.me"] },
      { kind: "url", url: "https://example.com/ads.txt", tag: "ads", entries: ["ads.example.com"] },
      { kind: "geo-tag", ref: "builtin:ai", entries: ["mail.ru"] },
      { kind: "manual", entries: ["hand.example"] },
    ],
  };
  const env = setupDashboardDom({
    authenticated: true,
    customResponses: {
      "/api/routing/presets": [preset],
      "/api/routing/presets/tail%3Ageo": preset,
    },
  });
  try {
    const { window, document } = env;
    await openBuilder(window, document, "tail:geo");

    const labels = Array.from(document.querySelectorAll(".builder-entry-origin")).map((b) => b.textContent);
    // The four origin badge formats, pinned verbatim (UX-3):
    assert.ok(labels.includes("geosite (2).dat:telegram"), `file badge «файл:тег» as fileName:tag, got: ${labels.join("|")}`);
    assert.ok(labels.includes("url:ads"), `url badge «url:x», got: ${labels.join("|")}`);
    assert.ok(labels.includes("гео:ai"), `geo badge «гео:x» (ref tail), got: ${labels.join("|")}`);
    assert.ok(labels.includes("вручную"), `manual badge «вручную», got: ${labels.join("|")}`);

    // The geo layer card status.
    const rows = document.querySelectorAll(".builder-layer-row");
    assert.equal(rows.length, 4, "four layers including the geo-tag layer");
    assert.match(rows[2].querySelector(".builder-layer-status")!.textContent || "", /геосписок/, "geo-tag card status");
    assert.match(rows[2].querySelector(".builder-layer-name")!.textContent || "", /builtin:ai/, "geo card header shows the ref");
  } finally {
    env.teardown();
  }
});

test("TAIL-3: pec-preset v2 import of a live file layer onto a CLEAN server keeps snapshot entries through the UI", async () => {
  // Clean server: default isolated DATA_DIR, geofiles storage never populated.
  const app = express();
  app.use(express.json({ limit: "4mb" }));
  app.use(createRoutingRouter());
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const adminHeaders = { "x-admin-token": TEST_ADMIN_TOKEN, "content-type": "application/json" };
  let presetIdSafe = "";

  const v2Export = {
    format: "pec-preset",
    version: 2,
    name: "Tail Live File",
    description: "exported on the office server, imported here clean",
    type: "domain",
    sources: [
      {
        kind: "file",
        fileId: FILE_ID, // sha256 of a blob this server has NEVER seen
        fileName: "geosite (7).dat",
        tags: ["TELEGRAM"],
        entries: ["t.me", "telegram.org", "tdlib.org"],
      },
    ],
    entries: ["t.me", "telegram.org", "tdlib.org"],
  };

  try {
    // Import on the clean server.
    const imp = await fetch(`${base}/api/routing/presets/import-preset`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify(v2Export),
    });
    const impRaw = await imp.text();
    assert.equal(imp.status, 200, `import must succeed on a clean server: ${impRaw.slice(0, 200)}`);
    const impBody: any = JSON.parse(impRaw);
    const presetId = impBody.preset.id;
    presetIdSafe = presetId;

    // Snapshot fallback per the documented format: the live file layer is
    // kept with its carried entries (materialized), no geofiles blob needed.
    const geofilesDir = path.resolve("data", "geofiles");
    const blobExists = fs.existsSync(path.join(geofilesDir, `${FILE_ID}.dat`));
    assert.ok(!blobExists, "clean-server invariant: importing must not fabricate a geofile blob");

    const readBack = await fetch(`${base}/api/routing/presets/${encodeURIComponent(presetId)}`, {
      headers: adminHeaders,
    });
    assert.equal(readBack.status, 200);
    const readBody: any = await readBack.json();
    assert.equal(readBody.sources.length, 1);
    assert.equal(readBody.sources[0].kind, "file");
    assert.equal(readBody.sources[0].fileId, FILE_ID);
    assert.deepEqual(readBody.sources[0].entries, ["t.me", "telegram.org", "tdlib.org"], "snapshot entries survive the round-trip");
    assert.deepEqual(readBody.entries, ["t.me", "telegram.org", "tdlib.org"], "materialized entries come from the snapshot, not an empty list");

    // UI analog: the builder renders the imported preset off the real shape.
    const env = setupDashboardDom({
      authenticated: true,
      customResponses: {
        "/api/routing/presets": [readBody],
        [`/api/routing/presets/${encodeURIComponent(presetId)}`]: readBody,
      },
    });
    try {
      const { window, document } = env;
      // the UI needs the fleet-style id in the menu
      await openBuilder(window, document, presetId);
      const rows = document.querySelectorAll(".builder-layer-row");
      assert.equal(rows.length, 1, "the imported file layer renders");
      assert.match(rows[0].querySelector(".builder-layer-name")!.textContent || "", /geosite \(7\)\.dat/);
      assert.ok(
        (rows[0].querySelector(".builder-layer-count")!.textContent || "").includes("3"),
        "snapshot entries render as the layer count"
      );
      assert.equal(
        builderErrors(env).length,
        0,
        "imported-preset render must be clean even though the geofile blob is unknown to this server"
      );
    } finally {
      env.teardown();
    }
  } finally {
    // cleanup the imported preset from the per-run store
    try {
      const idFromImport = presetIdSafe;
      if (idFromImport) {
        await fetch(`${base}/api/routing/presets/${encodeURIComponent(idFromImport)}`, { method: "DELETE", headers: { "x-admin-token": TEST_ADMIN_TOKEN } });
      }
    } catch {}
    if (typeof (server as any).closeAllConnections === "function") (server as any).closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
