import "./helpers/setup.js";
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { probeProxyEgress, saveProxy, deleteProxy } from "../src/proxies.js";
import type { ProxyNode } from "../src/types.js";

/**
 * INC-SOCKS5-CHECK: probeSocks5Proxy previously completed only on socket
 * 'end'; keep-alive upstreams (api.ipify behind a 3x-ui tunnel) never send
 * FIN, so a fully successful response was discarded at the 3000ms timeout.
 * The fix completes the measurement on Content-Length, falls back to a
 * ~500ms idle timer, and treats the timeout as a partial success when a
 * response was already parsed.
 */

interface MockSocks5Options {
  /** HTTP response bytes sent after a granted CONNECT. */
  httpResponse: string;
  /** Delay (ms) before sending the HTTP response. */
  responseDelayMs?: number;
  /** Whether to close the socket after the response (FIN). Default false (keep-alive). */
  closeAfterResponse?: boolean;
  /** When set, Content-Length advertises more bytes than are actually sent (truncated body). */
  truncateBody?: boolean;
}

function makeMockSocks5Server(options: MockSocks5Options): Promise<{ port: number; close: () => void }> {
  const server = net.createServer((socket) => {
    let stage: "greeting" | "auth" | "connect" = "greeting";
    socket.on("data", (data) => {
      if (stage === "greeting" && data[0] === 0x05) {
        stage = "auth";
        socket.write(Buffer.from([0x05, 0x00])); // no auth needed
        return;
      }
      if (stage === "auth" && data[0] === 0x01) {
        stage = "connect";
        socket.write(Buffer.from([0x01, 0x00])); // auth ok
        return;
      }
      if ((stage === "auth" || stage === "connect") && data[0] === 0x05) {
        // CONNECT granted; a short gap before the HTTP response lets the
        // probe attach its data listener between the two writes (a real
        // tunnel has network latency there).
        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 10, 0, 0, 1, 0x01, 0xbb]));
        stage = "connect";
        setTimeout(() => {
          let body = options.httpResponse.slice(options.httpResponse.indexOf("\r\n\r\n") + 4);
          let headers = options.httpResponse.slice(0, options.httpResponse.indexOf("\r\n\r\n"));
          if (options.truncateBody) {
            const m = headers.match(/content-length:\s*(\d+)/i);
            if (m) {
              headers = headers.replace(/content-length:\s*\d+/i, `content-length: ${Number(m[1]) + 5}`);
              body = body.slice(0, Math.max(0, body.length - 2));
            }
          }
          const sendHttp = () => {
            socket.write(headers + "\r\n\r\n" + body);
            if (options.closeAfterResponse) socket.end();
            // keep-alive: the socket stays open by default
          };
          if (options.responseDelayMs) setTimeout(sendHttp, options.responseDelayMs);
          else sendHttp();
        }, 20);
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ port, close: () => server.close() });
    });
  });
}

async function runProbe(mock: { port: number; close: () => void }, timeoutMs: number) {
  const node: ProxyNode = {
    id: "probe-ka-test",
    tag: "probe-ka-test",
    type: "manual",
    protocol: "socks5",
    host: "127.0.0.1",
    port: mock.port,
    isActive: false,
    username: "u",
    password: "p",
  } as unknown as ProxyNode;
  saveProxy(node);
  try {
    return await probeProxyEgress(node, timeoutMs);
  } finally {
    deleteProxy(node.id);
  }
}

test("INC-SOCKS5 (a): keep-alive response with Content-Length completes by length, not by FIN", async () => {
  const body = '{"ip":"9.9.9.9"}'; // 13 bytes
  const mock = await makeMockSocks5Server({
    httpResponse: `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: keep-alive\r\n\r\n${body}`,
  });
  try {
    const started = Date.now();
    const result = await runProbe(mock, 3000);
    const elapsed = Date.now() - started;

    assert.equal(result.status, "ONLINE", `expected ONLINE, got ${result.status} (${result.error})`);
    assert.equal(result.egressIp, "9.9.9.9");
    assert.ok(elapsed < 2000, `must complete by Content-Length well before the 3000ms timeout (took ${elapsed}ms)`);
    assert.ok(!result.error, "no error on a working keep-alive proxy");
  } finally {
    mock.close();
  }
});

test("INC-SOCKS5 (b): response without Content-Length completes on the ~500ms idle fallback", async () => {
  const mock = await makeMockSocks5Server({
    httpResponse: "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: keep-alive\r\n\r\n8.8.8.8\n",
  });
  try {
    const result = await runProbe(mock, 3000);
    assert.equal(result.status, "ONLINE", `expected ONLINE, got ${result.status} (${result.error})`);
    assert.equal(result.egressIp, "8.8.8.8", "idle fallback must parse the plain-text body");
  } finally {
    mock.close();
  }
});

test("INC-SOCKS5 (c): timeout with an already-parsed truncated response yields partial success with a warning", async () => {
  // Content-Length advertises more bytes than are sent; the idle window
  // (500ms) exceeds the probe timeout (400ms) -> the timeout path must
  // return the parsed partial result instead of TIMEOUT/ERROR.
  const mock = await makeMockSocks5Server({
    httpResponse: 'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 20\r\nConnection: keep-alive\r\n\r\n{"ip":"7.7.7.7"}',
    truncateBody: true,
    responseDelayMs: 100,
  });
  try {
    const result = await runProbe(mock, 400);
    console.log("DBG-c result:", JSON.stringify(result));
    assert.equal(result.status, "ONLINE", `partial success expected, got ${result.status} (${result.error})`);
    assert.equal(result.egressIp, "7.7.7.7", "egress parsed from the partial body");
    assert.match(result.warning || "", /keep-alive/, "partial success must carry a warning");
  } finally {
    mock.close();
  }
});

test("INC-SOCKS5 (d): regression — a closing (FIN) upstream still completes as before", async () => {
  const body = '{"ip":"6.6.6.6"}';
  const mock = await makeMockSocks5Server({
    httpResponse: `HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    closeAfterResponse: true,
  });
  try {
    const result = await runProbe(mock, 3000);
    assert.equal(result.status, "ONLINE");
    assert.equal(result.egressIp, "6.6.6.6");
    assert.ok(!result.warning, "a clean FIN completion carries no warning");
  } finally {
    mock.close();
  }
});
