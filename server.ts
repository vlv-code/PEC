import "./src/loadEnv.js";
import express, { Request, Response, NextFunction } from "express";
import fs from "node:fs";
import path from "node:path";
import { ensureKeyExists, packageExtension } from "./src/packager.js";
import { startScheduler, stopScheduler } from "./src/scheduler.js";
import { atomicWriteCreds, ensureCredsStore, getCredsStorePath } from "./src/rotate.js";
import { securityHeadersMiddleware, safeCorsMiddleware, createTokenAuthMiddleware, resolveAdminToken } from "./src/middleware/security.js";
import { assertPacSignatureEnv } from "./src/pacSigner.js";
import { createCredsRouter } from "./src/routes/credsRoutes.js";
import { createRoutingRouter } from "./src/routes/routingRoutes.js";
import { createInstancesRouter } from "./src/routes/instancesRoutes.js";
import { createBuilderRouter } from "./src/routes/builderRoutes.js";
import { createAppBuilderRouter } from "./src/routes/appBuilderRoutes.js";
import { createRotationRouter } from "./src/routes/rotationRoutes.js";
import { createSystemRouter } from "./src/routes/systemRoutes.js";
import { createAuthRouter, createCookieAuthenticator } from "./src/routes/authRoutes.js";
import { createProxiesRouter } from "./src/routes/proxiesRoutes.js";
import { createReleasesRouter } from "./src/routes/releasesRoutes.js";
import { createAppSyncRouter } from "./src/routes/appSyncRoutes.js";
import { createMetricsRouter } from "./src/routes/metricsRoutes.js";
import { createAdRouter } from "./src/routes/adRoutes.js";
import { createServerThemeRouter } from "./src/routes/serverThemeRoutes.js";
import { recordRateLimitBlock } from "./src/metrics.js";
import { logger } from "./src/logger.js";
import { initDefaultProxyIfNeeded } from "./src/proxies.js";
import { initDashboardCredentials } from "./src/auth.js";
import { renderDashboardHtml } from "./src/views/dashboardView.js";
import { getAppVersion } from "./src/version.js";
import { getClientIp } from "./src/audit.js";

// .env is loaded by the "./src/loadEnv.js" side-effect import above - before
// any module body (scheduler, auth, packager...) reads env at load time.

const app = express();
const PORT = parseInt(process.env.PORT || "3000", 10);
const HOST = process.env.HOST || "0.0.0.0";

// Express 4 does not route async rejections to the error handler; this net
// keeps an unforeseen rejected promise from taking the whole server down.
process.on("unhandledRejection", (reason) => {
  logger.error("[unhandledRejection]", reason);
});

// Trust proxy configuration: controls how Express resolves client IPs from
// X-Forwarded-For. Leave disabled (default) unless the server runs behind a
// reverse proxy such as nginx - otherwise clients can spoof their IP and
// bypass rate limits. Valid values: false | true | <number of trusted hops>.
const TRUST_PROXY_RAW = (process.env.TRUST_PROXY || "false").trim();
let trustProxySetting: boolean | number = false;
if (TRUST_PROXY_RAW === "true") {
  trustProxySetting = true;
} else if (/^\d+$/.test(TRUST_PROXY_RAW) && TRUST_PROXY_RAW !== "0") {
  trustProxySetting = parseInt(TRUST_PROXY_RAW, 10);
}
app.set("trust proxy", trustProxySetting);

const DEFAULT_TOKEN = "corp-proxy-secret-token-change-me";
const EXT_SHARED_TOKEN = process.env.EXT_SHARED_TOKEN || DEFAULT_TOKEN;
const isDefaultTokenInUse = EXT_SHARED_TOKEN === DEFAULT_TOKEN;

if (process.env.NODE_ENV === "production" && isDefaultTokenInUse) {
  logger.error("[FATAL SECURITY ERROR] EXT_SHARED_TOKEN is set to the default insecure value in production!");
  logger.error("Please configure a strong random EXT_SHARED_TOKEN in .env or environment variables.");
  process.exit(1);
}

