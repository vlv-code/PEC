import "./helpers/setup.js";
import test from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { esc } from "../src/client/dashboard/core/api.js";

// PRE-REFACTOR-STABILIZATION (b): migrated from the legacy monolith
// public/dashboard.js (removed; history: git show
// c1d5ee2fd16e2ae82a9fdae6ee322b7e56437915:public/dashboard.js) to the shipped
// bundle (public/dashboard.min.js) for runtime-shape contracts and the modular
// source (tabs/telemetry.ts, tabs/routing.ts) for the statement/name contracts
// that esbuild mangles. The CI drift check pins the bundle to that source. The
// canonical esc() is imported from core/api.ts (same implementation the bundle
// ships) instead of text-extracted from the monolith.
const dashboardJs = readFileSync(
  fileURLToPath(new URL("../public/dashboard.min.js", import.meta.url)),
  "utf-8"
);
const telemetrySrc = readFileSync(
  fileURLToPath(new URL("../src/client/dashboard/tabs/telemetry.ts", import.meta.url)),
  "utf-8"
);
const routingSrc = readFileSync(
  fileURLToPath(new URL("../src/client/dashboard/tabs/routing.ts", import.meta.url)),
  "utf-8"
);

// Helper to extract a function declaration string using balanced brace matching
function extractFunction(code: string, fnName: string): string {
  const marker = `function ${fnName}(`;
  const startIdx = code.indexOf(marker);
  if (startIdx === -1) return "";
  const braceIdx = code.indexOf("{", startIdx);
  if (braceIdx === -1) return "";
  let depth = 1;
  let i = braceIdx + 1;
  while (i < code.length && depth > 0) {
    if (code[i] === "{") depth++;
    else if (code[i] === "}") depth--;
    i++;
  }
  return code.slice(startIdx, i);
}

test("public/dashboard.min.js contains no calls to undefined showToast", () => {
  const matches = dashboardJs.match(/\bshowToast\b/g);
  assert.strictEqual(
    matches,
    null,
    `Found call(s) or reference(s) to undefined showToast: ${matches ? matches.length : 0} occurrence(s). All toasts must use toast().`
  );
});

test("loadDesktopInstances is declared at outer scope and not nested inside initFleetListeners", () => {
  // PRE-REFACTOR-STABILIZATION (b): the fleet-tab contracts live in the modular
  // tabs/telemetry.ts source (esbuild mangles these declarations in the bundle).
  const initFleetFn = extractFunction(telemetrySrc, "initFleetListeners");
  assert.ok(initFleetFn.length > 0, "initFleetListeners must be defined in tabs/telemetry.ts");

  assert.strictEqual(
    initFleetFn.includes("async function loadDesktopInstances"),
    false,
    "loadDesktopInstances must not be declared inside initFleetListeners"
  );
  assert.strictEqual(
    initFleetFn.includes("function loadDesktopInstances"),
    false,
    "loadDesktopInstances must not be declared as any function inside initFleetListeners"
  );

  // Verify loadDesktopInstances is declared as an async function at outer module scope
  assert.match(
    telemetrySrc,
    /(?:^|\n)\s*export\s+async\s+function\s+loadDesktopInstances\s*\(\)/,
    "loadDesktopInstances must be declared as an async function at outer scope"
  );

  // Verify loadInstances invokes loadDesktopInstances at outer scope
  const loadInstancesFn = extractFunction(telemetrySrc, "loadInstances");
  assert.ok(
    loadInstancesFn.includes("loadDesktopInstances();"),
    "loadInstances must invoke loadDesktopInstances() at outer scope"
  );
});

test("preset action badge template uses esc(act) and esc(actLabel) (M-11)", () => {
  // PRE-REFACTOR-STABILIZATION (b): the preset badge template lives in the
  // modular tabs/routing.ts source (the minified bundle mangles esc's binding).
  assert.ok(
    routingSrc.includes('preset-in-profile-badge action-${esc(act)}'),
    "Preset action badge class must wrap act in esc(act)"
  );
  assert.ok(
    routingSrc.includes("${esc(actLabel)}</span>"),
    "Preset action badge content must wrap actLabel in esc(actLabel)"
  );
  assert.strictEqual(
    routingSrc.includes('preset-in-profile-badge action-${act}'),
    false,
    "Preset action badge must not use unescaped ${act}"
  );
  assert.strictEqual(
    routingSrc.includes("${actLabel}</span>"),
    false,
    "Preset action badge must not use unescaped ${actLabel}"
  );

  // Behavioral test: verify XSS payloads are properly neutralized by the canonical esc()
  const xssAct = '"><script>alert(1)</script>';
  const xssLabel = '<img src=x onerror="alert(1)">';

  const renderedBadge = `<span class="preset-in-profile-badge action-${esc(xssAct)}">In Profile: ${esc(xssLabel)}</span>`;
  assert.strictEqual(renderedBadge.includes("<script>"), false, "Must not contain raw <script>");
  assert.strictEqual(renderedBadge.includes("<img"), false, "Must not contain raw <img>");
  assert.ok(renderedBadge.includes("&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(renderedBadge.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"));
});

