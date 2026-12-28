import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BrowserManager } from "../src/browser.js";
import { HELP, INSTRUCTIONS, TOOL_DESCRIPTIONS } from "../src/mcp.js";
import { startFixtureServer, type FixtureServer } from "./fixture-server.js";
import {
  callTool,
  initializeMcp,
  mcpPost,
  parseToolJson,
  startTestServer,
  TEST_TOKEN,
  testConfig,
  type TestServer,
} from "./helpers.js";

let fixture: FixtureServer;
let server: TestServer;
let manager: BrowserManager;

before(async () => {
  fixture = await startFixtureServer();
  const config = testConfig();
  manager = new BrowserManager(config);
  server = await startTestServer(manager, config);
});

after(async () => {
  await server.close();
  await manager.close();
  await fixture.close();
});

test("initialize returns server info over Streamable HTTP as JSON", async () => {
  const init = await initializeMcp(server.baseUrl, TEST_TOKEN);
  assert.equal(init.status, 200);
  assert.match(init.headers.get("content-type") ?? "", /application\/json/);
  const body = init.body as {
    jsonrpc: string;
    id: number;
    result: {
      serverInfo: { name: string; version: string };
      protocolVersion: string;
      capabilities: { tools?: unknown };
      instructions?: string;
    };
  };
  assert.equal(body.jsonrpc, "2.0");
  assert.equal(body.id, 1);
  assert.equal(body.result.serverInfo.name, "browser-qa-mcp");
  assert.equal(body.result.serverInfo.version, "0.1.0");
  assert.ok(body.result.capabilities.tools);
  // Suite convention: initialize carries non-empty instructions.
  assert.ok((body.result.instructions ?? "").length > 20);
});

test("tools/list returns the agreed six tools with schemas", async () => {
  const response = await mcpPost(server.baseUrl, TEST_TOKEN, { jsonrpc: "2.0", id: 7, method: "tools/list" });
  assert.equal(response.status, 200);
  const body = response.body as {
    result: { tools: Array<{ name: string; description: string; inputSchema: { type: string; properties: Record<string, unknown> } }> };
  };
  const names = body.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ["a11y", "evaluate", "help", "inspect_page", "run_flow", "screenshot"]);
  for (const tool of body.result.tools) {
    assert.ok(tool.description.length > 20, `${tool.name} needs an agent-facing description`);
    assert.equal(tool.inputSchema.type, "object");
    if (tool.name === "help") {
      assert.deepEqual(tool.inputSchema.properties, {});
    } else {
      assert.ok(tool.inputSchema.properties.url || tool.inputSchema.properties.steps, `${tool.name} input schema looks empty`);
    }
  }
});

test("usage contract triggers are present in instructions, tool descriptions and help", () => {
  for (const phrase of ["Use for UI changes", "inspect_page first", "rendered check not possible"]) {
    assert.ok(INSTRUCTIONS.includes(phrase), `instructions missing ${JSON.stringify(phrase)}`);
  }
  assert.ok(TOOL_DESCRIPTIONS.inspect_page.startsWith("Start here"), "inspect_page description must say Start here");
  assert.ok(TOOL_DESCRIPTIONS.screenshot.includes("after inspect_page"));
  assert.ok(TOOL_DESCRIPTIONS.evaluate.includes("after inspect_page"));
  assert.ok(TOOL_DESCRIPTIONS.a11y.includes("after inspect_page"));
  assert.ok(TOOL_DESCRIPTIONS.run_flow.includes("multi-step interactions"));
  assert.ok(TOOL_DESCRIPTIONS.help.includes("when to use browser-qa-mcp"));
  assert.ok(HELP.includes("## When to use"));
  assert.ok(HELP.includes("rendered check: not possible"));
});

test("tools/call help returns the usage guide as structuredContent", async () => {
  const { result } = await callTool(server.baseUrl, TEST_TOKEN, "help", {});
  assert.notEqual(result.isError, true);
  const data = parseToolJson(result);
  assert.equal(typeof data.help, "string");
  assert.match(String(data.help), /browser-qa-mcp/);
  assert.match(String(data.help), /inspect_page/);
});

test("tools/call inspect_page works end to end through MCP", async () => {
  const { result } = await callTool(server.baseUrl, TEST_TOKEN, "inspect_page", { url: `${fixture.url}/` });
  assert.notEqual(result.isError, true);
  const data = parseToolJson(result);
  assert.equal(data.status, 200);
  assert.equal(data.title, "Browser QA Fixture");
});