// Two-token model: the fleet token (EXT_SHARED_TOKEN) is low-privilege - it
// authenticates extensions and is intentionally baked into CRX/GPO artifacts.
// The admin token (ADMIN_TOKEN) never leaves the server and unlocks every
// management API. Keeping them apart stops a leaked artifact or a workstation
// registry read from granting full admin access.
let ADMIN_TOKEN: string;
let adminTokenGenerated = false;
try {
  const resolved = resolveAdminToken(process.env);
  ADMIN_TOKEN = resolved.token;
  adminTokenGenerated = resolved.generated;
} catch (err) {
  logger.error("[pec-server] FATAL:", err instanceof Error ? err.message : err);
  process.exit(1);
}
if (ADMIN_TOKEN === EXT_SHARED_TOKEN) {
  logger.error("[SECURITY WARNING] ADMIN_TOKEN must be distinct from EXT_SHARED_TOKEN - the fleet token ships in public artifacts.");
  process.exit(1);
}

// AUDIT-SEC-VERDICT (b): PAC_REQUIRE_SIGNATURE=true without an explicit
// PAC_SIGNING_SECRET would degrade the HMAC key to the fleet token, which is
// public in CRX artifacts - the "required" signature becomes forgeable.
// Fail fast at startup instead of silently weakening the mode.
try {
  assertPacSignatureEnv(process.env);
} catch (err) {
  logger.error("[pec-server] FATAL:", err instanceof Error ? err.message : err);
  process.exit(1);
}

// PUBLIC_BASE_URL must be a bare origin when set: it is baked verbatim into
// updates.xml codebase and GPO reg config, so a sloppy value poisons fleet
// artifacts. Invalid value -> fail fast; missing -> loud one-time warning.
const PUBLIC_BASE_URL_RAW = (process.env.PUBLIC_BASE_URL || "").trim();
if (PUBLIC_BASE_URL_RAW) {
  if (!/^https?:\/\/[a-z0-9.\-]+(:\d{1,5})?$/i.test(PUBLIC_BASE_URL_RAW.replace(/\/+$/, "")) || PUBLIC_BASE_URL_RAW !== PUBLIC_BASE_URL_RAW.replace(/\/+$/, "")) {
    logger.error(
      `[pec-server] FATAL: PUBLIC_BASE_URL must be a bare origin like https://pec.example.corp (no path, no trailing slash). Got: "${PUBLIC_BASE_URL_RAW}"`
    );
    process.exit(1);
  }
} else {
  logger.warn(
    "[SECURITY WARNING] PUBLIC_BASE_URL is not set - generated artifacts (updates.xml, GPO, pacUrl) will be derived from the incoming Host header. Set PUBLIC_BASE_URL in .env for production."
  );
}
const CREDS_STORE = getCredsStorePath();

// Dashboard login credentials (username + password, scrypt-hashed on disk).
// Initialized from dashboard_auth.json, or awaits first-run onboarding
// via ADMIN_TOKEN if the file is not yet created.
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || "admin").trim().toLowerCase() || "admin";
const credBootstrap = initDashboardCredentials({ username: ADMIN_USERNAME, fallbackPassword: ADMIN_TOKEN, autoCreate: false });
if (credBootstrap.setupRequired) {
  logger.info(
    "[auth] Initial setup required. Open the dashboard to authenticate with ADMIN_TOKEN and configure your credentials."
  );
} else if (credBootstrap.usingFallbackPassword) {
  logger.warn(
    "[SECURITY WARNING] Dashboard password defaults to ADMIN_TOKEN (username: " + ADMIN_USERNAME + "). " +
      "Set ADMIN_PASSWORD in .env or change the password in the dashboard settings."
  );
}

// Initialize initial credentials if not found (random password, never hardcoded)
if (!fs.existsSync(CREDS_STORE)) {
  logger.info(`[pec-server] Initializing credentials storage at ${CREDS_STORE}`);
  ensureCredsStore(CREDS_STORE);
}
initDefaultProxyIfNeeded();

