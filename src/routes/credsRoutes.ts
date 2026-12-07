import crypto from "node:crypto";
import express, { Router, Request, Response } from "express";
import { getProxyConfig, registerHeartbeat, enrollInstanceToken, getInstanceMeta, assignInstanceProxy, isSafeInstanceId, revokeInstanceToken, unrevokeInstanceToken } from "../instances.js";
import { isDomainUserAllowed, adSyncService } from "../adSync.js";
import { RoutingProfile, ProxyConfiguration } from "../types.js";
import { probeProxyTcp, getAllProxies, getProxyById, getActiveProxy } from "../proxies.js";
import { resolveProfileForInstance, getProfileById, generatePacScript, expandRuleDomains } from "../routing.js";
import { readCurrentCredsAsync } from "../rotate.js";
import { getBuildConfig } from "../packager.js";
import { recordAudit, getClientIp, getBaseUrl } from "../audit.js";
import { createRateLimiter, timingSafeEqualString } from "../middleware/security.js";
import { signPacUrlParams, verifyPacUrlParams } from "../pacSigner.js";
import { sanitizeSingleLine, logger } from "../logger.js";
import { resolveSyncThemeForClients } from "../serverTheme.js";

function authenticateExtRequest(
  tokenProvided: string | undefined,
  instanceId: string | undefined,
  sharedToken: string,
  options?: { isSync?: boolean; domainUser?: string }
): { authenticated: boolean; shouldEnroll: boolean } {
  if (!tokenProvided) {
    return { authenticated: false, shouldEnroll: false };
  }

  if (instanceId) {
    const meta = getInstanceMeta(instanceId);
    // If an instance is revoked:
    if (meta?.revoked) {
      // In POST /api/sync with shared bootstrap token, allow auto-recovery if:
      // 1. Not manually revoked by admin
      // 2. Shared bootstrap token matches
      // 3. Bound domain user matches presented domain user (anti-spoofing)
      // 4. AD is enabled and user is now allowed in AD
      const adConfig = adSyncService.getConfig();
      const boundUser = meta.domainUser;
      const cleanUser = options?.domainUser?.trim();
      const canAutoRecover = Boolean(
        options?.isSync &&
        meta.revokedReason !== "manual" &&
        sharedToken && timingSafeEqualString(tokenProvided, sharedToken) &&
        boundUser && cleanUser && boundUser.toLowerCase() === cleanUser.toLowerCase() &&
        adConfig.enabled &&
        isDomainUserAllowed(cleanUser)
      );

      if (canAutoRecover) {
        return { authenticated: true, shouldEnroll: true };
      }
      return { authenticated: false, shouldEnroll: false };
    }

    if (meta?.tokenHash) {
      const incomingHash = crypto.createHash("sha256").update(tokenProvided).digest("hex");
      if (timingSafeEqualString(incomingHash, meta.tokenHash)) {
        return { authenticated: true, shouldEnroll: false };
      }
      // For /api/sync heartbeat, allow synchronization with sharedToken if instance is not revoked
      if (options?.isSync && sharedToken && timingSafeEqualString(tokenProvided, sharedToken)) {
        return { authenticated: true, shouldEnroll: false };
      }
      // Enrolled instance token mismatch: never fall back to sharedToken on /creds
      return { authenticated: false, shouldEnroll: false };
    }

    // Instance is not yet enrolled (!meta?.tokenHash)
    // sharedToken is ONLY acceptable for initial bootstrap in POST /api/sync
    if (options?.isSync && sharedToken && timingSafeEqualString(tokenProvided, sharedToken)) {
      return { authenticated: true, shouldEnroll: true };
    }

    return { authenticated: false, shouldEnroll: false };
  }

  // No instanceId provided:
  // On GET /creds (isSync !== true), shared token alone must NEVER authenticate! Require instanceId and tokenHash.
  // In POST /api/sync (isSync: true), anonymous sync with sharedToken is permitted
  if (options?.isSync && sharedToken && timingSafeEqualString(tokenProvided, sharedToken)) {
    return { authenticated: true, shouldEnroll: false };
  }

  return { authenticated: false, shouldEnroll: false };
}

export class EnrollmentTracker {
  private store = new Map<string, { count: number; resetTime: number }>();
  private windowMs: number;
  private maxRequests: number;
  private nowFn: () => number;
  private cleanupTimer: NodeJS.Timeout | null = null;

