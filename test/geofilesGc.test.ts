import "./helpers/setup.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { getGeofilesDir, getGeofileName } from "../src/storage.js";
import { createRoutingRouter } from "../src/routes/routingRoutes.js";

/**
 * GEOFILE-GC-DESIGN: orphan geofile cleanup with refcount safety.
 * Covered: shared-file refcount, point GC on preset delete, upsert sweep of
 * removed layers, 24h freshness guard, mass GC idempotency, catalog shape,
 * foreign-name protection.
 */

function encodeVarint(val: number): Buffer {
  const bytes: number[] = [];
  let current = val;
  while (current > 0x7f) {
    bytes.push((current & 0x7f) | 0x80);
    current >>>= 7;
  }
  bytes.push(current & 0x7f);
  return Buffer.from(bytes);
}

function encodeLengthDelimited(fieldNum: number, data: Buffer): Buffer {
  const tag = (fieldNum << 3) | 2;
  return Buffer.concat([encodeVarint(tag), encodeVarint(data.length), data]);
}

function makeMockGeoSiteBuffer(tag: string, domains: string[]): Buffer {
  const domainBuffers = domains.map((d) =>
    Buffer.concat([encodeVarint((1 << 3) | 0), encodeVarint(0), encodeLengthDelimited(2, Buffer.from(d, "utf-8"))])
  );
  const siteBuffer = Buffer.concat([
    encodeLengthDelimited(1, Buffer.from(tag, "utf-8")),
    ...domainBuffers.map((db) => encodeLengthDelimited(2, db)),
  ]);
  return Buffer.concat([encodeLengthDelimited(1, siteBuffer)]);
}

