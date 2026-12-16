import { Router, Request, Response } from "express";
import { getActiveInstances, assignInstanceProfile, assignInstanceProxy, deleteInstance, revokeInstanceToken, unrevokeInstanceToken, getProxyConfig, updateProxyConfig, isInstanceMetaActive, gcStaleInstanceMeta, getMetaGcStaleDays } from "../instances.js";
import { getProxyById } from "../proxies.js";
import { recordAudit, getClientIp } from "../audit.js";
import { sanitizeSingleLine } from "../logger.js";
import type { ProxyConfiguration } from "../types.js";

const ALLOWED_PROXY_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "enabled",
  "protocol",
  "host",
  "port",
  "bypassList",
  "pacScript",
  "pacUrl",
  "syncIntervalMs",
  "killSwitch",
  "activeProfileId",
  "routingMode",
]);

function filterProxyConfig(input: any): Partial<ProxyConfiguration> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const filtered: Record<string, any> = {};
  for (const key of Object.keys(input)) {
    if (ALLOWED_PROXY_CONFIG_KEYS.has(key)) {
      filtered[key] = input[key];
    }
  }
  return filtered;
}

export function createInstancesRouter(): Router {
  const router = Router();

  router.get("/api/instances", (_req: Request, res: Response) => {
    const list = getActiveInstances();
    res.json({
      total: list.length,
      online: list.filter((i) => i.status === "ONLINE").length,
      instances: list,
    });
  });

  router.post("/api/instances/assign-profile", (req: Request, res: Response) => {
    const { instanceId, profileId, group } = req.body || {};
    if (!instanceId) {
      return res.status(400).json({ error: "instanceId is required" });
    }
    try {
      assignInstanceProfile(
        String(instanceId),
        profileId ? String(profileId) : undefined,
        group ? String(group) : undefined
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return res.status(400).json({ error: msg });
    }
    res.json({ ok: true });
  });

  router.post("/api/instances/assign-proxy", (req: Request, res: Response) => {
    const { instanceId, proxyId } = req.body || {};
    if (!instanceId) {
      return res.status(400).json({ error: "instanceId is required" });
    }
    try {
      let cleanProxyId: string | undefined = undefined;
      if (proxyId !== undefined && proxyId !== null) {
        const trimmed = String(proxyId).trim();
        if (trimmed !== "" && trimmed !== "default") {
          const node = getProxyById(trimmed);
          if (!node) {
            return res.status(400).json({ error: "Proxy node not found" });
          }
          cleanProxyId = node.id;
        }
      }
      assignInstanceProxy(String(instanceId), cleanProxyId);
      recordAudit({
        ip: getClientIp(req),
        endpoint: "/api/instances/assign-proxy",
        status: 200,
        result: "CONFIG_UPDATED",
        details: `Assigned proxy ${cleanProxyId || "default"} to instance ${instanceId}`,
      });
      res.json({ ok: true, instanceId: String(instanceId), assignedProxyId: cleanProxyId || null });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: msg });
    }
  });

  router.post("/api/instances/bulk-assign-proxy", (req: Request, res: Response) => {
    const { instanceIds, proxyId } = req.body || {};
    if (!Array.isArray(instanceIds) || instanceIds.length === 0) {
      return res.status(400).json({ error: "instanceIds array is required" });
    }
    let cleanProxyId: string | undefined = undefined;
    if (proxyId !== undefined && proxyId !== null) {
      const trimmed = String(proxyId).trim();
      if (trimmed !== "" && trimmed !== "default") {
        const node = getProxyById(trimmed);
        if (!node) {
          return res.status(400).json({ error: "Proxy node not found" });
        }
        cleanProxyId = node.id;
      }
    }
    let count = 0;
    for (const id of instanceIds) {
      try {
        assignInstanceProxy(String(id), cleanProxyId);
        count++;
      } catch {}
    }
    recordAudit({
      ip: getClientIp(req),
      endpoint: "/api/instances/bulk-assign-proxy",
      status: 200,
      result: "CONFIG_UPDATED",
      details: `Bulk assigned proxy ${cleanProxyId || "default"} to ${count} instances`,
    });
    res.json({ ok: true, count });
  });

  router.post("/api/instances/bulk-assign-profile", (req: Request, res: Response) => {
    const { instanceIds, profileId, group } = req.body || {};
    if (!Array.isArray(instanceIds) || instanceIds.length === 0) {
      return res.status(400).json({ error: "instanceIds array is required" });
    }
    let count = 0;
    for (const id of instanceIds) {
      try {
        assignInstanceProfile(
          String(id),
          profileId ? String(profileId) : undefined,
          group ? String(group) : undefined
        );
        count++;
      } catch {}
    }
    recordAudit({
      ip: getClientIp(req),
      endpoint: "/api/instances/bulk-assign-profile",
      status: 200,
      result: "CONFIG_UPDATED",
      details: `Bulk assigned profile ${profileId || "default"} to ${count} instances`,
    });
    res.json({ ok: true, count });
  });

  router.post("/api/instances/bulk-revoke-tokens", (req: Request, res: Response) => {
    const { instanceIds } = req.body || {};
    if (!Array.isArray(instanceIds) || instanceIds.length === 0) {
      return res.status(400).json({ error: "instanceIds array is required" });
    }
    let count = 0;
    for (const id of instanceIds) {
      try {
        const revoked = revokeInstanceToken(String(id), "manual");
        if (revoked) count++;
      } catch {}
    }
    recordAudit({
      ip: getClientIp(req),
      endpoint: "/api/instances/bulk-revoke-tokens",
      status: 200,
      result: "CONFIG_UPDATED",
      details: `Bulk revoked tokens for ${count} instances`,
    });
    res.json({ ok: true, count });
  });

  router.post("/api/instances/bulk-delete", (req: Request, res: Response) => {
    const { instanceIds, force } = req.body || {};
    if (!Array.isArray(instanceIds) || instanceIds.length === 0) {
      return res.status(400).json({ error: "instanceIds array is required" });
    }
    // Guard-1 (APP-REPAIR-POLICY / ANAMNESIS): without an explicit force flag,
    // recently ACTIVE instances are SKIPPED (bulk-delete answers 200 with the
    // skipped count, not 409) — block-style deletes of live records orphan
    // legacy clients (INC-APP401-014 trigger class).
    const forceMode = force === true || String(force ?? "") === "1";
    let count = 0;
    let skipped = 0;
    for (const id of instanceIds) {
      try {
        if (!forceMode && isInstanceMetaActive(String(id))) {
          skipped++;
          continue;
        }
        const removed = deleteInstance(String(id));
        if (removed) count++;
      } catch {}
    }
    recordAudit({
      ip: getClientIp(req),
      endpoint: "/api/instances/bulk-delete",
      status: 200,
      result: "CONFIG_UPDATED",
      details:
        `Bulk deleted ${count} instances` +
        (skipped > 0 ? `, skipped ${skipped} recently active (Guard-1)` : "") +
        (forceMode ? ", force mode" : ""),
    });
    res.json({ ok: true, count, skipped });
  });

  router.delete("/api/instances/:id", (req: Request, res: Response) => {
    // Guard-1 (APP-REPAIR-POLICY / ANAMNESIS): deleting a recently ACTIVE
    // instance orphans its client — refuse with 409 unless ?force=1 is given.
    // Records without lastSeen are never blocked (they never heartbeated).
    if (String(req.query?.force ?? "") !== "1" && isInstanceMetaActive(String(req.params.id || ""))) {
      recordAudit({
        ip: getClientIp(req),
        endpoint: "/api/instances/:id",
        status: 409,
        result: "REJECTED_TOKEN",
        details: `Guard-1: delete of recently active instance ${sanitizeSingleLine(String(req.params.id || ""))} blocked; ?force=1 required`,
      });
      return res.status(409).json({
        ok: false,
        removed: false,
        error: "Conflict: instance was active within the last 24 hours; pass ?force=1 to delete anyway",
        guard: "active-instance",
      });
    }
    const removed = deleteInstance(req.params.id);
    recordAudit({
      ip: getClientIp(req),
      endpoint: "/api/instances/:id",
      status: 200,
      result: "CONFIG_UPDATED",
      details: `Instance ${req.params.id} ${removed ? "removed" : "not found (no-op)"}`,
    });
    res.json({ ok: true, removed });
  });

  // Stale-meta GC (APP-REPAIR-POLICY verdict 2): admin-only via the global
  // /api gate (server.ts). Removes persistentMeta records silent for more
  // than META_GC_STALE_DAYS (default 90, clamp 1..3650), max 500 per pass;
  // records WITHOUT lastSeen are never removed (fail-closed). The audit
  // summary carries counts only — never instance ids.
  router.post("/api/instances/gc-stale", (req: Request, res: Response) => {
    try {
      const staleDays = getMetaGcStaleDays();
      const summary = gcStaleInstanceMeta(staleDays);
      recordAudit({
        ip: getClientIp(req),
        endpoint: "/api/instances/gc-stale",
        status: 200,
        result: "CONFIG_UPDATED",
        details: `Stale-meta GC (threshold ${staleDays}d): removed ${summary.removed}, scanned ${summary.scanned}`,
      });
      res.json({ ok: true, staleDays, removed: summary.removed, scanned: summary.scanned });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ ok: false, error: msg });
    }
  });

  router.post("/api/instances/:id/revoke-token", (req: Request, res: Response) => {
    const revoked = revokeInstanceToken(req.params.id, "manual");
    recordAudit({
      ip: getClientIp(req),
      endpoint: "/api/instances/:id/revoke-token",
      status: 200,
      result: "CONFIG_UPDATED",
      details: `Instance ${req.params.id} token revoked: ${revoked}`,
    });
    res.json({ ok: true, revoked });
  });

  router.post("/api/instances/:id/unrevoke-token", (req: Request, res: Response) => {
    const unrevoked = unrevokeInstanceToken(req.params.id);
    recordAudit({
      ip: getClientIp(req),
      endpoint: "/api/instances/:id/unrevoke-token",
      status: 200,
      result: "CONFIG_UPDATED",
      details: `Instance ${req.params.id} token unrevoked: ${unrevoked}`,
    });
    res.json({ ok: true, unrevoked });
  });

  router.get("/api/config", (_req: Request, res: Response) => {
    res.json(getProxyConfig());
  });

  router.post("/api/config", (req: Request, res: Response) => {
    try {
      const cleanBody = filterProxyConfig(req.body);
      const updated = updateProxyConfig(cleanBody);
      recordAudit({
        ip: getClientIp(req),
        endpoint: "/api/config",
        status: 200,
        result: "CONFIG_UPDATED",
        details: `Protocol: ${updated.protocol}, Host: ${updated.host}:${updated.port}, Enabled: ${updated.enabled}`,
      });
      res.json(updated);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: msg });
    }
  });

  return router;
}
