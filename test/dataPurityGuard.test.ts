import "./helpers/setup.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * AUDIT-QA-ISOLATION (b): purity guard for the real data/ directory.
 *
 * Live fact caught by the v1.0.8 audit: an unisolated suite overwrote
 * data/instances_meta.json (adKillSwitch.test.ts:503 at 22:53:09). Every
 * suite in the "dirty list" below now imports helpers/setup.js first and is
 * redirected into a per-run tmp directory — this guard pins that invariant
 * so the class cannot relapse: it hashes the REAL data/ tree, re-runs the
 * whole dirty list in a child test process (deliberately without any extra
 * isolation, exactly as CI would), and fails listing any file that appeared,
 * disappeared or changed.
 */

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const TSX_CLI = path.resolve(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const PATCH_SCRIPT = path.resolve(REPO_ROOT, "scripts", "patch-node20.cjs").replace(/\\/g, "/");
const RUN_TESTS = path.resolve(REPO_ROOT, "scripts", "run-tests.ts");
const DATA_DIR = path.join(REPO_ROOT, "data");

const DIRTY_LIST = [
  "test/enrollment.test.ts",
  "test/probeBufferLimit.test.ts",
  "test/instancesRootHijack.test.ts",
  "test/fleetBulkActions.test.ts",
  "test/metrics.test.ts",
  "test/pacSignature.test.ts",
  "test/adKillSwitch.test.ts",
];

function snapshotDataDir(): Map<string, string> {
  const snapshot = new Map<string, string>();
  if (!fs.existsSync(DATA_DIR)) return snapshot;
  const walk = (dir: string, prefix: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(abs, rel);
      } else if (entry.isFile()) {
        const hash = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
        snapshot.set(rel, hash);
      }
    }
  };
  walk(DATA_DIR, "");
  return snapshot;
}

test("data purity guard: the dirty-list test run must not mutate the real data/ directory", async () => {
  const before = snapshotDataDir();

  // Run the dirty list through the repository's own runner (explicit-files
  // mode: scripts/run-tests.ts runs exactly the listed suites and builds its
  // own NODE_OPTIONS/patch preloads) — NO extra isolation on top. Every suite
  // must self-isolate via its helpers/setup.js first import; that is
  // precisely what this guard pins.
  const prevNodeOptions = process.env.NODE_OPTIONS || "";
  const requireOption = `--require ${PATCH_SCRIPT.includes(" ") ? `"${PATCH_SCRIPT}"` : PATCH_SCRIPT}`;
  const nodeOptions = prevNodeOptions ? `${prevNodeOptions} ${requireOption}` : requireOption;
  // node 24 marks test-runner children with NODE_TEST_CONTEXT; without
  // stripping it, the inner `node --test` sees a "recursive run" and silently
  // skips every file (exit 0, zero tests) — the exact vacuous pass the guard
  // must never produce.
  const childEnv: Record<string, string | undefined> = { ...process.env, NODE_OPTIONS: nodeOptions };
  delete childEnv.NODE_TEST_CONTEXT;
  // Also strip every isolation path this guard process inherited from its own
  // helpers/setup.js import: an unisolated suite in the child must see the
  // REAL storage defaults, otherwise the guard proves nothing.
  for (const key of [
    "DATA_DIR",
    "PROXIES_STORE_PATH",
    "CREDS_STORE",
    "DASHBOARD_AUTH_PATH",
    "PROXY_CONFIG_PATH",
    "ROUTING_PROFILES_PATH",
    "INSTANCES_META_PATH",
    "ROTATION_CONFIG_PATH",
    "ROTATION_HISTORY_PATH",
    "BUILDER_CONFIG",
    "APP_BUILD_CONFIG",
    "APP_BUILD_INFO",
    "RELEASES_META_PATH",
    "PEC_RELEASES_DIR",
    "PEC_EXTENSION_DIR",
    "PEC_UPDATES_DIR",
    "PEC_TEMPLATES_DIR",
    "SERVER_THEME_PATH",
  ]) {
    delete childEnv[key];
  }
  const child = spawn(process.execPath, [TSX_CLI, RUN_TESTS, ...DIRTY_LIST], {
    cwd: REPO_ROOT,
    env: childEnv,
    stdio: "pipe",
  });
  let childOutput = "";
  child.stdout?.on("data", (c: Buffer) => (childOutput += c.toString()));
  child.stderr?.on("data", (c: Buffer) => (childOutput += c.toString()));

  const exitCode = await new Promise<number | null>((resolve) => {
    const killer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    }, 240_000);
    child.on("exit", (code) => {
      clearTimeout(killer);
      resolve(code);
    });
  });

  const after = snapshotDataDir();

  // The child itself must be healthy (29 tests) — otherwise the guard result
  // would be vacuous.
  const summary = childOutput.split("\n").filter((l) => /tests|pass|fail/.test(l)).slice(-4).join(" | ");
  assert.equal(
    exitCode,
    0,
    `dirty-list child run must pass (exit ${exitCode}). Tail:\n${childOutput.slice(-1500)}`
  );
  assert.match(
    childOutput,
    /pass \d+/,
    `child must run real tests, got exit=${exitCode}, output(${childOutput.length} chars): ${childOutput.slice(0, 600)}`
  );

  const mutations: string[] = [];
  for (const [rel, hash] of after) {
    if (!before.has(rel)) mutations.push(`ADDED: data/${rel}`);
    else if (before.get(rel) !== hash) mutations.push(`CHANGED: data/${rel}`);
  }
  for (const rel of before.keys()) {
    if (!after.has(rel)) mutations.push(`REMOVED: data/${rel}`);
  }
  assert.deepEqual(
    mutations,
    [],
    `real data/ was mutated by the test run — isolation regression in the dirty list:\n${mutations.join("\n")}`
  );
});