test("GitHub release version renders wrapped in esc() (L-23)", () => {
  // PRE-REFACTOR-STABILIZATION (b): the monolith's data.currentVersion render site
  // became the modular releases table (tabs/telemetry.ts) v${esc(rel.version)} and
  // the recorded-release detail v${esc(data.recorded.version)}. Both must stay
  // esc()-wrapped; esbuild mangles these in the bundle, so the contract is pinned on
  // the modular source the bundle is built from.
  assert.match(
    telemetrySrc,
    /v\$\{esc\(rel\.version\)\}/,
    "Releases-table version cell must escape rel.version with esc()"
  );
  assert.match(
    telemetrySrc,
    /v\$\{esc\(data\.recorded\.version\)\}/,
    "Recorded-release version display must escape data.recorded.version with esc()"
  );
  assert.strictEqual(
    telemetrySrc.includes("v${rel.version}"),
    false,
    "Releases-table version must not render rel.version unescaped"
  );

  // Behavioral test: verify XSS payload in a version string is safely escaped
  const xssVersion = '2.1.0"><b onfocus=alert(1)>';
  const escapedVersion = esc(xssVersion);
  assert.strictEqual(escapedVersion.includes("<b"), false, "Must not contain raw HTML tags");
  assert.strictEqual(escapedVersion.includes(">"), false, "Must not contain unescaped >");
  assert.ok(escapedVersion.includes("&quot;&gt;&lt;b onfocus=alert(1)&gt;"));
});

test("formatRelativeTime has safe typeof === 'function' fallback guard (M-15)", () => {
  // PRE-REFACTOR-STABILIZATION (b): the guard lives in the modular
  // tabs/telemetry.ts source (instance lastSync rendering).
  assert.strictEqual(
    telemetrySrc.includes("typeof formatRelativeTime === 'function'"),
    true,
    "formatRelativeTime reference must be guarded by typeof check"
  );
  // Ensure un-guarded ternary is not present
  assert.strictEqual(
    telemetrySrc.includes("(formatRelativeTime ? formatRelativeTime("),
    false,
    "Direct identifier reference formatRelativeTime ? formatRelativeTime(...) throws ReferenceError if undeclared"
  );

  // Behavioral test in vm sandbox:
  // Case A: formatRelativeTime is NOT declared (must not throw ReferenceError)
  const ctxWithoutFn = {
    inst: { lastSync: "2026-10-27T10:00:00.000Z" }
  };
  vm.createContext(ctxWithoutFn);
  const code = `inst.lastSync ? (typeof formatRelativeTime === 'function' ? formatRelativeTime(inst.lastSync) : new Date(inst.lastSync).toLocaleTimeString()) : '-'`;
  const resultFallback = vm.runInContext(code, ctxWithoutFn);
  assert.ok(typeof resultFallback === "string" && resultFallback.length > 0, "Must return valid formatted time string on fallback");

  // Case B: formatRelativeTime IS declared (must call formatRelativeTime)
  const ctxWithFn = {
    inst: { lastSync: "2026-10-27T10:00:00.000Z" },
    formatRelativeTime: (t: string) => `rel:${t}`
  };
  vm.createContext(ctxWithFn);
  const resultCustom = vm.runInContext(code, ctxWithFn);
  assert.strictEqual(resultCustom, "rel:2026-10-27T10:00:00.000Z");
});

test("public/dashboard.min.js compiles cleanly as valid plain JavaScript", () => {
  // Verifies the shipped bundle has no syntax errors or leaked TS constructs
  // (the legacy monolith public/dashboard.js was removed in PRE-REFACTOR-STABILIZATION;
  // history: git show c1d5ee2fd16e2ae82a9fdae6ee322b7e56437915:public/dashboard.js).
  assert.doesNotThrow(() => {
    new vm.Script(dashboardJs, { filename: "dashboard.min.js" });
  });
});
