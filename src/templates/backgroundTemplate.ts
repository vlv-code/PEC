// background.js template & renderer

export const BACKGROUND_TEMPLATE = `// background.js - Enterprise Chrome MV3 Service Worker (PEC template)
//
// 1. Centralized proxy synchronization (SOCKS5/HTTP/HTTPS/PAC) pushed by server.
// 2. Intercepts Basic-Auth proxy challenges (details.isProxy === true).
// 3. ZERO local credential persistence (strictly in-memory during worker lifecycle).
// 4. WebRTC IP Leak Protection & Status Badge.
// 5. Temporary bypass with automatic re-enable after BYPASS_TIMEOUT_MIN.
// 6. Popup messaging support (GET_STATUS, FORCE_SYNC, TOGGLE_BYPASS).
//
// Build placeholders (substituted by the PEC packager):
//   PEC_SERVER_BASE          - default management server base URL
//   PEC_DEFAULT_TOKEN        - fallback shared token (GPO extToken overrides)
//   PEC_SYNC_INTERVAL_MIN    - periodic sync alarm, minutes
//   PEC_BYPASS_TIMEOUT_MIN   - auto-revert of a temporary bypass, minutes
//   PEC_BADGE_ENABLED        - whether the toolbar badge indicator is shown
//   PEC_TARGET_GROUP         - default fleet group (GPO targetGroup overrides)

const DEFAULT_SERVER_BASE = "__PEC_SERVER_BASE__";
const DEFAULT_CREDS_URL = DEFAULT_SERVER_BASE + "/creds";
const DEFAULT_SYNC_URL = DEFAULT_SERVER_BASE + "/api/sync";
const FALLBACK_TOKEN = "__PEC_DEFAULT_TOKEN__";
const SYNC_INTERVAL_MIN = /* __PEC_SYNC_INTERVAL_MIN__ */ 5;
const BYPASS_TIMEOUT_MIN = /* __PEC_BYPASS_TIMEOUT_MIN__ */ 15;
const BADGE_ENABLED = /* __PEC_BADGE_ENABLED__ */ true;
const PEC_BADGE_ENABLED = true;
const PEC_ALLOW_MANUAL_BYPASS = /* __PEC_ALLOW_MANUAL_BYPASS__ */ true;
const DEFAULT_TARGET_GROUP = "__PEC_TARGET_GROUP__";
const DEFAULT_PROXY_ID = "__PEC_DEFAULT_PROXY_ID__";
const ALLOW_USER_PROXY_SWITCH = /* __PEC_ALLOW_USER_PROXY_SWITCH__ */ true;

// Fail fast on un-substituted build placeholders (loaded extension/ instead of dist/unpacked)
if (DEFAULT_SERVER_BASE.startsWith("__" + "PEC_")) {
  console.error(
    "[PEC] FATAL: server URL placeholder was not substituted. " +
    "You probably loaded the raw extension/ template directory instead of the " +
    "built dist/unpacked/ output. Proxy sync is DISABLED."
  );
}

const ALARM_SYNC = "corp_proxy_sync";
const ALARM_BYPASS_EXPIRE = "corp_proxy_bypass_expire";

const TTL_MS = 5 * 60 * 1000;
const MAX_AUTH_ATTEMPTS = 2;
const FETCH_TIMEOUT_MS = 6000;

// Ephemeral in-memory state
let memoryCredsCache = null; // { user, pass, fetchedAt }
let syncPromise = null;
let syncExecutionQueue = Promise.resolve();
const seenRequests = new Map();
let lastConfig = null;
let cachedBasePacText = null;
let currentProxyState = {
  enabled: true,
  online: false,
  protocol: "http",
  host: "",
  port: 10809,
  profileName: "Default Split",
  profileDefaultPolicy: "direct",
  proxyReachable: true,
  bypassActive: false,
  bypassExpiresAt: null,
  serverDisabled: false,
  serverBase: DEFAULT_SERVER_BASE,
  lastSync: 0,
  activeProxyId: (DEFAULT_PROXY_ID && !DEFAULT_PROXY_ID.startsWith("__" + "PEC_")) ? DEFAULT_PROXY_ID : "",
  availableProxies: [],
  allowUserProxySwitch: typeof ALLOW_USER_PROXY_SWITCH === "boolean" ? ALLOW_USER_PROXY_SWITCH : true,
  serverTheme: null,
};

// Diagnostics ring-buffer log (last 100 events) persisted to local storage
const MAX_LOGS = 100;
let recentLogs = [];
let memoryInstanceToken = "";
let cachedProfileRules = [];
let cachedProfileDefaultPolicy = "direct";
let cachedUserRules = [];

let startupPromise = null;
let isStartupRestored = false;
function restoreStartupState() {
  if (startupPromise) return startupPromise;
  startupPromise = new Promise((resolve) => {
    let pending = 2;
    const finishOne = () => {
      pending--;
      if (pending <= 0) {
        isStartupRestored = true;
        resolve();
      }
    };

    let localHandled = false;
    const handleLocalResult = (res) => {
      if (localHandled) return;
      localHandled = true;
      try {
        if (res && Array.isArray(res.pecLogs) && recentLogs.length === 0) {
          recentLogs = res.pecLogs.slice(-MAX_LOGS);
        }
        if (res && res.pecProxyState && typeof res.pecProxyState === "object") {
          currentProxyState = { ...currentProxyState, ...res.pecProxyState };
        }
        if (res && typeof res.pecActiveProxyId === "string") {
          currentProxyState.activeProxyId = res.pecActiveProxyId;
        }
        if (res && res.pecLastConfig && typeof res.pecLastConfig === "object") {
          lastConfig = res.pecLastConfig;
        }
        if (res && typeof res.pecEnabled === "boolean") {
          currentProxyState.enabled = res.pecEnabled;
        }
        if (res && res.pecBasePac && typeof res.pecBasePac === "string" && !cachedBasePacText) {
          cachedBasePacText = res.pecBasePac;
        }
        if (res && res.pecInstanceToken && typeof res.pecInstanceToken === "string") {
          memoryInstanceToken = res.pecInstanceToken;
        }
        if (res && Array.isArray(res.pecProfileRules)) {
          cachedProfileRules = res.pecProfileRules;
          currentProxyState.profileRules = res.pecProfileRules;
        }
        if (res && typeof res.pecProfileDefaultPolicy === "string") {
          cachedProfileDefaultPolicy = res.pecProfileDefaultPolicy;
          currentProxyState.profileDefaultPolicy = res.pecProfileDefaultPolicy;
        }
        if (res && Array.isArray(res.pecUserRules)) {
          cachedUserRules = res.pecUserRules;
        }
        updateActiveTabBadge();
      } finally {
        finishOne();
      }
    };

    try {
      if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local && chrome.storage.local.get) {
        const ret = chrome.storage.local.get(["pecLogs", "pecProxyState", "pecLastConfig", "pecEnabled", "pecBasePac", "pecInstanceToken", "pecProfileRules", "pecProfileDefaultPolicy", "pecUserRules", "pecActiveProxyId"], (res) => {
          handleLocalResult(res);
        });
        if (ret && typeof ret.then === "function") {
          ret.then((res) => handleLocalResult(res)).catch(() => {
            if (!localHandled) {
              localHandled = true;
              finishOne();
            }
          });
        }
      } else {
        finishOne();
      }
    } catch {
      if (!localHandled) {
        localHandled = true;
        finishOne();
      }
    }

    let sessionHandled = false;
    const handleSessionResult = (res) => {
      if (sessionHandled) return;
      sessionHandled = true;
      try {
        if (res && res.pecCredsCache && res.pecCredsCache.user && res.pecCredsCache.pass) {
          memoryCredsCache = res.pecCredsCache;
        }
      } finally {
        finishOne();
      }
    };

    try {
      const sessionStore = (typeof chrome !== "undefined" && chrome.storage && chrome.storage.session) ? chrome.storage.session : null;
      if (sessionStore && sessionStore.get) {
        const ret = sessionStore.get(["pecCredsCache"], (res) => {
          handleSessionResult(res);
        });
        if (ret && typeof ret.then === "function") {
          ret.then((res) => handleSessionResult(res)).catch(() => {
            if (!sessionHandled) {
              sessionHandled = true;
              finishOne();
            }
          });
        }
      } else {
        finishOne();
      }
    } catch {
      if (!sessionHandled) {
        sessionHandled = true;
        finishOne();
      }
    }
  });
  return startupPromise;
}

restoreStartupState().catch(() => {});

function persistProxyState() {
  try {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local && chrome.storage.local.set) {
      chrome.storage.local.set({ pecProxyState: currentProxyState, pecEnabled: currentProxyState.enabled !== false });
    }
  } catch (e) {}
}

function logEvent(level, message, data) {
  const entry = {
    timestamp: new Date().toISOString(),
    level: level || "info",
    message: String(message),
    data: data !== undefined ? data : null,
  };
  recentLogs.push(entry);
  if (recentLogs.length > MAX_LOGS) {
    recentLogs.shift();
  }
  const prefix = "[PEC][" + entry.level.toUpperCase() + "]";
  if (entry.level === "error") {
    console.error(prefix, message, data !== undefined ? data : "");
  } else if (entry.level === "warn") {
    console.warn(prefix, message, data !== undefined ? data : "");
  } else {
    console.log(prefix, message, data !== undefined ? data : "");
  }
  try {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local && chrome.storage.local.set) {
      chrome.storage.local.set({ pecLogs: recentLogs });
    }
  } catch (e) {}
  return entry;
}

// Persistent instance identity: the MV3 service worker is killed after ~30s
// of idle time and re-executes this script on wake, so a module-level random
// ID would change on every wake and flood the server's instance registry.
// Generate once and persist in chrome.storage.local instead.
function getBrowserTag() {
  try {
    const ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
    if (ua.includes("Edg/") || ua.includes("Edge/")) return "edge";
    if (ua.includes("YaBrowser")) return "yandex";
    if (ua.includes("OPR/") || ua.includes("Opera/")) return "opera";
    if (ua.includes("Vivaldi")) return "vivaldi";
    if (typeof navigator !== "undefined" && navigator.brave) return "brave";
    if (ua.includes("Chrome/")) return "chrome";
  } catch (e) {}
  return "chrome";
}

let cachedInstanceId = null;
async function getInstanceId() {
  if (cachedInstanceId) return cachedInstanceId;
  try {
    const stored = await chrome.storage.local.get(["pecInstanceId"]);
    if (stored && stored.pecInstanceId) {
      cachedInstanceId = stored.pecInstanceId;
      return cachedInstanceId;
    }
  } catch (e) {}
  const bTag = getBrowserTag();
  const newId = "inst_" + bTag + "_" + Date.now().toString(36) + "_" + Math.random().toString(36).substring(2, 10);
  cachedInstanceId = newId;
  try { await chrome.storage.local.set({ pecInstanceId: newId }); } catch (e) {}
  return newId;
}

function isValidUrl(url) {
  if (typeof url !== "string") return false;
  try {
    const p = new URL(url);
    if (p.hostname === "localhost" || p.hostname === "127.0.0.1") {
      return p.protocol === "http:" || p.protocol === "https:";
    }
    return p.protocol === "https:";
  } catch {
    return false;
  }
}

function isValidPacUrl(pacUrl, serverBase) {
  if (typeof pacUrl !== "string" || !pacUrl) return false;
  try {
    const p = new URL(pacUrl);
    if (p.protocol === "https:") {
      return true;
    }
    const base = serverBase || currentProxyState.serverBase || DEFAULT_SERVER_BASE;
    if (base && typeof base === "string" && !base.startsWith("__" + "PEC_")) {
      const baseWithProto = base.includes("://") ? base : "http://" + base;
      const baseOrigin = new URL(baseWithProto).origin;
      if (p.origin === baseOrigin) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

async function getManagedConfig() {
  try {
    const managed = await chrome.storage.managed.get([
      "extToken",
      "credsUrl",
      "syncUrl",
      "autoConfigureProxy",
      "targetGroup",
      "domainUser",
    ]);

    const token = managed.extToken || memoryInstanceToken || FALLBACK_TOKEN || null;
    const credsUrl = isValidUrl(managed.credsUrl) ? managed.credsUrl : DEFAULT_CREDS_URL;
    const syncUrl = isValidUrl(managed.syncUrl) ? managed.syncUrl : DEFAULT_SYNC_URL;
    const rawAuto = managed.autoConfigureProxy;
    const autoConfigureProxy = rawAuto === undefined ? true : (rawAuto !== false && rawAuto !== 0 && rawAuto !== "0" && rawAuto !== "false");
    const targetGroup = managed.targetGroup || DEFAULT_TARGET_GROUP || "Default Fleet";
    const domainUser = (managed.domainUser && typeof managed.domainUser === "string") ? managed.domainUser.trim() : undefined;

    return { token, credsUrl, syncUrl, autoConfigureProxy, targetGroup, domainUser };
  } catch (e) {
    return {
      token: memoryInstanceToken || FALLBACK_TOKEN || null,
      credsUrl: DEFAULT_CREDS_URL,
      syncUrl: DEFAULT_SYNC_URL,
      autoConfigureProxy: true,
      targetGroup: DEFAULT_TARGET_GROUP || "Default Fleet",
      domainUser: undefined,
    };
  }
}

// Update Action badge if action API is available
function updateBadge(text, color) {
  if (!BADGE_ENABLED) return;
  if (chrome.action && chrome.action.setBadgeText) {
    try {
      chrome.action.setBadgeText({ text: text });
      if (color && chrome.action.setBadgeBackgroundColor) {
        chrome.action.setBadgeBackgroundColor({ color: color });
      }
      if (chrome.action.setBadgeTextColor) {
        chrome.action.setBadgeTextColor({ color: "#ffffff" });
      }
    } catch {}
  }
}

// Clean wildcard and suffix domain matching for host evaluation
function domainMatchesPattern(host, pattern) {
  if (!host || !pattern) return false;
  host = String(host).toLowerCase().trim();
  pattern = String(pattern).toLowerCase().trim();
  if (pattern.indexOf("://") !== -1) {
    try {
      pattern = new URL(pattern).hostname;
    } catch (e) {
      pattern = (pattern.split("://")[1] || pattern).split("/")[0].split(":")[0];
    }
  } else if (pattern.indexOf("/") !== -1) {
    pattern = pattern.split("/")[0].trim();
  }
  if (pattern.indexOf(":") !== -1 && pattern.indexOf("]") === -1) {
    pattern = pattern.split(":")[0].trim();
  }
  pattern = pattern.replace(/["'\\\\;]/g, "").trim();
  if (!pattern) return false;

  if (host === pattern) return true;
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(2);
    return host === suffix || host.endsWith("." + suffix);
  }
  if (pattern.startsWith(".")) {
    const suffix = pattern.slice(1);
    return host === suffix || host.endsWith("." + suffix);
  }
  return host === pattern || host.endsWith("." + pattern);
}

// Evaluate routing for a given hostname based on user overrides and profile rules
function evaluateHostRouting(host) {
  if (!host) return "direct";
  host = String(host).toLowerCase().trim();

  // 1. User overrides take precedence
  if (Array.isArray(cachedUserRules)) {
    for (let i = 0; i < cachedUserRules.length; i++) {
      const rule = cachedUserRules[i];
      if (rule && rule.enabled !== false && rule.pattern && domainMatchesPattern(host, rule.pattern)) {
        return rule.action === "proxy" || rule.action === "block" ? rule.action : "direct";
      }
    }
  }

  // 2. Profile rules
  if (Array.isArray(cachedProfileRules)) {
    for (let i = 0; i < cachedProfileRules.length; i++) {
      const rule = cachedProfileRules[i];
      if (rule && rule.action && Array.isArray(rule.domains)) {
        for (let j = 0; j < rule.domains.length; j++) {
          const dom = rule.domains[j];
          if (dom && domainMatchesPattern(host, dom)) {
            return rule.action === "proxy" || rule.action === "block" ? rule.action : "direct";
          }
        }
      }
    }
  }

  // 3. Fallback to profile default policy
  return cachedProfileDefaultPolicy === "proxy" ? "proxy" : "direct";
}

// Update toolbar action badge reflecting the active tab's routing
async function updateActiveTabBadge(tabId, url) {
  if (!BADGE_ENABLED) return;
  if (typeof chrome === "undefined" || !chrome.action || !chrome.action.setBadgeText) return;

  try {
    if (!tabId || !url) {
      if (chrome.tabs && chrome.tabs.query) {
        const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (Array.isArray(tabs) && tabs.length > 0 && tabs[0]) {
          tabId = tabs[0].id;
          url = tabs[0].url;
        }
      }
    }

    if (!tabId) return;

    if (!url || typeof url !== "string") {
      chrome.action.setBadgeText({ text: "", tabId: tabId });
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      chrome.action.setBadgeText({ text: "", tabId: tabId });
      return;
    }

    // Don't badge internal browser pages
    if (parsedUrl.protocol === "chrome:" || parsedUrl.protocol === "chrome-extension:" || parsedUrl.protocol === "edge:" || parsedUrl.protocol === "about:") {
      chrome.action.setBadgeText({ text: "", tabId: tabId });
      return;
    }

    if (currentProxyState.bypassActive) {
      chrome.action.setBadgeText({ text: "●", tabId: tabId });
      if (chrome.action.setBadgeBackgroundColor) {
        chrome.action.setBadgeBackgroundColor({ color: "#f59e0b", tabId: tabId });
      }
      if (chrome.action.setBadgeTextColor) {
        chrome.action.setBadgeTextColor({ color: "#ffffff", tabId: tabId });
      }
      return;
    }

    if (currentProxyState.enabled === false) {
      chrome.action.setBadgeText({ text: "●", tabId: tabId });
      if (chrome.action.setBadgeBackgroundColor) {
        chrome.action.setBadgeBackgroundColor({ color: "#64748b", tabId: tabId });
      }
      if (chrome.action.setBadgeTextColor) {
        chrome.action.setBadgeTextColor({ color: "#ffffff", tabId: tabId });
      }
      return;
    }

    if (currentProxyState.proxyReachable === false) {
      chrome.action.setBadgeText({ text: "●", tabId: tabId });
      if (chrome.action.setBadgeBackgroundColor) {
        chrome.action.setBadgeBackgroundColor({ color: "#f59e0b", tabId: tabId });
      }
      if (chrome.action.setBadgeTextColor) {
        chrome.action.setBadgeTextColor({ color: "#ffffff", tabId: tabId });
      }
      return;
    }

    const host = parsedUrl.hostname;
    const routing = evaluateHostRouting(host);

    if (routing === "proxy") {
      chrome.action.setBadgeText({ text: "●", tabId: tabId });
      if (chrome.action.setBadgeBackgroundColor) {
        chrome.action.setBadgeBackgroundColor({ color: "#10b981", tabId: tabId });
      }
      if (chrome.action.setBadgeTextColor) {
        chrome.action.setBadgeTextColor({ color: "#ffffff", tabId: tabId });
      }
    } else if (routing === "block") {
      chrome.action.setBadgeText({ text: "●", tabId: tabId });
      if (chrome.action.setBadgeBackgroundColor) {
        chrome.action.setBadgeBackgroundColor({ color: "#ef4444", tabId: tabId });
      }
      if (chrome.action.setBadgeTextColor) {
        chrome.action.setBadgeTextColor({ color: "#ffffff", tabId: tabId });
      }
    } else {
      chrome.action.setBadgeText({ text: "●", tabId: tabId });
      if (chrome.action.setBadgeBackgroundColor) {
        chrome.action.setBadgeBackgroundColor({ color: "#38bdf8", tabId: tabId });
      }
      if (chrome.action.setBadgeTextColor) {
        chrome.action.setBadgeTextColor({ color: "#ffffff", tabId: tabId });
      }
    }
  } catch (badgeErr) {
    // Graceful fallback
  }
}

// Enable 3-tier WebRTC leak protection if privacy permission is granted
async function applyWebRtcProtection() {
  if (chrome.privacy && chrome.privacy.network) {
    const net = chrome.privacy.network;
    try {
      if (net.webRTCIPHandlingPolicy && net.webRTCIPHandlingPolicy.set) {
        await net.webRTCIPHandlingPolicy.set({
          value: "disable_non_proxied_udp",
          scope: "regular",
        });
      }
      if (net.webRTCMultipleRoutesEnabled && net.webRTCMultipleRoutesEnabled.set) {
        await net.webRTCMultipleRoutesEnabled.set({
          value: false,
          scope: "regular",
        });
      }
      if (net.webRTCNonProxiedUdpEnabled && net.webRTCNonProxiedUdpEnabled.set) {
        await net.webRTCNonProxiedUdpEnabled.set({
          value: false,
          scope: "regular",
        });
      }
      console.log("[PEC] 3-tier WebRTC IP leak protection enforced.");
      logEvent("info", "WebRTC IP leak protection enforced (disable_non_proxied_udp, no_multiple_routes, no_non_proxied_udp)");
    } catch (e) {
      console.warn("[PEC] Could not set WebRTC IP handling policy:", e);
      logEvent("warn", "Could not set WebRTC IP handling policy: " + (e && e.message ? e.message : e));
    }
  }
}

// Extract the "// Generated: <timestamp>" stamp from a PAC script so the
// applied routing revision is visible in the service worker console.
function pacRevisionOf(pacText) {
  const marker = "// Generated:";
  const idx = pacText.indexOf(marker);
  if (idx === -1) return "unknown rev";
  let end = idx + marker.length;
  const limit = Math.min(pacText.length, end + 48);
  while (end < limit && pacText.charCodeAt(end) !== 10 && pacText.charCodeAt(end) !== 13) {
    end++;
  }
  return pacText.slice(idx + marker.length, end).trim() || "unknown rev";
}

// Read the effective proxy setting back and log who controls it. This is the
// ground truth for "did the browser actually accept our config":
//   mode=<expected> + levelOfControl=controlled_by_this_extension -> LIVE
//   controlled_by_other_extensions -> another extension owns the setting
//   not_controllable               -> enterprise policy enforces proxy
// chrome://net-internals can mislead here: its "Original" block reflects
// OS-level settings, so a working extension PAC can still look "default".
async function verifyAppliedProxySettings(expectedMode) {
  try {
    if (!chrome.proxy.settings.get) return;
    const details = await chrome.proxy.settings.get({});
    const mode = details && details.value ? details.value.mode : "(unset)";
    const control = details && details.levelOfControl ? details.levelOfControl : "(unknown)";
    if (mode === expectedMode && control === "controlled_by_this_extension") {
      console.log("[PEC] Proxy verified: mode=" + mode + ", control=" + control + " - config is LIVE in the browser.");
      logEvent("info", "Proxy verified: mode=" + mode + ", control=" + control + " (active)");
    } else if (control === "controlled_by_other_extensions" || control === "not_controllable") {
      console.warn("[PEC] Proxy NOT in effect: mode=" + mode + ", control=" + control +
        " - the proxy setting is owned by " +
        (control === "not_controllable" ? "an enterprise policy" : "another extension") +
        ", our config is ignored.");
      logEvent("error", "Proxy NOT active: owned by " + (control === "not_controllable" ? "enterprise policy" : "another extension") + " (" + control + ")");
    } else {
      console.warn("[PEC] Proxy NOT verified: mode=" + mode + ", control=" + control);
      logEvent("warn", "Proxy NOT verified: mode=" + mode + ", control=" + control);
    }
  } catch (err) {
    console.warn("[PEC] Verification read failed:", err && err.message ? err.message : err);
    logEvent("warn", "Verification read failed: " + (err && err.message ? err.message : err));
  }
}

// Injects user-defined routing rules (PROXY or DIRECT) ahead of corporate PAC rules
// inside FindProxyForURL(url, host).
function injectUserRulesIntoPac(pacText, userRules, proxyServer, proxyProtocol) {
  if (!pacText || typeof pacText !== "string") return pacText;
  if (!Array.isArray(userRules) || userRules.length === 0) return pacText;

  const activeRules = userRules.filter((r) => r && r.enabled && r.pattern && typeof r.pattern === "string" && r.pattern.trim());
  if (activeRules.length === 0) return pacText;

  // Detect proxy protocol if specified or if pacText contains SOCKS5/HTTPS directives
  let proto = (proxyProtocol || "").toLowerCase();
  if (!proto || proto === "pac") {
    if (pacText.indexOf("SOCKS5 ") !== -1) proto = "socks5";
    else if (pacText.indexOf("HTTPS ") !== -1) proto = "https";
  }

  // Find the proxy directive already in use in pacText (excluding placeholder / sinkhole IPs)
  const pacDirMatch = pacText.match(/return\\s+"((?:SOCKS5|HTTPS|PROXY)\\s+(?!127\\.0\\.0\\.1|10\\.0\\.0\\.1|0\\.0\\.0\\.0)[^"]+)";/i);
  let defaultProxyDirective = pacDirMatch ? pacDirMatch[1] : "";

  if (!defaultProxyDirective && proxyServer) {
    if (proto === "socks5") {
      defaultProxyDirective = "SOCKS5 " + proxyServer;
    } else if (proto === "https") {
      defaultProxyDirective = "HTTPS " + proxyServer;
    } else {
      defaultProxyDirective = "PROXY " + proxyServer;
    }
  } else if (!defaultProxyDirective) {
    defaultProxyDirective = "DIRECT";
  }

  // If the host script provides a fallback suffix (; DIRECT), ensure defaultProxyDirective also inherits it
  if (pacText.indexOf("; DIRECT") !== -1 && defaultProxyDirective.indexOf("; DIRECT") === -1 && defaultProxyDirective !== "DIRECT") {
    defaultProxyDirective += "; DIRECT";
  }

  const nl = String.fromCharCode(10);
  let ruleLines = "  // === USER OVERRIDES BEGIN ===" + nl;
  ruleLines += '  host = ("" + host).toLowerCase();' + nl;
  for (const r of activeRules) {
    let rawPattern = (r.pattern ? r.pattern.trim() : "");
    // Strip protocol if user pasted full URL (e.g. https://site.com/abc -> site.com)
    if (rawPattern.indexOf("://") !== -1) {
      try {
        rawPattern = new URL(rawPattern).hostname;
      } catch (e) {
        rawPattern = rawPattern.replace(/^[a-z]+:\\/\\//i, "").split("/")[0].split(":")[0];
      }
    } else if (rawPattern.indexOf("/") !== -1) {
      rawPattern = rawPattern.split("/")[0].trim();
    }
    if (rawPattern.indexOf(":") !== -1 && rawPattern.indexOf("]") === -1) {
      rawPattern = rawPattern.split(":")[0].trim();
    }
    // Sanitize pattern: strip newlines, quotes and backslashes
    let cleanPattern = rawPattern.replace(/["\\\\\\r\\n]/g, "");
    if (!cleanPattern) continue;

    // Support IDN / Punycode conversion if non-ASCII characters are present so Chrome 7-bit ASCII compliance is never violated
    let hasNonAscii = false;
    for (let j = 0; j < cleanPattern.length; j++) {
      if (cleanPattern.charCodeAt(j) > 127) {
        hasNonAscii = true;
        break;
      }
    }
    if (hasNonAscii) {
      try {
        if (cleanPattern.startsWith("*.")) {
          const ascii = new URL("http://" + cleanPattern.slice(2)).hostname;
          cleanPattern = "*." + ascii;
        } else if (cleanPattern.startsWith(".")) {
          const ascii = new URL("http://" + cleanPattern.slice(1)).hostname;
          cleanPattern = "." + ascii;
        } else if (cleanPattern.indexOf("*") === -1 && cleanPattern.indexOf("/") === -1) {
          cleanPattern = new URL("http://" + cleanPattern).hostname;
        } else {
          cleanPattern = cleanPattern
            .split(".")
            .map((part) => {
              let partNonAscii = false;
              for (let k = 0; k < part.length; k++) {
                if (part.charCodeAt(k) > 127) {
                  partNonAscii = true;
                  break;
                }
              }
              if (partNonAscii && part.indexOf("*") === -1) {
                try {
                  const h = new URL("http://" + part + ".test").hostname;
                  return h.endsWith(".test") ? h.slice(0, -5) : h;
                } catch {
                  return part;
                }
              }
              return part;
            })
            .join(".");
        }
      } catch (e) {}

      let asciiOnly = "";
      for (let m = 0; m < cleanPattern.length; m++) {
        if (cleanPattern.charCodeAt(m) <= 127) {
          asciiOnly += cleanPattern[m];
        }
      }
      cleanPattern = asciiOnly;
      if (!cleanPattern) continue;
    }

    const actionUpper = String(r.action || "PROXY").toUpperCase();
    let actionStr = defaultProxyDirective;
    if (actionUpper === "DIRECT") {
      actionStr = "DIRECT";
    } else if (actionUpper === "BLOCK") {
      actionStr = "PROXY 127.0.0.1:0";
    } else {
      actionStr = defaultProxyDirective;
      if (!actionStr.includes("; DIRECT") && actionStr !== "DIRECT" && !actionStr.includes("127.0.0.1")) {
        actionStr += "; DIRECT";
      }
    }

    let condition = "";
    const lower = cleanPattern.toLowerCase();
    if (cleanPattern.startsWith("*.")) {
      const root = cleanPattern.slice(2);
      condition = 'shExpMatch(host, "' + lower + '") || host === "' + root.toLowerCase() + '" || dnsDomainIs(host, ".' + cleanPattern.slice(2) + '")';
    } else if (cleanPattern.startsWith(".")) {
      const root = cleanPattern.slice(1);
      condition = 'shExpMatch(host, "*.' + root.toLowerCase() + '") || host === "' + root.toLowerCase() + '" || dnsDomainIs(host, ".' + cleanPattern.slice(1) + '")';
    } else if (cleanPattern.indexOf("*") === -1 && cleanPattern.indexOf("/") === -1) {
      condition = 'host === "' + lower + '" || dnsDomainIs(host, ".' + cleanPattern + '") || shExpMatch(host, "*.' + lower + '")';
    } else {
      condition = 'shExpMatch(host, "' + lower + '")';
    }

    ruleLines += '  if (' + condition + ') { return "' + actionStr + '"; }' + nl;
  }
  ruleLines += "  // === USER OVERRIDES END ===" + nl;

  const marker = "function FindProxyForURL(url, host) {";
  const targetIdx = pacText.indexOf(marker);
  if (targetIdx !== -1) {
    const insertPos = targetIdx + marker.length;
    return pacText.slice(0, insertPos) + nl + ruleLines + pacText.slice(insertPos);
  }
  const fnIdx = pacText.indexOf("FindProxyForURL");
  if (fnIdx !== -1) {
    const braceIdx = pacText.indexOf("{", fnIdx);
    if (braceIdx !== -1) {
      const insertPos = braceIdx + 1;
      return pacText.slice(0, insertPos) + nl + ruleLines + pacText.slice(insertPos);
    }
  }
  return pacText;
}

// Apply a PAC script. Two strategies:
//  1) INLINE (preferred): the worker downloads the PAC text itself and
//     installs it via pacScript.data. Atomic and deterministic - the exact
//     script we fetched is the script in effect, and every sync installs a
//     fresh revision. This is how SwitchyOmega-class extensions do it.
//  2) URL fallback: if the worker cannot fetch the script, fall back to
//     pacScript.url and let the browser process download it. CAUTION: in
//     url-mode, while that browser-side download is pending - or when it
//     fails - Chrome silently routes everything DIRECT (mandatory:false),
//     with no feedback anywhere.
async function applyPacScript(pacUrl, config, forcePacFetch = false) {
  const serverBase = (config && config.serverBase) || currentProxyState.serverBase;
  if (!isValidPacUrl(pacUrl, serverBase)) {
    console.error("[PEC] Blocked invalid or untrusted pacUrl:", pacUrl);
    logEvent("error", "Blocked invalid or untrusted pacUrl: " + pacUrl);
    updateBadge("●", "#f59e0b");
    return;
  }
  let pacText = (!forcePacFetch && cachedBasePacText) ? cachedBasePacText : null;
  if (!pacText) {
    logEvent("info", "Fetching PAC script from " + pacUrl);
    try {
      const res = await fetch(pacUrl, {
        cache: "no-store",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (res.ok) {
        const text = await res.text();
        if (text && text.indexOf("FindProxyForURL") !== -1) {
          pacText = text;
          cachedBasePacText = text;
          try {
            if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local && chrome.storage.local.set) {
              chrome.storage.local.set({ pecBasePac: text });
            }
          } catch (e) {}
        } else {
          console.warn("[PEC] PAC endpoint returned an invalid script (no FindProxyForURL).");
          logEvent("warn", "PAC endpoint returned invalid script (no FindProxyForURL), falling back to URL mode");
        }
      } else {
        console.warn("[PEC] PAC download failed: HTTP " + res.status + " - falling back to URL mode.");
        logEvent("warn", "PAC download failed: HTTP " + res.status + " - falling back to URL mode");
      }
    } catch (err) {
      console.warn("[PEC] PAC download error - falling back to URL mode:", err && err.message ? err.message : err);
      logEvent("warn", "PAC download error (" + (err && err.message ? err.message : err) + ") - falling back to URL mode");
    }
  }

  let isFallback = false;
  // Fallback to cached PAC if network fetch failed
  if (!pacText && cachedBasePacText) {
    pacText = cachedBasePacText;
    isFallback = true;
    logEvent("info", "Using cached PAC script as fallback");
  }

  // If still no PAC text, retrieve lastKnownGoodPacText from chrome.storage.local
  if (!pacText) {
    try {
      if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local && chrome.storage.local.get) {
        const stored = await chrome.storage.local.get(["lastKnownGoodPacText"]);
        if (stored && stored.lastKnownGoodPacText) {
          pacText = stored.lastKnownGoodPacText;
          isFallback = true;
          logEvent("info", "Restored last-known-good PAC script from storage after fetch failure");
        }
      }
    } catch (e) {}
  }


  if (currentProxyState.bypassActive) {
    logEvent("info", "Skipping PAC installation because bypass is active");
    return;
  }

  // Keep unmodified clean base PAC text before user overrides are injected (E-02)
  const basePacText = pacText;

  // Inject active user overrides ahead of corporate rules
  if (pacText !== null) {
    try {
      if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local && chrome.storage.local.get) {
        const stored = await chrome.storage.local.get(["pecUserRules"]);
        if (stored && Array.isArray(stored.pecUserRules) && stored.pecUserRules.length > 0) {
          const proxyHost = (config && config.host) || currentProxyState.host || "";
          const proxyPort = (config && config.port) || currentProxyState.port || 10809;
          const proxyProto = (config && config.protocol) || (lastConfig && lastConfig.protocol) || currentProxyState.protocol || "http";
          // AUDIT-SRV-P3: host/port are embedded into generated PAC JavaScript -
          // allow only hostname/IPv6-literal characters and a numeric port so a
          // corrupt value cannot break out of the PROXY string literal.
          const safePacHost = String(proxyHost || "").replace(/[^a-zA-Z0-9.:\\-\\[\\]]/g, "");
          const safePacPort = parseInt(String(proxyPort), 10) || 0;
          const proxyServer = safePacHost && safePacPort > 0 ? safePacHost + ":" + safePacPort : "";
          pacText = injectUserRulesIntoPac(pacText, stored.pecUserRules, proxyServer, proxyProto);
          logEvent("info", "Injected " + stored.pecUserRules.length + " user routing overrides into PAC");
        }
      }
    } catch (injectErr) {
      console.warn("[PEC] Failed to inject user rules into PAC:", injectErr);
      logEvent("warn", "Failed to inject user rules into PAC: " + (injectErr && injectErr.message ? injectErr.message : injectErr));
    }
  }

  // Chrome's pacScript.data API strictly requires 7-bit ASCII code.
  // If pacText contains any non-ASCII characters (e.g. Cyrillic comments or IDN domains),
  // sanitize them to ASCII (Punycode domains, ASCII comments) to avoid Chrome throwing:
  // "Error: 'pacScript.data' supports only ASCII code(encode URLs in Punycode format)".
  if (pacText !== null) {
    let hasNonAscii = false;
    for (let i = 0; i < pacText.length; i++) {
      if (pacText.charCodeAt(i) > 127) {
        hasNonAscii = true;
        break;
      }
    }

    if (hasNonAscii) {
      const nl = String.fromCharCode(10);
      const lines = pacText.split(nl);
      for (let i = 0; i < lines.length; i++) {
        const commentIdx = lines[i].indexOf("//");
        if (commentIdx !== -1) {
          let cleanComment = "";
          for (let c = commentIdx; c < lines[i].length; c++) {
            if (lines[i].charCodeAt(c) <= 127) cleanComment += lines[i][c];
          }
          lines[i] = lines[i].slice(0, commentIdx) + cleanComment;
        }
      }
      let sanitized = lines.join(nl);

      sanitized = sanitized.replace(/"([^"]*)"/g, (match, content) => {
        let contentNonAscii = false;
        for (let j = 0; j < content.length; j++) {
          if (content.charCodeAt(j) > 127) {
            contentNonAscii = true;
            break;
          }
        }
        if (contentNonAscii) {
          try {
            const isWild = content.startsWith("*.");
            const isDot = !isWild && content.startsWith(".");
            const raw = isWild ? content.slice(2) : isDot ? content.slice(1) : content;
            const host = new URL("http://" + raw).hostname;
            return '"' + (isWild ? "*." + host : isDot ? "." + host : host) + '"';
          } catch {
            let clean = "";
            for (let k = 0; k < content.length; k++) {
              if (content.charCodeAt(k) <= 127) clean += content[k];
            }
            return '"' + clean + '"';
          }
        }
        return match;
      });

      let finalClean = "";
      for (let m = 0; m < sanitized.length; m++) {
        if (sanitized.charCodeAt(m) <= 127) finalClean += sanitized[m];
      }

      if (finalClean.indexOf("FindProxyForURL") !== -1) {
        logEvent("info", "Sanitized non-ASCII characters from PAC script for Chrome ASCII compliance");
        pacText = finalClean;
      } else {
        logEvent("warn", "PAC script contained non-ASCII characters that could not be sanitized, falling back to URL mode");
        pacText = null;
      }
    }
  }

  const useInline = pacText !== null;
  const pacRev = useInline ? pacRevisionOf(pacText) : null;
  console.log("[PEC] Applying PAC " + (useInline
    ? "(inline, " + pacText.length + " bytes, generated " + pacRev + ") from " + pacUrl
    : "(URL fallback - browser fetches it) " + pacUrl));
  logEvent("info", "Applying PAC " + (useInline
    ? "(inline, " + pacText.length + " bytes, rev " + pacRev + ")"
    : "(URL mode fallback)") + " from " + pacUrl);

  try {
    // E-03: Race check before applying PAC settings
    if (currentProxyState.bypassActive) {
      logEvent("info", "Aborting PAC installation: bypass is active");
      return;
    }

    await chrome.proxy.settings.set({
      value: {
        mode: "pac_script",
        pacScript: useInline
          ? { data: pacText, mandatory: true }
          : { url: pacUrl, mandatory: true },
      },
      scope: "regular",
    });
    // E-02: Cache last successful clean BASE PAC text in local storage
    if (!isFallback && basePacText) {
      try {
        if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local && chrome.storage.local.set) {
          await chrome.storage.local.set({ lastKnownGoodPacText: basePacText });
        }
      } catch (e) {}
    }
  } catch (setErr) {
    if (useInline) {
      console.warn("[PEC] Inline PAC installation failed (" + (setErr && setErr.message ? setErr.message : setErr) + "), attempting fallback:", pacUrl);
      logEvent("warn", "Inline PAC installation failed: " + (setErr && setErr.message ? setErr.message : setErr));
    }
    // Try fallback to last-known-good PAC if available
    let fallbackSuccess = false;
    try {
      if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local && chrome.storage.local.get) {
        const stored = await chrome.storage.local.get(["lastKnownGoodPacText"]);
        if (stored && stored.lastKnownGoodPacText && stored.lastKnownGoodPacText !== pacText) {
          await chrome.proxy.settings.set({
            value: {
              mode: "pac_script",
              pacScript: { data: stored.lastKnownGoodPacText, mandatory: true },
            },
            scope: "regular",
          });
          updateBadge("●", "#f59e0b"); // Warning amber badge: running on cached PAC
          await verifyAppliedProxySettings("pac_script");
          fallbackSuccess = true;
          return;
        }
      }
    } catch (fallbackErr) {
      console.warn("[PEC] Fallback to last-known-good PAC failed:", fallbackErr);
    }
    if (!fallbackSuccess) {
      updateBadge("ERR", "#ef4444"); // Red error badge: PAC failure
      throw setErr;
    }
  }
  if (isFallback) {
    updateBadge("●", "#f59e0b"); // Warning amber badge: running on cached PAC
  } else if (currentProxyState.proxyReachable === false) {
    updateBadge("●", "#ef4444");
  } else {
    updateBadge("●", "#10b981");
  }
  await verifyAppliedProxySettings("pac_script");
}

// Apply proxy settings to browser network stack using explicit config or cached state
async function applyProxySettings(config) {
  const cfg = config || lastConfig || {
    protocol: currentProxyState.protocol,
    host: currentProxyState.host,
    port: currentProxyState.port,
    pacUrl: currentProxyState.pacUrl,
    enabled: currentProxyState.enabled !== false,
  };
  return await applyProxyConfig(cfg);
}

// Apply proxy settings to browser network stack
async function applyProxyConfig(config, forcePacFetch = false) {
  if (!chrome.proxy || !chrome.proxy.settings) return;

  if (config) {
    lastConfig = config;
  }
  const effectiveConfig = config || lastConfig || {
    protocol: currentProxyState.protocol,
    host: currentProxyState.host,
    port: currentProxyState.port,
    pacUrl: currentProxyState.pacUrl,
    enabled: currentProxyState.enabled !== false,
  };

  try {
    const isEnabled = (effectiveConfig.enabled !== false) && currentProxyState.enabled !== false;
    if (currentProxyState.bypassActive || effectiveConfig.killSwitch || currentProxyState.serverDisabled || !isEnabled || effectiveConfig.protocol === "direct") {
      console.log("[PEC] Routing set to DIRECT.");
      logEvent("info", "Proxy set to DIRECT (bypass=" + currentProxyState.bypassActive + ", enabled=" + isEnabled + ", serverDisabled=" + (currentProxyState.serverDisabled === true) + ")");
      await chrome.proxy.settings.set({
        value: { mode: "direct" },
        scope: "regular",
      });
      if (currentProxyState.bypassActive) {
        updateBadge("●", "#f59e0b");
      } else if (!isEnabled || currentProxyState.serverDisabled) {
        updateBadge("●", "#64748b");
      } else {
        updateBadge("●", "#38bdf8");
      }
      await verifyAppliedProxySettings("direct");
      return;
    }

    const usePac = (effectiveConfig.protocol === "pac" || (effectiveConfig.pacUrl && effectiveConfig.routingMode !== "fixed"));
    if (usePac && effectiveConfig.pacUrl) {
      const serverBase = effectiveConfig.serverBase || currentProxyState.serverBase;
      if (!isValidPacUrl(effectiveConfig.pacUrl, serverBase)) {
        console.error("[PEC] Blocked invalid or untrusted pacUrl:", effectiveConfig.pacUrl);
        logEvent("error", "Blocked invalid or untrusted pacUrl: " + effectiveConfig.pacUrl);
        updateBadge("●", "#f59e0b");
        return;
      }
      await applyPacScript(effectiveConfig.pacUrl, effectiveConfig, forcePacFetch);
      return;
    }

    // Fixed single proxy server (SOCKS5, HTTP, or HTTPS)
    const schemeMap = {
      http: "http",
      https: "https",
      socks5: "socks5",
    };
    const scheme = schemeMap[effectiveConfig.protocol] || "http";
    const bypassList = Array.isArray(effectiveConfig.bypassList) ? effectiveConfig.bypassList : ["<local>"];

    console.log("[PEC] Applying " + scheme.toUpperCase() + " Proxy: " + effectiveConfig.host + ":" + effectiveConfig.port);
    logEvent("info", "Applying " + scheme.toUpperCase() + " Proxy: " + effectiveConfig.host + ":" + effectiveConfig.port);
    await chrome.proxy.settings.set({
      value: {
        mode: "fixed_servers",
        rules: {
          singleProxy: {
            scheme: scheme,
            host: effectiveConfig.host,
            port: parseInt(effectiveConfig.port, 10),
          },
          bypassList: bypassList,
        },
      },
      scope: "regular",
    });
    if (currentProxyState.proxyReachable === false) {
      updateBadge("●", "#ef4444");
    } else {
      updateBadge("●", "#10b981");
    }
    await verifyAppliedProxySettings("fixed_servers");
  } catch (err) {
    console.error("[PEC] Error applying proxy settings:", err);
    logEvent("error", "Error applying proxy settings: " + (err && err.message ? err.message : err));
    updateBadge("●", "#f59e0b");
  }
}

// Surface PAC/proxy runtime failures (script errors, unreachable PROXY
// lines). Without this listener such failures are completely invisible.
if (chrome.proxy && chrome.proxy.onProxyError && chrome.proxy.onProxyError.addListener) {
  chrome.proxy.onProxyError.addListener((details) => {
    const errDesc = details && details.error ? details.error : "unknown";
    const fatal = details && details.fatal;
    console.warn("[PEC] onProxyError:", errDesc, fatal ? "(FATAL - request failed)" : "(recovered)");
    logEvent("warn", "Proxy network/PAC error: " + errDesc + (fatal ? " (FATAL - request failed)" : " (recovered)"), details);
    updateBadge("●", "#f59e0b");
  });
}

// Re-enable proxy after the temporary bypass window elapsed
async function expireBypass() {
  console.log("[PEC] Bypass window elapsed - re-enabling proxy.");
  logEvent("info", "Temporary bypass window expired - re-enabling proxy");
  currentProxyState.bypassActive = false;
  currentProxyState.bypassExpiresAt = null;
  persistProxyState();

  // Fail-closed recovery: immediately restore configured proxy to eliminate DIRECT window
  try {
    if (lastConfig) {
      await applyProxyConfig(lastConfig, false);
    } else {
      await reapplyProxyState();
    }
  } catch (err) {
    console.warn("[PEC] Immediate proxy restore on bypass expiry failed:", err);
  }

  syncWithServer(true).catch(function (e) {
    console.warn("[PEC] Re-sync after bypass expiry failed:", e);
    logEvent("warn", "Re-sync after bypass expiry failed: " + (e && e.message ? e.message : e));
  });
}

// Detect browser family for local desktop agent pairing
function detectBrowserFamily() {
  try {
    const ua = (typeof navigator !== "undefined" && navigator.userAgent) ? navigator.userAgent : "";
    if (ua.includes("YaBrowser")) return "yandex";
    if (ua.includes("Edg/")) return "edge";
    if (ua.includes("OPR/") || ua.includes("Opera")) return "opera";
    if (ua.includes("Chrome")) return "chrome";
    return "chromium";
  } catch {
    return "chromium";
  }
}

// Non-blocking local loopback discovery with the desktop client
async function announceToLocalApp(instId, manifestVersion) {
  try {
    const res = await fetch("http://127.0.0.1:20809/announce", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        instanceId: instId,
        version: manifestVersion,
        browser: detectBrowserFamily(),
        timestamp: Date.now(),
      }),
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false; // Desktop app is not running in this session
  }
}

// Synchronize with server (fetches creds & config) - serialized through mutex execution queue
// SYNC-FREQ-P3: record every completed server sync so a service-worker
// restart (tab-listener wake) can skip the redundant boot sync instead of
// hammering /api/sync every 1-15s while tabs are active.
function markLastSyncAt() {
  try {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local && chrome.storage.local.set) {
      chrome.storage.local.set({ pecLastSyncAt: Date.now() });
    }
  } catch (e) {}
}

const BOOT_SYNC_MIN_INTERVAL_MS = 5 * 60 * 1000;

function runBootSyncIfDue() {
  const fallback = () => syncWithServer(false, true).catch((e) => console.warn("[PEC] Initial boot sync warning:", e));
  try {
    if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local || !chrome.storage.local.get) {
      fallback();
      return;
    }
    chrome.storage.local.get("pecLastSyncAt", (store) => {
      try {
        const last = store && store.pecLastSyncAt;
        if (typeof last === "number" && Date.now() - last < BOOT_SYNC_MIN_INTERVAL_MS) {
          console.log("[PEC] Boot sync skipped: last successful sync < 5 min ago");
          return;
        }
      } catch (e) {}
      fallback();
    });
  } catch (e) {
    fallback();
  }
}

function syncWithServer(forceRefresh = false, applyConfig = true, selectedProxyId = undefined) {
  return new Promise((resolve, reject) => {
    syncExecutionQueue = syncExecutionQueue
      .then(async () => {
        try {
          const res = await executeSync(forceRefresh, applyConfig, selectedProxyId);
          markLastSyncAt();
          resolve(res);
        } catch (err) {
          reject(err);
        }
      })
      .catch((err) => {
        reject(err);
      });
  });
}

async function executeSync(forceRefresh = false, applyConfig = true, selectedProxyId = undefined) {
  const now = Date.now();
  if (!applyConfig && !forceRefresh && memoryCredsCache && now - memoryCredsCache.fetchedAt < TTL_MS) {
    return memoryCredsCache;
  }

  if (!forceRefresh && syncPromise) {
    return syncPromise;
  }

  if (!applyConfig && forceRefresh && selectedProxyId === undefined) {
    // 407 storm dedup: N parallel auth retries must not spawn N forced
    // syncs (self-inflicted 429 from the sync rate limiter). Join the
    // in-flight request; only force a new one if it finished stale.
    // Explicit user proxy selections (selectedProxyId set) must NEVER take
    // this shortcut - they have to reach the server or the next heartbeat
    // would silently revert the user's choice.
    if (syncPromise) {
      await syncPromise.catch(() => {});
    }
    const fresh = memoryCredsCache && Date.now() - memoryCredsCache.fetchedAt < 2000;
    if (fresh) {
      return memoryCredsCache;
    }
  }

  if (forceRefresh) {
    memoryCredsCache = null;
    cachedBasePacText = null;
    try {
      const sessionStore = (typeof chrome !== "undefined" && chrome.storage && chrome.storage.session) ? chrome.storage.session : null;
      if (sessionStore && sessionStore.remove) {
        sessionStore.remove(["pecCredsCache"]);
      }
    } catch (e) {}
  }

  syncPromise = (async () => {
    try {
      const { token, syncUrl, credsUrl, autoConfigureProxy, targetGroup, domainUser } = await getManagedConfig();
      const manifest = chrome.runtime.getManifest();

      try {
        currentProxyState.serverBase = new URL(syncUrl).origin;
      } catch {}

      const instId = await getInstanceId();
      // Non-blocking loopback announce to locally running desktop app
      announceToLocalApp(instId, manifest.version).catch(() => {});
      const activeToken = memoryInstanceToken || token;

      const headers = { "Content-Type": "application/json" };
      if (activeToken) headers["X-Ext-Token"] = activeToken;
      headers["X-Instance-Id"] = instId;

      let syncSuccessful = false;
      logEvent("info", "Starting sync with server: " + syncUrl);

      // Only forward an explicit user selection (SET_ACTIVE_PROXY). Never
      // echo currentProxyState.activeProxyId here: the server treats any
      // incoming selectedProxyId as a user choice and would overwrite a
      // proxy forced from the admin panel on every routine heartbeat.
      const effectiveSelectedProxyId = selectedProxyId;
      const syncBody = JSON.stringify({
        instanceId: instId,
        version: manifest.version,
        extensionId: chrome.runtime.id,
        browser: getBrowserTag(),
        activeProxyMode: currentProxyState.protocol,
        group: targetGroup,
        selectedProxyId: effectiveSelectedProxyId,
        domainUser: domainUser || undefined,
      });

      try {
        let res = await fetch(syncUrl, {
          method: "POST",
          headers: headers,
          body: syncBody,
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });

        // Self-healing: if per-instance token was rejected with 403, drop it and retry immediately with managed bootstrap token
        if (res.status === 403 && memoryInstanceToken && token) {
          logEvent("warn", "Per-instance token rejected (HTTP 403). Dropping token and retrying with fleet bootstrap token...");
          memoryInstanceToken = null;
          try {
            if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
              chrome.storage.local.remove("pecInstanceToken");
            }
          } catch (e) {}
          headers["X-Ext-Token"] = token;
          res = await fetch(syncUrl, {
            method: "POST",
            headers: headers,
            body: syncBody,
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          });
        }

        if (res.ok) {
          const payload = await res.json();
          if (payload.activeProxyId !== undefined) {
            currentProxyState.activeProxyId = payload.activeProxyId;
          }
          if (Array.isArray(payload.availableProxies)) {
            currentProxyState.availableProxies = payload.availableProxies;
          }
          if (payload.ok === true) {
            // Server accepted this instance again: lift the kill-switch gate
            // so SET_ENABLED(true) stops being refused (AUDIT-EXT-1).
            currentProxyState.serverDisabled = false;
          }
          if (payload.theme && typeof payload.theme === "object") {
            // THEME-SRC-FIX-3: remember the server theme (palette + mode +
            // source marker) so the popup can apply it server-first.
            currentProxyState.serverTheme = {
              palette: typeof payload.theme.palette === "string" ? payload.theme.palette : "",
              mode: payload.theme.mode === "light" ? "light" : "dark",
              source: payload.theme.source === "dashboard" ? "dashboard" : "constructor",
            };
          }
          if (payload.allowUserProxySwitch !== undefined) {
            currentProxyState.allowUserProxySwitch = payload.allowUserProxySwitch;
          }

          if (payload.instanceToken && typeof payload.instanceToken === "string") {
            memoryInstanceToken = payload.instanceToken;
            try {
              if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local && chrome.storage.local.set) {
                chrome.storage.local.set({ pecInstanceToken: memoryInstanceToken });
              }
            } catch (e) {}
            logEvent("info", "Enrolled unique per-instance authorization token");
          }

          if (payload.creds && payload.creds.user && payload.creds.pass) {
            memoryCredsCache = {
              user: payload.creds.user,
              pass: payload.creds.pass,
              fetchedAt: Date.now(),
            };
            try {
              const sessionStore = (typeof chrome !== "undefined" && chrome.storage && chrome.storage.session) ? chrome.storage.session : null;
              if (sessionStore && sessionStore.set) {
                sessionStore.set({ pecCredsCache: memoryCredsCache });
              }
            } catch (e) {}
            syncSuccessful = true;
          }

          if (payload.config) {
            lastConfig = payload.config;
            try {
              if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local && chrome.storage.local.set) {
                chrome.storage.local.set({ pecLastConfig: lastConfig });
              }
            } catch (e) {}
            const isPac = Boolean(payload.config.pacUrl && payload.config.routingMode !== "fixed") || payload.config.protocol === "pac";
            const proxyReachable = payload.proxyReachable !== false;
            if (Array.isArray(payload.profileRules)) {
              cachedProfileRules = payload.profileRules;
            }
            if (payload.profileDefaultPolicy) {
              cachedProfileDefaultPolicy = payload.profileDefaultPolicy;
            }

            currentProxyState = {
              ...currentProxyState,
              online: true,
              protocol: isPac ? "pac" : (payload.config.protocol || "http"),
              proxyProtocol: (payload.config && payload.config.protocol) || "http",
              host: payload.config.host || "",
              port: payload.config.port || 10809,
              profileName: payload.profileName || "Default Profile",
              profileDefaultPolicy: payload.profileDefaultPolicy || "direct",
              profileRules: cachedProfileRules,
              proxyReachable: proxyReachable,
              pacUrl: payload.config.pacUrl || "",
              uiLayout: payload.uiLayout || (payload.config && payload.config.uiLayout) || "console",
              colorPalette: payload.colorPalette || (payload.config && payload.config.colorPalette) || "cyber",
              lastSync: Date.now(),
            };

            persistProxyState();
            logEvent("info", "Sync successful: profile=" + currentProxyState.profileName + ", mode=" + currentProxyState.protocol + ", host=" + (currentProxyState.host || "pac"));

            try {
              if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local && chrome.storage.local.set) {
                chrome.storage.local.set({
                  pecProfileRules: cachedProfileRules,
                  pecProfileDefaultPolicy: cachedProfileDefaultPolicy,
                });
              }
            } catch (e) {}
            updateActiveTabBadge();

            if (!proxyReachable) {
              logEvent("warn", "Configured proxy " + (currentProxyState.host || "") + ":" + currentProxyState.port + " is unreachable from server");
            }

            if (autoConfigureProxy && applyConfig) {
              await applyProxyConfig(payload.config, true);
            }
          }
        } else {
          try {
            const errData = await res.clone().json();
            if (errData && errData.action === "DISABLE_PROXY") {
              console.warn("[PEC] Server returned DISABLE_PROXY action:", errData.error);
              logEvent("error", "Proxy disabled by server: " + (errData.error || "Access revoked"));
              if (chrome.proxy && chrome.proxy.settings && chrome.proxy.settings.set) {
                await chrome.proxy.settings.set({
                  value: { mode: "direct" },
                  scope: "regular",
                });
              }
              currentProxyState.enabled = false;
              currentProxyState.serverDisabled = true;
              persistProxyState();
              updateBadge("OFF", "#ef4444");
              return;
            }
          } catch (e) {}

          if (res.status === 403 && memoryInstanceToken) {
            memoryInstanceToken = null;
            try {
              if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
                chrome.storage.local.remove("pecInstanceToken");
              }
            } catch (e) {}
          }

          const statusMsg = "HTTP " + res.status + (res.statusText ? " " + res.statusText : "");
          console.warn("[PEC] Sync endpoint /api/sync returned " + statusMsg + ". Falling back to /creds");
          logEvent("warn", "Sync endpoint /api/sync returned " + statusMsg + ". Falling back to /creds");
        }
      } catch (err) {
        console.warn("[PEC] Sync endpoint error, trying fallback /creds:", err);
        logEvent("warn", "Sync endpoint error, trying fallback /creds: " + (err && err.message ? err.message : err));
      }

      // Fallback to /creds
      if (!syncSuccessful) {
        const credsHeaders = {};
        const fallbackToken = memoryInstanceToken || token;
        if (fallbackToken) credsHeaders["X-Ext-Token"] = fallbackToken;
        credsHeaders["X-Instance-Id"] = instId;
        const resFallback = await fetch(credsUrl, {
          headers: credsHeaders,
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });

        if (!resFallback.ok) {
          currentProxyState.online = false;
          persistProxyState();
          logEvent("error", "Creds fetch failed: HTTP " + resFallback.status);
          throw new Error("Creds fetch failed: HTTP " + resFallback.status);
        }

        const credsPayload = await resFallback.json();
        if (!credsPayload || !credsPayload.user || !credsPayload.pass) {
          logEvent("error", "Invalid creds payload from server");
          throw new Error("Invalid creds payload from server");
        }

        memoryCredsCache = {
          user: credsPayload.user,
          pass: credsPayload.pass,
          fetchedAt: Date.now(),
        };
        try {
          const sessionStore = (typeof chrome !== "undefined" && chrome.storage && chrome.storage.session) ? chrome.storage.session : null;
          if (sessionStore && sessionStore.set) {
            sessionStore.set({ pecCredsCache: memoryCredsCache });
          }
        } catch (e) {}
        currentProxyState.online = true;
        currentProxyState.lastSync = Date.now();
        persistProxyState();
        logEvent("info", "Creds fallback successful");
      }

      return memoryCredsCache;
    } finally {
      syncPromise = null;
    }
  })();

  return syncPromise;
}

// Proxy authentication handler (handles 407 challenge)
chrome.webRequest.onAuthRequired.addListener(
  (details, asyncCallback) => {
    if (!details.isProxy) {
      asyncCallback({});
      return;
    }

    const safeUrl = details.url ? details.url.split("?")[0].slice(0, 80) : "requestId=" + details.requestId;
    logEvent("info", "Proxy auth challenge (407) for " + safeUrl);

    const now = Date.now();
    if (seenRequests.size > 100) {
      for (const [reqId, entry] of seenRequests.entries()) {
        if (!entry || typeof entry.timestamp !== "number" || now - entry.timestamp > 60000) {
          seenRequests.delete(reqId);
        }
      }
    }
    const currentEntry = seenRequests.get(details.requestId);
    const attempts = (currentEntry && typeof currentEntry.count === "number" ? currentEntry.count : 0) + 1;
    seenRequests.set(details.requestId, { count: attempts, timestamp: now });

    if (attempts > MAX_AUTH_ATTEMPTS) {
      console.warn("[PEC] Max auth attempts exceeded for requestId=" + details.requestId);
      logEvent("warn", "Max auth attempts exceeded for requestId=" + details.requestId);
      seenRequests.delete(details.requestId);
      asyncCallback({});
      return;
    }

    const provideCreds = (user, pass, source) => {
      logEvent("info", "Supplied " + source + " proxy auth credentials for requestId=" + details.requestId);
      asyncCallback({ authCredentials: { username: user, password: pass } });
    };

    const isCredValid = (creds) =>
      Boolean(creds && creds.user && creds.pass && (typeof creds.fetchedAt !== "number" || now - creds.fetchedAt < TTL_MS));

    // Fast path 1: if credentials already in memory and not expired, supply immediately
    if (attempts === 1 && isCredValid(memoryCredsCache)) {
      provideCreds(memoryCredsCache.user, memoryCredsCache.pass, "cached");
      return;
    }

    // Fast path 2: check session storage directly before attempting slow network roundtrip
    const sessionStore = (typeof chrome !== "undefined" && chrome.storage && chrome.storage.session) ? chrome.storage.session : null;
    if (attempts === 1 && sessionStore && sessionStore.get) {
      sessionStore.get(["pecCredsCache"], (stored) => {
        if (stored && isCredValid(stored.pecCredsCache)) {
          memoryCredsCache = stored.pecCredsCache;
          provideCreds(memoryCredsCache.user, memoryCredsCache.pass, "session");
          return;
        }

        const forceRefresh = attempts > 1;
        // CRITICAL: applyConfig must be FALSE during onAuthRequired to avoid resetting the proxy mid-request!
        syncWithServer(forceRefresh, false)
          .then((creds) => {
            if (!creds || !creds.user || !creds.pass) {
              throw new Error("No valid credentials returned");
            }
            provideCreds(creds.user, creds.pass, "synced");
          })
          .catch((err) => {
            console.error("[PEC] onAuthRequired error:", err);
            logEvent("error", "onAuthRequired error: " + (err && err.message ? err.message : err));
            seenRequests.delete(details.requestId);
            asyncCallback({});
          });
      });
      return;
    }

    const forceRefresh = attempts > 1;
    // CRITICAL: applyConfig must be FALSE during onAuthRequired to avoid resetting the proxy mid-request!
    syncWithServer(forceRefresh, false)
      .then((creds) => {
        if (!creds || !creds.user || !creds.pass) {
          throw new Error("No valid credentials returned");
        }
        provideCreds(creds.user, creds.pass, "synced");
      })
      .catch((err) => {
        console.error("[PEC] onAuthRequired error:", err);
        logEvent("error", "onAuthRequired error: " + (err && err.message ? err.message : err));
        seenRequests.delete(details.requestId);
        asyncCallback({});
      });
  },
  { urls: ["<all_urls>"] },
  ["asyncBlocking"]
);

// Listen for popup messages
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id && sender.id !== chrome.runtime.id) return false;
  if (!msg) return false;
  const action = msg.action || msg.type;

  const dispatch = () => {
    if (action === "GET_STATUS") {
      sendResponse({ ...currentProxyState });
      return true;
    }
    if (action === "SET_ACTIVE_PROXY") {
      if (currentProxyState.allowUserProxySwitch === false) {
        sendResponse({ ok: false, error: "Proxy switching is disabled by enterprise policy", ...currentProxyState });
        return true;
      }
      const proxyId = msg.proxyId || "";
      currentProxyState.activeProxyId = proxyId;
      (async () => {
        try {
          if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local && chrome.storage.local.set) {
            await chrome.storage.local.set({ pecActiveProxyId: proxyId });
          }
          logEvent("info", "User selected proxy node: " + (proxyId || "default"));
          cachedBasePacText = null;
          await syncWithServer(true, true, proxyId);
          if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local && chrome.storage.local.set) {
            await chrome.storage.local.set({ pecActiveProxyId: currentProxyState.activeProxyId });
          }
          persistProxyState();
          updateActiveTabBadge();
          sendResponse({ ok: true, ...currentProxyState });
        } catch (err) {
          logEvent("error", "Failed to switch active proxy: " + (err && err.message ? err.message : err));
          sendResponse({ ok: false, error: String(err), ...currentProxyState });
        }
      })();
      return true;
    }
    if (action === "GET_USER_RULES") {
      (async () => {
        try {
          const stored = await chrome.storage.local.get(["pecUserRules"]);
          const rules = (stored && Array.isArray(stored.pecUserRules)) ? stored.pecUserRules : [];
          sendResponse({ userRules: rules });
        } catch (e) {
          sendResponse({ userRules: [] });
        }
      })();
      return true;
    }
    if (action === "SAVE_USER_RULES") {
      const incomingRules = Array.isArray(msg.userRules) ? msg.userRules : (Array.isArray(msg.rules) ? msg.rules : []);
      const rules = incomingRules;
      (async () => {
        try {
          cachedUserRules = rules;
          await chrome.storage.local.set({ pecUserRules: rules });
          logEvent("info", "Saved " + rules.length + " user routing overrides");
          await applyProxySettings();
          updateActiveTabBadge();
          sendResponse({ ok: true, count: rules.length });
        } catch (err) {
          logEvent("error", "Failed to save user rules: " + (err && err.message ? err.message : err));
          sendResponse({ ok: false, error: String(err) });
        }
      })();
      return true;
    }
    if (action === "SET_ENABLED") {
      const enabled = msg.enabled !== undefined
        ? (msg.enabled === false || msg.enabled === "false" || msg.enabled === 0 || msg.enabled === "0" ? false : Boolean(msg.enabled))
        : !currentProxyState.enabled;
      if (!PEC_ALLOW_MANUAL_BYPASS && !enabled) {
        logEvent("warn", "Manual proxy bypass is disabled by policy");
        sendResponse({ ok: false, error: "Manual proxy bypass is disabled by policy" });
        return false;
      }
      // AUDIT-EXT-1: a server-side revocation (DISABLE_PROXY / kill-switch)
      // must not be overridable from the local toggle. Re-enabling stays
      // blocked until the next successful sync lifts the flag.
      if (enabled === true && currentProxyState.serverDisabled === true) {
        logEvent("warn", "Re-enable blocked: server revoked access for this instance (kill-switch active)");
        sendResponse({ ok: false, error: "Proxy is disabled by server policy: access revoked. Re-enable is blocked until the next successful sync." });
        return false;
      }
      currentProxyState.enabled = enabled;
      persistProxyState();
      (async () => {
        try {
          await chrome.storage.local.set({ pecEnabled: enabled });
          logEvent("info", "Proxy power toggled: " + (enabled ? "ENABLED" : "DISABLED"));
          await applyProxySettings();
          updateActiveTabBadge();
          sendResponse({ ok: true, enabled: enabled });
        } catch (err) {
          logEvent("error", "Failed to set proxy enabled: " + (err && err.message ? err.message : err));
          sendResponse({ ok: false, error: String(err) });
        }
      })();
      return true;
    }
    if (action === "GET_LOGS") {
      sendResponse({ logs: [...recentLogs] });
      return true;
    }
    if (action === "CLEAR_LOGS") {
      recentLogs = [];
      try {
        if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local && chrome.storage.local.remove) {
          chrome.storage.local.remove(["pecLogs"]);
        }
      } catch (e) {}
      sendResponse({ ok: true, logs: [] });
      return true;
    }
    if (action === "FORCE_SYNC" || action === "SYNC_NOW") {
      checkForExtensionUpdates(true);
      syncWithServer(true)
        .then(() => {
          persistProxyState();
          updateActiveTabBadge();
          sendResponse({ ok: true, ...currentProxyState });
        })
        .catch(() => {
          sendResponse({ ok: false, ...currentProxyState });
        });
      return true;
    }
    if (action === "TOGGLE_BYPASS" || action === "BYPASS_TOGGLE") {
      if (!PEC_ALLOW_MANUAL_BYPASS) {
        logEvent("warn", "Manual bypass is disabled by policy");
        sendResponse({ ok: false, error: "Manual bypass disabled by policy" });
        return false;
      }
      currentProxyState.bypassActive = !currentProxyState.bypassActive;
      if (currentProxyState.bypassActive) {
        // Schedule automatic re-enable - "temporary bypass" must actually be temporary.
        currentProxyState.bypassExpiresAt = Date.now() + BYPASS_TIMEOUT_MIN * 60 * 1000;
        chrome.alarms.create(ALARM_BYPASS_EXPIRE, { delayInMinutes: Math.max(0.5, BYPASS_TIMEOUT_MIN) });
        console.log("[PEC] Bypass enabled for " + BYPASS_TIMEOUT_MIN + " minutes.");
      } else {
        currentProxyState.bypassExpiresAt = null;
        chrome.alarms.clear(ALARM_BYPASS_EXPIRE);
      }
      logEvent("info", "Proxy bypass toggled: " + (currentProxyState.bypassActive ? "ON (expires in " + BYPASS_TIMEOUT_MIN + "m)" : "OFF"));
      persistProxyState();
      updateActiveTabBadge();

      (async () => {
        try {
          if (currentProxyState.bypassActive) {
            if (chrome.proxy && chrome.proxy.settings && chrome.proxy.settings.set) {
              await chrome.proxy.settings.set({
                value: { mode: "direct" },
                scope: "regular",
              });
              updateBadge("○", "#94a3b8");
            }
          } else {
            await applyProxySettings();
          }
        } catch (localErr) {
          logEvent("warn", "Immediate local proxy toggle failed: " + (localErr && localErr.message ? localErr.message : localErr));
        }

        syncWithServer(true)
          .then(() => {
            persistProxyState();
            updateActiveTabBadge();
            sendResponse({ ok: true, bypassActive: currentProxyState.bypassActive, ...currentProxyState });
          })
          .catch(() => {
            sendResponse({ ok: false, bypassActive: currentProxyState.bypassActive, ...currentProxyState });
          });
      })();
      return true;
    }
    return false;
  };

  if (isStartupRestored) {
    return dispatch();
  } else {
    restoreStartupState().then(() => {
      dispatch();
    });
    return true;
  }
});

// Tab routing status listeners for dynamic action badge
if (typeof chrome !== "undefined" && chrome.tabs) {
  if (chrome.tabs.onActivated && chrome.tabs.onActivated.addListener) {
    chrome.tabs.onActivated.addListener((activeInfo) => {
      if (activeInfo && activeInfo.tabId && chrome.tabs.get) {
        try {
          chrome.tabs.get(activeInfo.tabId, (tab) => {
            if (chrome.runtime && chrome.runtime.lastError) return;
            if (tab && tab.url) {
              updateActiveTabBadge(tab.id, tab.url);
            }
          });
        } catch (e) {}
      }
    });
  }

  if (chrome.tabs.onUpdated && chrome.tabs.onUpdated.addListener) {
    chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
      if (changeInfo && (changeInfo.status === "complete" || changeInfo.url)) {
        const url = changeInfo.url || (tab && tab.url);
        if (url) {
          updateActiveTabBadge(tabId, url);
        }
      }
    });
  }
}

if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged && chrome.storage.onChanged.addListener) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local") {
      if (changes.pecUserRules && Array.isArray(changes.pecUserRules.newValue)) {
        cachedUserRules = changes.pecUserRules.newValue;
        updateActiveTabBadge();
      }
      if (changes.pecProfileRules && Array.isArray(changes.pecProfileRules.newValue)) {
        cachedProfileRules = changes.pecProfileRules.newValue;
        updateActiveTabBadge();
      }
    }
  });
}

// --- Chrome Extension Auto-Update Engine (Omaha / updates.xml) ---
let lastUpdateCheckTime = 0;
function checkForExtensionUpdates(isManual = false) {
  if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.requestUpdateCheck) {
    return;
  }
  const now = Date.now();
  if (isManual && now - lastUpdateCheckTime < 60000) {
    return;
  }
  lastUpdateCheckTime = now;

  try {
    chrome.runtime.requestUpdateCheck((status, details) => {
      if (chrome.runtime.lastError) {
        return;
      }
      if (status === "update_available") {
        const ver = details && details.version ? details.version : "new";
        console.log("[PEC] Update check: new version available (" + ver + ")");
        logEvent("info", "Update available on server: v" + ver + ". Downloading package...");
      } else if (status === "throttled") {
        if (isManual) console.log("[PEC] Update check throttled by Chrome (rate limit)");
      } else if (status === "no_update") {
        if (isManual) console.log("[PEC] Update check: extension is up to date");
      }
    });
  } catch (e) {}
}

if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onUpdateAvailable) {
  chrome.runtime.onUpdateAvailable.addListener((details) => {
    const newVer = details && details.version ? details.version : "new";
    console.log("[PEC] Chrome downloaded new extension version:", newVer);
    logEvent("info", "Downloaded update version " + newVer + " from server, applying reload...");
    setTimeout(() => {
      try {
        if (chrome.runtime && chrome.runtime.reload) {
          chrome.runtime.reload();
        }
      } catch (e) {
        console.warn("[PEC] Update reload error:", e);
      }
    }, 200);
  });
}

if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    checkForExtensionUpdates(false);
  });
}

if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => {
    checkForExtensionUpdates(false);
  });
}

// Alarm handler: periodic sync + bypass expiry + periodic update check
let syncCycles = 0;
chrome.alarms.onAlarm.addListener(async (alarm) => {
  await restoreStartupState();
  if (alarm.name === ALARM_SYNC) {
    syncCycles++;
    if (syncCycles % Math.max(1, Math.round(60 / SYNC_INTERVAL_MIN)) === 0) {
      checkForExtensionUpdates(false);
    }
    getInstanceId().then((id) => {
      const ver = (chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest().version) || "1.0.0";
      announceToLocalApp(id, ver).catch(() => {});
    }).catch(() => {});
    syncWithServer(false, true).catch((e) => console.warn("[PEC] Periodic sync error:", e));
  } else if (alarm.name === ALARM_BYPASS_EXPIRE) {
    expireBypass();
  }
});

// Periodic Sync Alarm (interval from build config / GPO)
async function setupSyncAlarm() {
  try {
    if (typeof chrome !== "undefined" && chrome.alarms && chrome.alarms.get) {
      if (!(await chrome.alarms.get(ALARM_SYNC))) {
        chrome.alarms.create(ALARM_SYNC, { periodInMinutes: Math.max(1, SYNC_INTERVAL_MIN) });
      }
    }
  } catch (e) {}
}

async function initStartup() {
  await restoreStartupState();
  await setupSyncAlarm();

  // If the service worker was restarted mid-bypass, re-arm the expiry
  chrome.alarms.get(ALARM_BYPASS_EXPIRE, (alarm) => {
    if (!alarm && currentProxyState.bypassActive) {
      expireBypass();
    }
  });

  // Check for extension updates on initial startup
  checkForExtensionUpdates(false);

  // Initialize on service worker start
  applyWebRtcProtection();
  // SYNC-FREQ-P3: gated boot sync — MV3 tab listeners restart this worker on
  // almost every navigation; without the gate each restart ran a full server
  // sync (1-15s bursts after reinstall). The periodic alarm keeps its own
  // schedule and is not affected by this gate.
  runBootSyncIfDue();
  getInstanceId().then((id) => {
    const ver = (chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest().version) || "1.0.0";
    announceToLocalApp(id, ver).catch(() => {});
  }).catch(() => {});
}

initStartup();
`;

