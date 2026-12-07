import "./loadEnv.js";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import dns from "node:dns";
import { createRequire } from "node:module";
import type { Agent } from "undici";

const requireCompat = typeof require === "function" ? require : createRequire(path.resolve("package.json"));
import { RotationConfig, RotationHistoryItem, Panel3xuiConfig } from "./types.js";
import { writeJsonAtomic, readJsonStore, restrictSecretFilePermissions } from "./jsonStore.js";
import { getCredsStorePath, get3xuiPanelsPath, getRotationConfigPath } from "./storage.js";
import { logger } from "./logger.js";
import { recordRotation } from "./metrics.js";

export { getCredsStorePath, get3xuiPanelsPath };

/**
 * Create the credentials store with a cryptographically random password if
 * it does not exist yet. Previously a hardcoded fallback password was baked
 * into two source locations.
 */
export function ensureCredsStore(storePath: string): { user: string; pass: string; updatedAt: string } {
  const creds = {
    user: "corp-user",
    pass: crypto.randomBytes(18).toString("base64url"),
    updatedAt: new Date().toISOString(),
  };
  atomicWriteCreds(storePath, creds);
  return creds;
}

export function readCurrentCreds(): { user: string; pass: string; updatedAt?: string } | null {
  const storePath = getCredsStorePath();
  try {
    if (fs.existsSync(storePath)) {
      const data = JSON.parse(fs.readFileSync(storePath, "utf-8"));
      if (data && typeof data.user === "string" && typeof data.pass === "string") {
        return data;
      }
    } else {
      // Auto-heal missing creds store (random password, never a hardcoded one)
      const defaultCreds = ensureCredsStore(storePath);
      logger.info(`[rotate] Auto-healed missing creds store at ${storePath}`);
      return defaultCreds;
    }
  } catch (err) {
    logger.error("[rotate] Error reading creds store:", err);
  }
  return null;
}

/**
 * Async variant for request hot paths (/creds, /api/sync, /api/status):
 * fs.promises keeps the event loop free while the store is read from disk.
 * The sync version above stays for startup and cold-path callers.
 */
export async function readCurrentCredsAsync(): Promise<{ user: string; pass: string; updatedAt?: string } | null> {
  const storePath = getCredsStorePath();
  try {
    const raw = await fs.promises.readFile(storePath, "utf-8");
    const data = JSON.parse(raw);
    if (data && typeof data.user === "string" && typeof data.pass === "string") {
      return data;
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      // Auto-heal missing creds store (rare; the sync write is fine here)
      const defaultCreds = ensureCredsStore(storePath);
      logger.info(`[rotate] Auto-healed missing creds store at ${storePath}`);
      return defaultCreds;
    }
    logger.error("[rotate] Error reading creds store:", err);
  }
  return null;
}

export function atomicWriteCreds(filePath: string, creds: { user: string; pass: string; updatedAt?: string }) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const withTimestamp = {
    ...creds,
    updatedAt: creds.updatedAt || new Date().toISOString(),
  };

  const tempFile = path.join(dir, `${path.basename(filePath)}.tmp.${crypto.randomBytes(4).toString("hex")}`);
  fs.writeFileSync(tempFile, JSON.stringify(withTimestamp, null, 2), { encoding: "utf-8", mode: 0o600 });
  fs.renameSync(tempFile, filePath);
}

/**
 * AUDIT-SRV-3: rotation local persistence with transient-failure retries.
 * Windows AV/indexer can hold the creds file (EPERM/EBUSY) for a moment —
 * failing the whole rotation over a retryable rename would desync the fleet
 * for no reason.
 */
export function atomicWriteCredsWithRetries(
  filePath: string,
  creds: { user: string; pass: string; updatedAt?: string },
  attempts = 3
): void {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      atomicWriteCreds(filePath, creds);
      return;
    } catch (err) {
      lastErr = err;
      logger.warn(`[rotate] Local creds store write attempt ${attempt}/${attempts} failed:`, err);
    }
  }
  throw lastErr;
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  if (
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname === "0:0:0:0:0:0:0:1" ||
    hostname === "::" ||
    hostname === "0.0.0.0"
  ) {
    return true;
  }
  if (hostname.startsWith("127.")) {
    return true;
  }

  // Handle IPv4-mapped IPv6 (e.g. "::ffff:127.0.0.1" or Node's normalized "::ffff:7f00:1")
  let cleanHost = hostname;
  if (cleanHost.startsWith("::ffff:") || cleanHost.startsWith("0:0:0:0:0:ffff:")) {
    const rest = cleanHost.replace(/^(?:0:0:0:0:0:ffff:|::ffff:)/, "");
    if (rest.includes(":")) {
      const parts = rest.split(":");
      if (parts.length === 2) {
        const n1 = parseInt(parts[0], 16);
        const n2 = parseInt(parts[1], 16);
        if (!isNaN(n1) && !isNaN(n2)) {
          cleanHost = `${(n1 >> 8) & 0xff}.${n1 & 0xff}.${(n2 >> 8) & 0xff}.${n2 & 0xff}`;
        }
      }
    } else if (rest.includes(".")) {
      cleanHost = rest;
    }
  }

  // Unique local IPv6 (fc00::/7) or link-local IPv6 (fe80::/10)
  if (/^f[cd][0-9a-f]{2}:/i.test(cleanHost) || /^fe[89ab][0-9a-f]:/i.test(cleanHost)) {
    return true;
  }

  const match = cleanHost.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (match) {
    const o1 = parseInt(match[1], 10);
    const o2 = parseInt(match[2], 10);
    const o3 = parseInt(match[3], 10);
    const o4 = parseInt(match[4], 10);
    if (o1 <= 255 && o2 <= 255 && o3 <= 255 && o4 <= 255) {
      return isPrivateOrReservedIpv4(o1, o2);
    }
  }

  // AUDIT-SEC-VERDICT (c): NAT64 translation literals (RFC 6052 well-known
  // 64:ff9b::/96 and RFC 8215 local-use 64:ff9b:1::/48) embed an IPv4 address
  // in their tail - e.g. 64:ff9b::7f00:1 is 127.0.0.1 and 64:ff9b::a9fe:a9fe is
  // the cloud metadata service. Without decoding, such literals sail past every
  // IPv4 and metadata check above.
  const nat64 = decodeNat64EmbeddedIpv4(cleanHost);
  if (nat64) {
    return isPrivateOrReservedIpv4(nat64[0], nat64[1]);
  }
  return false;
}

