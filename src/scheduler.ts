import "./loadEnv.js";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { RotationConfig, RotationHistoryItem } from "./types.js";
import { executeRotation, validateSafeEndpointUrl, getAll3xuiPanels } from "./rotate.js";
import { writeJsonAtomic, readJsonStore } from "./jsonStore.js";
import { getRotationConfigPath, getRotationHistoryPath } from "./storage.js";
import { logger } from "./logger.js";
import { startAdSync, stopAdSync } from "./adSync.js";
import { runMetaGcSweep, getMetaGcStaleDays } from "./instances.js";

const ROTATION_CONFIG_FILE = getRotationConfigPath();
const HISTORY_FILE = getRotationHistoryPath();

const MIN_INTERVAL_MINUTES = 1;
// setTimeout/setInterval accept delays only up to 2^31-1 ms (~24.8 days):
// a larger value makes Node clamp the timer to 1 ms, turning the rotation
// scheduler into a hot loop that hammers the 3x-ui panel with logins.
const MAX_INTERVAL_MINUTES = Math.floor((2 ** 31 - 1) / 60_000); // 35791 (~24.8 days)
const MAX_HISTORY_ENTRIES = 50;

/**
 * Validate and normalize a rotation interval. Prevents NaN / 0 / strings
 * from reaching setInterval - a NaN interval previously degraded to a 1 ms
 * timer that hammered the 3x-ui API and the filesystem.
 */
function normalizeIntervalMinutes(value: unknown): number {
  const n = typeof value === "number" ? value : parseInt(String(value), 10);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < MIN_INTERVAL_MINUTES || n > MAX_INTERVAL_MINUTES) {
    throw new Error(
      `intervalMinutes must be an integer between ${MIN_INTERVAL_MINUTES} and ${MAX_INTERVAL_MINUTES}`
    );
  }
  return n;
}

const DEFAULT_CONFIG: RotationConfig = {
  enabled: true,
  intervalMinutes: parseInt(process.env.ROTATION_INTERVAL_MIN || "1440", 10), // default 24h
  panelUrl: process.env.XUI_PANEL_URL || "https://3xui-host:2053/basepath",
  adminUser: process.env.XUI_ADMIN_USER || "admin",
  adminPass: process.env.XUI_ADMIN_PASS || "",
  inboundRemark: process.env.XUI_INBOUND_REMARK || "squid-in",
  inboundTag: process.env.XUI_INBOUND_TAG || undefined,
  insecureSkipVerify: process.env.XUI_INSECURE_SKIP_VERIFY === "true",
  lastStatus: "Idle",
};

function loadInitialConfig(): RotationConfig {
  let loaded: Partial<RotationConfig> = {};

  // 1. Primary config file. AUDIT-SRV-P3: readJsonStore preserves a torn file
  // as .corrupt-<timestamp> instead of silently degrading to defaults.
  if (fs.existsSync(ROTATION_CONFIG_FILE)) {
    const stored = readJsonStore<Partial<RotationConfig>>(ROTATION_CONFIG_FILE);
    if (stored && typeof stored === "object") {
      loaded = stored;
    } else {
      logger.error(
        `[scheduler] rotation_config.json is unreadable; the broken original was preserved as ` +
          `${ROTATION_CONFIG_FILE}.corrupt-<timestamp>. Falling back to defaults/environment - ` +
          `verify panel credentials and interval settings.`
      );
    }
  }

  // Merge: Never let an empty adminPass or placeholder panelUrl wipe out environment variables
  const finalPass =
    (loaded.adminPass && loaded.adminPass.trim()) ||
    (process.env.XUI_ADMIN_PASS && process.env.XUI_ADMIN_PASS.trim()) ||
    DEFAULT_CONFIG.adminPass ||
    "";

  const finalPanel =
    (loaded.panelUrl && !loaded.panelUrl.includes("3xui-host") && loaded.panelUrl.trim()) ||
    (process.env.XUI_PANEL_URL && !process.env.XUI_PANEL_URL.includes("3xui-host") && process.env.XUI_PANEL_URL.trim()) ||
    loaded.panelUrl ||
    DEFAULT_CONFIG.panelUrl;

  const finalUser =
    (loaded.adminUser && loaded.adminUser.trim()) ||
    (process.env.XUI_ADMIN_USER && process.env.XUI_ADMIN_USER.trim()) ||
    DEFAULT_CONFIG.adminUser ||
    "admin";

  const finalRemark =
    (loaded.inboundRemark && loaded.inboundRemark.trim()) ||
    (process.env.XUI_INBOUND_REMARK && process.env.XUI_INBOUND_REMARK.trim()) ||
    DEFAULT_CONFIG.inboundRemark ||
    "squid-in";

  return {
    ...DEFAULT_CONFIG,
    ...loaded,
    adminPass: finalPass,
    panelUrl: finalPanel,
    adminUser: finalUser,
    inboundRemark: finalRemark,
  };
}

