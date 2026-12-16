import fs from "node:fs";
import crypto from "node:crypto";
import { Router, Request, Response } from "express";
import { getClientIp, recordAudit } from "../audit.js";
import { createRateLimiter, timingSafeEqualString } from "../middleware/security.js";
import {
  registerDesktopHeartbeat,
  getActiveDesktopInstances,
  getProxyConfig,
  setDesktopInstanceProxy,
  deleteDesktopInstance,
  getInstanceMeta,
  enrollInstanceToken,
  acquireInstanceMutex,
  revokeInstanceToken,
  unrevokeInstanceToken,
  reissueInstanceToken,
  isRepairCapExceeded,
  recentRepairCount,
  REPAIR_WINDOW_MS,
  getAppRepairStaleDays,
  isInstanceMetaStale,
  isInstanceMetaActive,
} from "../instances.js";
import { isDomainUserAllowed, adSyncService } from "../adSync.js";
import { getActiveProxy, getProxyById, getAllProxies } from "../proxies.js";
import { ProxyNode } from "../types.js";
import { getActiveRelease } from "../releases.js";
import { resolveProfileForInstance, expandRuleDomains, getProfileById } from "../routing.js";
import { getBuildConfig as getExtensionBuildConfig } from "../packager.js";
import { sanitizeSingleLine, logger } from "../logger.js";
import { DEFAULT_APP_VERSION, getAppBuildConfig, isDarkHexColor, isLightHexColor } from "../appPackager.js";
import { resolveFleetTheme, resolveThemeSyncEnabled } from "../serverTheme.js";
import { isNewerVersion } from "../utils/semver.js";
import { getAppBuildInfoPath } from "../storage.js";

/**
 * APP-RECOVERY-DOMAIN-FIX: normalize a user identity to its bare SAM-name part.
 * meta.domainUser carries the AD `DOMAIN\user` format (written by the AD sync)
 * while the desktop app presents the bare SAM username from GetUserNameW.
 * Comparing raw strings made every domain-joined reinstall fail the
 * anti-spoofing and auto-recovery checks (INC-APP401-014).
 */
function bareName(user: string): string {
  const trimmed = user.trim();
  const backslashIdx = trimmed.lastIndexOf("\\");
  return backslashIdx !== -1 ? trimmed.slice(backslashIdx + 1) : trimmed;
}

/**
 * APP-REPAIR-POLICY (INC-APP401-014, verdict 2): decide whether a stale,
 * non-revoked enrollment record may be RE-PAIRED over the fleet token. The
 * gate runs BEFORE the 401 of both token branches (enrolled-no-instance-token
 * and stale-token-mismatch) and is fail-closed — every condition is mandatory:
 *  (1) valid fleet token (timingSafeEqualString);
 *  (2) bareName(boundUser) === bareName(presentedUser) — the SAME comparator
 *      as canAutoRecover/anti-spoofing (APP-RECOVERY-DOMAIN-FIX), no new
 *      normalization;
 *  (3) AD enabled AND both the bound and the presented user allowed;
 *  (4) record stale per APP_REPAIR_STALE_DAYS — a MISSING lastSeen is NOT
 *      stale (recovery then only through the panel);
 *  (5) manual revocation is never repaired (defence in depth: the tokenHash
 *      branch only ever sees non-revoked records);
 *  (6) repair cap — REPAIR_MAX_PER_WINDOW re-pairs per REPAIR_WINDOW_MS
 *      (code constants, verdict R-b): exceeding it yields 409, not a pass.
 */
type RepairDecision = "repair" | "cap-exceeded" | "not-eligible";

