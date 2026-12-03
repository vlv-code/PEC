import "./helpers/setup.js";
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { withHttpServer } from "./helpers/http-server.js";
import {
  save3xuiPanel,
  delete3xuiPanel,
  readCurrentCreds,
  atomicWriteCreds,
  getCredsStorePath,
} from "../src/rotate.js";
import { createProxy, deleteProxy, getProxyById } from "../src/proxies.js";
import {
  updateRotationConfig,
  stopScheduler,
  getRotationHistory,
} from "../src/scheduler.js";
import { createRotationRouter } from "../src/routes/rotationRoutes.js";

interface MockPanelHandle {
  url: string;
  requests: string[];
  rotatedPasswords: string[];
  close: () => Promise<void>;
}

async function createMock3xuiPanel(
  inboundTag: string,
  initialUser = "corp-user",
  initialPass = "initial-pass"
): Promise<MockPanelHandle> {
  const requests: string[] = [];
  const rotatedPasswords: string[] = [];
  let currentPass = initialPass;

  const { url, close } = await withHttpServer(async (req, res) => {
    requests.push(`${req.method} ${req.url}`);

    if (req.method === "GET" && req.url === "/csrf-token") {
      res.writeHead(404);
      res.end();
      return;
    }

    if (req.method === "POST" && req.url === "/login") {
      res.setHeader("Set-Cookie", "3x-ui=mock-session; Path=/");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true }));
      return;
    }

    if (req.method === "GET" && req.url === "/panel/api/inbounds/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          success: true,
          obj: [
            {
              id: 101,
              tag: inboundTag,
              remark: inboundTag,
              protocol: "socks",
              port: 10808,
              settings: JSON.stringify({
                accounts: [{ user: initialUser, pass: currentPass }],
              }),
            },
          ],
        })
      );
      return;
    }

    if (req.method === "POST" && req.url === "/panel/api/inbounds/update/101") {
      let body = "";
      for await (const chunk of req) {
        body += chunk;
      }
      const parsed = JSON.parse(body);
      const settings = JSON.parse(parsed.settings);
      const nextPass = settings?.accounts?.[0]?.pass;
      if (typeof nextPass === "string") {
        currentPass = nextPass;
        rotatedPasswords.push(nextPass);
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  return { url, requests, rotatedPasswords, close };
}

function captureSchedulerTimerCallback(targetIntervalMinutes: number): {
  getCallback: () => (() => Promise<void>) | null;
  restore: () => void;
} {
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const targetMs = targetIntervalMinutes * 60 * 1000;
  let captured: (() => Promise<void>) | null = null;
  const fakeHandle = { unref() {} } as unknown as ReturnType<typeof setInterval>;

  (globalThis as any).setInterval = (fn: () => Promise<void>, ms?: number, ...rest: unknown[]) => {
    if (ms === targetMs) {
      captured = fn;
      return fakeHandle;
    }
    return realSetInterval(fn as (...args: unknown[]) => void, ms, ...rest);
  };

  (globalThis as any).clearInterval = (handle: unknown) => {
    if (handle === fakeHandle) return;
    return realClearInterval(handle as ReturnType<typeof setInterval>);
  };

  return {
    getCallback: () => captured,
    restore: () => {
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
    },
  };
}

async function withRotationApiServer<T>(fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use(createRotationRouter());

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    if (typeof (server as any).closeAllConnections === "function") {
      (server as any).closeAllConnections();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("scheduler: skips background rotation tick when 3x-ui panels exist and all have rotationEnabled=false", async () => {
  const mockOff1 = await createMock3xuiPanel("off-tag-1");
  const mockOff2 = await createMock3xuiPanel("off-tag-2");
  const panel1 = save3xuiPanel({
    name: "Disabled Panel 1",
    panelUrl: mockOff1.url,
    adminUser: "admin",
    adminPass: "pass1",
    rotationEnabled: false,
    targetRemark: "off-tag-1",
  });
  const panel2 = save3xuiPanel({
    name: "Disabled Panel 2",
    panelUrl: mockOff2.url,
    adminUser: "admin",
    adminPass: "pass2",
    rotationEnabled: false,
    targetRemark: "off-tag-2",
  });

  const timerSpy = captureSchedulerTimerCallback(7);
  const capturedLogs: string[] = [];
  const origInfo = console.info;
  const origLog = console.log;
  console.info = (...args: unknown[]) => capturedLogs.push(args.map(String).join(" "));
  console.log = (...args: unknown[]) => capturedLogs.push(args.map(String).join(" "));

  try {
    atomicWriteCreds(getCredsStorePath(), { user: "corp-user", pass: "unchanged-secret" });
    const historyBefore = getRotationHistory().length;

    updateRotationConfig({
      enabled: true,
      intervalMinutes: 7,
      panelUrl: "https://3xui-host:2053/basepath",
      adminPass: "",
    });

    const tick = timerSpy.getCallback();
    assert.ok(tick, "armRotationInterval must register a setInterval callback");

    await tick();

    assert.equal(mockOff1.requests.length, 0, "disabled panel 1 must not receive any HTTP calls");
    assert.equal(mockOff2.requests.length, 0, "disabled panel 2 must not receive any HTTP calls");
    assert.equal(readCurrentCreds()?.pass, "unchanged-secret", "local credentials must stay untouched when skipped");
    assert.equal(getRotationHistory().length, historyBefore, "rotation history must not gain an entry when skipped");
    assert.ok(
      capturedLogs.some((line) => /Skipping scheduled rotation: all 3x-ui panels have rotation disabled/i.test(line)),
      "scheduler must log why the scheduled rotation was skipped"
    );
  } finally {
    console.info = origInfo;
    console.log = origLog;
    timerSpy.restore();
    stopScheduler();
    updateRotationConfig({ enabled: false, panelUrl: "https://3xui-host:2053/basepath" });
    delete3xuiPanel(panel1.id);
    delete3xuiPanel(panel2.id);
    await mockOff1.close();
    await mockOff2.close();
  }
});

test("scheduler: triggers background rotation tick when at least one 3x-ui panel has rotationEnabled=true and skips disabled panels", async () => {
  const mockOff = await createMock3xuiPanel("off-tag", "off-user", "off-pass");
  const mockOn = await createMock3xuiPanel("on-tag", "on-user", "on-pass");
  const panelOff = save3xuiPanel({
    name: "Disabled Panel",
    panelUrl: mockOff.url,
    adminUser: "admin",
    adminPass: "pass1",
    rotationEnabled: false,
    targetRemark: "off-tag",
  });
  const panelOn = save3xuiPanel({
    name: "Enabled Panel",
    panelUrl: mockOn.url,
    adminUser: "admin",
    adminPass: "pass2",
    rotationEnabled: true,
    targetRemark: "on-tag",
  });

  const timerSpy = captureSchedulerTimerCallback(9);

  try {
    updateRotationConfig({
      enabled: true,
      intervalMinutes: 9,
      panelUrl: "https://3xui-host:2053/basepath",
      adminPass: "",
    });

    const tick = timerSpy.getCallback();
    assert.ok(tick, "armRotationInterval must register a setInterval callback");

    await tick();

    assert.equal(mockOff.requests.length, 0, "panel with rotationEnabled=false must not be touched by scheduler");
    assert.equal(mockOff.rotatedPasswords.length, 0);
    assert.equal(mockOn.rotatedPasswords.length, 1, "panel with rotationEnabled=true must be rotated once");
    assert.equal(readCurrentCreds()?.user, "on-user");
    assert.equal(readCurrentCreds()?.pass, mockOn.rotatedPasswords[0]);
    assert.equal(getRotationHistory()[0]?.success, true);
    assert.equal(getRotationHistory()[0]?.source, "3x-ui");
  } finally {
    timerSpy.restore();
    stopScheduler();
    updateRotationConfig({ enabled: false, panelUrl: "https://3xui-host:2053/basepath" });
    delete3xuiPanel(panelOff.id);
    delete3xuiPanel(panelOn.id);
    await mockOff.close();
    await mockOn.close();
  }
});

test("POST /api/rotation/rotate-now with mixed panels (ON + OFF) and manual active proxy rotates only ON panel", async () => {
  const mockOff = await createMock3xuiPanel("off-tag", "off-user", "off-pass");
  const mockOn = await createMock3xuiPanel("on-tag", "on-user", "on-pass");
  const panelOff = save3xuiPanel({
    name: "Panel OFF",
    panelUrl: mockOff.url,
    adminUser: "admin",
    adminPass: "pass1",
    rotationEnabled: false,
    targetRemark: "off-tag",
  });
  const panelOn = save3xuiPanel({
    name: "Panel ON",
    panelUrl: mockOn.url,
    adminUser: "admin",
    adminPass: "pass2",
    rotationEnabled: true,
    targetRemark: "on-tag",
  });
  const manualProxy = createProxy({
    name: "Manual Active Node",
    type: "manual",
    protocol: "socks5",
    host: "10.50.0.10",
    port: 10809,
    username: "manual-user",
    password: "manual-pass",
    isActive: true,
  });

  try {
    updateRotationConfig({
      enabled: false,
      panelUrl: "https://3xui-host:2053/basepath",
      adminPass: "",
    });

    await withRotationApiServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/rotation/rotate-now`, { method: "POST" });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.result.source, "3x-ui");
      assert.equal(body.result.user, "on-user");
    });

    assert.equal(mockOff.requests.length, 0, "panel with rotationEnabled=false must not be touched");
    assert.equal(mockOn.rotatedPasswords.length, 1, "panel with rotationEnabled=true must be rotated");
  } finally {
    deleteProxy(manualProxy.id);
    delete3xuiPanel(panelOff.id);
    delete3xuiPanel(panelOn.id);
    await mockOff.close();
    await mockOn.close();
  }
});

test("POST /api/rotation/rotate-now with mixed panels (ON + OFF) and active 3x-ui proxy on OFF panel rotates only ON panel", async () => {
  const mockOff = await createMock3xuiPanel("off-tag", "off-user", "off-pass");
  const mockOn = await createMock3xuiPanel("on-tag", "on-user", "on-pass");
  const panelOff = save3xuiPanel({
    name: "Panel OFF",
    panelUrl: mockOff.url,
    adminUser: "admin",
    adminPass: "pass1",
    rotationEnabled: false,
    targetRemark: "off-tag",
  });
  const panelOn = save3xuiPanel({
    name: "Panel ON",
    panelUrl: mockOn.url,
    adminUser: "admin",
    adminPass: "pass2",
    rotationEnabled: true,
    targetRemark: "on-tag",
  });
  const xuiProxyOff = createProxy({
    name: "3x-ui Node on OFF panel",
    tag: "off-tag",
    type: "3x-ui",
    panelId: panelOff.id,
    protocol: "socks5",
    host: "127.0.0.1",
    port: 10808,
    username: "off-user",
    password: "off-pass",
    isActive: true,
  });

  try {
    updateRotationConfig({
      enabled: false,
      panelUrl: "https://3xui-host:2053/basepath",
      adminPass: "",
    });

    await withRotationApiServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/rotation/rotate-now`, { method: "POST" });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.result.source, "3x-ui");
      assert.equal(body.result.user, "on-user");
    });

    assert.equal(mockOff.requests.length, 0, "OFF panel must remain untouched even when active 3x-ui proxy belongs to it");
    assert.equal(mockOn.rotatedPasswords.length, 1, "ON panel must be rotated");
  } finally {
    deleteProxy(xuiProxyOff.id);
    delete3xuiPanel(panelOff.id);
    delete3xuiPanel(panelOn.id);
    await mockOff.close();
    await mockOn.close();
  }
});

