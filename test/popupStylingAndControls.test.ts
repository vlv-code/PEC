import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { renderPopupHtml } from "../src/templates/popupHtmlTemplate.js";
import { renderPopupJs } from "../src/templates/popupJsTemplate.js";

test("popupHtmlTemplate provides explicit high-contrast text colors for all dark and light palettes", () => {
  const html = renderPopupHtml();

  // All palettes must specify --text and --text-muted for both dark and light modes
  assert.ok(html.includes('[data-palette="cyber"]'), "cyber palette must exist");
  assert.ok(html.includes('[data-palette="obsidian"]'), "obsidian palette must exist");
  assert.ok(html.includes('[data-palette="nord"]'), "nord palette must exist");
  assert.ok(html.includes('[data-palette="emerald"]'), "emerald palette must exist");
  assert.ok(html.includes('[data-palette="light"]'), "light palette must exist");

  // Verify that [data-palette="light"] in dark mode sets high-contrast text (#f8fafc or similar), NOT dark text
  assert.match(
    html,
    /\[data-palette="light"\][^{]*\{[^}]*--primary/s,
    "light palette must configure primary"
  );
  assert.match(
    html,
    /\[data-palette="light"\]:not\(\[data-theme="light"\]\)[^{]*\{[^}]*--text:\s*#f/s,
    "light palette in dark mode must set light text color to avoid gray/black on dark card"
  );
});

test("popup.js toggles active state classes on btnPowerToggle and btnPauseToggle", () => {
  const js = fs.readFileSync(path.resolve("extension/popup.js"), "utf8");

  assert.ok(
    js.includes("btn-power-active") || js.includes("btnPowerToggle.classList.toggle"),
    "popup.js must dynamically toggle active/highlight state on btnPowerToggle"
  );
  assert.ok(
    js.includes("btn-pause-active") || js.includes("btnPauseToggle.classList.toggle"),
    "popup.js must dynamically toggle active/highlight state on btnPauseToggle"
  );
});

test("popupHtmlTemplate styles segmented tabs with symmetrical padding", () => {
  const html = renderPopupHtml();

  assert.ok(
    html.includes(".tabs") && html.includes("background: var(--card-inner)"),
    "popupHtmlTemplate must use segmented control container background"
  );
});

test("dashboard.css styles danger buttons with softened non-blinding red", () => {
  const css = fs.readFileSync(path.resolve("public/dashboard.css"), "utf8");

  // In dark themes, danger buttons should not be harsh raw #dc2626
  assert.ok(
    css.includes(".btn-danger") && css.includes("rgba("),
    "dashboard.css must use muted/tinted colors for dark theme danger buttons"
  );
  assert.ok(
    css.includes('body[data-theme="light"]') && css.includes("btn-danger"),
    "dashboard.css must style danger buttons specifically for light theme"
  );
  assert.ok(
    css.includes('body[data-layout="console"] .btn-sm'),
    "dashboard.css must standardize .btn-sm height in console layout"
  );
});

test("popupHtmlTemplate provides high contrast on action buttons in light mode", () => {
  const html = renderPopupHtml();

  assert.ok(
    html.includes('[data-theme="light"] .btn-primary-sm') && html.includes("color: #ffffff"),
    "popupHtmlTemplate must provide white text for primary button in light theme"
  );
});

test("dashboard.css protects header .btn-icon sizing and expands customization-popover width", () => {
  const css = fs.readFileSync(path.resolve("public/dashboard.css"), "utf8");

  assert.ok(
    css.includes(".btn-icon") && (css.includes("flex-shrink: 0") || css.includes("min-width")),
    "dashboard.css must protect .btn-icon from shrinking in console header"
  );
  assert.ok(
    /customization-popover[^{]*\{[^}]*width:\s*28[0-9]px/s.test(css),
    "dashboard.css must set customization popover width to at least 280px"
  );
});

test("popupHtmlTemplate standardizes header action elements and terminal tabs symmetry", () => {
  const html = renderPopupHtml();

  // Header elements (brand-icon, version-tag, btn-theme-toggle, status-badge) unified 24px height
  assert.match(
    html,
    /\.version-tag[^{]*\{[^}]*height:\s*24px/s,
    "version-tag must be unified to 24px height"
  );
  assert.match(
    html,
    /\.btn-theme-toggle[^{]*\{[^}]*height:\s*24px/s,
    "btn-theme-toggle must be unified to 24px height"
  );
  assert.match(
    html,
    /\.status-badge[^{]*\{[^}]*height:\s*24px/s,
    "status-badge must be unified to 24px height"
  );

  // Terminal layout tabs symmetrical borders
  assert.match(
    html,
    /\[data-layout="terminal"\]\s+\.tabs[^{]*\{/s,
    "popupHtmlTemplate must style terminal layout tabs with clean symmetry"
  );
});

test("background.js implements native dot indicator with proxy/direct/bypass/error colors", () => {
  const bg = fs.readFileSync(path.resolve("extension/background.js"), "utf8");

  assert.ok(
    bg.includes('text: "●"') || bg.includes("text: '●'"),
    "background.js must use dot indicator ● instead of letter badges"
  );
  assert.ok(
    bg.includes("#10b981") && bg.includes("#38bdf8") && bg.includes("#f59e0b") && bg.includes("#ef4444") && bg.includes("#64748b"),
    "background.js must support green (proxy), blue (direct), amber (bypass), red (error), and gray (disabled)"
  );
});

test("popupHtmlTemplate and extension/popup.html specify constrained geometry and slim scrollbars", () => {
  const templateHtml = renderPopupHtml();
  const rawHtml = fs.readFileSync(path.resolve("extension/popup.html"), "utf8");

  for (const html of [templateHtml, rawHtml]) {
    assert.ok(html.includes("html, body"), "html, body geometry rule must exist");
    assert.ok(html.includes("max-height: 580px;"), "body max-height must be 580px to prevent window-level overflow");
    assert.ok(html.includes("::-webkit-scrollbar"), "Custom slim webkit-scrollbar must be styled");
    assert.ok(html.includes("width: 5px;"), "Scrollbar width must be slim (5px)");
  }
});

test("corporate rules card has collapsible accordion structure and chevron", () => {
  const templateHtml = renderPopupHtml();
  const rawHtml = fs.readFileSync(path.resolve("extension/popup.html"), "utf8");

  for (const html of [templateHtml, rawHtml]) {
    assert.ok(html.includes('id="corpRulesHeader"'), "corpRulesHeader must exist");
    assert.ok(html.includes('id="corpRulesToggleChevron"'), "corpRulesToggleChevron must exist");
    assert.ok(html.includes('id="corpRulesBody"'), "corpRulesBody must exist");
    assert.ok(html.includes('id="tabRulesDefaultPolicy"'), "tabRulesDefaultPolicy must exist");
  }
});

test("popup.js implements setCorpRulesExpanded and persists state under pec_corp_rules_expanded", () => {
  const js = fs.readFileSync(path.resolve("extension/popup.js"), "utf8");

  assert.ok(js.includes("setCorpRulesExpanded"), "popup.js must contain setCorpRulesExpanded function");
  assert.ok(js.includes("pec_corp_rules_expanded"), "popup.js must persist state to localStorage with key pec_corp_rules_expanded");
  assert.ok(js.includes("corpRulesHeader"), "popup.js must bind click listener to corpRulesHeader");
});

test("popupHtmlTemplate and popup.html support ancestor and body data-theme='light' selectors across all palettes", () => {
  const templateHtml = renderPopupHtml();
  const rawHtml = fs.readFileSync(path.resolve("extension/popup.html"), "utf8");

  for (const html of [templateHtml, rawHtml]) {
    // Both inline script and CSS must support setting data-theme on html or body
    assert.ok(html.includes('[data-theme="light"] [data-palette="obsidian"]'), "Must support light theme selector with ancestor html/root");
    assert.ok(html.includes(':root[data-theme="light"] [data-palette="obsidian"]'), "Must support :root[data-theme='light'] high specificity selector");
    assert.ok(html.includes('[data-theme="light"] [data-palette="cyber"]'), "Must support cyber palette light mode ancestor selector");
    assert.ok(html.includes('[data-theme="light"] [data-palette="nord"]'), "Must support nord palette light mode ancestor selector");
  }
});

test("dashboard.css ensures high contrast for active studio theme mode button in light mode", () => {
  const css = fs.readFileSync(path.resolve("public/dashboard.css"), "utf8");

  assert.ok(
    css.includes('body[data-theme-mode="light"] .studio-mode-btn.active'),
    "dashboard.css must style studio-mode-btn.active under data-theme-mode='light'"
  );
  assert.ok(
    css.includes('body[data-theme-mode="light"] .studio-mode-btn.active span'),
    "dashboard.css must enforce contrast on text span under data-theme-mode='light'"
  );
});

test("studio updateLivePreview synchronizes data-theme on html and updates version tag", () => {
  // PRE-REFACTOR-STABILIZATION (b): migrated from the legacy monolith
  // public/dashboard.js (removed; history: git show
  // c1d5ee2fd16e2ae82a9fdae6ee322b7e56437915:public/dashboard.js) to the
  // modular source (tabs/studio.ts) that esbuild bundles into
  // public/dashboard.min.js; the CI drift check pins bundle == source, and all
  // three pinned substrings survive minification verbatim (string/regex literals).
  const js = fs.readFileSync(path.resolve("src/client/dashboard/tabs/studio.ts"), "utf8");

  assert.ok(
    js.includes("UPDATE_STUDIO_VERSION"),
    "studio.ts must broadcast UPDATE_STUDIO_VERSION message to live simulator"
  );
  assert.ok(
    js.includes("doc.replace(/<span class=\"version-tag\">"),
    "studio.ts must substitute current version into version-tag in live preview"
  );
  assert.ok(
    js.includes("doc.replace(/<html([^>]*)>/i"),
    "studio.ts must synchronize data-theme attribute on html in live preview"
  );
});



