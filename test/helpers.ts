import type { AddressInfo } from "node:net";
import type { BrowserManager } from "../src/browser.js";
import type { AppConfig } from "../src/config.js";
import { startServer, type ServerHandle } from "../src/server.js";

export const TEST_TOKEN = "test-token-0123456789abcdef0123456789abcdef";

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    token: TEST_TOKEN,
    port: 0,
    bindHost: "127.0.0.1",
    allowedCidrs: ["127.0.0.0/8", "192.168.101.0/24"],
    deniedCidrs: [],
    allowedHosts: [],
    maxConcurrency: 1,
    queueTimeoutMs: 3000,
    defaultTimeoutMs: 15000,
    maxTimeoutMs: 30000,
    maxRedirects: 5,
    maxResponseBytes: 10 * 1024 * 1024,
    maxConsoleMessages: 50,
    maxFailedRequests: 50,
    maxRequests: 100,
    maxEvaluateResultBytes: 65536,
    maxScreenshotBytes: 10 * 1024 * 1024,
    maxSnapshotsChars: 50000,
    maxFlowSteps: 12,
    ignoreHttpsErrors: false,
    debugLogging: false,
    ...overrides,
  };
}

export interface TestServer {
  baseUrl: string;
  port: number;
  handle: ServerHandle;
  close(): Promise<void>;
}

export async function startTestServer(manager: BrowserManager, config: AppConfig): Promise<TestServer> {
  const handle = await startServer({ config, manager, publicBaseUrl: "http://127.0.0.1:0" });
  const address = handle.server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    port: address.port,
    handle,
    close: () => handle.close(),
  };
}

export interface McpHttpResult {
  status: number;
  headers: Headers;
  body: unknown;
  raw: string;
}

export async function mcpPost(
  baseUrl: string,
  token: string | null | undefined,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<McpHttpResult> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...extraHeaders,
  };
  if (token !== null && token !== undefined) {
    headers.authorization = token.startsWith("Bearer ") ? token : `Bearer ${token}`;
  }
  const response = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const raw = await response.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Fall back to parsing an SSE frame ("event: message\ndata: {...}").
    const dataLine = raw
      .split("\n")
      .find((line) => line.startsWith("data:"));
    if (dataLine) {
      try {
        parsed = JSON.parse(dataLine.slice(5).trim());
      } catch {
        parsed = null;
      }
    }
  }
  return { status: response.status, headers: response.headers, body: parsed, raw };
}

export async function initializeMcp(baseUrl: string, token: string): Promise<McpHttpResult> {
  return mcpPost(baseUrl, token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "browser-qa-mcp-tests", version: "1.0.0" },
    },
  });
}

export async function callTool(
  baseUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
  id = 2,
): Promise<{ status: number; result: Record<string, unknown>; raw: string }> {
  const response = await mcpPost(baseUrl, token, {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const body = response.body as { result?: Record<string, unknown>; error?: unknown } | null;
  return {
    status: response.status,
    result: (body?.result ?? {}) as Record<string, unknown>,
    raw: response.raw,
  };
}

export function parseToolJson(result: Record<string, unknown>): Record<string, unknown> {
  const content = result.content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  const text = content.find((block) => block.type === "text")?.text;
  if (!text) throw new Error("tool result has no text content block");
  return JSON.parse(text) as Record<string, unknown>;
}
