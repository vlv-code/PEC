import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

test("applyI18n in the dashboard client checks dict[key].includes('<') BEFORE checking icon to prevent escaping HTML translations", () => {
  // PRE-REFACTOR-STABILIZATION (b): migrated from the legacy monolith
  // public/dashboard.js (removed; history stays reachable via
  // git show c1d5ee2fd16e2ae82a9fdae6ee322b7e56437915:public/dashboard.js)
  // to the modular source the shipped bundle is built from. The applyI18n
  // loop lives in core/theme.ts; the CI drift check pins
  // public/dashboard.min.js to this source, so the guarantee transfers.
  const js = fs.readFileSync(path.resolve("src/client/dashboard/core/theme.ts"), "utf8");

  // In the applyI18n loop, inside document.querySelectorAll('[data-i18n]').forEach:
  // dict[key].includes('<') MUST be checked before el.querySelector('img.icon-inline, svg'),
  // so that translations with HTML (like <img src="/icons/upload.png">) are set as innerHTML
  // and not passed to createTextNode, which turns tags into literal text on the button.

  const i18nLoopIndex = js.indexOf("document.querySelectorAll('[data-i18n]').forEach");
  assert.ok(i18nLoopIndex !== -1, "data-i18n loop must exist in core/theme.ts");

  const i18nLoopSnippet = js.substring(i18nLoopIndex, i18nLoopIndex + 500);

  const dictKeyCheckIndex = i18nLoopSnippet.indexOf("dict[key].includes('<')");
  const iconQueryIndex = i18nLoopSnippet.indexOf("el.querySelector('img.icon-inline, svg')");

  assert.ok(dictKeyCheckIndex !== -1, "dict[key].includes('<') check must exist in i18n loop");
  assert.ok(
    dictKeyCheckIndex < iconQueryIndex,
    "dict[key].includes('<') MUST be checked before el.querySelector to prevent escaping HTML into createTextNode"
  );
});