  // AUDIT-QA-2: optional clock injection so tests can drive window expiry
  // deterministically instead of racing real 50ms/60ms timeouts.
  constructor(windowMs: number = 60_000, maxRequests: number = 10, nowFn: () => number = Date.now) {
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.nowFn = nowFn;
    this.cleanupTimer = setInterval(() => {
      this.cleanup();
    }, 60_000);
    if (this.cleanupTimer.unref) {
      this.cleanupTimer.unref();
    }
  }

  private cleanup(): void {
    const now = this.nowFn();
    for (const [ip, rec] of this.store.entries()) {
      if (now > rec.resetTime) {
        this.store.delete(ip);
      }
    }
  }

  check(ip: string): boolean {
    const now = this.nowFn();
    const rec = this.store.get(ip);
    if (!rec || now > rec.resetTime) {
      this.store.set(ip, { count: 1, resetTime: now + this.windowMs });
      return true;
    }
    if (rec.count >= this.maxRequests) {
      return false;
    }
    rec.count++;
    return true;
  }
}

let inMemoryPacSecret: string | null = null;

export function getFallbackPacSecret(): string {
  if (!inMemoryPacSecret) {
    inMemoryPacSecret = crypto.randomBytes(32).toString("hex");
  }
  return inMemoryPacSecret;
}

export function resetFallbackPacSecretForTest(): void {
  inMemoryPacSecret = null;
}

export function renderPacForInstance(
  instanceId: string | undefined,
  profile?: RoutingProfile,
  targetProxyConfig?: ProxyConfiguration
): string {
  if (instanceId) {
    const meta = getInstanceMeta(instanceId);
    if (meta?.revoked) {
      return '// Corp Proxy: Access Revoked\nfunction FindProxyForURL(url, host) { return "DIRECT"; }\n';
    }
    const adConfig = adSyncService.getConfig();
    if (adConfig.enabled) {
      if (meta?.domainUser && !isDomainUserAllowed(meta.domainUser)) {
        return '// Corp Proxy: Access Revoked\nfunction FindProxyForURL(url, host) { return "DIRECT"; }\n';
      }
      if (!meta?.domainUser && adConfig.rejectUnknownUsers) {
        return '// Corp Proxy: Access Revoked\nfunction FindProxyForURL(url, host) { return "DIRECT"; }\n';
      }
    }
  }

  const effectiveProfile = profile || resolveProfileForInstance(instanceId);
  const effectiveConfig = targetProxyConfig || getProxyConfig();
  return generatePacScript(effectiveProfile, effectiveConfig);
}

export function resolvePacSecret(getSharedToken?: () => string): string {
  const envSecret = typeof process.env.PAC_SIGNING_SECRET === "string" ? process.env.PAC_SIGNING_SECRET.trim() : "";
  let tokenSecret = "";
  if (getSharedToken) {
    try {
      const t = getSharedToken();
      if (typeof t === "string") {
        tokenSecret = t.trim();
      }
    } catch {}
  }
  return envSecret || tokenSecret || getFallbackPacSecret();
}