test("tools/call screenshot returns an image content block through MCP", async () => {
  const { result } = await callTool(server.baseUrl, TEST_TOKEN, "screenshot", { url: `${fixture.url}/`, viewport: "640x480" });
  const content = result.content as Array<{ type: string; data?: string; mimeType?: string; text?: string }>;
  const image = content.find((block) => block.type === "image");
  assert.ok(image?.data);
  assert.equal(image?.mimeType, "image/png");
  assert.equal(Buffer.from(image?.data ?? "", "base64").subarray(0, 4).toString("hex"), "89504e47");
  const meta = JSON.parse((content.find((block) => block.type === "text")?.text ?? "{}") as string) as { width: number; height: number };
  assert.equal(meta.width, 640);
  assert.equal(meta.height, 480);
});

test("tools/call evaluate and a11y work through MCP", async () => {
  const evaluate = await callTool(server.baseUrl, TEST_TOKEN, "evaluate", {
    url: `${fixture.url}/`,
    expression: "document.querySelector('#count').textContent",
  });
  assert.equal(parseToolJson(evaluate.result).result, "0");

  const a11y = await callTool(server.baseUrl, TEST_TOKEN, "a11y", { url: `${fixture.url}/` });
  const snapshot = parseToolJson(a11y.result).snapshot as string;
  assert.match(snapshot, /Browser QA Fixture/);
});

test("tools/call run_flow works through MCP", async () => {
  const { result } = await callTool(server.baseUrl, TEST_TOKEN, "run_flow", {
    steps: [
      { action: "goto", url: `${fixture.url}/flow` },
      { action: "fill", selector: "#name", value: "MCP" },
      { action: "click", selector: "#go" },
      { action: "wait_for", selector: "#done" },
      { action: "evaluate", expression: "document.querySelector('#out').textContent" },
      { action: "screenshot" },
    ],
  });
  const data = parseToolJson(result);
  assert.equal(data.ok, true);
  const steps = data.steps as Array<{ result?: unknown }>;
  assert.equal(steps[4]?.result, "Hello MCP");
});

test("tools/call with a rejected URL returns an MCP error result, not a crash", async () => {
  const { result } = await callTool(server.baseUrl, TEST_TOKEN, "inspect_page", { url: "file:///etc/passwd" });
  assert.equal(result.isError, true);
  const data = parseToolJson(result);
  assert.match(String(data.error), /URL rejected/);
  assert.equal(data.code, "scheme_not_allowed");

  const metadata = await callTool(server.baseUrl, TEST_TOKEN, "inspect_page", { url: "http://169.254.169.254/" });
  assert.equal(metadata.result.isError, true);
  const metadataData = parseToolJson(metadata.result);
  assert.match(String(metadataData.error), /URL rejected/);
});

test("tools/call validates input against the schema", async () => {
  const invalid = await mcpPost(server.baseUrl, TEST_TOKEN, {
    jsonrpc: "2.0",
    id: 12,
    method: "tools/call",
    params: { name: "inspect_page", arguments: { url: `${fixture.url}/`, viewport: "not-a-viewport" } },
  });
  const body = invalid.body as {
    error?: { code: number; message: string };
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  const text = JSON.stringify(body);
  assert.ok(body.error || body.result?.isError === true, "invalid viewport must be rejected");
  assert.match(text, /viewport|Invalid|invalid/i);

  const tooManySteps = await callTool(server.baseUrl, TEST_TOKEN, "run_flow", {
    steps: Array.from({ length: 13 }, () => ({ action: "evaluate", expression: "1" })),
  });
  const stepsText = JSON.stringify(tooManySteps.result.isError ? tooManySteps.result : tooManySteps.raw);
  assert.match(stepsText, /12|too_big|Invalid|invalid/i);
});

test("tools/call screenshot accepts the object viewport form", async () => {
  const { result } = await callTool(server.baseUrl, TEST_TOKEN, "screenshot", {
    url: `${fixture.url}/`,
    viewport: { width: 500, height: 400 },
  });
  assert.notEqual(result.isError, true);
  const data = parseToolJson(result);
  assert.equal(data.width, 500);
  assert.equal(data.height, 400);
});

test("tools/call on an unknown tool returns an error without crashing the server", async () => {
  const response = await mcpPost(server.baseUrl, TEST_TOKEN, {
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: { name: "does_not_exist", arguments: {} },
  });
  const body = response.body as { error?: { code: number; message: string }; result?: { isError?: boolean } };
  assert.ok(body.error || body.result?.isError, "unknown tool should return a JSON-RPC error or isError result");
  const health = await fetch(`${server.baseUrl}/healthz`);
  assert.equal(health.status, 200);
});
