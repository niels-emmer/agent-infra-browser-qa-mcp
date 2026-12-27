import { TOOL_DESCRIPTIONS, toolDocs } from "./mcp.js";
import { SERVER_NAME, VERSION } from "./version.js";

export function buildOpenApiDocument(publicBaseUrl: string): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: SERVER_NAME,
      version: VERSION,
      description:
        "Shared headless-browser QA service for agents. MCP (Streamable HTTP, JSON-RPC 2.0) at POST /mcp; everything except GET /healthz requires a bearer token. The x-mcp-tools extension lists the MCP tools and their JSON Schemas.",
      license: { name: "MIT" },
    },
    servers: [{ url: publicBaseUrl, description: "LAN (server)" }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer", description: "Authorization: Bearer <MCP_TOKEN>" },
      },
    },
    paths: {
      "/healthz": {
        get: {
          summary: "Liveness probe (the only unauthenticated path)",
          security: [],
          responses: {
            "200": {
              description: "Service is alive",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      status: { type: "string", const: "ok" },
                      version: { type: "string" },
                      uptime_s: { type: "number" },
                    },
                    required: ["status", "version"],
                  },
                },
              },
            },
          },
        },
      },
      "/openapi.json": {
        get: {
          summary: "This OpenAPI document (bearer token required)",
          responses: { "200": { description: "OpenAPI 3.1 document" }, "401": { description: "Missing or invalid token" } },
        },
      },
      "/": {
        get: {
          summary: "Service info JSON (bearer token required)",
          responses: { "200": { description: "Service info" }, "401": { description: "Missing or invalid token" } },
        },
      },
      "/mcp": {
        post: {
          summary: "MCP Streamable HTTP endpoint (stateless, JSON-RPC 2.0)",
          description:
            "Send JSON-RPC 2.0 requests: initialize, tools/list, tools/call, ping. Responses are application/json. Describe the tools via tools/list or see x-mcp-tools below.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { type: "object", description: "A JSON-RPC 2.0 request object" },
              },
            },
          },
          responses: {
            "200": { description: "JSON-RPC 2.0 response (success or JSON-RPC error)" },
            "401": { description: "Missing or invalid bearer token" },
          },
        },
        get: { summary: "Not allowed (405) — this server is stateless and does not open SSE streams", responses: { "401": { description: "Unauthorized" }, "405": { description: "Method not allowed" } } },
        put: { summary: "Not allowed (405)", responses: { "401": { description: "Unauthorized" }, "405": { description: "Method not allowed" } } },
        delete: { summary: "Not allowed (405) — no server-side sessions to terminate", responses: { "401": { description: "Unauthorized" }, "405": { description: "Method not allowed" } } },
      },
    },
    "x-mcp-tools": toolDocs(),
    "x-mcp-tool-summaries": TOOL_DESCRIPTIONS,
  };
}
