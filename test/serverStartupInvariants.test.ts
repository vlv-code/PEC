import "./helpers/setup.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * AUDIT-QA-ISOLATION (c): startup invariant exit-branches of server.ts,
 * previously untested:
 *  - token parity: ADMIN_TOKEN === EXT_SHARED_TOKEN must exit(1) — a leaked
 *    fleet token must never double as the admin credential (server.ts:82-86)
 *  - PUBLIC_BASE_URL fail-fast: a pathed/trailing-slash value poisons fleet
 *    artifacts (updates.xml codebase, GPO config) and must exit(1)
 *    (server.ts:90-97)
 * Both spawn the real server.ts exactly like gracefulShutdown.test.ts, with
 * a strictly isolated DATA_DIR so nothing touches the repository data/.
 */

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const TSX_CLI = path.resolve(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const SERVER_SCRIPT = path.resolve(REPO_ROOT, "server.ts");

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

interface SpawnResult {
  code: number | null;
  signal: string | null;
  output: string;
}

function spawnServer(extraEnv: Record<string, string>, timeoutMs = 45000): Promise<SpawnResult> {
  const isolatedDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pec-invariant-"));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [TSX_CLI, SERVER_SCRIPT], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        NODE_ENV: "production",
        PEC_DISABLE_LISTEN: "true",
        PORT: "0",
        HOST: "127.0.0.1",
        DATA_DIR: isolatedDataDir,
        PUBLIC_BASE_URL: "",
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    child.stdout?.on("data", (c: Buffer) => (output += c.toString()));
    child.stderr?.on("data", (c: Buffer) => (output += c.toString()));
    const killer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    }, timeoutMs);
    child.on("exit", (code, signal) => {
      clearTimeout(killer);
      try {
        fs.rmSync(isolatedDataDir, { recursive: true, force: true });
      } catch {}
      resolve({ code, signal, output });
    });
  });
}

test("startup invariant: ADMIN_TOKEN === EXT_SHARED_TOKEN must exit(1) with the parity warning", async () => {
  const res = await spawnServer({
    ADMIN_TOKEN: "identical-token-7717",
    EXT_SHARED_TOKEN: "identical-token-7717",
  });
  assert.equal(res.code, 1, `parity violation must exit with code 1 (got ${res.code}, signal ${res.signal})`);
  assert.match(
    res.output,
    /ADMIN_TOKEN must be distinct from EXT_SHARED_TOKEN/,
    "exit output must carry the token-parity warning"
  );
});

test("startup invariant: pathed PUBLIC_BASE_URL must exit(1) with the fail-fast message", async () => {
  const res = await spawnServer({
    ADMIN_TOKEN: "inv-admin-token-7718",
    EXT_SHARED_TOKEN: "inv-fleet-token-7718",
    PUBLIC_BASE_URL: "https://pec.example.corp/dashboard/",
  });
  assert.equal(res.code, 1, `PUBLIC_BASE_URL violation must exit with code 1 (got ${res.code}, signal ${res.signal})`);
  assert.match(
    res.output,
    /PUBLIC_BASE_URL must be a bare origin/,
    "exit output must carry the PUBLIC_BASE_URL fail-fast message"
  );
});

test("startup invariant: distinct tokens with a bare PUBLIC_BASE_URL pass the startup gates", async () => {
  // Control case: the same spawn must NOT exit(1) on the invariant gates —
  // it reaches normal startup (kept from listening via PEC_DISABLE_LISTEN)
  // and is killed by the probe timeout instead of self-exiting.
  const res = await spawnServer(
    {
      ADMIN_TOKEN: "ctrl-admin-token-7719",
      EXT_SHARED_TOKEN: "ctrl-fleet-token-7719",
    },
    12000
  );
  assert.notEqual(res.code, 1, `valid startup must not exit(1), got code ${res.code}`);
  assert.doesNotMatch(res.output, /ADMIN_TOKEN must be distinct/);
  assert.doesNotMatch(res.output, /PUBLIC_BASE_URL must be a bare origin/);
});
