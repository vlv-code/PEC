import "./loadEnv.js";
import fs from "node:fs";
import { ProxyConfiguration, ExtensionInstance, DesktopInstance } from "./types.js";
import { resolveProfileForInstance, getProfileById } from "./routing.js";
import { writeJsonAtomic, readJsonStore } from "./jsonStore.js";
import { getProxyConfigPath, getInstancesMetaPath } from "./storage.js";
import { getActiveProxy, getProxyById } from "./proxies.js";
import { logger } from "./logger.js";

const CONFIG_PATH = getProxyConfigPath();
const INSTANCES_META_PATH = getInstancesMetaPath();

const DEFAULT_CONFIG: ProxyConfiguration = {
  enabled: true,
  protocol: "http",
  host: process.env.PROXY_HOST || "10.0.0.1",
  port: parseInt(process.env.PROXY_PORT || "10809", 10),
  bypassList: ["<local>", "127.0.0.1", "localhost", "*.corp.local"],
  pacScript: "",
  pacUrl: "/proxy.pac",
  syncIntervalMs: 5 * 60 * 1000, // 5 minutes
  killSwitch: false,
  routingMode: "pac",
  updatedAt: new Date().toISOString(),
};

let currentConfig: ProxyConfiguration = { ...DEFAULT_CONFIG };