/** Single source of truth for private/reserved IPv4 verdicts (first two octets). */
function isPrivateOrReservedIpv4(o1: number, o2: number): boolean {
  if (o1 === 10) return true; // RFC1918
  if (o1 === 172 && o2 >= 16 && o2 <= 31) return true; // RFC1918
  if (o1 === 192 && o2 === 168) return true; // RFC1918
  if (o1 === 127) return true; // loopback
  if (o1 === 0) return true; // this-network
  if (o1 === 169 && o2 === 254) return true; // link-local (incl. metadata 169.254.169.254)
  if (o1 === 100 && o2 >= 64 && o2 <= 127) return true; // CGNAT RFC6598
  // AUDIT-SEC-VERDICT (c): reserved ranges reachable through translation
  // prefixes and absent from the historical list.
  if (o1 >= 224 && o1 <= 239) return true; // multicast 224.0.0.0/4
  if (o1 >= 240) return true; // reserved + broadcast 240.0.0.0/4
  if (o1 === 198 && o2 >= 18 && o2 <= 19) return true; // benchmarking 198.18.0.0/15
  return false;
}

/**
 * AUDIT-SEC-VERDICT (c): expand an IPv6 literal into 8 hextets and, when it
 * carries an embedded IPv4 (NAT64 well-known 64:ff9b::/96 or RFC 8215 local-use
 * 64:ff9b:1::/48), return that IPv4 octets for the private/reserved verdict.
 * Accepts hex tails (64:ff9b::7f00:1) and the RFC 6052 §2.2 textual dotted-quad
 * tails (64:ff9b::127.0.0.1, 64:ff9b:0:0:0:0:127.0.0.1). Returns null for
 * anything that is not a NAT64 literal.
 */