// Ensure RSA private/public key and base extension distribution package exist
try {
  ensureKeyExists();
  const initialBaseUrl = (process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");
  packageExtension(initialBaseUrl);
  logger.info(`[pec-server] Initial Chrome Extension package generated for ${initialBaseUrl}`);
} catch (err) {
  logger.warn("[pec-server] Initial packaging notice:", err);
}

// Start background rotation scheduler
startScheduler();

// Request logging middleware for docker & container observability
app.use((req: Request, res: Response, next: NextFunction) => {
  const start = Date.now();
  const clientIp = getClientIp(req);

  res.on("finish", () => {
    const duration = Date.now() - start;
    const status = res.statusCode;
    const url = req.originalUrl || req.url;

    // Skip static assets to keep docker logs clean unless there is an error
    if ((url.endsWith(".css") || url.endsWith(".js") || url.endsWith(".ico") || url.endsWith(".png")) && status < 400) {
      return;
    }

    let tag = "[HTTP]";
    if (url.startsWith("/api/sync")) {
      tag = "[EXT-SYNC]";
    } else if (url.startsWith("/api/app/sync")) {
      tag = "[APP-SYNC]";
    } else if (url.startsWith("/api/releases") || url.startsWith("/updates")) {
      tag = "[RELEASE]";
    } else if (url.startsWith("/api/builder") || url.startsWith("/api/app-builder")) {
      tag = "[BUILDER]";
    } else if (url.startsWith("/api/auth")) {
      tag = "[AUTH]";
    } else if (url.startsWith("/creds")) {
      tag = "[CREDS]";
    } else if (url.startsWith("/proxy.pac")) {
      tag = "[PAC]";
    } else if (url.startsWith("/api/routing")) {
      tag = "[ROUTING]";
    } else if (url.startsWith("/api/proxies") || url.startsWith("/api/3xui")) {
      tag = "[PROXIES]";
    }

    if (status === 429) {
      recordRateLimitBlock(url.split("?")[0]);
    }

    const logMessage = `${tag} ${req.method} ${url} ${status} - ${duration}ms [${clientIp}]`;
    if (status >= 500) {
      logger.error(logMessage);
    } else if (status >= 400) {
      logger.warn(logMessage);
    } else {
      logger.info(logMessage);
    }
  });

  next();
});

// Security Middleware: Headers & CORS
app.use(securityHeadersMiddleware);
app.use(safeCorsMiddleware);

// Authentication gate for management APIs. Two ways in:
//   1. X-Admin-Token bearer header (scripts, automation, API testers);
//   2. a dashboard session cookie (HttpOnly, SameSite=Strict) with the CSRF
//      marker header - the browser never stores the admin token itself.
// /api/sync stays public at the routing layer because it carries its own
// token verification and sliding-window rate limiter (the extension fleet
// authenticates there); /api/ip-echo is a diagnostic echo endpoint used by
// extension popups; /api/auth/* power the dashboard onboarding and login.
const adminAuth = createTokenAuthMiddleware(() => ADMIN_TOKEN, "x-admin-token", createCookieAuthenticator());

// Route-specific large payload handler strictly behind adminAuth (Audit H-4)
app.post("/api/routing/presets/import-file", adminAuth, express.json({ limit: "150mb" }));

// Route-specific 16KB json body limit for sync endpoints before global 1MB parser (D8)
app.use(["/api/sync", "/api/app/sync"], express.json({ limit: "16kb" }));

// Enforce standard 1mb limit globally for all standard endpoints to prevent memory DoS
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ limit: "1mb", extended: true }));

// Enforce max 16KB payload on sync endpoints (M-1)
app.use(["/api/sync", "/api/app/sync"], (req: Request, res: Response, next: NextFunction) => {
  const contentLength = Number(req.headers["content-length"] || 0);
  let bodyTooLarge = false;
  if (req.body && typeof req.body === "object") {
    try {
      if (JSON.stringify(req.body).length > 16384) {
        bodyTooLarge = true;
      }
    } catch {}
  }
  if (contentLength > 16384 || bodyTooLarge) {
    return res.status(413).json({ error: "Payload Too Large: max 16kb allowed" });
  }
  next();
});
const PUBLIC_API_PATHS = new Set([
  "/ip-echo",
  "/sync",
  "/app/sync",
  "/auth/status",
  "/auth/setup-verify",
  "/auth/setup-credentials",
  "/auth/login",
  "/auth/session",
]);
app.use("/api", (req: Request, res: Response, next: NextFunction) => {
  if (PUBLIC_API_PATHS.has(req.path) || req.path.startsWith("/releases/download/")) {
    return next();
  }
  return adminAuth(req, res, next);
});

// Dashboard static assets (dashboard.css / dashboard.min.js) - the client
// script ships as a real .js file so CI can syntax-check it (a TS-only cast
// once leaked into the inline script and killed every dashboard handler).
app.use(
  express.static(path.resolve("./public"), {
    setHeaders: (res) => {
      res.setHeader("Cache-Control", "no-cache");
    },
  })
);

// Chrome Extension distribution updates (whitelisted strictly to updates.xml and .crx)
app.use(
  "/updates",
  (req, res, next) => {
    const allowed = ["/updates.xml", "/extension.crx"];
    const isAllowed = allowed.includes(req.path) || req.path.endsWith(".crx");
    if (!isAllowed) {
      return res.status(404).send("Not Found");
    }
    next();
  },
  express.static(path.resolve(process.env.PEC_UPDATES_DIR || "./dist/updates"), {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith(".crx")) {
        res.setHeader("Content-Type", "application/x-chrome-extension");
        res.setHeader("Content-Disposition", 'attachment; filename="extension.crx"');
      } else if (filePath.endsWith(".xml")) {
        res.setHeader("Content-Type", "application/xml; charset=utf-8");
      }
    },
  })
);

