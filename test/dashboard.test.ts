import "./helpers/setup.js";
import test from "node:test";
import assert from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";
import { renderDashboardHtml } from "../src/views/dashboardView.js";
import { esc } from "../src/client/dashboard/core/api.js";

/**
 * Render-level regressions for the management dashboard.
 *
 * The dashboard client code ships as real static assets (public/
 * dashboard.min.js, public/dashboard.css) referenced from the rendered HTML.
 * These tests lock down: (1) the shared token never ships in the HTML or the
 * assets, (2) the default-token warning is driven by the render option,
 * (3) esc() escapes every HTML-breaking character, (4) no attacker-influenced
 * object interpolation exists without an esc() wrapper, and (5) the shipped
 * client script parses as PLAIN JavaScript - a TypeScript-only construct once
 * leaked into the inline script and killed every dashboard handler in
 * production.
 *
 * PRE-REFACTOR-STABILIZATION (b): the legacy monolith public/dashboard.js
 * (412KB, frozen since 2026-11-10) was removed; its history stays reachable
 * via git show c1d5ee2fd16e2ae82a9fdae6ee322b7e56437915:public/dashboard.js.
 * `dashboardJs` below now reads the SHIPPED bundle (public/dashboard.min.js,
 * esbuild build of src/client/dashboard/**, pinned to source by the CI drift
 * check). esbuild mangles function/local names, so name-shape contracts live
 * in the modular source reads below; behavior contracts run against the
 * imported esc() canon.
 */

const dashboardJs = readFileSync(
  fileURLToPath(new URL("../public/dashboard.min.js", import.meta.url)),
  "utf-8"
);
const dashboardCss = readFileSync(
  fileURLToPath(new URL("../public/dashboard.css", import.meta.url)),
  "utf-8"
);
const readClientSource = (p: string) => readFileSync(path.resolve("src/client/dashboard", p), "utf-8");
const apiSrc = readClientSource("core/api.ts");
const proxiesSrc = readClientSource("tabs/proxies.ts");
const telemetrySrc = readClientSource("tabs/telemetry.ts");
const studioSrc = readClientSource("tabs/studio.ts");
const i18nSrc = readClientSource("core/i18n.ts");

let cachedClientSources: { file: string; src: string }[] | null = null;
function collectClientSources(): { file: string; src: string }[] {
  if (cachedClientSources) return cachedClientSources;
  const out: { file: string; src: string }[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith(".ts")) out.push({ file: p, src: readFileSync(p, "utf-8") });
    }
  };
  walk(path.resolve("src/client/dashboard"));
  cachedClientSources = out;
  return out;
}
function clientHas(needle: string): boolean {
  return collectClientSources().some((s) => s.src.includes(needle));
}

function render(isDefaultTokenInUse: boolean): string {
  return renderDashboardHtml({ isDefaultTokenInUse, port: 3000 });
}

test("dashboard render: references the static assets, no inline code blocks", () => {
  const html = render(false);
  // FLEET cache-buster: the href may carry a ?v=<version> query
  assert.match(html, /<link rel="stylesheet" href="\/dashboard\.css(\?v=[^"]+)?">/);
  assert.match(html, /<script src="\/dashboard(\.min)?\.js(\?v=[^"]+)?"><\/script>/);
  assert.ok(!html.includes("<style>"), "CSS must ship as the external asset");
  assert.ok(!/<script>[\s\S]/.test(html), "client JS must ship as the external asset");
});

test("dashboard assets: client script parses as plain JavaScript (no TS leak)", () => {
  // vm.Script compiles without executing: a TypeScript-only construct such as
  // "(pf as HTMLIFrameElement)" throws SyntaxError here, catching the leak on
  // CI instead of in a browser where it silently killed the whole script.
  new vm.Script(dashboardJs, { filename: "dashboard.min.js" });
});