function decodeNat64EmbeddedIpv4(host: string): [number, number, number, number] | null {
  const lower = host.toLowerCase();
  const wellKnown = lower.startsWith("64:ff9b:");
  const localUse = lower.startsWith("64:ff9b:1:");
  if (!wellKnown && !localUse) return null;

  const groups = ((): number[] | null => {
    let hexBody = lower;
    // Convert a trailing dotted-quad tail (RFC 6052 §2.2) into two hextets
    // before splitting, so compressed and expanded forms both normalize.
    const tail = hexBody.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (tail) {
      const o = tail[2].split(".").map(Number);
      if (o.length !== 4 || o.some((x) => !Number.isInteger(x) || x > 255)) return null;
      hexBody = `${tail[1]}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
    }
    const halves = hexBody.split("::");
    if (halves.length > 2) return null;
    const left = halves[0] ? halves[0].split(":").filter((s) => s !== "") : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter((s) => s !== "") : [];
    const missing = 8 - left.length - right.length;
    if (halves.length === 1 && missing !== 0) return null;
    if (missing < 0) return null;
    const all = [...left, ...Array<string>(missing).fill("0"), ...right];
    const vals = all.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : -1));
    if (vals.some((v) => v < 0)) return null;
    return vals;
  })();
  if (!groups || groups.length !== 8) return null;

  // Well-known 64:ff9b::/96: prefix groups 0-5 fixed, IPv4 in groups 6-7.
  if (wellKnown && groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) {
    return [(groups[6] >> 8) & 0xff, groups[6] & 0xff, (groups[7] >> 8) & 0xff, groups[7] & 0xff];
  }
  // Local-use 64:ff9b:1::/48 (RFC 8215): prefix 0-2, u=0 (group 3),
  // IPv4 in groups 4-5, suffix groups 6-7 zero.
  if (
    localUse &&
    groups[0] === 0x0064 &&
    groups[1] === 0xff9b &&
    groups[2] === 0x0001 &&
    groups[3] === 0 &&
    groups[6] === 0 &&
    groups[7] === 0
  ) {
    return [(groups[4] >> 8) & 0xff, groups[4] & 0xff, (groups[5] >> 8) & 0xff, groups[5] & 0xff];
  }
  return null;
}

export function validateSafeEndpointUrl(urlStr: string): { valid: boolean; error?: string } {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { valid: false, error: "Only http:// or https:// protocol is permitted" };
    }
    // Node keeps IPv6 brackets in .hostname - strip them before matching.
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    // Block cloud metadata services and link-local addresses (SSRF guard)
    if (
      hostname === "169.254.169.254" ||
      hostname.startsWith("169.254.") ||
      hostname === "metadata.google.internal" ||
      hostname === "metadata.goog" ||
      hostname === "instance-data" ||
      // IPv6 forms of the same targets: AWS IMDSv1 endpoint and link-local
      hostname.startsWith("fd00:ec2:") ||
      hostname.startsWith("fe80:")
    ) {
      return { valid: false, error: "Access to cloud metadata endpoints is prohibited (SSRF prevention)" };
    }

    if (process.env.ALLOW_INTERNAL_PANEL !== "true" && isPrivateOrLoopbackHost(hostname)) {
      return {
        valid: false,
        error:
          "Access to loopback or private network endpoints is prohibited (SSRF prevention) — set ALLOW_INTERNAL_PANEL=true on the server to allow private-network panels (owner-only setting)",
      };
    }

    return { valid: true };
  } catch {
    return { valid: false, error: "Invalid URL format" };
  }
}

export interface EndpointValidationResult {
  valid: boolean;
  error?: string;
  /** DNS addresses verified during validation; consumed by SSRF TOCTOU pinning. */
  addresses?: Array<{ address: string; family: number }>;
}

/**
 * Asynchronous URL validation performing DNS IP resolution when ALLOW_INTERNAL_PANEL !== "true".
 * Blocks DNS rebinding attacks (e.g. *.nip.io resolving to 127.0.0.1 or RFC1918 addresses).
 * Returns the resolved addresses so callers can pin connections to them.
 */
export async function validateSafeEndpointUrlAsync(rawUrl: string): Promise<EndpointValidationResult> {
  const syncCheck = validateSafeEndpointUrl(rawUrl);
  if (!syncCheck.valid) return syncCheck;
  if (process.env.ALLOW_INTERNAL_PANEL === "true") return { valid: true };

  try {
    const parsed = new URL(rawUrl);
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    const lookupResult = await dns.promises.lookup(hostname, { all: true });
    for (const addr of lookupResult) {
      if (isPrivateOrLoopbackHost(addr.address)) {
        return {
          valid: false,
          error: `Hostname resolves to private address ${addr.address} (SSRF prevention) — set ALLOW_INTERNAL_PANEL=true on the server to allow private-network panels (owner-only setting)`,
        };
      }
    }
    return { valid: true, addresses: lookupResult };
  } catch (e: any) {
    return { valid: false, error: `DNS resolution failed: ${e?.message || e}` };
  }
}

let rotationInFlight = false;

export function isRotationInFlight(): boolean {
  return rotationInFlight;
}

export function setRotationInFlight(inFlight: boolean): void {
  rotationInFlight = inFlight;
}

/**
 * Panel fetches must never follow redirects: a 30x would silently send the
 * admin credentials (or an authorized request) to whatever target the panel
 * (or an attacker who controls it) points at. redirect:"manual" keeps the
 * 3xx response local; this helper turns it into a hard failure.
 */
function assertNoRedirect(res: Response, what: string): void {
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`${what}: panel returned redirect (${res.status}) - refused`);
  }
}

/**
 * Login to the 3x-ui panel, transparently supporting both generations:
 * - current panels issue a CSRF token (GET /csrf-token with the session
 *   cookie, then X-CSRF-Token on POST /login) - without it login is a bare 403;
 * - older panels accept a plain POST /login.
 * Returns the Cookie header value to authorize subsequent API calls.
 */

function resolveInsecureTls(panelUrl?: string, explicit?: boolean): boolean {
  if (explicit !== undefined) return Boolean(explicit);
  if (panelUrl) {
    try {
      const cleanUrl = panelUrl.replace(/\/+$/, "");
      const panelsFile = get3xuiPanelsPath();
      const list = readJsonStore<Panel3xuiConfig[]>(panelsFile) || [];
      const p = list.find((item) => item.panelUrl.replace(/\/+$/, "") === cleanUrl);
      if (p && p.insecureTls !== undefined) {
        return Boolean(p.insecureTls);
      }
    } catch {}
  }
  try {
    const rotConfigFile = getRotationConfigPath();
    if (fs.existsSync(rotConfigFile)) {
      const rotData = JSON.parse(fs.readFileSync(rotConfigFile, "utf-8"));
      if (rotData && rotData.insecureSkipVerify !== undefined) {
        return Boolean(rotData.insecureSkipVerify);
      }
    }
  } catch {}
  return false;
}

let CachedUndiciAgent: any = null;

function loadUndiciAgent(): any {
  try {
    if (!CachedUndiciAgent) {
      // Lazy load to prevent crashes if undici package is not installed in runtime
      const undiciMod = requireCompat("undici");
      CachedUndiciAgent = undiciMod?.Agent || null;
    }
    return CachedUndiciAgent;
  } catch (e: any) {
    logger.warn("[rotate] Unable to load undici.Agent:", e?.message || e);
    return null;
  }
}

/**
 * Build an undici Agent carrying the handler-bridge shim required by Node's
 * global fetch (older fetch handler API vs. newer dispatch handler API).
 */
function buildBridgedAgent(connectOpts: { rejectUnauthorized?: boolean; lookup?: any }): Agent | undefined {
  const AgentCtor = loadUndiciAgent();
  if (!AgentCtor) return undefined;
  const agent = new AgentCtor({ connect: connectOpts }) as Agent;
  const origDispatch = (agent as any).dispatch.bind(agent);
  (agent as any).dispatch = function (opts: any, handler: any) {
    if (handler && typeof handler.onResponseStart !== "function") {
      const bridged = Object.create(handler);
      bridged.onRequestStart = () => {};
      bridged.onResponseError = (_ctrl: any, err: any) => handler.onError?.(err);
      bridged.onResponseStart = (_ctrl: any, status: number, headers: any, statusText: string) =>
        handler.onHeaders?.(status, headers, () => {}, statusText);
      bridged.onResponseData = (_ctrl: any, chunk: any) => handler.onData?.(chunk);
      bridged.onResponseEnd = (_ctrl: any, trailers: any) => handler.onComplete?.(trailers);
      return origDispatch(opts, bridged);
    }
    return origDispatch(opts, handler);
  };
  return agent;
}

function getFetchDispatcher(insecureTls?: boolean): Agent | undefined {
  if (!insecureTls) return undefined;
  return buildBridgedAgent({ rejectUnauthorized: false });
}

/**
 * SSRF TOCTOU pinning (AUDIT-SEC-2): validateSafeEndpointUrlAsync resolves and
 * vets the hostname, but a subsequent plain fetch() re-resolves DNS at connect
 * time — a rebinding attacker flips the record between check and use and the
 * authenticated panel request lands on 127.0.0.1 / RFC1918. The pinned lookup
 * freezes name resolution to the addresses that were actually verified.
 */
export function makePinnedLookup(hostname: string, pinned: Array<{ address: string; family: number }>) {
  const target = String(hostname || "").toLowerCase();
  return function pinnedLookup(hostnameArg: string, options: any, callback: any) {
    let cb = callback;
    let opts = options;
    if (typeof opts === "function") {
      cb = opts;
      opts = {};
    }
    if (!pinned.length || String(hostnameArg || "").toLowerCase() !== target) {
      // Not the validated host (cannot happen inside panel flows) — normal DNS.
      return dns.lookup(hostnameArg, opts, cb);
    }
    const family = opts?.family ?? 0;
    const list = family === 4 || family === 6 ? pinned.filter((p) => p.family === family) : pinned;
    const serve = list.length ? list : pinned;
    if (opts?.all) {
      queueMicrotask(() => cb(null, serve.map((p) => ({ address: p.address, family: p.family }))));
    } else {
      queueMicrotask(() => cb(null, serve[0].address, serve[0].family));
    }
  };
}

export type SafeEndpointFetch = (url: string, init?: RequestInit) => Promise<globalThis.Response>;

export interface SsrfFetchPlan {
  valid: boolean;
  error?: string;
  /** fetch whose connections are pinned to the DNS-verified addresses */
  fetch: SafeEndpointFetch;
  /** Release dispatcher resources once the response body has been consumed */
  close(): void;
}

const ssrfDisabledFetch: SafeEndpointFetch = () => Promise.reject(new Error("SSRF validation failed"));

/**
 * Validate a remote URL and return a fetch function immune to DNS rebinding
 * between validation and connection. Degrades to the legacy plain-fetch
 * behavior only when undici is unavailable (preserves the pre-audit exposure
 * rather than breaking panel management outright).
 */
export async function createSsrfPinnedFetch(rawUrl: string, opts?: { insecureTls?: boolean }): Promise<SsrfFetchPlan> {
  const cleanUrl = String(rawUrl || "").trim().replace(/\/+$/, "");
  const isInsecure = resolveInsecureTls(cleanUrl, opts?.insecureTls);

  const syncCheck = validateSafeEndpointUrl(cleanUrl);
  if (!syncCheck.valid) {
    return { valid: false, error: syncCheck.error, fetch: ssrfDisabledFetch, close: () => {} };
  }

  if (process.env.ALLOW_INTERNAL_PANEL === "true") {
    // Operator explicitly allowed private endpoints: no DNS validation ran and
    // there is nothing to pin — keep the insecure-dispatcher semantics.
    const dispatcher = getFetchDispatcher(isInsecure);
    return {
      valid: true,
      fetch: (url, init) => fetch(url, { ...init, ...(dispatcher ? { dispatcher } : {}) }),
      close: () => {},
    };
  }

  const check = await validateSafeEndpointUrlAsync(cleanUrl);
  if (!check.valid) {
    return { valid: false, error: check.error, fetch: ssrfDisabledFetch, close: () => {} };
  }

  const addresses = check.addresses || [];
  let pinnedHost = "";
  try {
    pinnedHost = new URL(cleanUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    pinnedHost = "";
  }
  const dispatcher =
    addresses.length > 0 && pinnedHost
      ? buildBridgedAgent({ rejectUnauthorized: !isInsecure, lookup: makePinnedLookup(pinnedHost, addresses) })
      : undefined;

  if (!dispatcher) {
    const fallback = getFetchDispatcher(isInsecure);
    return {
      valid: true,
      fetch: (url, init) => fetch(url, { ...init, ...(fallback ? { dispatcher: fallback } : {}) }),
      close: () => {},
    };
  }

  logger.info(`[rotate] SSRF DNS pinning active: ${pinnedHost} -> ${addresses.map((a) => a.address).join(", ")}`);
  return {
    valid: true,
    fetch: (url, init) => fetch(url, { ...init, ...(dispatcher ? { dispatcher } : {}) }),
    close: () => {
      try {
        (dispatcher as any).close?.();
      } catch {}
    },
  };
}

async function panelLogin(
  panel: string,
  username: string,
  password: string,
  timeoutMs: number,
  panelFetch: SafeEndpointFetch
): Promise<{ cookie: string; csrfToken: string | null }> {
  let cookie = "";
  let csrfToken: string | null = null;

  // Newer panels: obtain the session cookie + CSRF token first.
  // Network failures throw immediately (no point retrying /login on an unreachable host).
  // HTTP non-200 responses (e.g. 404 on older panels without CSRF) fall through to plain login.
  const csrfRes = await panelFetch(`${panel}/csrf-token`, {
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  assertNoRedirect(csrfRes, "csrf-token");
  if (csrfRes.ok) {
    cookie = csrfRes.headers.get("set-cookie") || "";
    const data = (await csrfRes.json().catch(() => null)) as { obj?: string } | null;
    if (data && typeof data.obj === "string" && data.obj) {
      csrfToken = data.obj;
    }
  }

  const loginRes = await panelFetch(`${panel}/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(csrfToken ? { "X-CSRF-Token": csrfToken } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: JSON.stringify({ username, password }),
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  assertNoRedirect(loginRes, "login");

  if (!loginRes.ok) {
    throw new Error(`3x-ui login failed: HTTP ${loginRes.status}`);
  }

  const freshCookie = loginRes.headers.get("set-cookie");
  const mergedCookie = mergeCookies(cookie, freshCookie);
  const loginData = await loginRes.json().catch(() => ({}));
  if (loginData && loginData.success === false) {
    throw new Error(`3x-ui login rejected: ${loginData.msg || "Invalid credentials"}`);
  }
  return { cookie: mergedCookie, csrfToken };
}

/** Combine a session cookie from the CSRF handshake with login Set-Cookies. */
function mergeCookies(base: string, fresh: string | null): string {
  const jar = new Map<string, string>();
  for (const raw of [base, fresh || ""]) {
    for (const part of raw.split(/,(?=[^;]+?=)/)) {
      const pair = part.split(";")[0].trim();
      const eq = pair.indexOf("=");
      if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

/** Auth headers for panel API calls (cookie + CSRF where the panel issued one). */
function panelApiHeaders(auth: { cookie: string; csrfToken: string | null }): Record<string, string> {
  return {
    ...(auth.cookie ? { Cookie: auth.cookie } : {}),
    ...(auth.csrfToken ? { "X-CSRF-Token": auth.csrfToken } : {}),
  };
}

/**
 * Look up an inbound by tag or remark:
 * 1. Exact or trimmed match by tag
 * 2. Exact or trimmed match by remark
 * 3. Case-insensitive match by tag
 * 4. Case-insensitive match by remark
 */
export function findInboundByTagOrRemark(inbounds: any[], target: string): any | undefined {
  if (!Array.isArray(inbounds) || typeof target !== "string") return undefined;
  const t = target.trim();
  if (!t) return undefined;
  const tLower = t.toLowerCase();

  // 1. Exact or trimmed match by tag
  let found = inbounds.find((i) => i && typeof i.tag === "string" && i.tag.trim() === t);
  if (found) return found;

  // 2. Exact or trimmed match by remark
  found = inbounds.find((i) => i && typeof i.remark === "string" && i.remark.trim() === t);
  if (found) return found;

  // 3. Case-insensitive match by tag
  found = inbounds.find((i) => i && typeof i.tag === "string" && i.tag.trim().toLowerCase() === tLower);
  if (found) return found;

  // 4. Case-insensitive match by remark
  found = inbounds.find((i) => i && typeof i.remark === "string" && i.remark.trim().toLowerCase() === tLower);
  return found;
}

export async function sync3xuiInboundByTag(params: {
  panelUrl: string;
  adminUser: string;
  adminPass: string;
  tag: string;
  targetUsername?: string;
  rotatePassword?: boolean;
  timeoutSec?: number;
  insecureTls?: boolean;
}): Promise<{
  ok: boolean;
  inboundId?: number;
  tag?: string;
  remark?: string;
  protocol?: "socks5" | "http" | "https";
  port?: number;
  username?: string;
  password?: string;
  message: string;
}> {
  const ssrf = await createSsrfPinnedFetch(params.panelUrl, { insecureTls: params.insecureTls });
  if (!ssrf.valid) {
    return { ok: false, message: `SSRF Security Check Failed: ${ssrf.error}` };
  }

  const panel = params.panelUrl.replace(/\/+$/, "");
  const timeoutMs = (params.timeoutSec || 10) * 1000;

  try {
    const auth = await panelLogin(panel, params.adminUser, params.adminPass, timeoutMs, ssrf.fetch);

    // Fetch inbounds
    const inboundsRes = await ssrf.fetch(`${panel}/panel/api/inbounds/list`, {
      headers: panelApiHeaders(auth),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    assertNoRedirect(inboundsRes, "inbounds list");
    if (!inboundsRes.ok) {
      return { ok: false, message: `Failed to list inbounds: HTTP ${inboundsRes.status}` };
    }

    const inboundsData = await inboundsRes.json();
    const inbounds: Array<{
      id: number;
      tag?: string;
      remark?: string;
      protocol?: string;
      port?: number;
      settings?: string | Record<string, unknown>;
      streamSettings?: string | Record<string, unknown>;
    }> = inboundsData.obj || [];

    const target = findInboundByTagOrRemark(inbounds, params.tag);
    if (!target) {
      return { ok: false, message: `Inbound with tag '${params.tag}' not found` };
    }

    // Parse settings
    let settings: any = {};
    if (typeof target.settings === "string") {
      try {
        settings = JSON.parse(target.settings);
      } catch {
        settings = {};
      }
    } else if (typeof target.settings === "object" && target.settings !== null) {
      settings = target.settings;
    }

    const accounts = Array.isArray(settings.accounts) ? settings.accounts : [];
    let targetAccountIdx = 0;
    if (params.targetUsername && accounts.length > 0) {
      const idx = accounts.findIndex((a: any) => a && a.user === params.targetUsername);
      if (idx !== -1) {
        targetAccountIdx = idx;
      }
    }
    const targetAccount = accounts[targetAccountIdx];
    const user = targetAccount?.user;
    const pass = targetAccount?.pass;

    // Protocol mapping
    let streamSettings: any = {};
    if (typeof target.streamSettings === "string") {
      try {
        streamSettings = JSON.parse(target.streamSettings);
      } catch {
        streamSettings = {};
      }
    } else if (typeof target.streamSettings === "object" && target.streamSettings !== null) {
      streamSettings = target.streamSettings;
    }

    let protocol: "socks5" | "http" | "https" = "socks5";
    if (streamSettings?.security === "tls") {
      protocol = "https";
    } else if (target.protocol === "socks") {
      protocol = "socks5";
    } else if (target.protocol === "http") {
      protocol = "http";
    } else if (target.protocol === "socks5" || target.protocol === "https") {
      protocol = target.protocol;
    } else {
      protocol = "socks5";
    }

    if (params.rotatePassword) {
      if (!accounts || accounts.length === 0) {
        return { ok: false, message: "Inbound has no accounts" };
      }

      const newPassword = crypto.randomBytes(18).toString("base64url");
      settings.accounts[targetAccountIdx].pass = newPassword;
      target.settings = typeof target.settings === "string" ? JSON.stringify(settings) : settings;

      const updateRes = await ssrf.fetch(`${panel}/panel/api/inbounds/update/${target.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...panelApiHeaders(auth) },
        body: JSON.stringify(target),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      assertNoRedirect(updateRes, "inbound update");

      if (!updateRes.ok) {
        return { ok: false, message: `3x-ui inbound update failed: HTTP ${updateRes.status}` };
      }

      const updateData = await updateRes.json().catch(() => ({}));
      if (updateData && updateData.success === false) {
        return { ok: false, message: `3x-ui inbound update rejected: ${updateData.msg || "Unknown error"}` };
      }

      return {
        ok: true,
        inboundId: target.id,
        tag: target.tag,
        remark: target.remark,
        protocol,
        port: target.port,
        username: user,
        password: newPassword,
        message: "Rotated successfully",
      };
    }

    return {
      ok: true,
      inboundId: target.id,
      tag: target.tag,
      remark: target.remark,
      protocol,
      port: target.port,
      username: user,
      password: pass,
      message: "Inbound fetched successfully",
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, message: msg };
  } finally {
    ssrf.close();
  }
}

export async function test3xuiConnection(config: {
  panelUrl: string;
  adminUser: string;
  adminPass: string;
  inboundRemark?: string;
  inboundTag?: string;
  timeoutSec?: number;
  insecureTls?: boolean;
}): Promise<{ ok: boolean; message: string; inboundFound?: boolean; inboundId?: number }> {
  const ssrf = await createSsrfPinnedFetch(config.panelUrl, { insecureTls: config.insecureTls });
  if (!ssrf.valid) {
    return { ok: false, message: `SSRF Security Check Failed: ${ssrf.error}` };
  }

  const panel = config.panelUrl.replace(/\/+$/, "");
  const timeoutMs = (config.timeoutSec || 8) * 1000;

  try {
    const auth = await panelLogin(panel, config.adminUser, config.adminPass, timeoutMs, ssrf.fetch);

    // Check inbounds list
    const inboundsRes = await ssrf.fetch(`${panel}/panel/api/inbounds/list`, {
      headers: panelApiHeaders(auth),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    assertNoRedirect(inboundsRes, "inbounds list");
    if (!inboundsRes.ok) {
      return { ok: false, message: `Failed to list inbounds: HTTP ${inboundsRes.status}` };
    }

    const inboundsData = await inboundsRes.json();
    const inbounds: Array<{ id: number; tag?: string; remark?: string; protocol?: string }> = inboundsData.obj || [];

    let target = undefined;
    const targetTag = config.inboundTag?.trim();
    const targetRemark = config.inboundRemark?.trim();

    if (targetTag) {
      target = findInboundByTagOrRemark(inbounds, targetTag);
    }
    if (!target && targetRemark) {
      target = findInboundByTagOrRemark(inbounds, targetRemark);
    }

    if (!target) {
      const searchKey = targetTag || targetRemark || "";
      const label = targetTag ? `tag/remark "${searchKey}"` : `remark "${searchKey}"`;
      return {
        ok: true,
        inboundFound: false,
        message: `Connected successfully, but inbound with ${label} was not found (found ${inbounds.length} inbounds).`,
      };
    }

    const displayName = target.remark || target.tag || String(target.id);
    return {
      ok: true,
      inboundFound: true,
      inboundId: target.id,
      message: `Connected successfully to 3x-ui! Found inbound "${displayName}" (id: ${target.id}, protocol: ${target.protocol || "http"}).`,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, message: `Connection failed: ${msg}` };
  } finally {
    ssrf.close();
  }
}

export async function executeRotation(customConfig?: Partial<RotationConfig>): Promise<RotationHistoryItem> {
  rotationInFlight = true;
  try {
    return await doExecuteRotation(customConfig);
  } finally {
    rotationInFlight = false;
  }
}

async function doExecuteRotation(customConfig?: Partial<RotationConfig>): Promise<RotationHistoryItem> {
  let panel = customConfig?.panelUrl || process.env.XUI_PANEL_URL;
  let xuiUser = customConfig?.adminUser || process.env.XUI_ADMIN_USER;
  let xuiPass = customConfig?.adminPass || process.env.XUI_ADMIN_PASS;
  const inboundTag = customConfig?.inboundTag || process.env.XUI_INBOUND_TAG;
  const inboundRemark = customConfig?.inboundRemark || process.env.XUI_INBOUND_REMARK || "squid-in";
  let targetTag = inboundTag || inboundRemark;
  let targetProxyId: string | undefined = undefined;
  let activeProxy: any = undefined;

  try {
    const { getActiveProxy } = await import("./proxies.js");
    activeProxy = getActiveProxy();
    if (activeProxy && activeProxy.type === "3x-ui") {
      targetProxyId = activeProxy.id;
      if (activeProxy.tag) targetTag = activeProxy.tag;
      if (activeProxy.panelId && (!panel || panel.includes("3xui-host"))) {
        const p = get3xuiPanelById(activeProxy.panelId);
        if (p) {
          panel = p.panelUrl;
          xuiUser = p.adminUser;
          xuiPass = p.adminPass;
        }
      }
    }
  } catch {}

  const timeoutMs = 10000;
  const credsStorePath = getCredsStorePath();

  // Multi-server 3x-ui rotation: rotate only panels where rotationEnabled === true
  const enabledPanels = getAll3xuiPanels(false).filter((p) => p.rotationEnabled);
  if (enabledPanels.length > 0) {
    let primaryUser = "corp-user";
    let primaryPass = "";
    for (const p of enabledPanels) {
      const pTag = p.targetRemark || targetTag || "squid-in";
      const syncResult = await sync3xuiInboundByTag({
        panelUrl: p.panelUrl,
        adminUser: p.adminUser,
        adminPass: p.adminPass,
        tag: pTag,
        targetUsername: activeProxy?.username,
        rotatePassword: true,
        timeoutSec: Math.floor(timeoutMs / 1000),
        insecureTls: p.insecureTls,
      });

      if (!syncResult.ok) {
        recordRotation("3x-ui", "failure");
        throw new Error(`3x-ui rotation failed on panel '${p.name || p.id}': ${syncResult.message}`);
      }

      primaryUser = syncResult.username || primaryUser;
      primaryPass = syncResult.password!;

      try {
        const { getAllProxies, updateProxy } = await import("./proxies.js");
        const matchingProxy = getAllProxies(false).find(
          (px) => px.type === "3x-ui" && (px.panelId === p.id || px.host === new URL(p.panelUrl).hostname)
        );
        if (matchingProxy) {
          updateProxy(matchingProxy.id, {
            password: primaryPass,
            username: primaryUser,
            lastSync: new Date().toISOString(),
          });
        }
      } catch (_) {}
    }

    atomicWriteCredsWithRetries(credsStorePath, { user: primaryUser, pass: primaryPass });
    recordRotation("3x-ui", "success");
    return {
      id: crypto.randomBytes(4).toString("hex"),
      timestamp: new Date().toISOString(),
      source: "3x-ui",
      user: primaryUser,
      success: true,
    };
  }

  // 3x-ui mode: only when the panel is explicitly configured (non-placeholder).
  const panelConfigured = Boolean(
    panel && xuiUser && xuiPass && !panel.includes("3xui-host") && panel.startsWith("http")
  );

  if (panelConfigured) {
    // SECURITY / OPERATIONS: no silent fallback. If the panel is configured,
    // a failed panel update must NOT write a new local password - that would
    // desynchronize every extension in the fleet (local store rotated, panel
    // inbound still on the old password) while history reported success.
    const panelUrl = panel as string;
    let failureReason = "";

    try {
      const syncResult = await sync3xuiInboundByTag({
        panelUrl,
        adminUser: xuiUser as string,
        adminPass: xuiPass as string,
        tag: targetTag,
        targetUsername: activeProxy?.username,
        rotatePassword: true,
        timeoutSec: Math.floor(timeoutMs / 1000),
        insecureTls: customConfig?.insecureSkipVerify,
      });

      if (!syncResult.ok) {
        throw new Error(syncResult.message);
      }

      const username = syncResult.username || "corp-user";
      const newPassword = syncResult.password!;

      // AUDIT-SRV-3: the panel inbound has ALREADY accepted the new password
      // at this point. Local failures below are a fleet DESYNC and must be
      // reported honestly — not as "credentials were NOT changed" (they were)
      // and not as a silent success either.
      let localDesync: string | undefined;
      try {
        atomicWriteCredsWithRetries(credsStorePath, { user: username, pass: newPassword });
      } catch (credsErr: unknown) {
        localDesync = `local creds store not updated after ${credsErr}`;
      }

      if (!localDesync) {
        try {
          const { getActiveProxy, updateProxy } = await import("./proxies.js");
          const activeProxy = getActiveProxy();
          const idToUpdate = targetProxyId || (activeProxy && activeProxy.type === "3x-ui" ? activeProxy.id : undefined);
          if (idToUpdate) {
            updateProxy(idToUpdate, {
              password: newPassword,
              lastSync: new Date().toISOString(),
            });
          }
        } catch (proxyErr: unknown) {
          localDesync = `proxy registry not synced after ${proxyErr}`;
        }
      }

      if (localDesync) {
        recordRotation("3x-ui", "failure");
        logger.error(
          `[rotate] 3x-ui panel rotated the inbound password, but ${localDesync}. ` +
            `FLEET DESYNC: extensions will fail auth against the panel user '${username}'. Re-run the rotation or reconcile manually.`
        );
        return {
          id: crypto.randomBytes(4).toString("hex"),
          timestamp: new Date().toISOString(),
          source: "3x-ui",
          user: username,
          success: false,
          error: `3x-ui panel password was rotated, but ${localDesync}. Fleet credentials are DESYNCED - re-run the rotation or reconcile manually.`,
        };
      }

      recordRotation("3x-ui", "success");
      return {
        id: crypto.randomBytes(4).toString("hex"),
        timestamp: new Date().toISOString(),
        source: "3x-ui",
        user: username,
        success: true,
      };
    } catch (err: unknown) {
      recordRotation("3x-ui", "failure");
      failureReason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `3x-ui rotation failed; credentials were NOT changed to avoid desynchronizing the fleet. Fix the panel connection, then retry. Original error: ${failureReason}`
      );
    }
  }

  // Standalone mode: panel intentionally not configured - rotate the local
  // store only. This is a deliberate deployment mode, not an error fallback.
  let currentUsername = "corp-user";
  try {
    const existing = readCurrentCreds();
    if (existing?.user) {
      currentUsername = existing.user;
    }
  } catch {}

  const newPassword = crypto.randomBytes(18).toString("base64url");
  atomicWriteCredsWithRetries(credsStorePath, { user: currentUsername, pass: newPassword });

  recordRotation("standalone", "success");
  return {
    id: crypto.randomBytes(4).toString("hex"),
    timestamp: new Date().toISOString(),
    source: "standalone-atomic",
    user: currentUsername,
    success: true,
  };
}

// ==================== 3X-UI MULTI-PANEL REGISTRY ====================

function autoMigratePanelsIfNeeded(): void {
  const panelsFile = get3xuiPanelsPath();
  if (fs.existsSync(panelsFile)) return;

  const panels: Panel3xuiConfig[] = [];
  try {
    const rotConfigFile = getRotationConfigPath();
    if (fs.existsSync(rotConfigFile)) {
      const rotData = JSON.parse(fs.readFileSync(rotConfigFile, "utf-8"));
      if (
        rotData &&
        rotData.panelUrl &&
        typeof rotData.panelUrl === "string" &&
        rotData.panelUrl.startsWith("http") &&
        !rotData.panelUrl.includes("3xui-host")
      ) {
        panels.push({
          id: "panel_default",
          name: "Primary 3x-ui Panel",
          panelUrl: rotData.panelUrl.replace(/\/+$/, ""),
          adminUser: rotData.adminUser || "admin",
          adminPass: rotData.adminPass || "",
          insecureTls: Boolean(rotData.insecureSkipVerify),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      }
    }
  } catch (err) {
    logger.warn("[rotate] Auto-migration of legacy 3x-ui panel failed:", err);
  }

  writeJsonAtomic(panelsFile, panels);
}

export function getAll3xuiPanels(maskPasswords = false): Panel3xuiConfig[] {
  autoMigratePanelsIfNeeded();
  const list = readJsonStore<Panel3xuiConfig[]>(get3xuiPanelsPath()) || [];
  return list.map((panel) => ({
    ...panel,
    adminPass: maskPasswords ? (panel.adminPass ? "••••••••" : "") : panel.adminPass,
  }));
}

export function get3xuiPanelById(id: string): Panel3xuiConfig | undefined {
  autoMigratePanelsIfNeeded();
  const list = readJsonStore<Panel3xuiConfig[]>(get3xuiPanelsPath()) || [];
  const found = list.find((p) => p.id === id);
  return found ? { ...found } : undefined;
}

export function save3xuiPanel(
  panelData: Partial<Panel3xuiConfig> & { name: string; panelUrl: string; adminUser: string }
): Panel3xuiConfig {
  const urlCheck = validateSafeEndpointUrl(panelData.panelUrl);
  if (!urlCheck.valid) {
    throw new Error(`SSRF Security Check Failed: ${urlCheck.error}`);
  }

  autoMigratePanelsIfNeeded();
  const panelsFile = get3xuiPanelsPath();
  const list = readJsonStore<Panel3xuiConfig[]>(panelsFile) || [];
  const cleanUrl = panelData.panelUrl.trim().replace(/\/+$/, "");

  let savedPanel: Panel3xuiConfig;
  const now = new Date().toISOString();

  if (panelData.id) {
    const existingIndex = list.findIndex((p) => p.id === panelData.id);
    if (existingIndex !== -1) {
      const existing = list[existingIndex];
      const shouldKeepPass =
        panelData.adminPass === undefined ||
        panelData.adminPass === "" ||
        panelData.adminPass === "••••••••" ||
        panelData.adminPass === "********";

      savedPanel = {
        ...existing,
        name: panelData.name.trim(),
        panelUrl: cleanUrl,
        adminUser: panelData.adminUser.trim(),
        adminPass: shouldKeepPass ? existing.adminPass : (panelData.adminPass?.trim() || existing.adminPass),
        insecureTls: panelData.insecureTls !== undefined ? panelData.insecureTls : existing.insecureTls,
        rotationEnabled: panelData.rotationEnabled !== undefined ? Boolean(panelData.rotationEnabled) : Boolean(existing.rotationEnabled),
        targetRemark: panelData.targetRemark !== undefined ? String(panelData.targetRemark).trim() : (existing.targetRemark || ""),
        rotationIntervalMinutes: typeof panelData.rotationIntervalMinutes === "number" ? panelData.rotationIntervalMinutes : existing.rotationIntervalMinutes,
        updatedAt: now,
      };
      list[existingIndex] = savedPanel;
    } else {
      savedPanel = {
        id: panelData.id,
        name: panelData.name.trim(),
        panelUrl: cleanUrl,
        adminUser: panelData.adminUser.trim(),
        adminPass: panelData.adminPass || "",
        insecureTls: Boolean(panelData.insecureTls),
        rotationEnabled: Boolean(panelData.rotationEnabled),
        targetRemark: panelData.targetRemark ? String(panelData.targetRemark).trim() : "",
        rotationIntervalMinutes: typeof panelData.rotationIntervalMinutes === "number" ? panelData.rotationIntervalMinutes : undefined,
        createdAt: now,
        updatedAt: now,
      };
      list.push(savedPanel);
    }
  } else {
    const newId = `panel_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    savedPanel = {
      id: newId,
      name: panelData.name.trim(),
      panelUrl: cleanUrl,
      adminUser: panelData.adminUser.trim(),
      adminPass: panelData.adminPass || "",
      insecureTls: Boolean(panelData.insecureTls),
      rotationEnabled: Boolean(panelData.rotationEnabled),
      targetRemark: panelData.targetRemark ? String(panelData.targetRemark).trim() : "",
      rotationIntervalMinutes: typeof panelData.rotationIntervalMinutes === "number" ? panelData.rotationIntervalMinutes : undefined,
      createdAt: now,
      updatedAt: now,
    };
    list.push(savedPanel);
  }

  writeJsonAtomic(panelsFile, list);
  // AUDIT-SRV-P3: panel admin credentials live here - strip Windows ACE
  // inheritance so the store is not readable through inherited grants.
  restrictSecretFilePermissions(panelsFile);
  return savedPanel;
}

export function delete3xuiPanel(id: string): boolean {
  autoMigratePanelsIfNeeded();
  const panelsFile = get3xuiPanelsPath();
  const list = readJsonStore<Panel3xuiConfig[]>(panelsFile) || [];
  const initialLength = list.length;
  const filtered = list.filter((p) => p.id !== id);
  if (filtered.length !== initialLength) {
    writeJsonAtomic(panelsFile, filtered);
    restrictSecretFilePermissions(panelsFile);
    return true;
  }
  return false;
}

export async function fetch3xuiInbounds(
  configOrId: { panelUrl: string; adminUser: string; adminPass: string; timeoutSec?: number; insecureTls?: boolean } | string
): Promise<Array<any>> {
  let targetConfig: { panelUrl: string; adminUser: string; adminPass: string; timeoutSec?: number; insecureTls?: boolean };

  if (typeof configOrId === "string") {
    const p = get3xuiPanelById(configOrId);
    if (!p) throw new Error(`3x-ui panel with ID '${configOrId}' not found`);
    targetConfig = {
      panelUrl: p.panelUrl,
      adminUser: p.adminUser,
      adminPass: p.adminPass,
      timeoutSec: 10,
      insecureTls: p.insecureTls,
    };
  } else {
    targetConfig = configOrId;
  }

  const ssrf = await createSsrfPinnedFetch(targetConfig.panelUrl, { insecureTls: targetConfig.insecureTls });
  if (!ssrf.valid) {
    throw new Error(`SSRF Security Check Failed: ${ssrf.error}`);
  }

  const panel = targetConfig.panelUrl.replace(/\/+$/, "");
  const timeoutMs = (targetConfig.timeoutSec || 10) * 1000;

  try {
    const auth = await panelLogin(panel, targetConfig.adminUser, targetConfig.adminPass, timeoutMs, ssrf.fetch);
    const inboundsRes = await ssrf.fetch(`${panel}/panel/api/inbounds/list`, {
      headers: panelApiHeaders(auth),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    assertNoRedirect(inboundsRes, "inbounds list");
    if (!inboundsRes.ok) {
      throw new Error(`Failed to list inbounds: HTTP ${inboundsRes.status}`);
    }

    const inboundsData = await inboundsRes.json();
    return inboundsData.obj || [];
  } finally {
    ssrf.close();
  }
}

