import "./helpers/setup.js";
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import { renderDashboardHtml } from "../src/views/dashboardView.js";
import { createInstancesRouter } from "../src/routes/instancesRoutes.js";
import { registerHeartbeat, getActiveInstances } from "../src/instances.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// PRE-REFACTOR-STABILIZATION (b): migrated from the legacy monolith
// public/dashboard.js (removed; history: git show
// c1d5ee2fd16e2ae82a9fdae6ee322b7e56437915:public/dashboard.js) to the shipped
// bundle for the class/URL/symbol literals and core/i18n.ts for the dictionary.
const dashboardJs = readFileSync(
  fileURLToPath(new URL("../public/dashboard.min.js", import.meta.url)),
  "utf-8"
);
const i18nSrc = readFileSync(
  fileURLToPath(new URL("../src/client/dashboard/core/i18n.ts", import.meta.url)),
  "utf-8"
);

test("Dashboard renders Fleet navigation and titles", () => {
  const html = renderDashboardHtml({});
  assert.match(html, /Флот/);
  assert.match(html, /id="tab-instances"/);
  assert.match(html, /Флот корпоративной сети/);
  assert.match(html, /Централизованное управление инстансами расширения, профилями и прокси-нодами/);
  // FLEET-UI-1: the two fleet tables carry the "Extensions"/"Applications" headings
  assert.match(html, /data-i18n="titleFleetExtensions"/);
  assert.match(html, /data-i18n="titleFleetApplications"/);
  assert.ok(html.includes('class="fleet-table-container"'), "both fleet tables must use the fixed-height scroll container");
  assert.ok((html.match(/class="fleet-table-container"/g) || []).length >= 2, "both fleet tables must be wrapped");
  assert.match(html, /Зарегистрированные браузерные расширения/);
  assert.match(html, /Действия/);
});

test("dashboard bundle defines delete device functionality and updated dictionary", () => {
  // Checks for delete instance button and API interaction in the shipped bundle
  assert.match(dashboardJs, /btn-delete-instance/);
  assert.match(dashboardJs, /DELETE/);
  assert.match(dashboardJs, /\/api\/instances\//);
  assert.match(dashboardJs, /renderInstancesTable/);
  // Ensure Russian translations use Флот (dictionary source, single-quoted literals)
  assert.match(i18nSrc, /'Группа флота'/);
});

test("DELETE /api/instances/:id deletes an existing instance (Guard-1: active record needs ?force=1)", async () => {
  const app = express();
  app.use(express.json());
  app.use(createInstancesRouter());

  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const testId = "test_device_to_delete_" + Date.now();
    registerHeartbeat({ instanceId: testId, ip: "192.168.1.100", version: "1.4.0" });
    assert.ok(getActiveInstances().some((i) => i.instanceId === testId));

    // Guard-1 (APP-REPAIR-POLICY): the record was heartbeated seconds ago, so a
    // block-style DELETE of this ACTIVE instance is refused with 409 - deleting
    // live records is what orphaned legacy clients in INC-APP401-014.
    const res = await fetch(`${baseUrl}/api/instances/${encodeURIComponent(testId)}`, {
      method: "DELETE",
    });
    assert.strictEqual(res.status, 409);
    const guard = await res.json();
    assert.strictEqual(guard.ok, false);
    assert.ok(getActiveInstances().some((i) => i.instanceId === testId), "refused delete keeps the record");

    // With the explicit ?force=1 escape the delete goes through.
    const resForce = await fetch(`${baseUrl}/api/instances/${encodeURIComponent(testId)}?force=1`, {
      method: "DELETE",
    });
    assert.strictEqual(resForce.status, 200);
    const data = await resForce.json();
    assert.strictEqual(data.ok, true);
    assert.strictEqual(data.removed, true);

    // Verify it is no longer in active instances
    assert.ok(!getActiveInstances().some((i) => i.instanceId === testId));
  } finally {
    server.close();
  }
});
