import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import { startEgressProxy, type EgressProxy } from "../src/proxy.js";
import { createUrlPolicy } from "../src/url-policy.js";
import { startFixtureServer, type FixtureServer } from "./fixture-server.js";

let fixture: FixtureServer;

before(async () => {
  fixture = await startFixtureServer();
});

after(async () => {
  await fixture.close();
});

const strictPolicy = createUrlPolicy({
  allowedCidrs: ["192.168.101.0/24"],
  deniedCidrs: [],
  allowedHosts: [],
});

function proxyGet(proxyPort: number, absoluteUrl: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: proxyPort, method: "GET", path: absoluteUrl, timeout: 5000 }, (res) => {
      let body = "";
      res.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      res.on("aborted", () => reject(new Error("response aborted")));
      res.on("error", reject);
      res.on("close", () => {
        if (!res.complete) reject(new Error("response closed before completion"));
      });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("proxy request timed out")));
    req.end();
  });
}

function proxyConnect(proxyPort: number, authority: string): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: proxyPort, method: "CONNECT", path: authority, timeout: 5000 });
    req.on("connect", (res) => {
      res.socket?.destroy();
      resolve({ status: res.statusCode ?? 0 });
    });
    req.on("response", (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0 });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("proxy CONNECT timed out")));
    req.end();
  });
}

test("egress proxy blocks a disallowed IP with 403 and the blocked marker header", async () => {
  const proxy = await startEgressProxy(strictPolicy, { maxResponseBytes: 1024 * 1024 });
  try {
    const res = await proxyGet(proxy.port, "http://169.254.169.254/latest/meta-data/");
    assert.equal(res.status, 403);
    assert.equal(res.headers["x-browser-qa-blocked"], "1");
    assert.match(res.body, /Blocked by URL policy/);

    const loopback = await proxyGet(proxy.port, "http://127.0.0.1:80/");
    assert.equal(loopback.status, 403);
    assert.match(loopback.body, /Blocked by URL policy/);
  } finally {
    await proxy.close();
  }
});

test("egress proxy CONNECT refuses disallowed targets", async () => {
  const proxy = await startEgressProxy(strictPolicy, { maxResponseBytes: 1024 * 1024 });
  try {
    for (const authority of ["169.254.169.254:443", "127.0.0.1:22", "10.0.0.5:443"]) {
      const res = await proxyConnect(proxy.port, authority);
      assert.equal(res.status, 403, `CONNECT ${authority} should be refused`);
    }
    const malformed = await proxyConnect(proxy.port, "bad:host:443");
    assert.equal(malformed.status, 400, "malformed authority should be a 400");
  } finally {
    await proxy.close();
  }
});

test("egress proxy forwards an allowed request and caps response size", async () => {
  const allowLocal = createUrlPolicy({ allowedCidrs: ["127.0.0.0/8"], deniedCidrs: [], allowedHosts: [] }, undefined);
  const proxy: EgressProxy = await startEgressProxy(allowLocal, { maxResponseBytes: 4096 });
  try {
    const ok = await proxyGet(proxy.port, `${fixture.url}/api/data`);
    assert.equal(ok.status, 200);
    assert.match(ok.body, /"ok":true/);

    // Response larger than the cap: the proxy destroys the stream mid-body.
    await assert.rejects(proxyGet(proxy.port, `${fixture.url}/huge`));
  } finally {
    await proxy.close();
  }
});