test.describe("Geofiles GC", () => {
  const originalDataDir = process.env.DATA_DIR;
  let tempDir: string;
  let app: express.Express;
  let server: Server;
  let baseUrl: string;

  test.beforeEach(async () => {
    tempDir = path.join(os.tmpdir(), `pec-test-gc-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    process.env.DATA_DIR = tempDir;
    delete process.env.GEOFILES_DIR;
    delete process.env.ROUTING_PRESETS_PATH;

    app = express();
    app.use(express.json({ limit: "50mb" }));
    app.use(createRoutingRouter());

    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  test.afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (originalDataDir !== undefined) {
      process.env.DATA_DIR = originalDataDir;
    } else {
      delete process.env.DATA_DIR;
    }
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // import-file CREATES a preset holding the same fileId; tests that need a
  // "clean" fileId delete that auto-preset first (its fresh file survives the
  // 24h guard, keeping the geofile in place for the scenario).
  async function importFile(tag: string, domains: string[]): Promise<string> {
    const res = await fetch(`${baseUrl}/api/routing/presets/import-file`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: `gc-${tag.toLowerCase()}.dat`,
        content: makeMockGeoSiteBuffer(tag, domains).toString("base64"),
        tag,
        name: `GC ${tag}`,
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    await deletePreset(data.preset.id);
    return data.fileId;
  }

  async function deletePreset(id: string): Promise<void> {
    const res = await fetch(`${baseUrl}/api/routing/presets/${encodeURIComponent(id)}`, { method: "DELETE" });
    assert.equal(res.status, 200);
  }

  async function upsertPreset(id: string, name: string, fileIds: string[], tags: string[][]) {
    const sources = fileIds.map((fileId, i) => ({
      kind: "file",
      fileId,
      fileName: `f${i}.dat`,
      tags: tags[i] || [],
    }));
    const res = await fetch(`${baseUrl}/api/routing/presets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, name, type: "domain", sources }),
    });
    assert.equal(res.status, 200);
    return res.json();
  }

  function ageFile(fileId: string, hours: number): void {
    const stored = getGeofileName(fileId)!;
    const filePath = path.join(getGeofilesDir(), stored);
    const past = new Date(Date.now() - hours * 60 * 60 * 1000);
    fs.utimesSync(filePath, past, past);
  }

  test("point GC on preset delete: unique orphan removed only after the freshness window", async () => {
    const fileId = await importFile("VPN", ["vpn.example"]);
    await upsertPreset("preset:gc_a", "GC A", [fileId], [["VPN"]]);

    // delete immediately: the file is younger than 24h -> must survive
    const del1 = await fetch(`${baseUrl}/api/routing/presets/preset%3Agc_a`, { method: "DELETE" });
    assert.equal(del1.status, 200);
    const del1Data = await del1.json();
    assert.equal((del1Data.geofilesRemoved || []).length, 0, "fresh orphan must survive the 24h guard");
    assert.notEqual(getGeofileName(fileId), null, "fresh file must still exist");

    // age the orphan past the threshold, then mass GC picks it up
    ageFile(fileId, 25);
    const catalog = await (await fetch(`${baseUrl}/api/routing/geofiles`)).json();
    console.log("DBG gcA catalog:", JSON.stringify(catalog.files.map((f: any) => ({ id: f.fileId.slice(0, 8), ref: f.refCount, by: f.referencedBy }))));
    const gc = await fetch(`${baseUrl}/api/routing/geofiles/gc`, { method: "POST" });
    assert.equal(gc.status, 200);
    const gcData = await gc.json();
    assert.equal(gcData.removed.length, 1);
    assert.equal(gcData.removed[0].fileId, fileId);
    assert.ok(gcData.removed[0].sizeBytes > 0);
    assert.equal(getGeofileName(fileId), null, "aged orphan must be removed");

    // idempotent: a second pass removes nothing
    const gc2 = await fetch(`${baseUrl}/api/routing/geofiles/gc`, { method: "POST" });
    const gc2Data = await gc2.json();
    assert.equal(gc2Data.removed.length, 0);
  });

  test("shared geofile survives deleting one of two referencing presets", async () => {
    const fileId = await importFile("SHARED", ["shared.example"]);
    ageFile(fileId, 25); // even aged: refcount protects it
    await upsertPreset("preset:gc_s1", "GC S1", [fileId], [["SHARED"]]);
    await upsertPreset("preset:gc_s2", "GC S2", [fileId], [["SHARED"]]);

    const del = await fetch(`${baseUrl}/api/routing/presets/preset%3Agc_s1`, { method: "DELETE" });
    assert.equal(del.status, 200);
    const delData = await del.json();
    assert.equal((delData.geofilesRemoved || []).length, 0, "referenced file must not be removed");
    assert.notEqual(getGeofileName(fileId), null);

    // second preset deleted too -> now orphaned and aged -> the POINT sweep
    // removes it right in the DELETE response
    const del2 = await fetch(`${baseUrl}/api/routing/presets/preset%3Agc_s2`, { method: "DELETE" });
    const del2Data = await del2.json();
    assert.equal(del2Data.geofilesRemoved.length, 1, "aged orphan swept by the point GC");
    assert.equal(getGeofileName(fileId), null);

    // mass GC afterwards finds nothing (idempotency)
    const gc = await fetch(`${baseUrl}/api/routing/geofiles/gc`, { method: "POST" });
    const gcData = await gc.json();
    assert.equal(gcData.removed.length, 0);
  });

  test("upsert sweep: removing a layer orphans its geofile; kept layers survive", async () => {
    const fileIdA = await importFile("LAYERA", ["layer-a.example"]);
    const fileIdB = await importFile("LAYERB", ["layer-b.example"]);
    ageFile(fileIdA, 25);
    ageFile(fileIdB, 25);
    await upsertPreset("preset:gc_layers", "GC Layers", [fileIdA, fileIdB], [["LAYERA"], ["LAYERB"]]);

    // upsert with only layer B: layer A's geofile becomes an aged orphan
    const upd = await upsertPreset("preset:gc_layers", "GC Layers v2", [fileIdB], [["LAYERB"]]);
    assert.equal(upd.geofilesRemoved.length, 1);
    assert.equal(upd.geofilesRemoved[0].fileId, fileIdA);
    assert.equal(getGeofileName(fileIdA), null, "removed layer's geofile swept");
    assert.notEqual(getGeofileName(fileIdB), null, "kept layer's geofile untouched");
  });

  test("mass GC never touches foreign (non-content-addressed) names", async () => {
    const dir = getGeofilesDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "manual-backup.dat"), Buffer.from("keep me"));
    fs.writeFileSync(path.join(dir, "notes.txt"), Buffer.from("keep me too"));
    ageForeign(path.join(dir, "manual-backup.dat"));
    ageForeign(path.join(dir, "notes.txt"));

    const gc = await fetch(`${baseUrl}/api/routing/geofiles/gc`, { method: "POST" });
    const gcData = await gc.json();
    assert.equal(gcData.removed.length, 0);
    assert.equal(fs.existsSync(path.join(dir, "manual-backup.dat")), true, "foreign names must never be touched");
    assert.equal(fs.existsSync(path.join(dir, "notes.txt")), true);
  });

  test("GET /api/routing/geofiles catalog reports size, refcount and referencing presets", async () => {
    const fileId = await importFile("CAT", ["catalog.example"]);
    await upsertPreset("preset:gc_cat", "GC Cat", [fileId], [["CAT"]]);

    const res = await fetch(`${baseUrl}/api/routing/geofiles`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data.files));
    const entry = data.files.find((f: any) => f.fileId === fileId);
    assert.ok(entry, "imported geofile listed");
    assert.equal(entry.refCount, 1);
    assert.deepEqual(entry.referencedBy, ["preset:gc_cat"]);
    assert.ok(entry.sizeBytes > 0);
    assert.ok(typeof entry.lastModified === "string" && entry.lastModified.length > 0);
    assert.equal(typeof data.totalSizeBytes, "number");

    const freshEntry = data.files.find((f: any) => f.refCount === 0);
    if (freshEntry) {
      assert.equal(freshEntry.referencedBy.length, 0);
    }
  });

  test("deleting a preset without file layers sweeps nothing", async () => {
    const created = await fetch(`${baseUrl}/api/routing/presets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "preset:gc_manual", name: "Manual", type: "domain", entries: ["plain.example"] }),
    });
    assert.equal(created.status, 200);
    const del = await fetch(`${baseUrl}/api/routing/presets/preset%3Agc_manual`, { method: "DELETE" });
    assert.equal(del.status, 200);
    const delData = await del.json();
    assert.equal((delData.geofilesRemoved || []).length, 0);
  });
});

function ageForeign(filePath: string): void {
  const past = new Date(Date.now() - 25 * 60 * 60 * 1000);
  fs.utimesSync(filePath, past, past);
}