function decideRepair(params: {
  meta: {
    revoked?: boolean;
    revokedReason?: string;
    domainUser?: string;
    username?: string;
    lastSeen?: number;
    repairs?: number[];
  };
  rawFleetToken: string;
  fleetExpected: string;
  presentedUser: string;
}): RepairDecision {
  const { meta, rawFleetToken, fleetExpected, presentedUser } = params;
  if (!rawFleetToken || !fleetExpected || !timingSafeEqualString(rawFleetToken, fleetExpected)) {
    return "not-eligible";
  }
  const boundUser = meta.domainUser || meta.username;
  // Same comparator as canAutoRecover/anti-spoofing: bare-name parts,
  // case-insensitive (Windows SAM names are case-insensitive).
  if (
    !boundUser ||
    !presentedUser ||
    bareName(boundUser).toLowerCase() !== bareName(presentedUser).toLowerCase()
  ) {
    return "not-eligible";
  }
  if (!adSyncService.getConfig().enabled) return "not-eligible";
  if (!isDomainUserAllowed(boundUser) || !isDomainUserAllowed(presentedUser)) return "not-eligible";
  if (!isInstanceMetaStale(meta.lastSeen, getAppRepairStaleDays())) return "not-eligible";
  if (meta.revoked || meta.revokedReason === "manual") return "not-eligible";
  if (isRepairCapExceeded(meta)) return "cap-exceeded";
  return "repair";
}

