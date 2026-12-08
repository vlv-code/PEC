import "./helpers/setup.js";
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { renderDashboardHtml } from "../src/views/dashboardView.js";
import { I18N } from "../src/client/dashboard/core/i18n.js";

/**
 * PRE-REFACTOR-STABILIZATION (a): i18n-parity gate between the dashboard view
 * markup and the I18N dictionary (pattern: themeHexParity.test.ts).
 *
 * GLOBAL-REFACTOR-1 decomposes the dashboardView.ts monolith page-by-page;
 * during decomposition a key that silently drops out of the dictionary, or a
 * fallback that drifts from its ru value, would go unnoticed without a gate
 * (audit v1.0.8 QUAL: 22 data-i18n keys absent from the dict, large-scale
 * fallback/ru drift). This suite pins the contract between the rendered
 * dashboard HTML (source: src/views/dashboardView.ts) and I18N:
 *
 *  1. Every data-i18n="key" element resolves in BOTH I18N.ru and I18N.en.
 *  2. The HTML fallback text (what the browser paints before the client runs
 *     the theme.ts i18n loop) equals the I18N.ru value at visible-text level:
 *     entities decoded, icon markup stripped (dict values may legitimately
 *     differ in icon attributes such as class="icon-inline"), whitespace
 *     collapsed. Text-level equality is the anti-flash/anti-rot contract:
 *     after applyI18n runs, the user must see exactly the fallback text.
 *
 * Anti-regression (boundaries.md test/**): the gate must not be weakened -
 * new view keys require dict entries in both languages, and markup changes
 * require fallback updates.
 */

const RU = I18N.ru as Record<string, string>;
const EN = I18N.en as Record<string, string>;

interface ParityIssue {
  kind: "missing-ru" | "missing-en" | "fallback-drift";
  key: string;
  detail: string;
}

function scanDashboard(): { issues: ParityIssue[]; elementCount: number } {
  const html = renderDashboardHtml({ isDefaultTokenInUse: false, port: 3000 });
  const dom = new JSDOM(html);
  const doc = dom.window.document;
  const elements = Array.from(doc.querySelectorAll("[data-i18n]")) as Element[];

  // Sanity floor: the audit counted ~300 data-i18n fallbacks. A near-zero
  // element count means the render broke and the gate would pass vacuously.
  assert.ok(elements.length >= 250, `expected the full dashboard markup, found only ${elements.length} data-i18n elements`);

  const issues: ParityIssue[] = [];
  const seen = new Set<string>();

  // Helper: visible text of a dictionary value (may contain HTML such as
  // '<img src="/icons/upload.png">'), parsed through the DOM so entities
  // decode exactly like the fallback side.
  const scratch = doc.createElement("span");
  const dictVisibleText = (value: string): string => {
    scratch.innerHTML = value;
    return scratch.textContent || "";
  };
  const normalize = (s: string): string => s.replace(/\s+/g, " ").trim();

  let index = 0;
  for (const el of elements) {
    index += 1;
    const key = el.getAttribute("data-i18n") || "";
    if (!key) continue;
    const where = el.id ? `#${el.id}` : `<${el.tagName.toLowerCase()}>[${index}]`;

    if (!seen.has(key)) {
      seen.add(key);
      if (!(key in RU)) issues.push({ kind: "missing-ru", key, detail: `data-i18n="${key}" (${where}) has no I18N.ru entry` });
      if (!(key in EN)) issues.push({ kind: "missing-en", key, detail: `data-i18n="${key}" (${where}) has no I18N.en entry` });
    }

    if (!(key in RU)) continue; // PARITY-01 already reports the missing key
    const fallback = normalize(el.textContent || "");
    const expected = normalize(dictVisibleText(RU[key]));
    if (fallback !== expected) {
      issues.push({
        kind: "fallback-drift",
        key,
        detail: `key="${key}" (${where}): html fallback="${fallback}" != ru dict="${expected}"`,
      });
    }
  }

  return { issues, elementCount: elements.length };
}

test("I18N-PARITY-01: every data-i18n key in the dashboard HTML exists in the ru AND en dictionaries", () => {
  const { issues } = scanDashboard();
  const missing = issues.filter((i) => i.kind === "missing-ru" || i.kind === "missing-en");
  if (missing.length > 0) {
    console.error(`[i18n-parity] missing dict entries:\n${missing.map((m) => m.detail).join("\n")}`);
  }
  assert.equal(
    missing.length,
    0,
    `${missing.length} data-i18n key(s) absent from the I18N dictionaries (ru+en): ${[...new Set(missing.map((m) => m.key))].join(", ")}`
  );
});

test("I18N-PARITY-02: HTML fallback text equals the ru dict value for every data-i18n element", () => {
  const { issues, elementCount } = scanDashboard();
  const drift = issues.filter((i) => i.kind === "fallback-drift");
  if (drift.length > 0) {
    console.error(`[i18n-parity] fallback/ru drift (${drift.length} elements of ${elementCount}):\n${drift.map((d) => d.detail).join("\n")}`);
  }
  assert.equal(
    drift.length,
    0,
    `${drift.length} fallback/ru mismatch(es), first: ${drift.length > 0 ? drift[0].detail : "-"}`
  );
});