// Load persistent configuration if available
try {
  if (fs.existsSync(CONFIG_PATH)) {
    const raw = fs.readFileSync(CONFIG_PATH, "utf-8");
    currentConfig = { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
    if (!currentConfig.routingMode) {
      currentConfig.routingMode = "pac";
    }
  }
} catch (e) {
  logger.warn("[instances] Failed to read proxy_config.json, using defaults:", e);
}

export function getProxyConfig(): ProxyConfiguration {
  try {
    const active = getActiveProxy();
    if (active) {
      return {
        ...currentConfig,
        protocol: active.protocol,
        host: active.host,
        port: active.port,
      };
    }
  } catch {
    // If store is unreadable or during circular bootstrap, fall back to currentConfig
  }
  return { ...currentConfig };
}

export function updateProxyConfig(updates: Partial<ProxyConfiguration>): ProxyConfiguration {
  if (updates.routingMode !== undefined) {
    if (updates.routingMode !== "pac" && updates.routingMode !== "fixed") {
      throw new Error("Invalid routingMode: must be 'pac' or 'fixed'");
    }
  }

  if (updates.host !== undefined) {
    const cleanHost = String(updates.host).trim();
    if (!/^[a-zA-Z0-9.-]+$/.test(cleanHost)) {
      throw new Error("Invalid host format: only hostname or IP address without special characters allowed");
    }
    updates.host = cleanHost;
  }

  if (updates.port !== undefined) {
    const portNum = parseInt(String(updates.port), 10);
    if (isNaN(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error("Invalid port number: must be an integer between 1 and 65535");
    }
    updates.port = portNum;
  }

  currentConfig = {
    ...currentConfig,
    ...updates,
    updatedAt: new Date().toISOString(),
  };

  try {
    writeJsonAtomic(CONFIG_PATH, currentConfig);
  } catch (err) {
    logger.error("[instances] Failed to persist proxy config:", err);
  }

  return { ...currentConfig };
}

// In-memory instances registry (key: instanceId) with max capacity limit.
// A JS Map iterates in insertion order, so re-inserting on every heartbeat
// gives true O(1) LRU eviction (previously an O(n) scan over 2000 records
// ran on every registration once the cap was hit).
const MAX_INSTANCES = 2000;
export const MAX_PERSISTENT_META = 5000;
const instancesMap = new Map<string, ExtensionInstance>();

/**
 * Validate an instance ID before it is used as an object key or Map key.
 * Blocks prototype-pollution vectors (__proto__/constructor/prototype) and
 * caps the length; anything invalid is rejected loudly.
 */
export function isSafeInstanceId(instanceId: unknown): boolean {
  if (typeof instanceId !== "string") return false;
  const clean = instanceId.trim();
  if (!clean || !/^[a-zA-Z0-9_\-\.]{1,128}$/.test(clean) || clean === "." || clean === "..") {
    return false;
  }

  if (
    clean === "__proto__" ||
    clean === "constructor" ||
    clean === "prototype" ||
    clean in Object.prototype
  ) {
    return false;
  }
  return true;
}

export function assertSafeInstanceId(instanceId: string): string {
  const clean = String(instanceId || "").trim();
  if (!clean || !/^[a-zA-Z0-9_\-\.]{1,128}$/.test(clean) || clean === "." || clean === "..") {
    throw new Error("Invalid instanceId");
  }

  if (
    clean === "__proto__" ||
    clean === "constructor" ||
    clean === "prototype" ||
    clean in Object.prototype
  ) {
    throw new Error("Forbidden instanceId");
  }
  return clean;
}

function isUnsafeObjectId(id: string): boolean {
  return (
    id === "__proto__" ||
    id === "constructor" ||
    id === "prototype" ||
    id in Object.prototype
  );
}

// Load persistent instance assignments (group & assigned profile, token enrollment, desktop pairing)
let persistentMeta: Record<
  string,
  {
    group?: string;
    assignedProfileId?: string;
    assignedProxyId?: string;
    tokenHash?: string;
    enrolledAt?: string;
    revoked?: boolean;
    revokedReason?: string;
    username?: string;
    domainUser?: string;
    isLegacy?: boolean;
    legacy?: boolean;
    pairedAppId?: string;
    pairedHostname?: string;
    verifiedByApp?: boolean;
    lastSeen?: number;
    /** APP-REPAIR-POLICY: epoch-ms timestamps of re-pair events (cap window). */
    repairs?: number[];
  }
> = Object.create(null);
if (fs.existsSync(INSTANCES_META_PATH)) {
  // AUDIT-SRV-1: a torn instances_meta.json used to silently reset to defaults,
  // resurrecting revoked instances (revoked flags / token hashes lost) with no
  // trace. readJsonStore preserves the broken original as .corrupt-<timestamp>
  // for post-mortem; when the store is lost we must warn loudly instead.
  const loadedMeta = readJsonStore<typeof persistentMeta>(INSTANCES_META_PATH);
  if (loadedMeta && typeof loadedMeta === "object" && !Array.isArray(loadedMeta)) {
    persistentMeta = Object.assign(Object.create(null), persistentMeta, loadedMeta);
    delete (persistentMeta as any)["__proto__"];
    delete (persistentMeta as any)["constructor"];
    delete (persistentMeta as any)["prototype"];
  } else {
    logger.error(
      `[instances] SECURITY REGRESSION: ${INSTANCES_META_PATH} is unreadable; instances meta was reset to defaults — ` +
        "revoked flags, token enrollments and domain-user bindings are LOST. " +
        "The broken original is preserved with a .corrupt-<timestamp> suffix next to it. " +
        "Restore it manually or re-revoke affected instances immediately."
    );
  }
}

/**
 * Prune persistent metadata to MAX_PERSISTENT_META entries using FIFO eviction.
 */
export function prunePersistentMeta(): void {
  const keys = Object.keys(persistentMeta);
  if (keys.length > MAX_PERSISTENT_META) {
    keys.sort((a, b) => (persistentMeta[a]?.lastSeen || 0) - (persistentMeta[b]?.lastSeen || 0));
    const excess = keys.length - MAX_PERSISTENT_META;
    for (let i = 0; i < excess; i++) {
      delete persistentMeta[keys[i]];
    }
  }
}

function saveInstancesMeta() {
  prunePersistentMeta();
  try {
    writeJsonAtomic(INSTANCES_META_PATH, persistentMeta);
  } catch (e) {
    logger.error("[instances] Error saving instances meta:", e);
  }
}

/**
 * APP-REPAIR-POLICY R3 (lastSeen freshness): heartbeats write lastSeen to
 * MEMORY only; the disk copy lagged until some incidental save persisted it.
 * After a server restart a LIVE instance could therefore present a stale
 * on-disk lastSeen and become eligible for re-pair. Fix: refresh the disk
 * copy from the heartbeat path, throttled to at most one write per instance
 * per interval (write-amplification guard). In a fresh process the map is
 * empty, so the first heartbeat after a restart persists immediately.
 */
export const LASTSEEN_PERSIST_INTERVAL_MS = 5 * 60 * 1000;
const lastSeenPersistedAt = new Map<string, number>();
let lastSeenPersistIntervalMs = LASTSEEN_PERSIST_INTERVAL_MS;

export function _setLastSeenPersistIntervalForTesting(ms: number): void {
  lastSeenPersistIntervalMs = ms;
}

function maybePersistLastSeen(instanceId: string): void {
  const now = Date.now();
  const prev = lastSeenPersistedAt.get(instanceId) || 0;
  if (now - prev < lastSeenPersistIntervalMs) return;
  lastSeenPersistedAt.set(instanceId, now);
  saveInstancesMeta();
}

export function detectBrowser(userAgent?: string, clientBrowser?: string, instanceId?: string): string {
  if (clientBrowser && typeof clientBrowser === "string" && clientBrowser.trim()) {
    const b = clientBrowser.trim();
    const bl = b.toLowerCase();
    if (bl.includes("edge") || bl === "edg") return "Edge";
    if (bl.includes("yandex")) return "Yandex";
    if (bl.includes("opera") || bl === "opr") return "Opera";
    if (bl.includes("vivaldi")) return "Vivaldi";
    if (bl.includes("brave")) return "Brave";
    if (bl.includes("chrome")) return "Chrome";
    return b.slice(0, 32);
  }
  if (instanceId && typeof instanceId === "string") {
    const m = instanceId.match(/^inst_([a-zA-Z0-9]+)_/);
    if (m && m[1]) {
      const tag = m[1].toLowerCase();
      if (tag === "edge" || tag === "edg") return "Edge";
      if (tag === "chrome") return "Chrome";
      if (tag === "yandex") return "Yandex";
      if (tag === "opera" || tag === "opr") return "Opera";
      if (tag === "brave") return "Brave";
      if (tag === "vivaldi") return "Vivaldi";
    }
  }
  if (userAgent && typeof userAgent === "string") {
    if (/Edg\//i.test(userAgent)) return "Edge";
    if (/YaBrowser/i.test(userAgent)) return "Yandex";
    if (/OPR\//i.test(userAgent)) return "Opera";
    if (/Vivaldi/i.test(userAgent)) return "Vivaldi";
    if (/Brave/i.test(userAgent)) return "Brave";
    if (/Chrome\//i.test(userAgent)) return "Chrome";
    if (/Firefox\//i.test(userAgent)) return "Firefox";
  }
  return "Chrome";
}

export function registerHeartbeat(
  dataOrId: string | {
    instanceId: string;
    ip: string;
    version: string;
    extensionId?: string;
    userAgent?: string;
    browser?: string;
    activeProxyMode?: string;
    group?: string;
    domainUser?: string;
  },
  opts?: {
    ip: string;
    version: string;
    extensionId?: string;
    userAgent?: string;
    browser?: string;
    activeProxyMode?: string;
    group?: string;
    domainUser?: string;
  }
): ExtensionInstance {
  const data = typeof dataOrId === "string"
    ? { instanceId: dataOrId, ip: opts?.ip || "127.0.0.1", version: opts?.version || "1.0.0", ...opts }
    : dataOrId;
  const cleanId = assertSafeInstanceId(data.instanceId);

  // Memory exhaustion protection: evict the least-recently-active instance.
  // Insertion order == recency order because we re-insert on every heartbeat.
  if (instancesMap.size >= MAX_INSTANCES && !instancesMap.has(cleanId)) {
    const oldestKey = instancesMap.keys().next().value;
    if (oldestKey !== undefined) {
      instancesMap.delete(oldestKey);
    }
  }

  const existing = instancesMap.get(cleanId);
  const now = new Date().toISOString();
  const rawDomainUser = (data as any).domainUser ? String((data as any).domainUser).trim().slice(0, 128) : undefined;
  if (!persistentMeta[cleanId]) {
    persistentMeta[cleanId] = {};
  }
  if (rawDomainUser) {
    if (persistentMeta[cleanId].domainUser && persistentMeta[cleanId].domainUser.toLowerCase() !== rawDomainUser.toLowerCase()) {
      logger.warn(`[instances] Prevented domainUser overwrite for ${cleanId}: existing='${persistentMeta[cleanId].domainUser}', incoming='${rawDomainUser}'`);
    } else {
      const changed = persistentMeta[cleanId].domainUser !== rawDomainUser || !persistentMeta[cleanId].username || persistentMeta[cleanId].isLegacy !== false;
      persistentMeta[cleanId].domainUser = rawDomainUser;
      persistentMeta[cleanId].isLegacy = false;
      persistentMeta[cleanId].legacy = false;
      if (!persistentMeta[cleanId].username) {
        persistentMeta[cleanId].username = rawDomainUser;
      }
      if (changed) {
        saveInstancesMeta();
      }
    }
  } else {
    if (!persistentMeta[cleanId].domainUser) {
      if (!persistentMeta[cleanId].isLegacy) {
        persistentMeta[cleanId].isLegacy = true;
        persistentMeta[cleanId].legacy = true;
        saveInstancesMeta();
      }
    }
  }

  if (persistentMeta[cleanId]) {
    persistentMeta[cleanId].lastSeen = Date.now();
    maybePersistLastSeen(cleanId);
  }
  const meta = persistentMeta[cleanId] || {};

  const effectiveGroup = String(data.group || meta.group || existing?.group || "Default Fleet").slice(0, 64);
  const effectiveProfileId = meta.assignedProfileId || existing?.assignedProfileId;
  const resolvedProfile = effectiveProfileId
    ? getProfileById(effectiveProfileId)
    : resolveProfileForInstance(cleanId, effectiveGroup);

  const effectiveProxyId = meta.assignedProxyId !== undefined ? meta.assignedProxyId : existing?.assignedProxyId;
  let appliedProxyName: string | undefined = "По умолчанию";
  if (effectiveProxyId) {
    const node = getProxyById(effectiveProxyId);
    const hostPort = node && node.host ? (node.host.includes(":") && !node.host.startsWith("[") ? `[${node.host}]:${node.port}` : `${node.host}:${node.port}`) : "";
    appliedProxyName = node ? (node.name || hostPort) : "По умолчанию";
  }

  const effectiveDomainUser = meta.domainUser || existing?.domainUser || rawDomainUser;

  const record: ExtensionInstance = {
    instanceId: cleanId,
    ip: String(data.ip || "").slice(0, 64),
    version: String(data.version || "").slice(0, 32),
    extensionId: (data.extensionId || existing?.extensionId || "").slice(0, 64),
    userAgent: (data.userAgent || existing?.userAgent || "").slice(0, 256),
    browser: detectBrowser(data.userAgent || existing?.userAgent, (data as any).browser || existing?.browser, cleanId),
    lastSync: now,
    syncCount: (existing?.syncCount || 0) + 1,
    status: "ONLINE",
    activeProxyMode: String(data.activeProxyMode || existing?.activeProxyMode || getProxyConfig().protocol).slice(0, 64),
    group: effectiveGroup,
    assignedProfileId: effectiveProfileId,
    appliedProfileName: resolvedProfile?.name || "Default Profile",
    assignedProxyId: effectiveProxyId,
    appliedProxyName: appliedProxyName,
    tokenHash: meta.tokenHash || existing?.tokenHash,
    enrolledAt: meta.enrolledAt || existing?.enrolledAt,
    revoked: meta.revoked !== undefined ? meta.revoked : existing?.revoked,
    domainUser: effectiveDomainUser,
    isLegacy: meta.isLegacy !== undefined ? meta.isLegacy : (!effectiveDomainUser),
    username: meta.username || existing?.username || effectiveDomainUser,
    pairedAppId: meta.pairedAppId || existing?.pairedAppId,
    pairedHostname: meta.pairedHostname || existing?.pairedHostname,
    verifiedByApp: meta.verifiedByApp !== undefined ? meta.verifiedByApp : existing?.verifiedByApp,
  };

  instancesMap.delete(cleanId); // refresh insertion order (LRU recency)
  instancesMap.set(cleanId, record);
  return record;
}

export function assignInstanceProfile(instanceId: string, profileId?: string, group?: string) {
  const cleanId = assertSafeInstanceId(instanceId);
  if (!persistentMeta[cleanId]) {
    persistentMeta[cleanId] = {};
  }
  if (profileId !== undefined) {
    persistentMeta[cleanId].assignedProfileId = profileId || undefined;
  }
  if (group !== undefined) {
    persistentMeta[cleanId].group = group;
  }

  prunePersistentMeta();
  saveInstancesMeta();

  const existing = instancesMap.get(cleanId);
  if (existing) {
    existing.group = persistentMeta[cleanId].group || existing.group;
    existing.assignedProfileId = persistentMeta[cleanId].assignedProfileId;
    const resolved = existing.assignedProfileId
      ? getProfileById(existing.assignedProfileId)
      : resolveProfileForInstance(cleanId, existing.group);
    existing.appliedProfileName = resolved?.name || "Default Profile";
  }
}

export function assignInstanceProxy(instanceId: string, proxyId?: string) {
  const cleanId = assertSafeInstanceId(instanceId);
  if (!persistentMeta[cleanId]) {
    persistentMeta[cleanId] = {};
  }
  const cleanProxy = proxyId ? String(proxyId).trim() : undefined;
  persistentMeta[cleanId].assignedProxyId = cleanProxy || undefined;

  prunePersistentMeta();
  saveInstancesMeta();

  const existing = instancesMap.get(cleanId);
  if (existing) {
    existing.assignedProxyId = persistentMeta[cleanId].assignedProxyId;
    if (existing.assignedProxyId) {
      const node = getProxyById(existing.assignedProxyId);
      const hostPort = node && node.host ? (node.host.includes(":") && !node.host.startsWith("[") ? `[${node.host}]:${node.port}` : `${node.host}:${node.port}`) : "";
      existing.appliedProxyName = node ? (node.name || hostPort) : "По умолчанию";
    } else {
      existing.appliedProxyName = "По умолчанию";
    }
  }
}

/**
 * Remove an instance from the active registry and the persistent meta store
 * (used for diagnostics cleanup after synthetic /api/sync tests).
 */
export function deleteInstance(instanceId: string): boolean {
  if (isUnsafeObjectId(instanceId)) return false;
  const existedInMap = instancesMap.delete(instanceId);
  const existedInMeta = instanceId in persistentMeta;
  if (existedInMeta) {
    delete persistentMeta[instanceId];
    lastSeenPersistedAt.delete(instanceId);
    saveInstancesMeta();
  }
  return existedInMap || existedInMeta;
}

export function getActiveInstances(): ExtensionInstance[] {
  const now = Date.now();
  const list: ExtensionInstance[] = [];

  for (const item of instancesMap.values()) {
    const elapsedMs = now - new Date(item.lastSync).getTime();
    let status: "ONLINE" | "STALE" | "OFFLINE" = "ONLINE";
    if (elapsedMs > 15 * 60 * 1000) {
      status = "OFFLINE";
    } else if (elapsedMs > 6 * 60 * 1000) {
      status = "STALE";
    }
    let appliedProxyName = item.appliedProxyName || "По умолчанию";
    if (item.assignedProxyId) {
      const node = getProxyById(item.assignedProxyId);
      const hostPort = node && node.host ? (node.host.includes(":") && !node.host.startsWith("[") ? `[${node.host}]:${node.port}` : `${node.host}:${node.port}`) : "";
      appliedProxyName = node ? (node.name || hostPort) : "По умолчанию";
    }
    list.push({ ...item, status, appliedProxyName });
  }

  // Sort by most recently active
  list.sort((a, b) => new Date(b.lastSync).getTime() - new Date(a.lastSync).getTime());
  return list;
}

const instanceLocks = new Map<string, Promise<void>>();

export async function acquireInstanceMutex(id: string): Promise<() => void> {
  const cleanId = String(id || "").trim();
  if (!cleanId) {
    return () => {};
  }
  const prev = instanceLocks.get(cleanId) || Promise.resolve();
  let releaseLock!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  instanceLocks.set(cleanId, current);

  try {
    await prev;
  } catch {
    // Ignore error from previous lock holder to prevent deadlock in the queue
  }

  let released = false;
  return () => {
    if (!released) {
      released = true;
      if (instanceLocks.get(cleanId) === current) {
        instanceLocks.delete(cleanId);
      }
      releaseLock();
    }
  };
}

const desktopInstancesMap = new Map<string, DesktopInstance>();
const MAX_DESKTOP_INSTANCES = 2000;

export function registerDesktopHeartbeat(data: {
  appInstanceId: string;
  hostname: string;
  username: string;
  os?: string;
  version: string;
  clientType?: string;
  ip: string;
  pairedExtension?: { instanceId: string; browser?: string };
}): DesktopInstance {
  const cleanAppId = assertSafeInstanceId(data.appInstanceId);
  const now = new Date().toISOString();

  if (desktopInstancesMap.size >= MAX_DESKTOP_INSTANCES && !desktopInstancesMap.has(cleanAppId)) {
    const oldestKey = desktopInstancesMap.keys().next().value;
    if (oldestKey !== undefined) {
      desktopInstancesMap.delete(oldestKey);
    }
  }

  const existingDesktop = desktopInstancesMap.get(cleanAppId);

  const rawUser = String(data.username || "").trim().slice(0, 128);
  if (rawUser && rawUser !== "unknown-user") {
    if (!persistentMeta[cleanAppId]) {
      persistentMeta[cleanAppId] = {};
    }
    if (persistentMeta[cleanAppId].username && persistentMeta[cleanAppId].username.toLowerCase() !== rawUser.toLowerCase()) {
      logger.warn(`[instances] Prevented desktop username overwrite for ${cleanAppId}: existing='${persistentMeta[cleanAppId].username}', incoming='${rawUser}'`);
    } else {
      const changed = persistentMeta[cleanAppId].username !== rawUser || persistentMeta[cleanAppId].domainUser !== rawUser;
      persistentMeta[cleanAppId].username = rawUser;
      persistentMeta[cleanAppId].domainUser = rawUser;
      if (changed) {
        saveInstancesMeta();
      }
    }
  }

  if (persistentMeta[cleanAppId]) {
    persistentMeta[cleanAppId].lastSeen = Date.now();
    maybePersistLastSeen(cleanAppId);
  }

  // Preserve existing pairing if not explicitly provided or cleared in incoming payload
  let incomingPairing = data.pairedExtension;
  if (incomingPairing === undefined && existingDesktop?.pairedExtension) {
    incomingPairing = existingDesktop.pairedExtension;
  }

  const record: DesktopInstance = {
    appInstanceId: cleanAppId,
    hostname: String(data.hostname || "").slice(0, 128),
    username: String(data.username || "").slice(0, 128),
    os: data.os ? String(data.os).slice(0, 128) : undefined,
    version: String(data.version || "").slice(0, 32),
    clientType: data.clientType ? String(data.clientType).slice(0, 64) : undefined,
    ip: String(data.ip || "").slice(0, 64),
    lastSync: now,
    status: "ONLINE",
    assignedProxyId: persistentMeta[cleanAppId]?.assignedProxyId,
    appliedProxyName: persistentMeta[cleanAppId]?.assignedProxyId
      ? (getProxyById(persistentMeta[cleanAppId].assignedProxyId!)?.name || "Назначен")
      : "По умолчанию",
    pairedExtension: incomingPairing?.instanceId
      ? {
          instanceId: assertSafeInstanceId(incomingPairing.instanceId),
          browser: incomingPairing.browser ? String(incomingPairing.browser).slice(0, 64) : undefined,
        }
      : undefined,
  };

  desktopInstancesMap.delete(cleanAppId);
  desktopInstancesMap.set(cleanAppId, record);

  // Cross-link pairing with extension instance if present and valid
  if (record.pairedExtension?.instanceId) {
    const cleanExtId = record.pairedExtension.instanceId;
    const existingExt = instancesMap.get(cleanExtId);
    const existingMeta = persistentMeta[cleanExtId];

    // Validate that the target extension is known (exists in memory or persistent meta),
    // is not revoked, and is not already paired to a different desktop app (prevent hijacking)
    if (!existingExt && !existingMeta) {
      record.pairedExtension = undefined;
    } else if (existingMeta?.revoked || existingExt?.revoked) {
      record.pairedExtension = undefined;
    } else if (existingMeta?.pairedAppId && existingMeta.pairedAppId !== record.appInstanceId) {
      record.pairedExtension = undefined;
    } else if (existingExt?.pairedAppId && existingExt.pairedAppId !== record.appInstanceId) {
      record.pairedExtension = undefined;
    } else {
      // If desktop app was previously paired with a different extension, unpair the old one
      const prevExtId = existingDesktop?.pairedExtension?.instanceId;
      if (prevExtId && prevExtId !== cleanExtId) {
        if (persistentMeta[prevExtId] && persistentMeta[prevExtId].pairedAppId === record.appInstanceId) {
          delete persistentMeta[prevExtId].pairedAppId;
          delete persistentMeta[prevExtId].pairedHostname;
          delete persistentMeta[prevExtId].verifiedByApp;
          saveInstancesMeta();
        }
        const prevExt = instancesMap.get(prevExtId);
        if (prevExt && prevExt.pairedAppId === record.appInstanceId) {
          prevExt.pairedAppId = undefined;
          prevExt.pairedHostname = undefined;
          prevExt.verifiedByApp = false;
        }
      }

      if (!persistentMeta[cleanExtId]) {
        persistentMeta[cleanExtId] = {};
      }
      persistentMeta[cleanExtId].username = record.username;
      persistentMeta[cleanExtId].pairedAppId = record.appInstanceId;
      persistentMeta[cleanExtId].pairedHostname = record.hostname;
      persistentMeta[cleanExtId].verifiedByApp = true;
      saveInstancesMeta();

      if (existingExt) {
        existingExt.username = record.username;
        existingExt.pairedAppId = record.appInstanceId;
        existingExt.pairedHostname = record.hostname;
        existingExt.verifiedByApp = true;
      }
    }
  }

  return record;
}

export function getActiveDesktopInstances(): DesktopInstance[] {
  const now = Date.now();
  const list: DesktopInstance[] = [];

  for (const item of desktopInstancesMap.values()) {
    const elapsedMs = now - new Date(item.lastSync).getTime();
    let status: "ONLINE" | "STALE" | "OFFLINE" = "ONLINE";
    if (elapsedMs > 15 * 60 * 1000) {
      status = "OFFLINE";
    } else if (elapsedMs > 6 * 60 * 1000) {
      status = "STALE";
    }
    const meta = persistentMeta[item.appInstanceId];
    const assignedProxyId = meta?.assignedProxyId !== undefined ? meta.assignedProxyId : item.assignedProxyId;
    let appliedProxyName = "По умолчанию";
    if (assignedProxyId) {
      const node = getProxyById(assignedProxyId);
      const hostPort = node && node.host ? (node.host.includes(":") && !node.host.startsWith("[") ? `[${node.host}]:${node.port}` : `${node.host}:${node.port}`) : "";
      appliedProxyName = node ? (node.name || hostPort) : "По умолчанию";
    }
    list.push({ ...item, status, assignedProxyId, appliedProxyName });
  }

  list.sort((a, b) => new Date(b.lastSync).getTime() - new Date(a.lastSync).getTime());
  return list;
}

export function setDesktopInstanceProxy(appInstanceId: string, proxyId: string | null): boolean {
  const cleanId = assertSafeInstanceId(appInstanceId);
  const cleanProxy = proxyId ? proxyId.trim() : null;
  if (!persistentMeta[cleanId]) {
    persistentMeta[cleanId] = {};
  }
  persistentMeta[cleanId].assignedProxyId = cleanProxy || undefined;
  saveInstancesMeta();

  const existing = desktopInstancesMap.get(cleanId);
  if (existing) {
    existing.assignedProxyId = persistentMeta[cleanId].assignedProxyId;
    if (existing.assignedProxyId) {
      const node = getProxyById(existing.assignedProxyId);
      const hostPort = node && node.host ? (node.host.includes(":") && !node.host.startsWith("[") ? `[${node.host}]:${node.port}` : `${node.host}:${node.port}`) : "";
      existing.appliedProxyName = node ? (node.name || hostPort) : "По умолчанию";
    } else {
      existing.appliedProxyName = "По умолчанию";
    }
  }
  return true;
}

export function deleteDesktopInstance(appInstanceId: string): boolean {
  if (isUnsafeObjectId(appInstanceId)) return false;

  // Clear any paired extension cross-links pointing to this desktop instance
  let metaChanged = false;
  for (const [, val] of Object.entries(persistentMeta)) {
    if (val.pairedAppId === appInstanceId) {
      delete val.pairedAppId;
      delete val.pairedHostname;
      delete val.verifiedByApp;
      metaChanged = true;
    }
  }
  for (const inst of instancesMap.values()) {
    if (inst.pairedAppId === appInstanceId) {
      inst.pairedAppId = undefined;
      inst.pairedHostname = undefined;
      inst.verifiedByApp = false;
    }
  }

  const existedInMap = desktopInstancesMap.delete(appInstanceId);
  const existedInMeta = appInstanceId in persistentMeta;
  if (existedInMeta) {
    delete persistentMeta[appInstanceId];
    lastSeenPersistedAt.delete(appInstanceId);
    metaChanged = true;
  }
  if (metaChanged) {
    saveInstancesMeta();
  }
  return existedInMap || existedInMeta;
}

export function clearInstances() {
  instancesMap.clear();
  desktopInstancesMap.clear();
  instanceLocks.clear();
}

/**
 * Enroll a newly generated per-instance token hash.
 */
export function enrollInstanceToken(instanceId: string, tokenHash: string): boolean {
  const cleanId = assertSafeInstanceId(instanceId);
  if (!persistentMeta[cleanId]) {
    persistentMeta[cleanId] = {};
  }
  // Prevent hijacking if already enrolled and not revoked
  if (persistentMeta[cleanId].tokenHash && !persistentMeta[cleanId].revoked) {
    return false;
  }
  const now = new Date().toISOString();
  persistentMeta[cleanId].tokenHash = tokenHash;
  persistentMeta[cleanId].enrolledAt = now;
  persistentMeta[cleanId].revoked = false;
  prunePersistentMeta();
  saveInstancesMeta();

  const existing = instancesMap.get(cleanId);
  if (existing) {
    existing.tokenHash = tokenHash;
    existing.enrolledAt = now;
    existing.revoked = false;
  }
  return true;
}

/**
 * Revoke an instance's per-instance token and mark it revoked.
 */
export function revokeInstanceToken(instanceId: string, reason?: string): boolean {
  if (isUnsafeObjectId(instanceId)) return false;
  if (!persistentMeta[instanceId]) {
    persistentMeta[instanceId] = {};
  }
  delete persistentMeta[instanceId].tokenHash;
  delete persistentMeta[instanceId].enrolledAt;
  persistentMeta[instanceId].revoked = true;
  if (reason) {
    persistentMeta[instanceId].revokedReason = reason;
  }
  saveInstancesMeta();

  const existing = instancesMap.get(instanceId);
  if (existing) {
    existing.tokenHash = undefined;
    existing.enrolledAt = undefined;
    existing.revoked = true;
    existing.revokedReason = reason;
  }
  return true;
}

/**
 * Unrevoke an instance: resets the revoked flag to false and clears revocation reason.
 */
export function unrevokeInstanceToken(instanceId: string): boolean {
  if (isUnsafeObjectId(instanceId)) return false;
  if (!persistentMeta[instanceId]) return false;
  persistentMeta[instanceId].revoked = false;
  delete persistentMeta[instanceId].revokedReason;
  saveInstancesMeta();

  const existing = instancesMap.get(instanceId);
  if (existing) {
    existing.revoked = false;
    existing.revokedReason = undefined;
  }
  return true;
}

// ---------------------------------------------------------------------------
// APP-REPAIR-POLICY (INC-APP401-014, security-auditor verdict 2)
// ---------------------------------------------------------------------------

/**
 * Re-pair rate limit: at most REPAIR_MAX_PER_WINDOW re-issues per record per
 * REPAIR_WINDOW_MS. A code constant ON PURPOSE (verdict R-b): the configuration
 * surface must not grow — the cap throttles identity-rotation attempts by a
 * fleet-token holder instead of granting a free pass.
 */
export const REPAIR_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const REPAIR_MAX_PER_WINDOW = 3;

type RepairTrackingMeta = { repairs?: number[] };

export function recentRepairCount(meta?: RepairTrackingMeta | undefined): number {
  const now = Date.now();
  return (meta?.repairs || []).filter((t) => typeof t === "number" && now - t < REPAIR_WINDOW_MS).length;
}

export function isRepairCapExceeded(meta?: RepairTrackingMeta | undefined): boolean {
  return recentRepairCount(meta) >= REPAIR_MAX_PER_WINDOW;
}

/**
 * Re-issue the per-instance tokenHash of an ALREADY ENROLLED, non-revoked
 * record after a reinstall (stale instance token). Deliberately NOT
 * enrollInstanceToken: that function legitimately refuses when a live
 * tokenHash exists (:729) and its refusal must stay. This helper touches
 * ONLY tokenHash, enrolledAt and the repair counter — instanceId,
 * assignedProxyId, domainUser/username, pairing and revocation state are
 * preserved (store overwrite guards protect the rest). Returns false
 * (fail-closed) for missing/revoked records, records without a tokenHash,
 * and cap exhaustion.
 */
export function reissueInstanceToken(instanceId: string, tokenHash: string): boolean {
  const cleanId = assertSafeInstanceId(instanceId);
  const meta = persistentMeta[cleanId];
  if (!meta) return false;
  if (meta.revoked) return false; // manual revocations are never self-healed
  if (!meta.tokenHash) return false; // enrollment (no-record) branch owns that case
  if (isRepairCapExceeded(meta)) return false;

  const now = new Date().toISOString();
  const nowMs = Date.now();
  meta.tokenHash = tokenHash;
  meta.enrolledAt = now;
  meta.repairs = [
    ...(meta.repairs || []).filter((t) => typeof t === "number" && nowMs - t < REPAIR_WINDOW_MS),
    nowMs,
  ];
  prunePersistentMeta();
  saveInstancesMeta();

  const existing = instancesMap.get(cleanId);
  if (existing) {
    existing.tokenHash = tokenHash;
    existing.enrolledAt = now;
  }
  return true;
}

/**
 * APP_REPAIR_STALE_DAYS (default 7, clamp 1..365, garbage -> default):
 * how long a record must be silent (lastSeen) before the fleet-token
 * re-pair branch may re-issue its token. Pattern mirrors
 * clampSyncIntervalSec (adSync.ts, AUDIT-SRV-2).
 */
export const APP_REPAIR_STALE_DEFAULT_DAYS = 7;
export const APP_REPAIR_STALE_MIN_DAYS = 1;
export const APP_REPAIR_STALE_MAX_DAYS = 365;

export function clampRepairStaleDays(value: unknown): number {
  const parsed = typeof value === "number" ? value : parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) {
    return APP_REPAIR_STALE_DEFAULT_DAYS;
  }
  return Math.min(APP_REPAIR_STALE_MAX_DAYS, Math.max(APP_REPAIR_STALE_MIN_DAYS, Math.floor(parsed)));
}

export function getAppRepairStaleDays(): number {
  return clampRepairStaleDays(process.env.APP_REPAIR_STALE_DAYS ?? APP_REPAIR_STALE_DEFAULT_DAYS);
}

/**
 * Stale gate for re-pair (verdict condition (4), MANDATORY): a record is
 * stale only when lastSeen exists and is older than the threshold. A
 * MISSING lastSeen is NOT stale (fail-closed) — recovery then happens only
 * through the panel, never through the fleet-token branch.
 */
export function isInstanceMetaStale(lastSeen: number | undefined, staleDays: number): boolean {
  if (typeof lastSeen !== "number" || !Number.isFinite(lastSeen) || lastSeen <= 0) return false;
  return Date.now() - lastSeen > clampRepairStaleDays(staleDays) * 86400_000;
}

/**
 * Guard-1 (ANAMNESIS): block-style deletes of recently ACTIVE instances
 * orphan legacy clients that cannot re-enroll without a fleet token —
 * the exact INC-APP401-014 trigger class. Routes refuse deletes of records
 * whose lastSeen is inside this window unless ?force=1 is given.
 * Records WITHOUT lastSeen are never blocked (fail-open on absent lastSeen:
 * they never heartbeated, blocking would make them undeletable).
 */
export const GUARD_ACTIVE_WINDOW_MS = 24 * 60 * 60 * 1000;

export function getInstanceLastSeen(instanceId: string): number | undefined {
  if (isUnsafeObjectId(instanceId)) return undefined;
  const lastSeen = persistentMeta[instanceId]?.lastSeen;
  return typeof lastSeen === "number" ? lastSeen : undefined;
}

export function isInstanceMetaActive(instanceId: string): boolean {
  const lastSeen = getInstanceLastSeen(instanceId);
  return lastSeen !== undefined && Date.now() - lastSeen < GUARD_ACTIVE_WINDOW_MS;
}

/**
 * Stale-meta GC (verdict: Stale-GC, 145-record fleet): remove persistentMeta
 * records silent for more than META_GC_STALE_DAYS (default 90, clamp 1..3650).
 * Records WITHOUT lastSeen are never removed (fail-closed); at most `cap`
 * records per pass guards against clock skew. FIFO MAX_PERSISTENT_META
 * remains the backstop. Memory registries and paired-extension cross-links
 * are cleaned in the same pass so no ghosts remain.
 */
export const META_GC_DEFAULT_DAYS = 90;
export const META_GC_MIN_DAYS = 1;
export const META_GC_MAX_DAYS = 3650;
export const META_GC_BATCH_CAP = 500;

export function clampMetaGcStaleDays(value: unknown): number {
  const parsed = typeof value === "number" ? value : parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) {
    return META_GC_DEFAULT_DAYS;
  }
  return Math.min(META_GC_MAX_DAYS, Math.max(META_GC_MIN_DAYS, Math.floor(parsed)));
}

export function getMetaGcStaleDays(): number {
  return clampMetaGcStaleDays(process.env.META_GC_STALE_DAYS ?? META_GC_DEFAULT_DAYS);
}

export function gcStaleInstanceMeta(
  staleDays?: number,
  cap: number = META_GC_BATCH_CAP
): { removed: number; scanned: number } {
  const days = clampMetaGcStaleDays(staleDays ?? META_GC_DEFAULT_DAYS);
  const cutoff = Date.now() - days * 86400_000;
  let removed = 0;
  let scanned = 0;
  const removedIds: string[] = [];

  for (const key of Object.keys(persistentMeta)) {
    if (removed >= cap) break;
    const lastSeen = persistentMeta[key]?.lastSeen;
    if (typeof lastSeen !== "number") continue; // never GC a record without lastSeen
    scanned++;
    if (lastSeen < cutoff) {
      delete persistentMeta[key];
      removedIds.push(key);
      removed++;
    }
  }

  if (removedIds.length > 0) {
    const removedSet = new Set(removedIds);
    for (const key of removedIds) {
      instancesMap.delete(key);
      desktopInstancesMap.delete(key);
      lastSeenPersistedAt.delete(key);
    }
    // Clear paired-extension cross-links pointing at removed records
    for (const val of Object.values(persistentMeta)) {
      if (typeof val.pairedAppId === "string" && removedSet.has(val.pairedAppId)) {
        delete val.pairedAppId;
        delete val.pairedHostname;
        delete val.verifiedByApp;
      }
    }
    saveInstancesMeta();
  }

  return { removed, scanned };
}

/**
 * One GC pass driven by META_GC_STALE_DAYS — used by the optional periodic
 * sweep armed in scheduler.ts (OFF by default) and testable in isolation.
 */
export function runMetaGcSweep(): { removed: number; scanned: number } {
  const staleDays = getMetaGcStaleDays();
  const summary = gcStaleInstanceMeta(staleDays);
  logger.info(
    `[instances] stale-meta GC pass (threshold ${staleDays}d): removed ${summary.removed}, scanned ${summary.scanned}`
  );
  return summary;
}

/**
 * Retrieve persistent metadata (tokenHash, enrolledAt, revoked) for an instance.
 */
export function getInstanceMeta(instanceId: string): { group?: string; assignedProfileId?: string; assignedProxyId?: string; tokenHash?: string; enrolledAt?: string; revoked?: boolean; revokedReason?: string; username?: string; domainUser?: string; isLegacy?: boolean; legacy?: boolean; pairedAppId?: string; pairedHostname?: string; verifiedByApp?: boolean; lastSeen?: number; repairs?: number[] } | undefined {
  if (isUnsafeObjectId(instanceId)) return undefined;
  return persistentMeta[instanceId];
}

export const getAllInstances = getActiveInstances;

export function _setPersistentMetaEntryForTesting(key: string, val: any): void {
  persistentMeta[key] = val;
}

export function _clearPersistentMetaForTesting(): void {
  for (const k of Object.keys(persistentMeta)) {
    delete persistentMeta[k];
  }
}