export function createCredsRouter(getSharedToken: () => string): Router {
  const router = Router();

  const credsLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 60,
    message: "Rate limit exceeded for credentials endpoint.",
  });

  const syncLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 120,
    message: "Rate limit exceeded for extension heartbeat sync.",
  });

  const pacLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 180,
    message: "Too many PAC script requests.",
  });

  const enrollmentTracker = new EnrollmentTracker(60_000, 10);

  // GET /creds
  router.get("/creds", credsLimiter, async (req: Request, res: Response) => {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("X-Content-Type-Options", "nosniff");

      const clientHost = getClientIp(req);
      const xExtTokenHeader = req.headers["x-ext-token"];
      const xExtToken = Array.isArray(xExtTokenHeader) ? xExtTokenHeader[0] : xExtTokenHeader;
      const rawInstanceId = req.query.instanceId !== undefined && req.query.instanceId !== ""
        ? String(req.query.instanceId)
        : (req.headers["x-instance-id"] !== undefined && req.headers["x-instance-id"] !== ""
            ? (Array.isArray(req.headers["x-instance-id"]) ? req.headers["x-instance-id"][0] : String(req.headers["x-instance-id"]))
            : undefined);

      if (rawInstanceId !== undefined) {
        if (!isSafeInstanceId(rawInstanceId)) {
          return res.status(400).json({ error: "Invalid instanceId" });
        }
      }

      const instanceId = rawInstanceId ? rawInstanceId.trim() : undefined;
      if (!instanceId) {
        recordAudit({
          ip: clientHost,
          endpoint: "/creds",
          status: 403,
          result: "REJECTED_TOKEN",
          details: "Missing instanceId on /creds",
        });
        return res.status(403).json({ detail: "Forbidden" });
      }

      const token = getSharedToken();
      const auth = authenticateExtRequest(xExtToken, instanceId, token, { isSync: false });
      if (!token || !xExtToken || !auth.authenticated) {
        recordAudit({
          ip: clientHost,
          endpoint: "/creds",
          status: 403,
          result: "REJECTED_TOKEN",
          details: "Invalid or missing X-Ext-Token",
        });
        return res.status(403).json({ detail: "Forbidden" });
      }

      const meta = instanceId ? getInstanceMeta(instanceId) : undefined;
      const adConfig = adSyncService.getConfig();
      if (adConfig.enabled) {
        if (!meta?.domainUser && adConfig.rejectUnknownUsers) {
          recordAudit({
            ip: clientHost,
            endpoint: "/creds",
            status: 403,
            result: "REJECTED_TOKEN",
            details: "AD identity required on /creds",
          });
          return res.status(403).json({ detail: "Forbidden: AD identity required" });
        }
        if (meta?.domainUser && !isDomainUserAllowed(meta.domainUser)) {
          if (instanceId) {
            revokeInstanceToken(instanceId, "ad_killswitch");
          }
          recordAudit({
            ip: clientHost,
            endpoint: "/creds",
            status: 403,
            result: "REJECTED_TOKEN",
            details: `Access revoked by Active Directory on /creds for: ${meta.domainUser}`,
          });
          return res.status(403).json({ detail: "Forbidden: Access revoked by Active Directory" });
        }
      }

      const creds = await readCurrentCredsAsync();
      if (!creds) {
        recordAudit({
          ip: clientHost,
          endpoint: "/creds",
          status: 503,
          result: "STORE_ERROR",
          details: "Credentials store unreadable",
        });
        return res.status(503).json({ detail: "Credentials store error" });
      }

      recordAudit({
        ip: clientHost,
        endpoint: "/creds",
        status: 200,
        result: "SERVED",
        details: `Served user: ${creds.user}`,
      });

      return res.json({ user: creds.user, pass: creds.pass });
    } catch (err) {
      console.error("[creds] Error processing credentials request:", err);
      if (!res.headersSent) {
        return res.status(500).json({ error: "Internal Server Error" });
      }
    }
  });

  // POST /api/sync
  router.post("/api/sync", express.json({ limit: "16kb" }), syncLimiter, async (req: Request, res: Response) => {
    try {
      const rawContentLength = req.headers["content-length"];
      const contentLength = typeof rawContentLength === "string" ? parseInt(rawContentLength, 10) : 0;
      let bodyTooLarge = false;
      if (req.body && typeof req.body === "object") {
        try {
          const bodyStr = JSON.stringify(req.body);
          if (Buffer.byteLength(bodyStr, "utf8") > 16384) {
            bodyTooLarge = true;
          }
        } catch {}
      }
      if ((Number.isFinite(contentLength) && contentLength > 16384) || bodyTooLarge) {
        return res.status(413).json({ error: "Payload Too Large: max 16kb allowed" });
      }

      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
      const clientHost = getClientIp(req);
      const xExtTokenHeader = req.headers["x-ext-token"];
      const xExtToken = Array.isArray(xExtTokenHeader) ? xExtTokenHeader[0] : xExtTokenHeader;
      const token = getSharedToken();

      const { instanceId: bodyInstanceId, version, extensionId, activeProxyMode, group, selectedProxyId, domainUser, browser } = req.body || {};
      const headerInstanceId = req.headers["x-instance-id"];
      const rawInstanceId = bodyInstanceId !== undefined && bodyInstanceId !== null
        ? bodyInstanceId
        : (Array.isArray(headerInstanceId) ? headerInstanceId[0] : headerInstanceId);

      if (rawInstanceId !== undefined && rawInstanceId !== null) {
        if (!isSafeInstanceId(rawInstanceId)) {
          return res.status(400).json({ error: "Invalid instanceId" });
        }
      }

      const instanceId = rawInstanceId ? String(rawInstanceId).trim() : undefined;
      const cleanDomainUser = typeof domainUser === "string" ? domainUser.trim() : undefined;

      const auth = authenticateExtRequest(xExtToken, instanceId, token, { isSync: true, domainUser: cleanDomainUser });
      if (!token || !xExtToken || !auth.authenticated) {
        recordAudit({
          ip: clientHost,
          endpoint: "/api/sync",
          status: 403,
          result: "REJECTED_TOKEN",
          details: "Invalid or missing X-Ext-Token",
        });
        return res.status(403).json({ detail: "Forbidden" });
      }

      const existingMeta = instanceId ? getInstanceMeta(instanceId) : undefined;

      // Anti-spoofing check: bind instanceId to the first registered domainUser.
      // Any attempt to switch domainUser on an existing instance without admin reset is rejected.
      if (instanceId && existingMeta?.domainUser && cleanDomainUser) {
        if (existingMeta.domainUser.toLowerCase() !== cleanDomainUser.toLowerCase()) {
          recordAudit({
            ip: clientHost,
            endpoint: "/api/sync",
            status: 403,
            result: "REJECTED_TOKEN",
            details: `Domain user spoofing attempt: instance '${instanceId}' bound to '${existingMeta.domainUser}' but presented '${cleanDomainUser}'`,
          });
          return res.status(403).json({
            ok: false,
            error: "Domain user mismatch: instance is bound to a different domain user",
            action: "DISABLE_PROXY",
          });
        }
      }

      // Active Directory membership & Kill-Switch
      const adConfig = adSyncService.getConfig();
      if (adConfig.enabled) {
        const effectiveUser = cleanDomainUser || existingMeta?.domainUser;
        if (!effectiveUser) {
          if (adConfig.rejectUnknownUsers) {
            recordAudit({
              ip: clientHost,
              endpoint: "/api/sync",
              status: 403,
              result: "REJECTED_TOKEN",
              details: "AD identity required: domainUser is missing",
            });
            return res.status(403).json({
              ok: false,
              error: "AD identity required",
              action: "DISABLE_PROXY",
            });
          }
        } else if (!isDomainUserAllowed(effectiveUser)) {
          if (instanceId) {
            revokeInstanceToken(instanceId, "ad_killswitch");
          }
          recordAudit({
            ip: clientHost,
            endpoint: "/api/sync",
            status: 403,
            result: "REJECTED_TOKEN",
            details: `Access revoked by Active Directory for user: ${effectiveUser}`,
          });
          return res.status(403).json({
            ok: false,
            error: "Access revoked by Active Directory",
            action: "DISABLE_PROXY",
          });
        } else {
          // User is authorized in Active Directory!
          // If instance was previously revoked (and not manually locked by admin), auto-recover it
          if (instanceId && existingMeta?.revoked && existingMeta.revokedReason !== "manual") {
            unrevokeInstanceToken(instanceId);
            recordAudit({
              ip: clientHost,
              endpoint: "/api/sync",
              status: 200,
              result: "CONFIG_UPDATED",
              details: `Access restored by Active Directory for user: ${effectiveUser}`,
            });
          }
        }
      }

      const bldCfg = getBuildConfig();

      if (typeof selectedProxyId === "string" && instanceId && bldCfg.allowUserProxySwitch !== false) {
        const cleanProxyId = selectedProxyId.trim();
        if (cleanProxyId === "" || cleanProxyId === "default") {
          assignInstanceProxy(instanceId, undefined);
        } else if (getProxyById(cleanProxyId)) {
          assignInstanceProxy(instanceId, cleanProxyId);
        }
      }

      let issuedInstanceToken: string | undefined;
      if (auth.shouldEnroll && instanceId) {
        if (enrollmentTracker.check(clientHost)) {
          issuedInstanceToken = crypto.randomBytes(24).toString("hex");
          const tokenHash = crypto.createHash("sha256").update(issuedInstanceToken).digest("hex");
          enrollInstanceToken(instanceId, tokenHash);
        }
      }

      const currentCreds = await readCurrentCredsAsync();
      const proxyConfig = getProxyConfig();

      const meta = instanceId ? getInstanceMeta(instanceId) : undefined;
      const assignedProxyId = meta?.assignedProxyId;
      let effectiveNode = assignedProxyId ? getProxyById(assignedProxyId) : undefined;
      if (effectiveNode && (effectiveNode as any).enabled === false) {
        effectiveNode = undefined;
      }
      if (!effectiveNode) {
        effectiveNode = getActiveProxy();
      }

      const effectiveCreds = effectiveNode
        ? {
            user: effectiveNode.username || (currentCreds ? currentCreds.user : ""),
            pass: effectiveNode.password || (currentCreds ? currentCreds.pass : ""),
          }
        : (currentCreds ? { user: currentCreds.user, pass: currentCreds.pass } : null);

      const effectiveConfig = effectiveNode
        ? {
            ...proxyConfig,
            host: effectiveNode.host,
            port: effectiveNode.port,
            protocol: effectiveNode.protocol,
          }
        : proxyConfig;

      let assignedProfile = resolveProfileForInstance(instanceId, group);

      if (instanceId) {
        try {
          const inst = registerHeartbeat({
            instanceId: String(instanceId),
            ip: clientHost,
            version: String(version || "1.0.0"),
            extensionId: extensionId ? String(extensionId) : undefined,
            userAgent: req.headers["user-agent"],
            browser: typeof browser === "string" ? browser.slice(0, 32) : undefined,
            activeProxyMode: activeProxyMode ? String(activeProxyMode) : undefined,
            group: group ? String(group) : undefined,
            domainUser: domainUser ? String(domainUser).trim() : undefined,
          });
          if (inst.assignedProfileId) {
            const p = getProfileById(inst.assignedProfileId);
            if (p) assignedProfile = p;
          }
        } catch (err) {
          console.warn("[sync] Heartbeat register warning:", err);
        }
      }

      // Generate tailored PAC URL for this instance or profile (HMAC signed).
      // AUDIT-SEC-VERDICT (b): the signature must cover every delivered URL
      // parameter - proxyId picks the exposed node and instanceId drives the
      // revocation gate, so an unsigned value would be tamperable by anyone
      // holding one valid signed URL.
      const pacSecret = resolvePacSecret(getSharedToken);
      const pacParams = { proxyId: effectiveNode?.id, instanceId };
      const { exp, sig } = signPacUrlParams(assignedProfile.id, pacSecret, 86400, pacParams);
      const pacProxyQuery = effectiveNode ? `&proxyId=${encodeURIComponent(effectiveNode.id)}` : "";
      const pacInstanceQuery = instanceId ? `&instanceId=${encodeURIComponent(instanceId)}` : "";
      const pacUrl = `${getBaseUrl(req)}/proxy.pac?profileId=${encodeURIComponent(assignedProfile.id)}&exp=${exp}&sig=${sig}${pacProxyQuery}${pacInstanceQuery}`;

      recordAudit({
        ip: clientHost,
        endpoint: "/api/sync",
        status: 200,
        result: "SYNCED",
        details: `Instance: ${instanceId || "anon"}, Profile: ${assignedProfile.name}${issuedInstanceToken ? " (enrolled)" : ""}`,
      });

      // AUDIT-SRV-P3: instanceId/profile/proxy names are client-influenced -
      // sanitize before logging so they cannot forge extra log lines.
      logger.info(
        `[EXT-SYNC] Instance '${sanitizeSingleLine(instanceId || "anon")}' (v${version || "?"}, IP: ${clientHost}) -> Profile: '${sanitizeSingleLine(assignedProfile.name)}', Proxy: '${sanitizeSingleLine(effectiveNode?.name || "default")}'`
      );

      const availableProxies = getAllProxies(true).map((p) => ({
        id: p.id,
        name: p.name || p.host,
        tag: p.tag,
        protocol: p.protocol,
        host: p.host,
        port: p.port,
      }));
      const probeTimeout = process.env.NODE_ENV === "test" ? 300 : 1500;
      const proxyReachable = await probeProxyTcp(effectiveConfig.host, effectiveConfig.port, probeTimeout);

      const profileRules = Array.isArray(assignedProfile.rules)
        ? assignedProfile.rules
            .filter((r) => r.enabled)
            .map((r) => ({
              name: r.name || "Rule",
              action: r.action,
              targetType: r.targetType || "domain",
              pattern: r.pattern || "",
              domains: expandRuleDomains(r),
            }))
        : [];

      // THEME-SRC-3: dashboard-as-source. While the global sync toggle is ON
      // the panel theme is delivered (palette id / accent / surfaces); OFF or
      // a missing global store falls back to the constructor theme (legacy
      // per-config flag included), absent keys degrade to neutral defaults.
      const srcTheme = resolveSyncThemeForClients(bldCfg as any);

      return res.json({
        ok: true,
        serverTime: new Date().toISOString(),
        ...(issuedInstanceToken ? { instanceToken: issuedInstanceToken } : {}),
        activeProxyId: effectiveNode?.id,
        allowUserProxySwitch: bldCfg.allowUserProxySwitch !== false,
        availableProxies,
        creds: effectiveCreds,
        profileId: assignedProfile.id,
        profileName: assignedProfile.name,
        profileDefaultPolicy: assignedProfile.defaultPolicy || "direct",
        profileRules,
        proxyReachable,
        uiLayout: bldCfg.uiLayout || "console",
        colorPalette: srcTheme.theme.palette,
        theme: srcTheme.theme,
        config: {
          ...effectiveConfig,
          pacUrl,
          uiLayout: bldCfg.uiLayout || "console",
          colorPalette: srcTheme.theme.palette,
        },
      });
    } catch (err) {
      console.error("[creds] Error processing extension sync:", err);
      if (!res.headersSent) {
        return res.status(500).json({ error: "Internal Server Error" });
      }
    }
  });

  // GET /proxy.pac
  router.get("/proxy.pac", pacLimiter, (req: Request, res: Response) => {
    try {
      const clientHost = getClientIp(req);
      const proxyConfig = getProxyConfig();
      const profileId = typeof req.query.profileId === "string" ? req.query.profileId : undefined;
      const instanceId = typeof req.query.instanceId === "string" ? req.query.instanceId : undefined;
      const group = typeof req.query.group === "string" ? req.query.group : undefined;

      let profile = profileId ? getProfileById(profileId) : undefined;
      if (!profile) {
        profile = resolveProfileForInstance(instanceId, group);
      }

      const requireSig = process.env.PAC_REQUIRE_SIGNATURE === "1" || process.env.PAC_REQUIRE_SIGNATURE === "true";
      if (requireSig) {
        const expParam = typeof req.query.exp === "string" ? req.query.exp : "";
        const sigParam = typeof req.query.sig === "string" ? req.query.sig : "";
        // AUDIT-SEC-VERDICT (b): verify over the RAW requested profileId and the
        // exact parameter set the URL delivers (symmetric with signPacUrlParams
        // at /api/sync). Verifying over the profile RESOLVED after fallthrough
        // (instance/group based) would let an unknown profileId self-heal onto
        // whatever resolveProfileForInstance picks - binding the signature to
        // the raw query value keeps every delivered parameter tamper-evident.
        const effectiveProfileId = profileId || "";
        const sigParams = {
          proxyId: typeof req.query.proxyId === "string" ? req.query.proxyId : undefined,
          instanceId: typeof req.query.instanceId === "string" ? req.query.instanceId : undefined,
        };
        const pacSecret = resolvePacSecret(getSharedToken);
        const verifyResult = verifyPacUrlParams(effectiveProfileId, expParam, sigParam, pacSecret, sigParams);
        if (!verifyResult.valid) {
          recordAudit({
            ip: clientHost,
            endpoint: "/proxy.pac",
            status: 403,
            result: "REJECTED_TOKEN",
            details: `PAC signature rejected: ${verifyResult.reason}`,
          });
          return res.status(403).json({ ok: false, error: `PAC signature verification failed: ${verifyResult.reason}` });
        }
      }

      const proxyId = typeof req.query.proxyId === "string" ? req.query.proxyId : undefined;
      const targetNode = proxyId ? getProxyById(proxyId) : undefined;
      const targetProxyConfig = targetNode
        ? { ...proxyConfig, host: targetNode.host, port: targetNode.port, protocol: targetNode.protocol, isExplicit: true }
        : proxyConfig;
      const pacContent = renderPacForInstance(instanceId, profile, targetProxyConfig);
      res.setHeader("Content-Type", "application/x-ns-proxy-autoconfig");
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.send(pacContent);
    } catch (err) {
      console.error("[creds] Error generating PAC script:", err);
      if (!res.headersSent) {
        return res.status(500).json({ error: "Internal Server Error" });
      }
    }
  });

  return router;
}