test("dashboard render: the shared token never ships in the HTML or assets", () => {
  for (const flag of [true, false]) {
    const html = render(flag);
    assert.ok(!html.includes("test-admin-token"), "EXT_SHARED_TOKEN value must not be embedded in the page");
    assert.ok(!html.includes("corp-proxy-secret-token-change-me"), "the default token constant must not be embedded");
    assert.ok(!html.includes(process.env.EXT_SHARED_TOKEN || "test-admin-token"), "live token value must not be embedded");
    // no prefilled secret in any input (old regression: the token was embedded)
    assert.doesNotMatch(html, /<input[^>]+value="[^"]+"[^>]*type="password"/i);
    assert.doesNotMatch(html, /type="password"[^>]+value="[^"]+"/i);
  }
  for (const [name, asset] of [["dashboard.min.js", dashboardJs], ["dashboard.css", dashboardCss]]) {
    assert.ok(!asset.includes("test-admin-token"), `${name} must not embed the token value`);
    assert.ok(!asset.includes("corp-proxy-secret-token-change-me"), `${name} must not embed the default token`);
  }
});

test("dashboard render: default-token warning is driven by the render option", () => {
  // Regression: the banner was behind an escaped \${...} placeholder in HTML
  // context, so it rendered on every page together with raw template text.
  const warn = render(true);
  assert.match(warn, /DEFAULT TOKEN IN USE/);
  assert.match(warn, /Security Warning:/);

  const quiet = render(false);
  assert.doesNotMatch(quiet, /DEFAULT TOKEN IN USE/);
  assert.doesNotMatch(quiet, /Security Warning:/);

  for (const html of [warn, quiet]) {
    assert.ok(!html.includes("${isDefaultTokenInUse"), "unrendered template expression leaked into the HTML");
    assert.ok(!html.includes("\\${"), "escaped template expressions must not reach the browser");
  }
});

test("dashboard render: login gate is present (password is entered, session is server-side)", () => {
  const html = render(false);
  assert.match(html, /id="loginUsernameInput"/, "the login screen asks for a username");
  assert.match(html, /id="loginTokenInput"/);
  assert.match(html, /autocomplete="current-password"/, "the login field is a password field");
  assert.match(html, /id="loginError"/, "failed logins must surface an error line");
  assert.match(html, /id="btnLogout"/, "the header must carry a logout button");
  assert.match(html, /id="credsModal"/, "the settings must expose a credential-change dialog");
});

test("dashboard assets: no external font dependencies (CSP would block them anyway)", () => {
  const html = render(false);
  assert.ok(!html.includes("fonts.googleapis.com"), "Google Fonts stylesheet must not be referenced");
  assert.ok(!html.includes("fonts.gstatic.com"), "Google Fonts preconnect must not be referenced");
  assert.ok(!dashboardCss.includes("fonts.googleapis.com"), "Google Fonts must not be referenced from the CSS");
  assert.ok(!dashboardCss.includes("Plus Jakarta Sans"), "the removed webfont family must not remain in the CSS");
  assert.ok(dashboardCss.includes("ui-monospace"), "the mono stack must be system fonts");
});

test("dashboard render: the studio preview iframe is sandboxed", () => {
  const html = render(false);
  // sandbox="allow-scripts" gives the preview an opaque origin: the preview
  // cannot touch dashboard sessionStorage or its same-origin API surface.
  assert.match(html, /<iframe id="previewFrame" sandbox="allow-scripts"/);
});

test("dashboard assets: release names are escaped; auth rides a server session, not stored secrets", () => {
  // GitHub release names are attacker-influenced and must pass through esc().
  // The banner interpolation lives in the modular source (esbuild mangles the
  // call in the bundle); the drift check pins bundle == source.
  assert.match(
    studioSrc,
    /\$\{esc\(data\.latestRelease\.name[^}]*\)\}/
  );
  assert.ok(dashboardJs.includes("latestRelease.name"), "the shipped bundle must render the release name field");

  // The browser never holds the admin token: login exchanges the password for
  // an HttpOnly session cookie and every API call carries only the CSRF
  // marker header (core/api.ts is the bundle's single fetch wrapper).
  assert.match(apiSrc, /'X-Requested-With': 'pec-dashboard'/, "API calls must carry the CSRF marker header");
  assert.match(apiSrc, /\/api\/auth\/login/, "the client must log in through the server");
  assert.match(apiSrc, /credentials: 'same-origin'/, "API calls must send the session cookie");
  assert.ok(!dashboardJs.includes("sessionStorage"), "no secret may be stored client-side");
  assert.ok(!collectClientSources().some((s) => s.src.includes("'X-Admin-Token': token")), "adminFetch must not attach a stored token");
  // the /creds and /api/sync testers deliberately keep the fleet header
  assert.match(telemetrySrc, /'X-Ext-Token': token \}/, "fleet endpoint testers must keep X-Ext-Token");
});