let currentConfig: RotationConfig = loadInitialConfig();
let timerHandle: NodeJS.Timeout | null = null;
let metaGcTimerHandle: NodeJS.Timeout | null = null;
let rotationHistory: RotationHistoryItem[] = [];

// Load persisted history (AUDIT-SRV-P3: loud degradation + .corrupt preservation)
if (fs.existsSync(HISTORY_FILE)) {
  const storedHistory = readJsonStore<RotationHistoryItem[]>(HISTORY_FILE);
  if (Array.isArray(storedHistory)) {
    rotationHistory = storedHistory.slice(0, MAX_HISTORY_ENTRIES);
  } else {
    logger.error(
      `[scheduler] rotation_history.json is unreadable; rotation audit trail starts empty. ` +
        `The broken original was preserved as ${HISTORY_FILE}.corrupt-<timestamp>.`
    );
  }
}

function saveState() {
  try {
    writeJsonAtomic(ROTATION_CONFIG_FILE, currentConfig);
    try {
      fs.chmodSync(ROTATION_CONFIG_FILE, 0o600);
    } catch {
      // Non-fatal if filesystem doesn't support chmod (e.g. Windows)
    }
    writeJsonAtomic(HISTORY_FILE, rotationHistory.slice(0, MAX_HISTORY_ENTRIES));
  } catch (err) {
    logger.error("[scheduler] Error persisting state:", err);
  }
}

export function getRotationConfig(): RotationConfig {
  return { ...currentConfig };
}

/**
 * Masked view of the rotation config for API responses.
 * The 3x-ui admin password must never leave the server in plaintext.
 */
export function getRotationConfigPublic(): RotationConfig {
  return { ...currentConfig, adminPass: currentConfig.adminPass ? "********" : "" };
}

export function getRotationHistory(): RotationHistoryItem[] {
  return [...rotationHistory];
}

// In-flight lock: concurrent callers (double "Rotate Now" click, manual call
// racing the timer) must not run two rotations in parallel - interleaved
// panel/local writes would desynchronize the fleet's credentials.
let rotationInFlight: Promise<RotationHistoryItem> | null = null;

export function runManualRotation(): Promise<RotationHistoryItem> {
  if (rotationInFlight) return rotationInFlight;
  rotationInFlight = doRunManualRotation().finally(() => {
    rotationInFlight = null;
  });
  return rotationInFlight;
}

async function doRunManualRotation(): Promise<RotationHistoryItem> {
  currentConfig.lastStatus = "Rotating...";
  try {
    const result = await executeRotation(currentConfig);
    currentConfig.lastRotatedAt = result.timestamp;
    currentConfig.lastStatus = `Success (${result.source})`;
    currentConfig.lastError = undefined;

    // Recalculate next rotation time
    if (currentConfig.enabled) {
      currentConfig.nextRotationAt = new Date(Date.now() + currentConfig.intervalMinutes * 60 * 1000).toISOString();
      // AUDIT-SRV-P3 (timer drift): the old code only recalculated the
      // displayed nextRotationAt while the setInterval kept firing on the
      // original schedule - after a manual rotation the promised interval
      // silently shrank. Re-arm the interval from the manual rotation.
      armRotationInterval();
    }

    rotationHistory.unshift(result);
    if (rotationHistory.length > MAX_HISTORY_ENTRIES) rotationHistory.pop();
    saveState();
    return result;
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    currentConfig.lastStatus = "Failed";
    currentConfig.lastError = errMsg;

    let user = "unknown";
    try {
      const { readCurrentCreds } = await import("./rotate.js");
      const creds = readCurrentCreds();
      if (creds?.user) user = creds.user;
    } catch {}

    const failItem: RotationHistoryItem = {
      id: crypto.randomUUID?.() ?? Math.random().toString(36).substring(2, 9),
      timestamp: new Date().toISOString(),
      source: currentConfig.panelUrl && !currentConfig.panelUrl.includes("3xui-host") ? "3x-ui" : "manual",
      user,
      success: false,
      error: errMsg,
    };
    rotationHistory.unshift(failItem);
    if (rotationHistory.length > MAX_HISTORY_ENTRIES) rotationHistory.pop();
    saveState();
    throw err;
  }
}