// Mount Modular Routers
app.use(createAuthRouter(() => ADMIN_TOKEN));
app.use(createCredsRouter(() => EXT_SHARED_TOKEN));
app.use(createRoutingRouter());
app.use(createInstancesRouter());
app.use(createBuilderRouter(() => EXT_SHARED_TOKEN, () => ADMIN_TOKEN));
app.use(createAppBuilderRouter(() => EXT_SHARED_TOKEN, () => ADMIN_TOKEN));
app.use(createRotationRouter());
app.use("/api/ad", createAdRouter(adminAuth));
app.use("/api/server-theme", createServerThemeRouter(adminAuth));
app.use(createProxiesRouter());
app.use(createReleasesRouter(() => ADMIN_TOKEN, createCookieAuthenticator(), () => EXT_SHARED_TOKEN));
app.use(createAppSyncRouter(() => EXT_SHARED_TOKEN, () => ADMIN_TOKEN, createCookieAuthenticator()));
app.use(
  createSystemRouter({
    port: PORT,
    getFleetToken: () => EXT_SHARED_TOKEN,
    defaultFleetToken: DEFAULT_TOKEN,
    adminTokenConfigured: Boolean(process.env.ADMIN_TOKEN),
    credsStorePath: CREDS_STORE,
  })
);
const isMetricsPublic = process.env.PEC_METRICS_PUBLIC === "true";
app.use(
  createMetricsRouter({
    adminAuthMiddleware: adminAuth,
    allowPublic: isMetricsPublic,
  })
);

// Management Dashboard UI
app.get("/", (req: Request, res: Response) => {
  if (req.headers.accept?.includes("application/json") && !req.headers.accept?.includes("text/html")) {
    return res.json({
      title: "Corp Proxy Auth & Extension Studio",
      version: getAppVersion(),
      description: "Mini-server managing selective routing, GeoBases, extension constructor studio, GPO distribution, and 3x-ui rotation.",
      endpoints: [
        "GET /healthz",
        "GET /creds",
        "POST /api/sync",
        "GET /proxy.pac",
        "GET /updates/updates.xml",
        "GET /updates/extension.crx",
        "GET /api/routing/profiles",
        "POST /api/routing/profiles",
        "GET /api/routing/presets",
        "GET /api/builder/config",
        "POST /api/builder/build",
        "GET /api/builder/files",
        "POST /api/builder/file",
        "GET /api/instances",
        "POST /api/instances/assign-profile",
        "GET /api/rotation/config",
        "POST /api/rotation/config",
        "POST /api/rotation/rotate-now",
        "POST /api/3xui/test",
        "GET /api/status",
        "GET /api/github/releases",
      ],
    });
  }

  const html = renderDashboardHtml({
    isDefaultTokenInUse,
  });
  // Content-Security-Policy: blocks loading of external scripts/styles and
  // neutralizes whole classes of injected-content attacks. 'unsafe-inline' in
  // script-src is still required by the dashboard's inline onclick handlers
  // (the script body itself ships as /dashboard.min.js); all dynamic values
  // are additionally HTML-escaped at render time.
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; " +
      "base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
  );
  res.type("html").send(html);
});

// Global API & Express error-handling middleware - ensures structured JSON error responses.
// Exported for unit tests (AUDIT-SRV-P3: 5xx bodies must not mirror internals).
export function globalApiErrorHandler(err: any, req: Request, res: Response, next: NextFunction) {
  if (err) {
    const status = typeof err.status === "number" ? err.status : typeof err.statusCode === "number" ? err.statusCode : 500;
    const isPayloadTooLarge = err.type === "entity.too.large" || status === 413;
    let message = err.message || "Internal Server Error";
    if (isPayloadTooLarge) {
      const limitBytes = typeof err.limit === "number" ? err.limit : (req.path.includes("import-file") ? 150 * 1024 * 1024 : 1024 * 1024);
      const limitStr = limitBytes >= 1024 * 1024 ? `${Math.round(limitBytes / (1024 * 1024))}MB` : `${Math.round(limitBytes / 1024)}KB`;
      message = `Payload Too Large: request body exceeds the server limit (max ${limitStr})`;
    }
    // AUDIT-SRV-P3: unexpected 5xx bodies must not mirror internal error text
    // (stack fragments, filesystem paths, driver details) to the client;
    // full diagnostics stay in the server log line above.
    if (status >= 500 && !isPayloadTooLarge) {
      message = "Internal Server Error";
    }

    if (status >= 400 && status < 500) {
      logger.warn(`[HTTP] [WARN] ${req.method} ${req.url} ${status} - ${message}`);
    } else {
      logger.error(`[HTTP] [ERROR] ${req.method} ${req.url} ${status} -`, err);
    }

    if (res.headersSent) {
      return next(err);
    }

    return res.status(status).json({
      ok: false,
      error: message,
    });
  }
  next();
}

