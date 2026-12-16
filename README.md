# PEC - Proxy Extension Corp

🌐 **Documentation Language:** **English** | [Русский](README.ru.md)

> [!IMPORTANT]
> **Enterprise Threat Model & Architectural Boundaries**
> PEC is strictly designed for on-premise deployment in closed corporate intranets and enterprise VPNs. Chrome extensions and desktop clients are distributed via Active Directory Group Policies (GPO: ExtensionInstallAllowlist + ExtensionInstallSources, Registry). Security is enforced through perimeter network isolation, AD Security Filtering, and dynamic credential rotation — not via client-side secret obfuscation.

> [!NOTE]
> **Project Status: Official Release (v1.0.10)**
> Active feature development of PEC is complete. The platform is running in production: server core, dynamic PAC generation, browser extension synchronization, native desktop clients (DirectX 11 GUI, WinDivert driver, Linux daemon), and Active Directory GPO deployment. Ongoing support means bug fixes and improvements based on user feedback; issue reports and contributions are welcome.

[![CI Status](https://github.com/vlv-code/PEC/actions/workflows/ci.yml/badge.svg)](https://github.com/vlv-code/PEC/actions)
[![Release](https://img.shields.io/badge/release-v1.0.10-blue.svg)](https://github.com/vlv-code/PEC/releases)
[![Status: Official Release](https://img.shields.io/badge/status-official--release-green.svg)]()
[![Node.js](https://img.shields.io/badge/node.js-%3E%3D20-green.svg)](https://nodejs.org/)
[![Docker](https://img.shields.io/badge/docker-ready-2496ED.svg)](Dockerfile)
[![Chrome Extension](https://img.shields.io/badge/chrome%20extension-MV3-brightgreen.svg)](https://developer.chrome.com/docs/extensions/mv3/)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)
[![Boosty](https://img.shields.io/badge/Donate-Boosty-F15F2C.svg)](https://boosty.to/oovlvoo)
[![USDT TON](https://img.shields.io/badge/Donate-USDT%20TON-26A17B.svg)](#support-the-project)

<!-- META-PROJECT:ENTRY:BEGIN -->
[![Built with Meta-Project](https://img.shields.io/badge/Built%20with-Meta--Project-blueviolet)](https://github.com/vlv-code/meta-project)

Agent instructions: [AGENTS.md](AGENTS.md) | Policy: [.agents/project_knowledge/boundaries.md](.agents/project_knowledge/boundaries.md)
*To inspect, configure, or adapt your environment, run `python scripts/inspect_meta_project.py` or invoke the `init-meta-project` skill.*
<!-- META-PROJECT:ENTRY:END -->

## 👋 What is PEC?

PEC is a **self-hosted platform for corporate proxy management**: a server, branded Chrome/Edge browser extensions, and desktop clients — all built and configured from a single web dashboard. No SaaS, no cloud, no manual browser setup on each workstation.

> ⚠️ **Closed network only.** This server is designed for private networks (LAN or corporate VPN). Public internet exposure is not supported and has not been tested.

### Why use it?

- Controlled corporate proxy without third-party services or per-device manual configuration
- Access restricted to specific Active Directory / LDAP domain groups
- Your own branding: extension name, icon, and colors configured from the web panel

### How it works

1. Deploy the **Docker server** on a host in your corporate network
2. Build **signed browser extensions and desktop clients** from the built-in Studio (name, icon, colors, logo)
3. Deploy via **GPO/GPP** to all workstations (Allowlist + Sources, ExtensionSettings policy)
4. Configure **PAC routing profiles** — which sites go through the proxy, which go direct
5. Restrict access via **Active Directory / LDAP** group membership with a Kill-Switch for instant fleet-wide revocation
6. Enable **automatic credential rotation** on your 3x-ui / Xray panels on a schedule

### Status

Official release. Development is complete; maintenance is limited to fixes based on user feedback.


**PEC - Proxy Extension Corp** is an open-source platform for central proxy fleet management, browser extension construction & packaging (Chrome Manifest V3), Windows Active Directory GPO distribution, and automated credential rotation with Xray / 3x-ui panels.

---

## 🌟 Key Features

1. **PEC-App Native Desktop Client (Windows & Linux)**:
   - Modern hardware-accelerated GUI built with **DirectX 11 & Dear ImGui**, Cyber Blue dark theme, vector corporate branding, and Russian/English localization.
   - Built-in multi-proxy switcher, routing rules inspector, and live connection stream viewer.
   - Automatic UAC elevation on startup, native Windows service daemon (`PECAppSvc`), and standalone installer (`PEC-App-Setup.exe`).
   - Native Linux client: CLI tool, background daemon, automated `deploy.sh` script, and systemd service unit.

2. **Desktop & Extension Loopback Pairing**:
   - Zero-config automatic discovery and pairing between the Chrome browser extension and local desktop client over localhost loopback.
   - Centralized telemetry, proxy synchronization, and unified fallback state.

3. **Extension Constructor Studio & GPO Deployment**:
   - Compiles and signs `.CRX` extension packages on-the-fly using 2048-bit RSA keys.
   - Generates enterprise `updates.xml` manifests for silent Google Chrome auto-updates.
   - **Canonical .REG & GPMC Deployment**: Enterprise-grade Active Directory GPO deployment using clean Windows Registry files (`pec-policy-user.reg`, `pec-policy-machine.reg`, `README-GPO.txt`) and direct configuration of three standard registry parameters in GPMC (`ExtensionInstallForcelist` for installation, `ExtensionSettings` for update channel, and `domainUser = "%USERDOMAIN%\%USERNAME%"` for seamless Zero-Trust identity mapping). Supports cross-browser distribution across Google Chrome, Microsoft Edge, Yandex Browser, and Opera without relying on XML parsers or PowerShell script execution.
   - **Active Directory Web Management & Soft Migration**: Integrated dashboard controls in the GPO tab for runtime LDAPS settings (`data/ad_config.json`), live connection testing (`POST /api/ad/test`), and instant manual sync. Supports phased fleet rollout via Soft Migration mode (`AD_REJECT_UNKNOWN_USERS=false`) with warning telemetry badges (`Legacy`) for unmanaged clients before transitioning to strict Zero-Trust enforcement.
   - Three operational UI modes: **Self-Service Pro** (full diagnostic & temporary bypass controls), **Kiosk / Restricted** (read-only popup), and **Stealth Agent** (invisible background worker).
   - Real-time interactive preview sandbox with instant state simulation (Online, Bypassed, Offline, Re-auth).

4. **Selective Routing & GeoBases (Smart PAC Engine)**:
   - Dynamic Proxy Auto-Configuration (PAC) generation with support for Direct-default or Proxy-default tunneling.
   - High-performance binary geodata parsing for `geosite.dat` and `geoip.dat`.
   - Built-in geo & service presets: Corporate Intranet, AI Tools (ChatGPT, Claude, Gemini), Social Media, Video Streaming, and Ad/Telemetry Sinkholing.
   - Strict PAC script injection sanitization for domain masks, proxy hostnames, and ports.

5. **App Studio & Release Rollback Manager**:
   - Web-based constructor in the dashboard to generate and customize native client profiles (`.pbprofile`), packaging scripts, and deployment policies.
   - One-click version rollback manager with SHA-256 integrity validation and fleet version enforcement.

6. **Automated 3x-ui / Xray Credential Rotation**:
   - Automated inbound password rotation on configurable schedules (15m, 1h, 6h, 24h).
   - Atomic disk writes for credential storage with corruption auto-recovery.
   - SSRF protection prohibiting loopback and cloud metadata endpoint access (`169.254.169.254`).

7. **Fleet Telemetry, Zero-Trust AD Sync & Instant Kill-Switch**:
   - Central heartbeat sync (`POST /api/sync`) tracking extension and desktop client instances, client IP, egress geo, and versioning.
   - **Active Directory Zero-Trust Sync & Instant Kill-Switch**: Periodic server-side LDAPS synchronization (`AD_SYNC_INTERVAL_SEC`) against domain controllers (`AD_LDAP_URL`), verifying client user membership in target security groups (`AD_REQUIRED_GROUP_DN`). Extensions transmit domain identities (`domainUser`), which are bound to instance IDs to prevent identity spoofing. When a user is removed or disabled in AD, the server triggers an instant Kill-Switch on the next sync interval (HTTP 403 with `action: "DISABLE_PROXY"`), forcing the client extension to immediately revert traffic to DIRECT.
   - **Fleet Telemetry & Phased Rollout Badges**: Live telemetry inspector distinguishes verified domain accounts (`badge-ad-user`), warns on unmanaged legacy clients (`badge-legacy`), and provides multi-attribute filtering by domain username, instance ID, browser, or profile.
   - In-memory LRU protection preventing DoS and memory exhaustion.
   - Emergency **Global Kill-Switch** allowing administrators to immediately revert the entire fleet to direct internet routing.

8. **Hardened Architecture & Security**:
   - Segmented CORS restricting administrative API access to Chrome extension origins and same-host.
   - In-memory sliding-window rate limiting for `/creds`, `/api/sync`, and 3x-ui connection tests.
   - Security response headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, etc.).
   - Visual and console security warnings when running with the default shared token.

---

## 🏗 Architecture & Code Structure

The repository provides a unified full-stack ecosystem:

```text
├── server.ts                  # Server entry point, app configuration, static files & routes
├── .env.example               # Template documenting all environment variables
├── client/                    # Native Desktop Client (PEC-App)
│   ├── Windows/               # DirectX 11 / Dear ImGui GUI, service, CLI, and NSIS installer
│   └── Linux/                 # Linux CLI, daemon, and systemd deployment scripts
├── docs/
│   └── openapi.yaml           # OpenAPI 3.1 specification (Two-Token Security Model)
├── public/
│   ├── dashboard.css          # Management console styling
│   └── dashboard.min.js       # Compiled modular UI bundle (esbuild)
├── src/
│   ├── client/                # Modular TypeScript UI source (core, tabs)
│   ├── middleware/
│   │   └── security.ts        # Security headers, segmented CORS, sliding-window rate limiters
│   ├── routes/
│   │   ├── credsRoutes.ts     # /creds, /api/sync, /proxy.pac (rate-limited & token-verified)
│   │   ├── appBuilderRoutes.ts# /api/app-builder/* (desktop client compilation & profiles)
│   │   ├── appSyncRoutes.ts   # /api/app/* (desktop client registration & pairing)
│   │   ├── releasesRoutes.ts  # /api/releases/* (release downloads & rollback management)
│   │   ├── routingRoutes.ts   # /api/routing/* (profiles and presets)
│   │   ├── instancesRoutes.ts # /api/instances/*, /api/config
│   │   ├── builderRoutes.ts   # /api/builder/*, /api/extension/*
│   │   ├── rotationRoutes.ts  # /api/rotation/*, /api/3xui/test (SSRF-protected)
│   │   ├── metricsRoutes.ts   # /metrics, /api/metrics (Prometheus exposition)
│   │   └── systemRoutes.ts    # /healthz, /api/status, /api/github/releases
│   ├── views/
│   │   └── dashboardView.ts   # Management console HTML template & styling
│   ├── appPackager.ts         # Desktop installer packaging, profile and PowerShell script builder
│   ├── releases.ts            # Release manager, rollback engine, and hash verifier
│   ├── instances.ts           # Active fleet instance registry with LRU capacity protection
│   ├── logger.ts              # Structured JSON/development logger with secret masking
│   ├── metrics.ts             # Prometheus metrics registry (fleet sync, 3x-ui, rate limits)
│   ├── packager.ts            # Chrome CRX packager, RSA signer, and GPO generator
│   ├── rotate.ts              # Atomic credential storage, 3x-ui integration, SSRF validator
│   ├── routing.ts             # Smart PAC generator, presets, geodata parser
│   └── scheduler.ts           # Cron rotation scheduler
├── extension/                 # Chrome Manifest V3 extension source template (do not load directly!)
└── dist/
    ├── unpacked/              # Built ready-to-load unpacked Chrome extension
    ├── updates/               # Packed CRX, ZIP, updates.xml
    ├── templates/app/         # Compiled desktop client binaries and templates
    └── server.cjs             # Compiled production Node.js server bundle
```

---

## ⚙️ Configuration (.env)

Copy `.env.example` to `.env` and customize your settings:

```bash
cp .env.example .env
```

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3000` | Port for the HTTP server to listen on |
| `HOST` | `0.0.0.0` | Network interface binding (0.0.0.0 listens on all interfaces) |
| `PUBLIC_BASE_URL` | *(empty)* | Public URL baked into updates.xml / GPO artifacts and desktop profiles; prevents Host-header poisoning. **Required in production** (validated: bare origin, no path/trailing slash) |
| `TRUST_PROXY` | `false` | Client IP resolution: `false` (direct exposure, X-Forwarded-For ignored), `1` (one reverse-proxy hop), `true` (trust all - trusted networks only) |
| `HTTP_PORT` | `80` | Host external HTTP port for Nginx service in `docker-compose.prod.yml` |
| `HTTPS_PORT` | `443` | Host external HTTPS port for Nginx service in `docker-compose.prod.yml` |
| `EXT_SHARED_TOKEN` | `corp-proxy-secret-token-change-me` | **Critical:** Fleet token required by Chrome extensions and desktop clients in `X-Ext-Token` / `X-Fleet-Token` (low privilege - baked into CRX/GPO artifacts) |
| `ADMIN_TOKEN` | *(none; required in production)* | **Critical:** Admin token for ALL management APIs (`X-Admin-Token`). Must be distinct from `EXT_SHARED_TOKEN`; never baked into artifacts |
| `ADMIN_USERNAME` | `admin` | Dashboard login username (bootstrap) |
| `ADMIN_PASSWORD` | *(falls back to `ADMIN_TOKEN`)* | Initial dashboard login password; change it in the dashboard settings — credentials persist as a scrypt hash in `DASHBOARD_AUTH_PATH` |
| `PAC_REQUIRE_SIGNATURE` | `false` | Enforce cryptographic HMAC-SHA256 signature verification on `/proxy.pac` requests |
| `PAC_SIGNING_SECRET` | *(falls back to `EXT_SHARED_TOKEN`)* | Secret HMAC key used for signing and verifying `/proxy.pac` requests |
| `ALLOW_INTERNAL_PANEL` | `false` | Allow connecting to 3x-ui panels located on RFC 1918 private subnets without SSRF guard blocking |
| `PEC_PRIVATE_KEY_PATH` | *(empty)* | Path to RSA private key PEM file for signing CRX packages (defaults to auto-generating `extension/key.pem`) |
| `PEC_PRIVATE_KEY_PEM` | *(empty)* | Inline RSA private key PEM string for signing CRX packages (container environment alternative) |
| `DATA_DIR` | `./data` | Base directory for runtime persistent state files |
| `PROXIES_STORE_PATH` | `./data/proxies.json` | Path to persistent proxies JSON store |
| `CREDS_STORE` | `./data/current_creds.json` | Path to persistent credentials JSON store |
| `DASHBOARD_AUTH_PATH` | `./data/dashboard_auth.json` | Path to the dashboard credential store (scrypt-hashed, never plaintext) |
| `PROXY_CONFIG_PATH` | `./data/proxy_config.json` | Path to saved proxy host, port, and bypass config |
| `ROUTING_PROFILES_PATH` | `./data/routing_profiles.json` | Path to routing profiles store |
| `ROUTING_PRESETS_PATH` | `./data/routing_presets.json` | Path to builtin and custom routing presets store |
| `INSTANCES_META_PATH` | `./data/instances_meta.json` | Path to connected client instances metadata store |
| `ROTATION_CONFIG_PATH` | `./data/rotation_config.json` | Path to rotation scheduler config |
| `ROTATION_HISTORY_PATH` | `./data/rotation_history.json` | Path to rotation history audit log |
| `BUILDER_CONFIG` | `./data/extension_build_config.json` | Path to extension build configuration store |
| `APP_BUILD_CONFIG` | `./data/app_build_config.json` | Path to native desktop app build configuration store |
| `APP_BUILD_INFO` | `./data/app_build_info.json` | Path to desktop client latest build info store |
| `PANELS_3XUI_PATH` | `./data/panels_3xui.json` | Path to 3x-ui panels configuration store |
| `RELEASES_META_PATH` | `./data/releases_meta.json` | Path to releases and version history store |
| `PEC_RELEASES_DIR` | *(empty)* | Directory for published desktop client and extension releases (defaults to `./dist/releases`) |
| `PEC_UPDATES_DIR` | *(empty)* | Directory served for CRX/updates.xml Chrome auto-updates via GPO (defaults to `./dist/updates`) |
| `PROXY_HOST` | `10.0.0.1` | Default proxy host IP or domain name |
| `PROXY_PORT` | `10809` | Default proxy port |
| `PROBE_INSECURE_TLS` | `false` | Ignore TLS certificate errors when probe-checking proxy node availability |
| `PROXY_ECHO_URL` | *(empty)* | Echo endpoint URL used to probe proxy node egress IP (defaults to `http://api.ipify.org?format=json`) |
| `PEC_SYNC_INTERVAL_MIN` | `15` | Background periodic sync interval for extension and desktop app in minutes (alias: `PEC_SYNC_INTERVAL_MINUTES`) |
| `ROTATION_INTERVAL_MIN` | `1440` | Default interval for proxy credential rotation in minutes (24 hours) |
| `APP_REPAIR_STALE_DAYS` | `7` | Re-pair silence threshold in days: a stale instance record can be re-paired over the fleet token only after this long without a heartbeat (range 1..365; garbage falls back to the default) |
| `META_GC_STALE_DAYS` | `90` | Silence period in days before `instances_meta.json` records are removed by `POST /api/instances/gc-stale` / the periodic sweep (range 1..3650; records without lastSeen are never removed; the sweep itself is enabled separately via `META_GC_SWEEP_ENABLED=true`) |
| `XUI_PANEL_URL` | `https://3xui-host:2053/basepath` | Base URL of the 3x-ui management panel |
| `XUI_ADMIN_USER` | `admin` | Admin username for 3x-ui panel login |
| `XUI_ADMIN_PASS` | `change-me` | Admin password for 3x-ui panel login |
| `XUI_INBOUND_REMARK` | `squid-in` | Remark of the inbound proxy to rotate |
| `XUI_INBOUND_TAG` | *(empty)* | Tag of a specific Xray inbound to rotate; empty = auto-discovery via `XUI_INBOUND_REMARK` |
| `XUI_INSECURE_SKIP_VERIFY` | `false` | Disable TLS certificate validation for the 3x-ui panel. ⚠️ MITM risk: use only for self-signed certificates in an isolated network segment |
| `UPDATE_CHECK_REPO` | `vlv-code/PEC` | GitHub repository used for version update checks |
| `CODE_SIGN_DIR` | `./certs` | Directory storing code signing certificates and keys |
| `CODE_SIGN_PFX_PATH` | *(empty)* | Optional path to Authenticode PFX/P12 certificate for signing Windows binaries |
| `CODE_SIGN_PASSWORD` | *(empty)* | Password for Authenticode PFX certificate |
| `CODE_SIGN_MASTER_KEY` | *(empty)* | Master key for AES encryption of certificate passwords at rest |
| `CODE_SIGN_TYPE` | `commercial` | Certificate authority type: `commercial` or `internal` |
| `CODE_SIGN_SUBJECT` | `"Corporate Proxy Code Signing"` | Subject name used during certificate generation or display |
| `CODE_SIGN_ISSUER` | `"Corporate CA"` | Certificate issuer organization name |
| `CODE_SIGN_TIMESTAMP_URL` | `http://timestamp.digicert.com` | RFC 3161 Authenticode timestamp server URL |
| `LOG_LEVEL` | `info` | Server logging verbosity level (`debug`, `info`, `warn`, `error`) |
| `LOG_FORMAT` | *(empty)* | Log output format: `text` (human-readable, default) or `json` (structured; forced automatically in production) |
| `PEC_METRICS_PUBLIC` | `false` | Allow public access to `/metrics` without `ADMIN_TOKEN` authentication |
| `AD_ENABLED` | `false` | Enable periodic synchronization and user validation with Active Directory / LDAP |
| `AD_LDAP_URL` | `ldaps://dc01.corp.local:636` | LDAP server URL (LDAPS on port 636 is recommended for secure channel) |
| `AD_BIND_DN` | `CN=svc_pec,OU=ServiceAccounts,DC=corp,DC=local` | Service account Bind DN for directory queries |
| `AD_BIND_PASSWORD` | *(empty)* | Password for Active Directory service account |
| `AD_SEARCH_BASE` | `DC=corp,DC=local` | Base DN for user searches |
| `AD_REQUIRED_GROUP_DN` | `CN=SEC-Proxy-Users,OU=Groups,DC=corp,DC=local` | Mandatory Active Directory security group DN required for proxy access |
| `AD_SYNC_INTERVAL_SEC` | `300` | Polling interval in seconds for background Active Directory sync |
| `AD_REJECT_UNKNOWN_USERS` | `true` | Reject sync requests and trigger Kill-Switch (DIRECT) for unknown or disabled users |
| `AD_TLS_REJECT_UNAUTHORIZED` | `true` | Enforce TLS certificate validation for Domain Controller LDAPS connections |
| `AD_CONFIG_PATH` | *(empty)* | Path to the AD integration config saved from the web dashboard (defaults to `./data/ad_config.json`) |
| `AD_CACHE_PATH` | *(empty)* | Path to the AD users cache used for instant Kill-Switch decisions (defaults to `./data/ad_cache.json`) |

> ⚠️ **Security Notice:** Always change `EXT_SHARED_TOKEN` and set a distinct `ADMIN_TOKEN` before deploying to a production or public environment! The dashboard login password and the management APIs authenticate with `ADMIN_TOKEN`, not with the fleet token.
>
> **Deployment note - single process only.** PEC keeps all runtime state in one process
> (in-memory instance registry, routing profiles, rotation timer) mirrored to local JSON stores.
> Run **one** server process against a state directory: multiple replicas or PM2 cluster mode
> will corrupt shared stores and split in-memory state. Horizontal scaling would require an
> external shared store first. Persistent writes are atomic (tmp + rename), and PAC CIDR
> rules match only literal-IP hosts (hostnames resolving into private ranges must be covered
> by domain rules like `*.corp.local`) - see SECURITY.md.
>

---

## 🚀 Installation & Deployment

### Option 1: Standalone Node.js (Quick Local Run)

Prerequisites: Node.js 20+ installed.

```bash
# 1. Clone the repository
git clone https://github.com/vlv-code/PEC.git
cd PEC

# 2. Install dependencies
npm install

# 3. Configure environment
cp .env.example .env
nano .env   # set your EXT_SHARED_TOKEN and ADMIN_TOKEN

# 4. Start in development mode (with hot reload)
npm run dev

# Or build and run production bundle
npm run build            # Build UI and server bundles (build:ui && build:server)
npm run build:ui         # Build modular frontend dashboard bundle (public/dashboard.min.js)
npm run build:server     # Build production server bundle (dist/server.cjs)
npm run build:extension  # Build and package Chrome extension (e.g. npm run build:extension -- https://proxy.corp.example)
npm start
```

Access the dashboard at `http://localhost:3000`.

---

### Option 2: Docker Compose (Recommended for Production)

> ⚠️ **New environment variables go in TWO places.** Docker Compose only passes
> variables that are declared in the `environment:` section of the `pec-server`
> service. Adding a variable to `.env` alone will NOT change the container:
> also add a `- VAR=${VAR:-default}` line to `docker-compose.yml` (and
> `docker-compose.prod.yml`), then `docker compose up -d`. Verify with
> `docker compose config | grep VAR` or `docker exec pec-proxy-server printenv VAR`.


```bash
# 1. Configure your environment
cp .env.example .env
nano .env

# 2. Build and launch container in background
docker compose up -d --build

# 3. Monitor container logs
docker compose logs -f pec-server
```

---

### Option 3: Linux systemd Service (Ubuntu / Debian / CentOS)

Run the included automated setup script:

```bash
sudo bash deploy/install-systemd.sh
```

Service controls:
```bash
sudo systemctl status pec-server
sudo journalctl -u pec-server -f
sudo systemctl restart pec-server
```

---

### Option 4: Nginx Reverse Proxy with SSL

Deploy the hardened configuration template:

```bash
sudo cp deploy/nginx-proxy.conf /etc/nginx/sites-available/pec-proxy.conf
sudo ln -s /etc/nginx/sites-available/pec-proxy.conf /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

---

## 🔒 Security Hardening

- **Dashboard Login & Sessions**: on first entry the dashboard shows a login screen (username + password). Credentials are verified server-side against a scrypt-hashed store and exchanged for an **HttpOnly, SameSite=Strict session cookie** (8-hour sliding TTL) — the browser never stores any admin secret. The login and password can be changed in the dashboard settings (popover → «Сменить логин / пароль», current password required, other sessions revoked on save). Logout revokes the session immediately; login attempts are rate limited (10/min).
- **Admin API Authentication**: every management endpoint (`/api/builder/*`, `/api/routing/*`, `/api/rotation/*`, `/api/instances/*`, `/api/config`, `/api/status`) accepts either the `X-Admin-Token` bearer header (scripts/automation) or a valid dashboard session cookie. The token is never embedded in the HTML.
- **CSRF Defense**: cookie-authenticated API calls must carry the `X-Requested-With: pec-dashboard` marker header; cross-site requests can silently attach cookies but cannot set custom headers without a CORS preflight, which the server never grants.
- **Timing-Attack Resistance**: both tokens and the login password are compared through SHA-256 digests in constant time (no length leak).
- **SSRF Defense**: The 3x-ui testing endpoint, scheduled rotations and saved panel URLs reject non-HTTP schemes and cloud metadata IP ranges (`169.254.169.254`, `metadata.google.internal`).
- **PAC Injection Defense**: Dynamic PAC script generator sanitizes proxy hostnames and port numbers, stripping dangerous characters (`"`, `;`, whitespace).
- **Rate Limiting**: Sliding-window rate limiters protect `/creds` (60/min), `/api/sync` (120/min), and 3x-ui connection tests (15/min).
- **Fleet Registry Protection**: Maximum instance limit (2000 items) with automatic LRU eviction protects against memory exhaustion attacks.
- **Multi-Profile & Instance Identity (`instanceToken`) Persistence**: The browser extension intentionally persists `instanceToken` in `chrome.storage.local`. This preserves a stable client instance identity across browser restarts, OS reboots, and Manifest V3 background service worker recycles. Without persistence, each worker wakeup or browser restart would create a new instance record on the server, causing uncontrolled instance sprawl and churn in the server registry (`instances.ts`). This architecture is secure because: (1) `instanceToken` is an opaque, low-privilege telemetry handle used only for heartbeat synchronization (`POST /api/sync`) and conveys no administrative access; (2) `chrome.storage.local` is fully sandboxed per-extension by Chromium; (3) the server enforces an LRU capacity bound (`MAX_INSTANCES = 2000`).
- **Active Directory Zero-Trust & Identity Binding**: Server-side LDAPS group verification (`AD_ENABLED=true`). Instances bind their `instanceId` to the reported `domainUser` upon enrollment; cross-identity spoofing attempts are rejected with HTTP 403. When `AD_REJECT_UNKNOWN_USERS=true`, clients lacking verified Active Directory domain identities are denied proxy credentials and automatically switched to DIRECT.
- **Least Privilege**: Docker containers and systemd services run under an isolated unprivileged user `pecuser`.

---

## 🧪 Testing & Verification

```bash
# TypeScript compilation check
npm run lint

# Automated test suite
npm test

# Production build bundle
npm run build
```

---

### Desktop client MSI installer

When building desktop client binaries (`build-binaries` / release archive), the MSI installer is built **on demand** via msitools/wixl (Linux container) or WiX Toolset (Windows): the package embeds the current binaries and the `pec_profile.pbprofile` from the build config (name, server, theme, fleet token per the two-token model), with the version taken from the single version source. The `X-PEC-MSI-Source: on-demand-build` response header distinguishes a fresh build from the fallback.

If the MSI compiler is unavailable, a **deliberately neutral emergency fallback** `templates/app/windows/PEC-App.msi` is served (`X-PEC-MSI-Source: template-fallback`): a token-neutral package (fleet token provisioning via GPO / managed storage), current as of CLOSURE-4C; it is only used as a reserve when the on-demand build is unavailable.

## 🧩 Extension Packaging & Testing

### Packaging via CLI
To package the extension from the command line:
```bash
# Specify target server URL (mandatory)
PEC_SERVER_URL=https://pec.example.corp npm run pack:extension
```
The packaged ZIP and CRX artifacts are generated in `dist/updates/`, and the ready-to-load unpacked directory is in `dist/unpacked/`.

> [!WARNING]
> Always load **`dist/unpacked/`** in `chrome://extensions` (Developer mode -> "Load unpacked").
> **Never load the raw `extension/` directory directly**: it contains unsubstituted build placeholders (`__PEC_SERVER_BASE__`) and cannot connect to your server.

---

## Support the Project

If PEC has been useful to you, you can support its development:

- [Boosty](https://boosty.to/oovlvoo)
- Cryptocurrency: USDT, TON network (USDT only and only this network, otherwise funds will be lost):
  UQDASKlEmcoPuBr5-u5jSjLdXWfCiSfARjPc_wWW0qLbSreC

---

## 📄 License & Third-Party Components
 
Distributed under the GNU Affero General Public License v3 (AGPL-3.0). See [LICENSE](LICENSE) for details.

### Third-Party Components

| Component | License | Author / Origin |
|---|---|---|
| **WinDivert** (v2.2.2-A) | LGPL-3.0-or-later | [Basil / reqable](https://github.com/reqable/WinDivert) |
| **Dear ImGui** (v1.91.5) | MIT | [Omar Cornut](https://github.com/ocornut/imgui) |
| **ProxyBridge** (PECAppCore) | MIT | [InterceptSuite / Sourav Kalal](https://github.com/InterceptSuite/ProxyBridge) |

- **PECAppCore Derivation**: The Windows/Linux native client routing and packet interception engine (`client/Windows/src` and `client/Linux/src`) derives from the open-source **ProxyBridge** project (MIT License, Copyright (c) 2024 InterceptSuite / Sourav Kalal). It has been substantially modified, hardened, and integrated for corporate fleet deployment, with automated compilation and packaging via the server's native App Studio. See [`client/Windows/src/NOTICE.md`](client/Windows/src/NOTICE.md).
- Full license texts and legal notices are located in [`assets/licenses/THIRD-PARTY-NOTICES.txt`](assets/licenses/THIRD-PARTY-NOTICES.txt).
