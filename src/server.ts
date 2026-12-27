import { createHash, timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";
import express, { type NextFunction, type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { BrowserManager } from "./browser.js";
import type { AppConfig } from "./config.js";
import { logger } from "./logger.js";
import { buildMcpServer } from "./mcp.js";
import { buildOpenApiDocument } from "./openapi.js";
import { SERVER_NAME, VERSION } from "./version.js";

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function tokenMatches(authorization: string | undefined, expected: string): boolean {
  if (!authorization) return false;
  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  if (!match || !match[1]) return false;
  // Compare fixed-length digests in constant time; length never leaks.
  return timingSafeEqual(digest(match[1]), digest(expected));
}

/**
 * Non-secret diagnostics for a failed auth: whether a bearer header was
 * present and a short hash prefix (never the token itself) so an operator can
 * tell "missing header" from "wrong token" from the logs.
 */
function authFailureDiagnostics(authorization: string | undefined, expected: string): Record<string, unknown> {
  const match = authorization ? /^Bearer\s+(\S+)$/i.exec(authorization.trim()) : null;
  return {
    authorization_present: Boolean(authorization),
    bearer_scheme: Boolean(match?.[1]),
    presented_sha256_prefix: match?.[1] ? digest(match[1]).toString("hex").slice(0, 12) : null,
    expected_sha256_prefix: digest(expected).toString("hex").slice(0, 12),
  };
}

function jsonRpcError(res: Response, status: number, code: number, message: string, extraHeaders: Record<string, string> = {}): void {
  for (const [key, value] of Object.entries(extraHeaders)) res.setHeader(key, value);
  res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id: null });
}

function methodNotAllowed(_req: Request, res: Response): void {
  jsonRpcError(res, 405, -32000, "Method not allowed. Use POST /mcp with a JSON-RPC 2.0 request.");
}

export interface AppDeps {
  config: AppConfig;
  manager: BrowserManager;
  publicBaseUrl: string;
}

export function createApp(deps: AppDeps): express.Express {
  const { config, manager, publicBaseUrl } = deps;
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", false);

  // Structured request log (never logs headers, tokens or query strings).
  app.use((req, res, next) => {
    const started = process.hrtime.bigint();
    res.on("finish", () => {
      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
      logger.info("request", {
        method: req.method,
        path: req.path,
        status: res.statusCode,
        duration_ms: Math.round(durationMs),
      });
    });
    next();
  });

  // Baseline HTTP hardening headers.
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  // Fail-closed bearer gate: /healthz is the ONLY unauthenticated path.
  // It runs before body parsing so an unauthenticated caller cannot make the
  // server parse a JSON body.
  app.use((req, res, next) => {
    if (req.method === "GET" && req.path === "/healthz") {
      next();
      return;
    }
    if (!tokenMatches(req.header("authorization"), config.token)) {
      // Deliberately NO `WWW-Authenticate: Bearer` challenge here: MCP clients
      // treat a Bearer challenge + 401 as "OAuth required" and start the OAuth
      // discovery flow instead of using the static Authorization header from
      // their config. The log fields are hash prefixes only (never the token).
      logger.warn("auth_failed", {
        path: req.path,
        ...authFailureDiagnostics(req.header("authorization"), config.token),
      });
      // Suite-convention 401 body (same shape as the Rust services).
      res.status(401).json({ error: "unauthorized", message: "a valid Authorization: Bearer token is required" });
      return;
    }
    next();
  });

  app.use(express.json({ limit: "1mb", type: ["application/json", "application/*+json"] }));

  app.get("/healthz", (_req, res) => {
    res.status(200).json({ status: "ok", version: VERSION, uptime_s: Math.round(process.uptime()) });
  });

  app.get("/openapi.json", (_req, res) => {
    res.status(200).json(buildOpenApiDocument(publicBaseUrl));
  });

  app.get("/", (_req, res) => {
    res.status(200).json({
      service: SERVER_NAME,
      version: VERSION,
      description: "Shared headless-browser QA service for agents",
      docs: "https://github.com/niels-emmer/agent-infra-browser-qa-mcp/blob/main/API.md",
      mcp: "/mcp",
      openapi: "/openapi.json",
      health: "/healthz",
    });
  });

  app.post("/mcp", async (req, res) => {
    // Stateless: a fresh MCP server + transport per request.
    const server = buildMcpServer(manager, config);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      res.on("close", () => {
        void transport.close().catch(() => undefined);
        void server.close().catch(() => undefined);
      });
    } catch (err) {
      logger.error("mcp_request_error", { error: err instanceof Error ? err.message.split("\n")[0] : String(err) });
      if (!res.headersSent) {
        jsonRpcError(res, 500, -32603, "Internal server error.");
      } else {
        res.end();
      }
    }
  });

  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);
  app.put("/mcp", methodNotAllowed);

  app.use((_req, res) => {
    jsonRpcError(res, 404, -32601, "Not found.");
  });

  // Error handler: body-parser failures become 400/413 JSON-RPC errors; nothing leaks a stack.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const anyErr = err as { status?: number; type?: string; message?: string };
    if (res.headersSent) {
      res.end();
      return;
    }
    if (anyErr.status === 413 || anyErr.type === "entity.too.large") {
      jsonRpcError(res, 413, -32600, "Request body too large.");
      return;
    }
    if (anyErr.type === "entity.parse.failed" || anyErr.status === 400) {
      jsonRpcError(res, 400, -32700, "Parse error: request body is not valid JSON.");
      return;
    }
    logger.error("request_error", { error: anyErr.message ?? String(err) });
    jsonRpcError(res, 500, -32603, "Internal server error.");
  });

  return app;
}

export interface ServerHandle {
  server: Server;
  close(): Promise<void>;
}

export async function startServer(deps: AppDeps): Promise<ServerHandle> {
  const app = createApp(deps);
  const server = await new Promise<Server>((resolve, reject) => {
    const httpServer = app.listen(deps.config.port, deps.config.bindHost);
    httpServer.once("listening", () => resolve(httpServer));
    httpServer.once("error", reject);
  });
  return {
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
