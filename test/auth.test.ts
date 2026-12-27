import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BrowserManager } from "../src/browser.js";
import { loadConfig, loadToken } from "../src/config.js";
import { startTestServer, TEST_TOKEN, testConfig, type TestServer } from "./helpers.js";

let server: TestServer;
let manager: BrowserManager;

before(async () => {
  manager = new BrowserManager(testConfig());
  server = await startTestServer(manager, testConfig());
});

after(async () => {
  await server.close();
  await manager.close();
});

test("loadToken fails closed when no token is configured", () => {
  assert.throws(() => loadToken({}), /refusing to start/);
  assert.throws(() => loadToken({ MCP_TOKEN: "" }), /refusing to start/);
  assert.throws(() => loadToken({ MCP_TOKEN: "short" }), /at least 16/);
});

test("loadToken reads MCP_TOKEN_FILE and prefers it over MCP_TOKEN", () => {
  const dir = mkdtempSync(join(tmpdir(), "browserqa-token-"));
  const file = join(dir, "token");
  writeFileSync(file, "file-token-0123456789abcdef\n", { mode: 0o600 });
  assert.equal(loadToken({ MCP_TOKEN_FILE: file }), "file-token-0123456789abcdef");
  assert.equal(loadToken({ MCP_TOKEN_FILE: file, MCP_TOKEN: "env-token-0123456789abcdef" }), "file-token-0123456789abcdef");
  assert.throws(() => loadToken({ MCP_TOKEN_FILE: join(dir, "missing") }), /could not be read/);
});

test("loadConfig applies defaults (no private CIDRs) and rejects missing token", () => {
  assert.throws(() => loadConfig({}), /MCP_TOKEN/);
  const config = loadConfig({ MCP_TOKEN: TEST_TOKEN });
  assert.equal(config.port, 8794);
  assert.equal(config.maxConcurrency, 1);
  assert.deepEqual(config.allowedCidrs, []);
  assert.throws(() => loadConfig({ MCP_TOKEN: TEST_TOKEN, MAX_CONCURRENCY: "9" }), /MAX_CONCURRENCY/);
});

test("GET /healthz is open and returns status ok", async () => {
  const response = await fetch(`${server.baseUrl}/healthz`);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { status: string; version: string };
  assert.equal(body.status, "ok");
  assert.equal(body.version, "0.1.0");
});

test("/mcp rejects missing, wrong and non-bearer credentials with 401", async () => {
  for (const header of [undefined, "Bearer wrong-token", `Basic ${Buffer.from("a:b").toString("base64")}`, "Bearer"]) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (header) headers.authorization = header;
    const response = await fetch(`${server.baseUrl}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(response.status, 401, `header ${JSON.stringify(header)} should be rejected`);
    // No WWW-Authenticate challenge: it would push MCP clients into OAuth discovery.
    assert.equal(response.headers.get("www-authenticate"), null);
    // Suite-convention 401 body: {"error":"unauthorized","message":"..."}.
    const body = (await response.json()) as { error: string; message: string };
    assert.equal(body.error, "unauthorized");
    assert.equal(body.message, "a valid Authorization: Bearer token is required");
  }
});

test("GET / with the token returns service info in the suite shape", async () => {
  const response = await fetch(`${server.baseUrl}/`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    service: string;
    version: string;
    description: string;
    docs: string;
    mcp: string;
    openapi: string;
    health: string;
  };
  assert.equal(body.service, "browser-qa-mcp");
  assert.equal(body.version, "0.1.0");
  assert.equal(body.mcp, "/mcp");
  assert.equal(body.openapi, "/openapi.json");
  assert.equal(body.health, "/healthz");
  assert.ok(body.description.length > 10);
  assert.match(body.docs, /agent-infra-browser-qa-mcp\/blob\/main\/API\.md$/);
});

test("every non-healthz path requires auth", async () => {
  for (const path of ["/openapi.json", "/mcp", "/anything", "/"]) {
    const response = await fetch(`${server.baseUrl}${path}`);
    assert.equal(response.status, 401, `${path} should require auth`);
  }
});

test("GET /openapi.json with the token returns a valid document with the MCP tool schemas", async () => {
  const response = await fetch(`${server.baseUrl}/openapi.json`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` },
  });
  assert.equal(response.status, 200);
  const doc = (await response.json()) as {
    openapi: string;
    paths: Record<string, unknown>;
    "x-mcp-tools": Array<{ name: string; inputSchema: Record<string, unknown> }>;
  };
  assert.equal(doc.openapi, "3.1.0");
  assert.ok(doc.paths["/mcp"]);
  assert.ok(doc.paths["/healthz"]);
  const names = doc["x-mcp-tools"].map((tool) => tool.name).sort();
  assert.deepEqual(names, ["a11y", "evaluate", "help", "inspect_page", "run_flow", "screenshot"]);
  for (const tool of doc["x-mcp-tools"]) {
    assert.equal(tool.inputSchema.type, "object", `${tool.name} input schema should be an object schema`);
  }
});

test("GET and DELETE /mcp return 405 with a valid token", async () => {
  for (const method of ["GET", "DELETE"]) {
    const response = await fetch(`${server.baseUrl}/mcp`, {
      method,
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });
    assert.equal(response.status, 405);
  }
});

test("unauthenticated requests are rejected with 401 before body parsing", async () => {
  // Malformed JSON without a token must be 401 (auth gate runs first), not 400.
  for (const method of ["POST", "PUT"]) {
    for (const path of ["/mcp", "/anything"]) {
      const response = await fetch(`${server.baseUrl}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: "{not valid json",
      });
      assert.equal(response.status, 401, `${method} ${path} without token must be 401, not 400`);
      await response.text();
    }
  }
});

test("unknown path returns 404 with a token and 400 on malformed JSON body", async () => {
  const notFound = await fetch(`${server.baseUrl}/nope`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
  assert.equal(notFound.status, 404);

  const badJson = await fetch(`${server.baseUrl}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${TEST_TOKEN}`, "content-type": "application/json" },
    body: "{not json",
  });
  assert.equal(badJson.status, 400);
  const body = (await badJson.json()) as { error: { code: number } };
  assert.equal(body.error.code, -32700);
});