export function renderBackgroundJs(cfg: {
  defaultServerUrl?: string;
  defaultToken?: string;
  syncIntervalMinutes?: number;
  bypassAutoTimeoutMinutes?: number;
  badgeIndicator?: boolean;
  targetGroup?: string;
  defaultProxyId?: string;
  allowUserProxySwitch?: boolean;
  allowUserBypass?: boolean;
}, customSource?: string): string {
  const source = customSource || BACKGROUND_TEMPLATE;
  const envPublicBase = (process.env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, "");
  const serverBase = String(
    (cfg.defaultServerUrl && !cfg.defaultServerUrl.includes("update.example.com") ? cfg.defaultServerUrl : "") ||
    envPublicBase ||
    cfg.defaultServerUrl ||
    "https://update.example.com"
  ).replace(/\/+$/, "");
  const syncInterval = Math.max(1, Math.round(Number(cfg.syncIntervalMinutes) || 5));
  const bypassTimeout = Math.max(1, Math.round(Number(cfg.bypassAutoTimeoutMinutes) || 15));
  const badgeEnabled = cfg.badgeIndicator === false ? "false" : "true";
  const defaultProxyId = String(cfg.defaultProxyId || "");
  const allowSwitch = cfg.allowUserProxySwitch !== false ? "true" : "false";
  const allowBypass = cfg.allowUserBypass !== false ? "true" : "false";

  return source
    .replace(/"__PEC_SERVER_BASE__"/g, JSON.stringify(serverBase))
    .replace(/"__PEC_DEFAULT_TOKEN__"/g, JSON.stringify(String(cfg.defaultToken || "")))
    .replace(/\/\*\s*__PEC_SYNC_INTERVAL_MIN__\s*\*\/[^\n;]+/g, String(syncInterval))
    .replace(/\/\*\s*__PEC_BYPASS_TIMEOUT_MIN__\s*\*\/[^\n;]+/g, String(bypassTimeout))
    .replace(/\/\*\s*__PEC_BADGE_ENABLED__\s*\*\/[^\n;]+/g, String(badgeEnabled))
    .replace(/const SYNC_INTERVAL_MIN = [^;]+;/g, `const SYNC_INTERVAL_MIN = ${syncInterval};`)
    .replace(/const BYPASS_TIMEOUT_MIN = [^;]+;/g, `const BYPASS_TIMEOUT_MIN = ${bypassTimeout};`)
    .replace(/const BADGE_ENABLED = [^;]+;/g, `const BADGE_ENABLED = ${badgeEnabled};`)
    .replace(/"__PEC_TARGET_GROUP__"/g, JSON.stringify(String(cfg.targetGroup || "Default Fleet")))
    .replace(/"__PEC_DEFAULT_PROXY_ID__"/g, JSON.stringify(defaultProxyId))
    .replace(/\/\*\s*__PEC_ALLOW_USER_PROXY_SWITCH__\s*\*\/[^\n;]+/g, allowSwitch)
    .replace(/const DEFAULT_PROXY_ID = [^;]+;/g, `const DEFAULT_PROXY_ID = ${JSON.stringify(defaultProxyId)};`)
    .replace(/const ALLOW_USER_PROXY_SWITCH = [^;]+;/g, `const ALLOW_USER_PROXY_SWITCH = ${allowSwitch};`)
    .replace(/\/\*\s*__PEC_ALLOW_MANUAL_BYPASS__\s*\*\/[^\n;]+/g, allowBypass)
    .replace(/const PEC_ALLOW_MANUAL_BYPASS = [^;]+;/g, `const PEC_ALLOW_MANUAL_BYPASS = ${allowBypass};`);
}