export function updateRotationConfig(updates: Partial<RotationConfig>): RotationConfig {
  // Validate interval BEFORE merging: rejects NaN, 0, negative and
  // non-integer values instead of silently degrading the scheduler.
  if (updates.intervalMinutes !== undefined) {
    currentConfig.intervalMinutes = normalizeIntervalMinutes(updates.intervalMinutes);
  }

  // An empty or missing adminPass means "keep the stored one" - the dashboard
  // intentionally sends no password when the operator did not retype it.
  const { adminPass, intervalMinutes: _ignored, panelUrl, ...restUpdates } = updates as Partial<RotationConfig> & {
    intervalMinutes?: unknown;
  };
  if (typeof adminPass === "string" && adminPass.trim()) {
    if (adminPass.trim() === "********") {
      throw new Error("Refusing to store the masked password placeholder");
    }
    currentConfig.adminPass = adminPass.trim();
  }

  if (panelUrl !== undefined && String(panelUrl).trim()) {
    const urlCheck = validateSafeEndpointUrl(String(panelUrl).trim());
    if (!urlCheck.valid) {
      throw new Error(`Invalid panelUrl: ${urlCheck.error}`);
    }
    currentConfig.panelUrl = String(panelUrl).trim();
  }

  currentConfig = {
    ...currentConfig,
    ...restUpdates,
  } as RotationConfig;

  if (currentConfig.enabled) {
    currentConfig.nextRotationAt = new Date(Date.now() + currentConfig.intervalMinutes * 60 * 1000).toISOString();
  } else {
    currentConfig.nextRotationAt = undefined;
    currentConfig.lastStatus = "Scheduler Paused";
  }

  saveState();
  restartScheduler();
  return { ...currentConfig };
}

export function periodicAdSyncTask(): void {
  startAdSync();
}

export function startScheduler() {
  periodicAdSyncTask();
  armRotationInterval();
  armMetaGcSweep();
}

/**
 * Stale-meta GC sweep (APP-REPAIR-POLICY verdict 2): daily pass removing
 * persistentMeta records silent for more than META_GC_STALE_DAYS (default 90).
 * OFF by default — armed only when META_GC_SWEEP_ENABLED=true (operator env;
 * intentionally NOT wired into the compose templates). Pattern follows
 * armRotationInterval: clear -> arm -> .unref() (background job, must not keep
 * the process alive). The manual admin endpoint POST /api/instances/gc-stale
 * works regardless of this toggle.
 */
const META_GC_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

function armMetaGcSweep() {
  if (metaGcTimerHandle) {
    clearInterval(metaGcTimerHandle);
    metaGcTimerHandle = null;
  }

  if (process.env.META_GC_SWEEP_ENABLED !== "true") {
    return;
  }

  logger.info(
    `[scheduler] Stale-meta GC sweep armed: interval=24h, threshold=${getMetaGcStaleDays()}d (META_GC_STALE_DAYS)`
  );
  metaGcTimerHandle = setInterval(() => {
    try {
      runMetaGcSweep();
    } catch (err) {
      logger.error("[scheduler] Stale-meta sweep error:", err);
    }
  }, META_GC_SWEEP_INTERVAL_MS);
  metaGcTimerHandle.unref?.();
}

/**
 * (Re)arm the rotation setInterval from NOW. Extracted from startScheduler so
 * a manual rotation can re-anchor the schedule without re-triggering the AD
 * periodic sync (AUDIT-SRV-P3 drift fix).
 */
function armRotationInterval() {
  if (timerHandle) {
    clearInterval(timerHandle);
    timerHandle = null;
  }

  if (!currentConfig.enabled) {
    logger.info("[scheduler] Automatic credential rotation is disabled.");
    return;
  }

  // Normalize persisted values before arming the timer - protects against
  // hand-edited config files containing garbage.
  let intervalMinutes: number;
  try {
    intervalMinutes = normalizeIntervalMinutes(currentConfig.intervalMinutes);
  } catch {
    intervalMinutes = 1440;
    console.warn(
      `[scheduler] Invalid persisted intervalMinutes (${currentConfig.intervalMinutes}); falling back to 1440 minutes.`
    );
  }
  currentConfig.intervalMinutes = intervalMinutes;

  const intervalMs = intervalMinutes * 60 * 1000;
  currentConfig.nextRotationAt = new Date(Date.now() + intervalMs).toISOString();
  logger.info(`[scheduler] Rotation timer armed: interval=${intervalMinutes}m, next=${currentConfig.nextRotationAt}`);

  timerHandle = setInterval(async () => {
    const panels = getAll3xuiPanels(false);
    const hasEnabledPanel = panels.some((p) => p.rotationEnabled);
    if (panels.length > 0 && !hasEnabledPanel) {
      logger.info("[scheduler] Skipping scheduled rotation: all 3x-ui panels have rotation disabled.");
      return;
    }
    logger.info("[scheduler] Triggering scheduled password rotation...");
    try {
      await runManualRotation();
    } catch (err) {
      logger.error("[scheduler] Scheduled rotation error:", err);
    }
  }, intervalMs);
  // Background job: must not keep the process alive on its own (the HTTP
  // listener governs server lifetime; this also keeps test runs clean).
  timerHandle.unref?.();
}

export function restartScheduler() {
  startScheduler();
}

export function stopScheduler(): void {
  if (timerHandle) {
    clearInterval(timerHandle);
    timerHandle = null;
    logger.info("[scheduler] Stopped rotation timer.");
  }
  if (metaGcTimerHandle) {
    clearInterval(metaGcTimerHandle);
    metaGcTimerHandle = null;
    logger.info("[scheduler] Stopped stale-meta GC sweep.");
  }
  stopAdSync();
}