export function createAppSyncRouter(
  getFleetToken: () => string,
  getAdminToken?: () => string,
  cookieAuth?: (req: Request) => boolean
): Router {
  const router = Router();

  const limiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 120,
    message: "Too many desktop app sync requests.",
  });

  router.post("/api/app/sync", limiter, async (req: Request, res: Response) => {
    const getHeaderString = (val: string | string[] | undefined): string => {
      if (Array.isArray(val)) return typeof val[0] === "string" ? val[0].trim() : "";
      return typeof val === "string" ? val.trim() : "";
    };

    const rawAppInstanceId = (req.body?.appInstanceId || getHeaderString(req.headers["x-instance-id"]) || "") as string;
    const cleanAppId = typeof rawAppInstanceId === "string" ? rawAppInstanceId.trim() : "";

    const releaseLock = cleanAppId ? await acquireInstanceMutex(cleanAppId) : () => {};
    try {
      const rawInstanceToken = getHeaderString(req.headers["x-instance-token"]);
      const rawFleetToken = getHeaderString(req.headers["x-fleet-token"] || req.headers["x-ext-token"]);
      const rawAdminToken = getHeaderString(req.headers["x-admin-token"]);

      const fleetExpected = getFleetToken();
      const adminExpected = getAdminToken?.();

      // APP-SYNC-401-REASON: surface the auth decision inputs on every 401 so
      // ops never has to guess which rejection branch fired.
      const authDiag = `appId=${cleanAppId || "-"} x-instance-token=${rawInstanceToken ? `len=${rawInstanceToken.length}` : "absent"} x-fleet-token=${rawFleetToken ? `len=${rawFleetToken.length}` : "absent"}`;
      let authenticated = false;
      let shouldEnroll = false;
      // Declared ahead of the auth tree: the APP-REPAIR-POLICY re-pair branch
      // (inside the tokenHash branches) issues the token just like enroll does.
      let issuedInstanceToken: string | undefined;

      if (rawAdminToken && adminExpected && timingSafeEqualString(rawAdminToken, adminExpected)) {
        authenticated = true;
      } else if (cleanAppId) {
        const meta = getInstanceMeta(cleanAppId);
        if (meta?.revoked) {
          const boundUser = meta.domainUser || meta.username;
          const presentedUser = typeof req.body?.username === "string" ? req.body.username.trim() : "";
          // APP-RECOVERY-DOMAIN-FIX: meta.domainUser carries the AD `DOMAIN\user`
          // format while the app presents the bare SAM username (GetUserNameW).
          // Compare bare-name parts so domain-joined reinstalls can auto-recover.
          const canAutoRecover = Boolean(
            meta.revokedReason !== "manual" &&
            rawFleetToken && fleetExpected && timingSafeEqualString(rawFleetToken, fleetExpected) &&
            boundUser && presentedUser &&
            // Case-insensitive: Windows SAM names are case-insensitive, and the
            // pre-APP-RECOVERY-DOMAIN-FIX comparator folded case (SEC-AD-2 pins
            // "same user, different case" -> pass). bareName strips the DOMAIN\
            // prefix; toLowerCase restores the case folding on top of it.
            bareName(boundUser).toLowerCase() === bareName(presentedUser).toLowerCase() &&
            adSyncService.getConfig().enabled &&
            isDomainUserAllowed(boundUser)
          );

          if (canAutoRecover) {
            authenticated = true;
            shouldEnroll = true;
          } else {
            logger.warn(`[appSync] 401 reason=revoked revokedReason=${meta.revokedReason ?? "unknown"} | ${authDiag}`);
            return res.status(401).json({ ok: false, error: "Unauthorized: Instance revoked" });
          }
        } else if (meta?.tokenHash) {
          const incomingHash = rawInstanceToken
            ? crypto.createHash("sha256").update(rawInstanceToken).digest("hex")
            : "";
          if (rawInstanceToken && timingSafeEqualString(incomingHash, meta.tokenHash)) {
            authenticated = true;
          } else {
            // APP-REPAIR-POLICY: the re-pair gate runs BEFORE any 401 is
            // returned here (reinstalled app: lost/old instance token + valid
            // fleet token + identity match + stale record -> fresh token).
            const presentedUser =
              typeof req.body?.username === "string" ? req.body.username.trim() : "";
            const repair = decideRepair({ meta, rawFleetToken, fleetExpected, presentedUser });

            if (repair === "repair") {
              const newToken = crypto.randomBytes(24).toString("hex");
              const newHash = crypto.createHash("sha256").update(newToken).digest("hex");
              const oldHashPrefix = (meta.tokenHash || "").slice(0, 8);
              const staleDays =
                typeof meta.lastSeen === "number"
                  ? Math.floor((Date.now() - meta.lastSeen) / 86400000)
                  : 0;
              const auditIp = getClientIp(req);
              if (!reissueInstanceToken(cleanAppId, newHash)) {
                // fail-closed: the store refused (cap race / record state) —
                // the pre-existing 401 semantics stand.
                logger.warn(
                  `[appSync] 401 reason=${rawInstanceToken ? "invalid-instance-token" : "enrolled-no-instance-token"} repair-refused | ${authDiag}`
                );
                return res.status(401).json({
                  ok: false,
                  error: rawInstanceToken
                    ? "Unauthorized: Invalid instance token"
                    : "Unauthorized: Instance already enrolled, X-Instance-Token required",
                });
              }
              authenticated = true;
              issuedInstanceToken = newToken;
              logger.info("[appSync] re-paired after reinstall");
              recordAudit({
                ip: auditIp,
                endpoint: "/api/app/sync",
                status: 200,
                result: "CONFIG_UPDATED",
                // AUDIT-SRV-P3 / verdict C2 class: appId and username are
                // client-supplied — sanitize before they reach the audit trail.
                details:
                  `Instance re-paired after reinstall: appId=${sanitizeSingleLine(cleanAppId)} user=${sanitizeSingleLine(bareName(presentedUser))} ` +
                  `ip=${auditIp} staleDays=${staleDays} oldHash=${oldHashPrefix} newHash=${newHash.slice(0, 8)}`,
              });
            } else if (repair === "cap-exceeded") {
              recordAudit({
                ip: getClientIp(req),
                endpoint: "/api/app/sync",
                status: 409,
                result: "REJECTED_TOKEN",
                details:
                  `Re-pair cap exceeded: appId=${sanitizeSingleLine(cleanAppId)} user=${sanitizeSingleLine(presentedUser)} ` +
                  `repairs=${recentRepairCount(meta)} in ${Math.round(REPAIR_WINDOW_MS / 86400000)}d window`,
              });
              return res.status(409).json({ ok: false, error: "Conflict: repair cap exceeded" });
            } else if (!rawInstanceToken) {
              logger.warn(`[appSync] 401 reason=enrolled-no-instance-token | ${authDiag}`);
              return res.status(401).json({
                ok: false,
                error: "Unauthorized: Instance already enrolled, X-Instance-Token required",
              });
            } else {
              logger.warn(`[appSync] 401 reason=invalid-instance-token | ${authDiag}`);
              return res.status(401).json({ ok: false, error: "Unauthorized: Invalid instance token" });
            }
          }
        } else {
          if (rawFleetToken && fleetExpected && timingSafeEqualString(rawFleetToken, fleetExpected)) {
            authenticated = true;
            shouldEnroll = true;
          }
        }
      } else {
        if (rawFleetToken && fleetExpected && timingSafeEqualString(rawFleetToken, fleetExpected)) {
          authenticated = true;
        }
      }

      if (!authenticated) {
        logger.warn(`[appSync] 401 reason=invalid-fleet-token | ${authDiag}`);
        return res.status(401).json({ ok: false, error: "Unauthorized: Invalid fleet token" });
      }

      const {
        appInstanceId,
        hostname,
        username,
        version,
        os,
        clientType,
        pairedExtension,
      } = req.body || {};

      const effectiveAppId = appInstanceId || cleanAppId;
      if (!effectiveAppId || typeof effectiveAppId !== "string" || !effectiveAppId.trim()) {
        return res.status(400).json({ ok: false, error: "appInstanceId is required and must be non-empty" });
      }

      const clientIp = getClientIp(req);
      const existingMeta = cleanAppId ? getInstanceMeta(cleanAppId) : undefined;
      const cleanUsername = typeof username === "string" ? username.trim() : "";

      // Anti-spoofing check for desktop client:
      // Bind appInstanceId to the first registered username/domainUser.
      // Any attempt to switch username on an existing instance without admin reset is rejected.
      // APP-RECOVERY-DOMAIN-FIX: compare bare-name parts — meta.domainUser carries the
      // AD `DOMAIN\user` format while GetUserNameW presents the bare SAM username.
      // Case-insensitive on top (Windows SAM names are case-insensitive; SEC-AD-2).
      const boundUser = existingMeta?.domainUser || existingMeta?.username;
      if (
        cleanAppId &&
        boundUser &&
        cleanUsername &&
        bareName(boundUser).toLowerCase() !== bareName(cleanUsername).toLowerCase()
      ) {
        recordAudit({
          ip: clientIp,
          endpoint: "/api/app/sync",
          status: 403,
          result: "REJECTED_TOKEN",
          details: `Desktop username spoofing attempt: instance '${cleanAppId}' bound to '${boundUser}' but presented '${cleanUsername}'`,
        });
        return res.status(403).json({
          ok: false,
          error: "Forbidden: Username mismatch: instance is bound to a different domain user",
          action: "DISABLE_PROXY",
        });
      }

      // Active Directory membership check for desktop app (Kill-Switch)
      const adConfig = adSyncService.getConfig();
      if (adConfig.enabled) {
        const effectiveUser = cleanUsername || boundUser;
        if (!effectiveUser) {
          if (adConfig.rejectUnknownUsers) {
            if (cleanAppId) {
              logger.warn(`[appSync] 403 reason=ad-identity-required | ${authDiag} | effectiveUser=absent`);
              revokeInstanceToken(cleanAppId, "ad_killswitch");
            }
            return res.status(403).json({
              ok: false,
              error: "Forbidden: AD identity required",
              action: "DISABLE_PROXY",
            });
          }
        } else if (!isDomainUserAllowed(effectiveUser)) {
          logger.warn(`[appSync] 403 reason=ad-not-allowed user=${sanitizeSingleLine(effectiveUser)} | ${authDiag}`);
          if (cleanAppId) {
            revokeInstanceToken(cleanAppId, "ad_killswitch");
          }
          return res.status(403).json({
            ok: false,
            error: "Forbidden: Access revoked by Active Directory",
            action: "DISABLE_PROXY",
          });
        } else {
          // User is authorized in Active Directory!
          // If desktop instance was previously revoked (and not manually locked by admin), auto-recover it
          if (cleanAppId && existingMeta?.revoked && existingMeta.revokedReason !== "manual") {
            unrevokeInstanceToken(cleanAppId);
            recordAudit({
              ip: clientIp,
              endpoint: "/api/app/sync",
              status: 200,
              result: "CONFIG_UPDATED",
              details: `Desktop access restored by Active Directory for user: ${effectiveUser}`,
            });
          }
        }
      }

      if (pairedExtension !== undefined && pairedExtension !== null) {
        if (typeof pairedExtension !== "object" || Array.isArray(pairedExtension)) {
          return res.status(400).json({ ok: false, error: "pairedExtension must be an object" });
        }
        if (pairedExtension.instanceId !== undefined) {
          if (typeof pairedExtension.instanceId !== "string" || !pairedExtension.instanceId.trim()) {
            return res.status(400).json({ ok: false, error: "pairedExtension.instanceId must be a non-empty string" });
          }
        }
      }

      const desktopRecord = registerDesktopHeartbeat({
        appInstanceId: cleanAppId,
        hostname: hostname || "unknown-host",
        username: username || "unknown-user",
        version: version || "1.0.0",
        os,
        clientType,
        ip: clientIp,
        pairedExtension,
      });

      if (shouldEnroll && cleanAppId) {
        issuedInstanceToken = crypto.randomBytes(24).toString("hex");
        const tokenHash = crypto.createHash("sha256").update(issuedInstanceToken).digest("hex");
        const enrolled = enrollInstanceToken(cleanAppId, tokenHash);
        if (!enrolled) {
          return res.status(409).json({ ok: false, error: "Conflict: Instance already enrolled" });
        }
      }

      // Check allowUserProxySwitch from getExtensionBuildConfig()
      const bldCfg = getExtensionBuildConfig();
      const allowUserSwitch = bldCfg.allowUserProxySwitch !== false;

      // If client requests a specific proxy assignment (e.g. user chose active proxy in UI)
      const reqSelectedId = req.body?.selectedProxyId ? String(req.body.selectedProxyId).trim() : "";
      const reqSelectedHost = req.body?.selectedProxyHost ? String(req.body.selectedProxyHost).trim() : "";
      const reqSelectedPort = req.body?.selectedProxyPort ? Number(req.body.selectedProxyPort) : 0;

      if (allowUserSwitch) {
        if (reqSelectedId === "default" || (req.body && req.body.selectedProxyId === "")) {
          setDesktopInstanceProxy(cleanAppId, null);
        } else if (reqSelectedId) {
          const found = getProxyById(reqSelectedId);
          if (found && (found as any).enabled !== false) {
            setDesktopInstanceProxy(cleanAppId, found.id);
          }
        } else if (reqSelectedHost && reqSelectedPort > 0) {
          const match = getAllProxies().find(
            (p) => p.host.toLowerCase() === reqSelectedHost.toLowerCase() && Number(p.port) === reqSelectedPort && (p as any).enabled !== false
          );
          if (match) {
            setDesktopInstanceProxy(cleanAppId, match.id);
          }
        }
      }

      // Determine active proxy for this desktop instance
      let effectiveNode: ProxyNode | undefined;
      const appMeta = getInstanceMeta(cleanAppId);
      const effectivePairedExtId = desktopRecord.pairedExtension?.instanceId;
      if (appMeta?.assignedProxyId) {
        effectiveNode = getProxyById(appMeta.assignedProxyId);
      } else if (effectivePairedExtId) {
        const extMeta = getInstanceMeta(effectivePairedExtId);
        if (extMeta?.assignedProxyId) {
          effectiveNode = getProxyById(extMeta.assignedProxyId);
        }
      }
      if (effectiveNode && (effectiveNode as any).enabled === false) {
        effectiveNode = undefined;
      }
      if (!effectiveNode) {
        effectiveNode = getActiveProxy();
      }

      const proxyConfig = getProxyConfig();
      const proxyPayload = effectiveNode
        ? {
            id: effectiveNode.id,
            name: effectiveNode.name || `${effectiveNode.host}:${effectiveNode.port}`,
            protocol: effectiveNode.protocol,
            host: effectiveNode.host,
            port: effectiveNode.port,
            user: effectiveNode.username || "",
            pass: effectiveNode.password || "",
          }
        : {
            id: "default",
            name: "Default Node",
            protocol: proxyConfig.protocol || "http",
            host: proxyConfig.host || "10.0.0.1",
            port: proxyConfig.port || 10809,
            user: "",
            pass: "",
          };

      const allProxiesList = getAllProxies(false).filter((p) => p.host && p.port && (p as any).enabled !== false);
      // Two-token isolation (AUDIT-SEC-1): a fleet-level app sync must never
      // receive credentials for nodes it is not assigned to. Credentials travel
      // only with the assigned activeProxy above; node switching is performed
      // server-side (selectedProxyId) and the next sync returns fresh credentials.
      const availableProxies = allProxiesList.map((p) => ({
        id: p.id,
        name: p.name || `${p.host}:${p.port}`,
        protocol: p.protocol || "socks5",
        host: p.host,
        port: p.port,
      }));

      const activeRelease = getActiveRelease("app");
      const clientVersion = String(version || "").trim();
      const latestVersion = activeRelease?.version || DEFAULT_APP_VERSION;
      let hasUpdate = Boolean(activeRelease && isNewerVersion(activeRelease.version, clientVersion));

      let activeReleaseInfo: any = { ...(activeRelease || {}) };
      try {
        const infoPath = getAppBuildInfoPath();
        if (fs.existsSync(infoPath)) {
          const buildInfo = JSON.parse(fs.readFileSync(infoPath, "utf-8"));
          if (!activeRelease || buildInfo?.version === activeRelease?.version) {
            activeReleaseInfo = {
              embeddedVersion: buildInfo.embeddedVersion,
              binariesStale: buildInfo.binariesStale,
              ...activeReleaseInfo,
            };
            if (activeReleaseInfo.binariesStale === undefined && buildInfo.binariesStale !== undefined) {
              activeReleaseInfo.binariesStale = buildInfo.binariesStale;
            }
            if (!activeReleaseInfo.embeddedVersion && buildInfo.embeddedVersion) {
              activeReleaseInfo.embeddedVersion = buildInfo.embeddedVersion;
            }
          }
        }
      } catch {}

      if (hasUpdate && activeReleaseInfo?.binariesStale && activeReleaseInfo?.embeddedVersion && activeReleaseInfo.embeddedVersion === clientVersion) {
        hasUpdate = false;
        console.warn(
          `[APP-SYNC] Suppressed infinite update loop for client ${clientVersion}: active release ${latestVersion} has stale binaries with matching embeddedVersion ${activeReleaseInfo.embeddedVersion}`
        );
      }

      const downloadUrl = activeRelease
        ? `/api/releases/download/app/${encodeURIComponent(activeRelease.version)}`
        : `/api/releases/download/app/${encodeURIComponent(latestVersion)}`;

      // AUDIT-SRV-P3: username/hostname are client-supplied - sanitize before
      // logging so they cannot forge extra log lines.
      logger.info(
        `[APP-SYNC] Client '${sanitizeSingleLine(username || "unknown")}' on '${sanitizeSingleLine(hostname || "unknown")}' (v${version || "?"}, IP: ${clientIp}) sync OK` +
          (effectivePairedExtId ? ` [Paired: ${sanitizeSingleLine(effectivePairedExtId)} / ${sanitizeSingleLine(desktopRecord.pairedExtension?.browser || "?")}]` : "") +
          (hasUpdate ? ` [Update -> v${latestVersion}]` : "")
      );

      const targetProfileId = effectivePairedExtId || cleanAppId;
      const assignedProfile = resolveProfileForInstance(targetProfileId);
      const appBldCfg = getAppBuildConfig();
      const serverRules: Array<{
        id: string;
        process: string;
        hosts: string;
        ports: string;
        domains: string;
        protocol: string;
        action: string;
        enabled: boolean;
        isCorporate?: boolean;
      }> = [];

      // 1. Process rules configured in App Builder / Desktop Constructor
      if (Array.isArray(appBldCfg.processRules)) {
        for (const pr of appBldCfg.processRules) {
          serverRules.push({
            id: pr.id || `proc_rule_${serverRules.length + 1}`,
            process: pr.processName || "*",
            hosts: pr.targetHosts || "*",
            ports: pr.targetPorts || "*",
            domains: pr.targetDomains || "*",
            protocol: (pr.protocol || "BOTH").toUpperCase(),
            action: (pr.action || "PROXY").toUpperCase(),
            enabled: true,
            isCorporate: true,
          });
        }
      }

      // 2. Extension routing rules are strictly optional for desktop clients (default: false).
      // Only include if explicitly enabled in app configuration.
      const shouldIncludeExtRules = Boolean(
        appBldCfg.includeExtensionRules && (appBldCfg.inheritRoutingProfileId || assignedProfile)
      );
      if (shouldIncludeExtRules) {
        const extProfile = appBldCfg.inheritRoutingProfileId
          ? getProfileById(appBldCfg.inheritRoutingProfileId) || assignedProfile
          : assignedProfile;

        if (extProfile && Array.isArray(extProfile.rules)) {
          for (let i = 0; i < extProfile.rules.length; i++) {
            const r = extProfile.rules[i];
            if (!r.enabled) continue;
            if (
              Array.isArray(appBldCfg.inheritRuleIds) &&
              appBldCfg.inheritRuleIds.length > 0 &&
              !appBldCfg.inheritRuleIds.includes(r.id)
            ) {
              continue;
            }
            const expanded = expandRuleDomains(r);
            serverRules.push({
              id: r.id?.startsWith("ext_rule_") ? r.id : `ext_rule_${r.id || i + 1}`,
              process: "*",
              hosts: "*",
              ports: "*",
              domains: expanded.join("; ") || "*",
              protocol: "BOTH",
              action: r.action === "block" ? "BLOCK" : (r.action === "direct" ? "DIRECT" : "PROXY"),
              enabled: true,
              isCorporate: true,
            });
          }
        }
      }

      // THEME-SRC-3 (dashboard-as-source, replaces the THEME-WEB-1 gate):
      // global sync ON -> the PANEL theme is delivered (palette mapped to the
      // app presetStyle + mode; hex surfaces from the canonical registry);
      // OFF or a missing global store -> constructor themes (classic chain
      // below); the legacy per-config themeSyncEnabled flag is the fallback
      // when no global store exists (migration without breaking installs).
      const fleetTheme = resolveFleetTheme();
      const themeSyncOn = resolveThemeSyncEnabled(appBldCfg.themeSyncEnabled);
      const useDashboardTheme = themeSyncOn && Boolean(fleetTheme);

      const effectivePreset = useDashboardTheme
        ? fleetTheme!.style
        : assignedProfile?.colorPalette || appBldCfg.presetStyle || "cyber-blue";
      const effectiveMode = useDashboardTheme
        ? fleetTheme!.mode
        : assignedProfile?.defaultThemeMode || appBldCfg.defaultThemeMode || "dark";
      const isLightMode = effectiveMode === "light";
      let syncBg = useDashboardTheme
        ? fleetTheme!.background
        : assignedProfile?.themeBackground || appBldCfg.themeBackground || (isLightMode ? "#f1f5f9" : "#0b1120");
      let syncCard = useDashboardTheme
        ? fleetTheme!.card
        : assignedProfile?.themeCard || appBldCfg.themeCard || (isLightMode ? "#ffffff" : "#131d36");
      const syncPrimary = useDashboardTheme
        ? fleetTheme!.primary
        : assignedProfile?.themeColor || appBldCfg.themeColor || (isLightMode ? "#2563eb" : "#38bdf8");
      if (isLightMode) {
        // THEME-WEB-3: luminance replaces the leaky ^#2[0-4] prefix regex
        if (isDarkHexColor(syncBg)) {
          syncBg = effectivePreset === "dark-obsidian" ? "#faf5ff" : (effectivePreset === "emerald-secops" ? "#f0fdf4" : "#f1f5f9");
        }
        if (isDarkHexColor(syncCard)) {
          syncCard = "#ffffff";
        }
      } else {
        if (isLightHexColor(syncBg)) {
          syncBg = "#0b1120";
        }
        if (isLightHexColor(syncCard)) {
          syncCard = "#131d36";
        }
      }

      const theme = {
        preset: effectivePreset,
        layout: assignedProfile?.uiLayout || appBldCfg.uiLayout || "console",
        mode: effectiveMode,
        primary: syncPrimary,
        background: syncBg,
        card: syncCard,
        // THEME-SRC-FIX-3: the source marker drives popup theme priority —
        // "dashboard" wins over the local toggle, "constructor" does not.
        source: useDashboardTheme ? ("dashboard" as const) : ("constructor" as const),
      };

      // Constructor themes are always delivered now: the THEME-WEB-1
      // neutral semantics (omit while disabled) is replaced by the global
      // dashboard-as-source switch above.
      const themeBlock = theme;

      res.json({
        ok: true,
        ...(issuedInstanceToken ? { instanceToken: issuedInstanceToken } : {}),
        allowUserProxySwitch: allowUserSwitch,
        syncIntervalMinutes: appBldCfg.syncIntervalMinutes || 15,
        activeProxy: proxyPayload,
        availableProxies,
        serverRules,
        ...(themeBlock ? { theme: themeBlock } : {}),
        update: {
          hasUpdate,
          latestVersion,
          mandatory: false,
          downloadUrl,
          sha256: activeRelease?.sha256 || "",
        },
      });
    } catch (err: any) {
      if (err?.message === "Invalid instanceId" || err?.message === "Forbidden instanceId") {
        return res.status(400).json({ ok: false, error: err.message });
      }
      console.error("[appSync] Error processing app sync:", err);
      res.status(500).json({ ok: false, error: "Internal server error" });
    } finally {
      releaseLock();
    }
  });

  router.get("/api/app/instances", (req: Request, res: Response) => {
    try {
      const rawAdminToken = (req.headers["x-admin-token"] || "") as string;
      const adminExpected = getAdminToken?.();
      const tokenOk = Boolean(rawAdminToken && adminExpected && timingSafeEqualString(rawAdminToken, adminExpected));
      const cookieOk = Boolean(cookieAuth && cookieAuth(req));

      if (!tokenOk && !cookieOk) {
        return res.status(401).json({ ok: false, error: "Unauthorized" });
      }

      res.json({
        ok: true,
        instances: getActiveDesktopInstances(),
      });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message || "Failed to get app instances" });
    }
  });

  router.post("/api/app/instances/:id/assign-proxy", (req: Request, res: Response) => {
    try {
      const rawAdminToken = (req.headers["x-admin-token"] || "") as string;
      const adminExpected = getAdminToken?.();
      const tokenOk = Boolean(rawAdminToken && adminExpected && timingSafeEqualString(rawAdminToken, adminExpected));
      const cookieOk = Boolean(cookieAuth && cookieAuth(req));

      if (!tokenOk && !cookieOk) {
        return res.status(401).json({ ok: false, error: "Unauthorized" });
      }

      const instanceId = req.params.id;
      const { proxyId } = req.body || {};
      const cleanProxyId = typeof proxyId === "string" ? proxyId.trim() : null;

      if (cleanProxyId && cleanProxyId !== "default") {
        const node = getProxyById(cleanProxyId);
        if (!node) {
          return res.status(404).json({ ok: false, error: "Proxy node not found" });
        }
      }

      const effectiveAssigned = cleanProxyId === "default" ? null : cleanProxyId;
      setDesktopInstanceProxy(instanceId, effectiveAssigned);
      res.json({ ok: true, appInstanceId: instanceId, assignedProxyId: effectiveAssigned });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message || "Failed to assign proxy" });
    }
  });

  router.delete("/api/app/instances/:id", (req: Request, res: Response) => {
    try {
      const rawAdminToken = (req.headers["x-admin-token"] || "") as string;
      const adminExpected = getAdminToken?.();
      const tokenOk = Boolean(rawAdminToken && adminExpected && timingSafeEqualString(rawAdminToken, adminExpected));
      const cookieOk = Boolean(cookieAuth && cookieAuth(req));

      if (!tokenOk && !cookieOk) {
        return res.status(401).json({ ok: false, error: "Unauthorized" });
      }

      const instanceId = req.params.id;
      // Guard-1 (APP-REPAIR-POLICY / ANAMNESIS): deleting a recently ACTIVE
      // desktop instance orphans its client (legacy builds cannot re-enroll
      // without the fleet token in the request) — refuse with 409 unless the
      // caller explicitly passes ?force=1. Records without lastSeen are never
      // blocked (they never heartbeated).
      if (String(req.query?.force ?? "") !== "1" && isInstanceMetaActive(instanceId)) {
        recordAudit({
          ip: getClientIp(req),
          endpoint: "/api/app/instances/:id",
          status: 409,
          result: "REJECTED_TOKEN",
          details: `Guard-1: delete of recently active desktop instance '${sanitizeSingleLine(instanceId)}' blocked; ?force=1 required`,
        });
        return res.status(409).json({
          ok: false,
          error: "Conflict: instance was active within the last 24 hours; pass ?force=1 to delete anyway",
          guard: "active-instance",
        });
      }
      deleteDesktopInstance(instanceId);
      res.json({ ok: true, appInstanceId: instanceId });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message || "Failed to delete desktop instance" });
    }
  });

  return router;
}