test("POST /api/rotation/rotate-now with all panels OFF and manual active proxy runs standalone rotation without touching any panel", async () => {
  const mockOff1 = await createMock3xuiPanel("off-tag-1", "off1-user", "off1-pass");
  const mockOff2 = await createMock3xuiPanel("off-tag-2", "off2-user", "off2-pass");
  const panel1 = save3xuiPanel({
    name: "Panel OFF 1",
    panelUrl: mockOff1.url,
    adminUser: "admin",
    adminPass: "pass1",
    rotationEnabled: false,
    targetRemark: "off-tag-1",
  });
  const panel2 = save3xuiPanel({
    name: "Panel OFF 2",
    panelUrl: mockOff2.url,
    adminUser: "admin",
    adminPass: "pass2",
    rotationEnabled: false,
    targetRemark: "off-tag-2",
  });
  const manualProxy = createProxy({
    name: "Manual Active Node",
    type: "manual",
    protocol: "socks5",
    host: "10.50.0.11",
    port: 10809,
    username: "manual-user",
    password: "manual-initial-pass",
    isActive: true,
  });

  try {
    updateRotationConfig({
      enabled: false,
      panelUrl: "https://3xui-host:2053/basepath",
      adminPass: "",
    });

    await withRotationApiServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/rotation/rotate-now`, { method: "POST" });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.result.source, "standalone-atomic");
      assert.equal(body.result.user, "manual-user");
    });

    assert.equal(mockOff1.requests.length, 0, "OFF panel 1 must not be contacted");
    assert.equal(mockOff2.requests.length, 0, "OFF panel 2 must not be contacted");
    assert.notEqual(readCurrentCreds()?.pass, "manual-initial-pass", "standalone manual rotation must rotate local creds");
  } finally {
    deleteProxy(manualProxy.id);
    delete3xuiPanel(panel1.id);
    delete3xuiPanel(panel2.id);
    await mockOff1.close();
    await mockOff2.close();
  }
});

test("POST /api/rotation/rotate-now with all panels OFF and active 3x-ui proxy rotates only active proxy's panel and skips other OFF panels", async () => {
  const mockOff1 = await createMock3xuiPanel("active-tag", "active-user", "active-pass");
  const mockOff2 = await createMock3xuiPanel("other-off-tag", "other-user", "other-pass");
  const panel1 = save3xuiPanel({
    name: "Active Node Panel (auto OFF)",
    panelUrl: mockOff1.url,
    adminUser: "admin",
    adminPass: "pass1",
    rotationEnabled: false,
    targetRemark: "active-tag",
  });
  const panel2 = save3xuiPanel({
    name: "Unrelated Panel (auto OFF)",
    panelUrl: mockOff2.url,
    adminUser: "admin",
    adminPass: "pass2",
    rotationEnabled: false,
    targetRemark: "other-off-tag",
  });
  const active3xuiProxy = createProxy({
    name: "Active 3x-ui Node",
    tag: "active-tag",
    type: "3x-ui",
    panelId: panel1.id,
    protocol: "socks5",
    host: "127.0.0.1",
    port: 10808,
    username: "active-user",
    password: "active-initial-pass",
    isActive: true,
  });

  try {
    updateRotationConfig({
      enabled: false,
      panelUrl: "https://3xui-host:2053/basepath",
      adminPass: "",
    });

    await withRotationApiServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/rotation/rotate-now`, { method: "POST" });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.result.source, "3x-ui");
      assert.equal(body.result.user, "active-user");
    });

    assert.equal(mockOff1.rotatedPasswords.length, 1, "active 3x-ui proxy's bound panel must rotate on manual button");
    assert.equal(mockOff2.requests.length, 0, "unrelated OFF panel must not be contacted");
    const updatedProxy = getProxyById(active3xuiProxy.id);
    assert.equal(updatedProxy?.password, mockOff1.rotatedPasswords[0]);
  } finally {
    deleteProxy(active3xuiProxy.id);
    delete3xuiPanel(panel1.id);
    delete3xuiPanel(panel2.id);
    await mockOff1.close();
    await mockOff2.close();
  }
});