test("dashboard assets: shipped esc() neutralizes every HTML-breaking character", () => {
  // The canon is the modular source export (core/api.ts) the bundle is built
  // from; the CI drift check pins public/dashboard.min.js to it. Execute the
  // ACTUAL shipped implementation, not a re-implementation.
  assert.equal(typeof esc, "function", "the esc() helper must ship from core/api.ts");

  const payloads = [
    '<img src=x onerror="alert(1)">',
    '"><script>alert(1)</script>',
    "'-\"-`-${alert(1)}",
    "&amp;&lt;&gt;",
    "\u2028\u2029",
    "javascript:alert(1)",
  ];
  for (const p of payloads) {
    const out = esc(p);
    assert.ok(!out.includes("<"), `< must be escaped for payload: ${p}`);
    assert.ok(!out.includes(">"), `> must be escaped for payload: ${p}`);
    assert.ok(!/[&<>"'`]/.test(out.replace(/&amp;|&lt;|&gt;|&quot;|&#39;|&#96;/g, "")), `payload not fully escaped: ${p}`);
  }

  // nullish and falsy handling
  assert.strictEqual(esc(null), "");
  assert.strictEqual(esc(undefined), "");
  assert.strictEqual(esc(0), "0");
  assert.strictEqual(esc(false), "false");
});

test("dashboard assets: every attacker-influenced interpolation is esc()-wrapped", () => {
  // PRE-REFACTOR-STABILIZATION (b): the scan target moved from the legacy
  // monolith to every modular client source the shipped bundle is built from
  // (the CI drift check pins bundle == source) - the same regex and inertness
  // rules now cover a strictly larger surface.
  // Interpolations of fleet/audit/rule/preset/history/release objects that are
  // NOT wrapped in esc(). Safe exceptions: boolean ternaries selecting string
  // literals, .length numbers, and new Date(...).toLocaleDateString() output
  // (all produce inert text with no HTML metacharacters).
  const unsafe: string[] = [];
  for (const { file, src } of collectClientSources()) {
    const candidates = src.match(/(?<!esc\()\$\{(?:inst|l|r|p|item)\.[A-Za-z][A-Za-z.]*/g) || [];
    for (const expr of candidates) {
      if (!isInertInterpolation(src, expr)) {
        unsafe.push(`${path.basename(file)}: ${expr}`);
      }
    }
  }
  assert.deepStrictEqual(
    [...new Set(unsafe)],
    [],
    "all interpolations of fleet/audit/rule/release objects must pass through esc() " +
      "(or be provably inert: boolean ternary, .length, new Date().toLocaleDateString())"
  );

  // The known XSS sinks from the original review must stay esc()-wrapped.
  for (const sink of ["${esc(inst.instanceId)}", "${esc(inst.ip)}", "${esc(r.name)}", "${esc(r.pattern)}", "${esc(l.details", "${esc(item.user)}", "${esc(r.htmlUrl)}"]) {
    assert.ok(clientHas(sink), `missing esc() wrapper at sink: ${sink}`);
  }
});

function isInertInterpolation(source: string, expr: string): boolean {
  if (/\.length$/.test(expr)) return true; // a number - no HTML metacharacters
  const i = source.indexOf(expr);
  const context = source.slice(i, i + 120);
  // boolean ternary producing a literal ('checked', 'badge-online'...) or a
  // new Date(...).toLocaleDateString() - neither can emit HTML metacharacters
  if (/\?\s*'/.test(context) || /new Date\(/.test(context)) return true;

  // Condition position: the property is only compared/tested, never emitted into
  // the HTML. The interpolated VALUE is the (esc-wrapped) ternary branch, e.g.
  // `${p.source !== 'builtin' ? `<...${esc(p.id)}...>` : ''}` and
  // `${p.targetRemark ? `<div>${esc(p.targetRemark)}</div>` : ''}`.
  const after = source.slice(i + expr.length, i + expr.length + 40);
  if (/^\s*(?:!==|===|==|!=|<=|>=|instanceof|\?|\.includes\(|\.indexOf\(|\.test\(|\.startsWith\(|\.endsWith\(|\.has\()/.test(after)) {
    return true;
  }

  // host:port network-address composite (e.g. `${p.host}:${p.port}`) built as a
  // data value for the live-simulator state (availableProxies) - an inert address
  // string consumed as JSON, not an innerHTML sink.
  if (/\.(?:host|port)$/.test(expr)) {
    const around = source.slice(Math.max(0, i - 24), i + expr.length + 24);
    if (/\$\{p\.(?:host|port)\}:\$\{p\.(?:host|port)\}/.test(around)) return true;
  }

  return false;
}

test("dashboard assets: preview iframe sizes correctly and auto-resizes to content", () => {
  const html = render(false);

  // Regression: the iframe had inline height:100% inside an auto-height box,
  // which overrode the CSS height and collapsed the preview to the browser
  // default 150px. The template must carry a concrete height.
  assert.doesNotMatch(html, /previewFrame[^>]*height:\s*100%/, "preview iframe must not use inline height:100%");
  assert.match(html, /previewFrame[^>]*height:\s*470px/);
  assert.match(html, /<iframe id="previewFrame" sandbox="allow-scripts"/);

  // The sandbox (opaque origin) blocks the parent from measuring the frame,
  // so the shipped mock script must report its content height via
  // PREVIEW_RESIZE postMessage, and the parent must handle it.
  assert.ok(dashboardJs.includes('PREVIEW_RESIZE'), "the shipped bundle must handle PREVIEW_RESIZE messages");
  assert.ok(dashboardJs.includes("__postPreviewHeight"), "the preview mock must report its content height");

  // Regression: the popup.js script-tag regex was assembled from string
  // literals, turning '\s' into 's' - it never matched, the mock silently
  // disappeared from the preview and popup.js never executed. Pinned in the
  // modular source (tabs/studio.ts) that esbuild bundles; the drift check
  // pins the bundle to it.
  assert.ok(
    /new RegExp\('<script\[\^>\]\*src="popup/.test(studioSrc),
    "popup.js substitution regex must be a real regex, not a string-literal mangled one"
  );
  assert.doesNotMatch(studioSrc, /'<script\s\+src="popup/, "the broken string-regex form must stay gone");
});

test("dashboard render & assets: Proxy Settings tab, multi-proxy table, modals and client APIs are present", () => {
  const html = render(false);

  // Navigation tab and container
  assert.ok(html.includes('id="tabBtnProxySettings"'), "must render tabBtnProxySettings");
  assert.ok(html.includes('data-i18n="tabBtnProxySettings"'), "must have data-i18n for tabBtnProxySettings");
  assert.ok(html.includes('id="tab-proxy-settings"'), "must render tab-proxy-settings container");

  // Proxy Registry Card & Table
  assert.ok(html.includes('id="proxiesTable"'), "must render proxiesTable");
  assert.ok(html.includes('id="proxiesTableBody"'), "must render proxiesTableBody");
  assert.ok(html.includes('id="activePacDirectiveText"'), "must render active PAC directive indicator text");
  assert.ok(html.includes('id="activeProxyBadge"'), "must render active proxy badge");

  // 3x-ui and Modals (updated by the multi-server rotation task: the legacy
  // "3x-ui API Credentials & Timing Scheduler" card is gone — the insecure
  // TLS toggle now lives in the per-panel modal)
  assert.ok(html.includes('id="panelInsecureTls"'), "must render insecure TLS toggle in the per-panel modal");
  assert.ok(!html.includes('id="rotPanelUrl"'), "legacy rotation card must be removed");
  assert.ok(!html.includes('id="rotAdminPass"'), "legacy rotation card inputs must be removed");
  assert.ok(html.includes('id="panelRotationEnabled"'), "per-panel auto-rotation checkbox must be present");
  assert.ok(html.includes('id="panelTargetRemark"'), "per-panel target remark input must be present");
  assert.ok(html.includes('id="modalAdd3xui"'), "must render modalAdd3xui");
  assert.ok(html.includes('id="add3xuiTag"'), "must render add3xuiTag input");
  assert.ok(html.includes('id="add3xuiPreview"'), "must render add3xuiPreview");
  assert.ok(html.includes('id="modalProxyForm"'), "must render modalProxyForm");
  assert.ok(html.includes('id="proxyFormTag"'), "must render proxyFormTag");
  assert.ok(html.includes('id="proxyFormProtocol"'), "must render proxyFormProtocol");
  assert.ok(html.includes('id="proxyFormHost"'), "must render proxyFormHost");
  assert.ok(html.includes('id="proxyFormPort"'), "must render proxyFormPort");

  // Client JS functions in the modular source (esbuild mangles function
  // names in the bundle; source + CI drift check is the shipped contract)
  assert.ok(clientHas("function fetchProxies()"), "must declare fetchProxies");
  assert.ok(clientHas("function renderProxiesTable("), "must declare renderProxiesTable");
  assert.ok(clientHas("function activateProxy("), "must declare activateProxy");
  assert.ok(clientHas("function syncProxy("), "must declare syncProxy");
  assert.ok(clientHas("function deleteProxy("), "must declare deleteProxy");
  assert.ok(clientHas("function lookup3xuiInbound()"), "must declare lookup3xuiInbound");
  assert.ok(clientHas("function submitAdd3xuiProxy()"), "must declare submitAdd3xuiProxy");
  assert.ok(clientHas("function submitProxyForm()"), "must declare submitProxyForm");

  // Translations (i18n dictionary source; exact format pinned)
  assert.ok(i18nSrc.includes("tabBtnProxySettings: 'Proxy Settings'"), "EN translation for tabBtnProxySettings");
  assert.ok(i18nSrc.includes("titleProxyRegistry: 'Proxy Registry'"), "EN translation for titleProxyRegistry");
  assert.ok(i18nSrc.includes("titleProxyRegistry: 'Реестр прокси-серверов'"), "RU translation for titleProxyRegistry");
});

test("dashboard: SOCKS5 auth limitation warning is rendered in proxy modals and table indicators", () => {
  const html = render(false);

  // 1. Warning banner element in modalProxyForm
  assert.ok(html.includes('id="proxyFormSocksWarning"'), "modalProxyForm must render proxyFormSocksWarning element");
  assert.ok(html.includes('data-i18n="warnChromiumSocks5Auth"'), "must have data-i18n for warnChromiumSocks5Auth");

  // 2. Default manual protocol option should be HTTP
  assert.match(html, /<option value="http"[^>]*>HTTP<\/option>/, "HTTP option must be present in protocol select");

  // 3. Client JS handles SOCKS5 warning check & table indicator
  assert.ok(i18nSrc.includes("warnChromiumSocks5Auth:"), "EN translation for warnChromiumSocks5Auth");
  assert.ok(clientHas("checkSocksAuthWarning"), "the client must include the checkSocksAuthWarning handler");
});

test("dashboard: placeholder warning banner and passwordSavedBadge are present, obsolete routingMode card removed", () => {
  const html = render(false);

  // 1. Placeholder warning banner (#noActiveProxyWarning)
  assert.ok(html.includes('id="noActiveProxyWarning"'), "dashboard must contain noActiveProxyWarning banner");
  assert.ok(html.includes('data-i18n="warnNoActiveProxyTitle"'), "must have data-i18n for warnNoActiveProxyTitle");
  assert.ok(html.includes('data-i18n="warnNoActiveProxyDesc"'), "must have data-i18n for warnNoActiveProxyDesc");

  // 2. Obsolete routing mode radios removed from Proxy Settings
  assert.ok(!html.includes('id="routingModePac"'), "obsolete routingModePac radio must be removed");
  assert.ok(!html.includes('id="routingModeFixed"'), "obsolete routingModeFixed radio must be removed");

  // 3. Password saved badge: the legacy rotation card is removed (multi-server
  //    rotation task) — the badge markup must be gone with it.
  assert.ok(!html.includes('id="passwordSavedBadge"'), "legacy passwordSavedBadge markup must be removed with the rotation card");
  assert.ok(!html.includes('(Пароль сохранён на сервере)'), "legacy password-saved text must be removed");

  // 4. Client JS still references the badge id defensively (dead-safe getter)
  assert.ok(dashboardJs.includes("passwordSavedBadge"), "the shipped bundle must reference passwordSavedBadge defensively");
});