app.use(globalApiErrorHandler);

if (process.env.NODE_ENV !== "test" && process.env.PEC_DISABLE_LISTEN !== "true") {
  const server = app.listen(PORT, HOST, () => {
    const publicUrl = (process.env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, "");
    const displayHost = HOST === "0.0.0.0" ? "127.0.0.1" : HOST;
    const baseDisplayUrl = publicUrl || `http://${displayHost}:${PORT}`;

    console.log("==================================================================");
    console.log(`[pec-server] PEC Proxy Server & Client Studio v${getAppVersion()}`);
    console.log(`[pec-server] Active listening on: http://${HOST}:${PORT}`);
    console.log(`[pec-server] Public Base URL:     ${publicUrl || "(dynamic / derived from Host header)"}`);
    console.log(`[pec-server] Web Dashboard:       ${baseDisplayUrl}/`);
    console.log(`[pec-server] PAC Script:          ${baseDisplayUrl}/proxy.pac`);
    console.log(`[pec-server] Extension Sync:      POST ${baseDisplayUrl}/api/sync`);
    console.log(`[pec-server] Desktop App Sync:    POST ${baseDisplayUrl}/api/app/sync`);
    console.log("==================================================================");
    if (isDefaultTokenInUse) {
      console.warn(`[SECURITY WARNING] The default authentication token is in use! Please configure EXT_SHARED_TOKEN in .env for production safety.`);
    }
    if (adminTokenGenerated) {
      console.warn(
        `[SECURITY WARNING] ADMIN_TOKEN is not configured - generated a development-only admin token for this run: ${ADMIN_TOKEN}\n` +
          `[SECURITY WARNING] Development only: restarting the server will change this token. Set ADMIN_TOKEN in .env for a stable value.`
      );
    }
  });

  // AUDIT-SRV-P3: an unhandled 'error' event on the net.Server crashes with a
  // raw stack trace. The common case - port already bound - must produce a
  // clean, actionable message instead.
  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err?.code === "EADDRINUSE") {
      console.error(
        `[pec-server] FATAL: port ${PORT} is already in use (EADDRINUSE). ` +
          `Stop the competing instance or set PORT to a free value.`
      );
    } else {
      console.error(`[pec-server] FATAL: HTTP server error:`, err);
    }
    process.exit(1);
  });

  let isShuttingDown = false;
  server.on("request", (_req, res) => {
    if (isShuttingDown && !res.headersSent) {
      res.setHeader("Connection", "close");
    }
  });

  const gracefulShutdown = (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    logger.info(`[pec-server] Received ${signal} - initiating graceful shutdown...`);

    try {
      stopScheduler();
    } catch (err) {
      logger.error("[pec-server] Error stopping scheduler:", err);
    }

    const forceTimer = setTimeout(() => {
      logger.warn("[pec-server] Shutdown timeout reached, forcing exit.");
      process.exit(0);
    }, 5000);
    forceTimer.unref?.();

    const idleTimer = setTimeout(() => {
      if (typeof server.closeIdleConnections === "function") {
        server.closeIdleConnections();
      }
    }, 500);
    idleTimer.unref?.();

    server.close((err) => {
      clearTimeout(forceTimer);
      clearTimeout(idleTimer);
      if (err) {
        logger.error("[pec-server] Error during server close:", err);
        process.exit(1);
      }
      logger.info("[pec-server] Server closed gracefully.");
      process.exit(0);
    });
  };

  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
  process.on("message", (msg) => {
    if (
      msg === "SIGTERM" ||
      msg === "shutdown" ||
      (typeof msg === "object" && msg !== null && (msg as any).type === "SIGTERM")
    ) {
      gracefulShutdown("SIGTERM");
    }
  });
}

export default app;
