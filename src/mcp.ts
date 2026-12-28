import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { BrowserManager } from "./browser.js";
import { CaptureService, errorResult, type ToolResult } from "./capture.js";
import type { AppConfig } from "./config.js";
import { logger } from "./logger.js";
import { SERVER_NAME, VERSION } from "./version.js";

export const urlSchema = z
  .string()
  .min(1)
  .max(2048)
  .describe("Absolute http:// or https:// URL. The SSRF policy applies: loopback, link-local/metadata and other private ranges are rejected unless allow-listed.");

export const viewportSchema = z
  .union([
    z.string().regex(/^\d{2,4}x\d{2,4}$/),
    z.object({ width: z.number().int().min(100).max(4000), height: z.number().int().min(100).max(4000) }),
  ])
  .describe("Viewport size as WIDTHxHEIGHT (e.g. \"1440x900\") or {width,height}. Default 1440x900.");

export const waitUntilSchema = z
  .enum(["load", "domcontentloaded", "networkidle", "commit"])
  .describe("When navigation is considered finished: load (default), domcontentloaded, networkidle (500ms quiet), or commit.");

export const timeoutSchema = z
  .number()
  .int()
  .min(1000)
  .max(120000)
  .describe("Overall timeout in milliseconds for this call. Default 30000; capped server-side by MAX_TIMEOUT_MS (default 60000).");

const stepTimeoutSchema = z
  .number()
  .int()
  .min(100)
  .max(120000)
  .describe("Per-step timeout in milliseconds (default 10000, bounded by the remaining overall budget).")
  .optional();

const selectorSchema = z.string().min(1).max(2000).describe("CSS selector (or Playwright text selector such as text=Submit).");

export const flowStepSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("goto"),
    url: urlSchema,
    wait_until: waitUntilSchema.optional(),
    timeout_ms: stepTimeoutSchema,
  }),
  z.object({ action: z.literal("click"), selector: selectorSchema, timeout_ms: stepTimeoutSchema }),
  z.object({
    action: z.literal("fill"),
    selector: selectorSchema,
    value: z.string().max(10000).describe("Text to type into the input."),
    timeout_ms: stepTimeoutSchema,
  }),
  z.object({
    action: z.literal("press"),
    selector: selectorSchema.optional(),
    key: z.string().min(1).max(100).describe("Key or chord, e.g. \"Enter\", \"Tab\", \"Control+A\"."),
    timeout_ms: stepTimeoutSchema,
  }),
  z.object({
    action: z.literal("wait_for"),
    selector: selectorSchema,
    state: z.enum(["visible", "attached", "hidden", "detached"]).optional(),
    timeout_ms: stepTimeoutSchema,
  }),
  z.object({
    action: z.literal("evaluate"),
    expression: z.string().min(1).max(10000).describe("JavaScript expression evaluated in the page; must return a JSON-serialisable value."),
    timeout_ms: stepTimeoutSchema,
  }),
  z.object({
    action: z.literal("screenshot"),
    name: z.string().min(1).max(100).optional().describe("Screenshot label (default step-N)."),
    selector: selectorSchema.optional(),
    full_page: z.boolean().optional(),
    timeout_ms: stepTimeoutSchema,
  }),
]);

export const TOOL_SHAPES = {
  help: {},
  inspect_page: {
    url: urlSchema,
    viewport: viewportSchema.optional(),
    wait_until: waitUntilSchema.optional(),
    wait_for_selector: selectorSchema.optional().describe("CSS selector to wait for (visible) before collecting results."),
    timeout_ms: timeoutSchema.optional(),
    include_requests: z
      .boolean()
      .optional()
      .describe("Also return the full request list with statuses (capped at MAX_REQUESTS). Default false."),
  },
  screenshot: {
    url: urlSchema,
    viewport: viewportSchema.optional(),
    full_page: z.boolean().optional().describe("Capture the full scrollable page instead of the viewport (default false)."),
    selector: selectorSchema.optional().describe("Capture only this element."),
    color_scheme: z.enum(["light", "dark"]).optional().describe("Emulated prefers-color-scheme. Default light."),
    wait_for_selector: selectorSchema.optional().describe("CSS selector to wait for (visible) before capturing."),
    timeout_ms: timeoutSchema.optional(),
  },
  evaluate: {
    url: urlSchema,
    expression: z
      .string()
      .min(1)
      .max(10000)
      .describe("JavaScript expression to evaluate in the loaded page, e.g. \"document.querySelector('#services').dataset.ssr\"."),
    viewport: viewportSchema.optional(),
    wait_for_selector: selectorSchema.optional(),
    timeout_ms: timeoutSchema.optional(),
  },
  a11y: {
    url: urlSchema,
    viewport: viewportSchema.optional(),
    wait_until: waitUntilSchema.optional(),
    wait_for_selector: selectorSchema.optional(),
    timeout_ms: timeoutSchema.optional(),
  },
  run_flow: {
    steps: z
      .array(flowStepSchema)
      .min(1)
      .max(12)
      .describe("Ordered steps (1-12): goto, click, fill, press, wait_for, evaluate, screenshot. Executed in one fresh browser context."),
    viewport: viewportSchema.optional(),
    timeout_ms: timeoutSchema.optional(),
  },
} as const;

export const TOOL_DESCRIPTIONS = {
  help: "Return the usage guide, including when to use browser-qa-mcp.",
  inspect_page:
    "Start here for UI changes, rendered-page checks, deploy verification and client-side bugs: load a URL in headless Chromium and report whether it loads cleanly. Returns {status, title, final_url, console:{errors,warnings}, page_errors, failed_requests (network failures + HTTP >= 400), timing_ms}. Optional include_requests adds the request list with statuses.",
  screenshot:
    "Use to visually check a page after inspect_page: capture a PNG screenshot of a URL (default viewport 1440x900) and return it as MCP image content plus metadata {width, height, bytes, final_url, status}. Supports full_page, element selector, and light/dark color scheme.",
  evaluate:
    "Use after inspect_page when you need runtime page state or behaviour: load a URL, run a JavaScript expression in the page and return its JSON-serialisable result (capped at 64 KB). Example: document.querySelector('#services').dataset.ssr === undefined. No Node.js or filesystem access — runs inside the browser page only.",
  a11y:
    "Use after inspect_page when accessibility matters: load a URL and return the Playwright ARIA accessibility snapshot of the page body (YAML-like text). Use it to read structure, roles and names without a screenshot.",
  run_flow:
    "Use to test multi-step interactions in a UI: run an ordered flow of up to 12 steps in one fresh browser context: goto, click, fill, press, wait_for, evaluate, screenshot. Returns per-step results, evaluated values, screenshots (image content) and the console/network errors seen. Stops at the first failed step.",
} as const;

export const INSTRUCTIONS =
  "Shared headless-browser QA service for agents. Call `help` first. Use for UI changes, rendered-page checks, live deploy verification and client-side bugs — not for pure backend/CLI work: inspect_page first, then a11y, screenshot, evaluate, run_flow. If unavailable, say rendered check not possible.";

export const HELP = `# browser-qa-mcp — shared headless-browser QA for agents

Every tool takes a URL, runs in a fresh headless Chromium context (stateless) and returns compact JSON.
The SSRF policy applies: private ranges are denied unless allow-listed (ALLOWED_CIDRS); always-denied ranges
(link-local/metadata, multicast, reserved, NAT64, 6to4) cannot be opened.

## When to use
- Any UI change, rendered-page check, web deployment verification, or client-side bug — not for pure backend/CLI/library work.
- Start with \`inspect_page(url)\` (status, console errors, failed requests), then \`a11y\`, \`screenshot\`, \`evaluate\`, or \`run_flow\`.
- Check mobile (~390px) and desktop (~1280px) where layout matters; respect the SSRF policy.
- Service unavailable → report "rendered check: not possible"; never claim a page was checked without it.

## Tools
- \`help\` — this guide.
- \`inspect_page(url, viewport?, wait_until?, wait_for_selector?, timeout_ms?, include_requests?)\` —
  load a page and report {status, title, final_url, console:{errors,warnings}, page_errors,
  failed_requests, timing_ms}; include_requests adds the request list. Start here: "does it load cleanly?"
- \`screenshot(url, viewport?, full_page?, selector?, color_scheme?, wait_for_selector?, timeout_ms?)\` —
  PNG screenshot as MCP image content + metadata {width, height, bytes, final_url, status}.
- \`evaluate(url, expression, viewport?, wait_for_selector?, timeout_ms?)\` — run a JavaScript expression
  in the page and return its JSON-serialisable result (capped at 64 KB).
- \`a11y(url, viewport?, wait_until?, wait_for_selector?, timeout_ms?)\` — Playwright ARIA accessibility
  snapshot of the page body.
- \`run_flow(steps[], viewport?, timeout_ms?)\` — up to 12 ordered steps in one fresh context:
  goto, click, fill, press, wait_for, evaluate, screenshot. Stops at the first failed step.

## HTTP
- \`GET /healthz\` (open) · \`GET /openapi.json\` · \`GET /\` · \`POST /mcp\` (all bearer; Streamable HTTP, JSON responses).

## Notes
- Raw curl calls to /mcp need \`Accept: application/json, text/event-stream\`.
- Results come back as \`structuredContent\` plus a JSON text block; errors are \`{error, code?}\`.
`;

function helpResult(): ToolResult {
  const data = { help: HELP };
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
}

/** Strip URLs (which may carry query strings) before writing an error to the log. */
function sanitiseForLog(message: string): string {
  return message.replace(/https?:\/\/\S+/gi, "<url>").slice(0, 200);
}

function logToolCall(tool: string, ok: boolean, startedAt: number, error?: string): void {
  logger.info("tool_call", {
    tool,
    ok,
    duration_ms: Date.now() - startedAt,
    ...(error ? { error: sanitiseForLog(error) } : {}),
  });
}

export function buildMcpServer(manager: BrowserManager, config: AppConfig): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: VERSION }, { instructions: INSTRUCTIONS });
  const capture = new CaptureService(manager, config);

  async function guarded(tool: string, fn: () => Promise<ToolResult>): Promise<ToolResult> {
    const started = Date.now();
    try {
      const result = await fn();
      logToolCall(tool, result.isError !== true, started, result.isError ? "tool_error" : undefined);
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message.split("\n")[0] ?? err.message : String(err);
      const code = (err as { code?: unknown }).code;
      logToolCall(tool, false, started, message);
      // Tool errors never leak stack traces; Playwright's first line may name a URL,
      // which is fine in the tool result the caller already knows about.
      return errorResult(message, typeof code === "string" ? code : undefined);
    }
  }

  server.registerTool(
    "help",
    {
      title: "Help",
      description: TOOL_DESCRIPTIONS.help,
      inputSchema: TOOL_SHAPES.help,
    },
    () => helpResult(),
  );

  server.registerTool(
    "inspect_page",
    {
      title: "Inspect page",
      description: TOOL_DESCRIPTIONS.inspect_page,
      inputSchema: TOOL_SHAPES.inspect_page,
    },
    (args) => guarded("inspect_page", () => capture.inspectPage(args)),
  );

  server.registerTool(
    "screenshot",
    {
      title: "Screenshot",
      description: TOOL_DESCRIPTIONS.screenshot,
      inputSchema: TOOL_SHAPES.screenshot,
    },
    (args) => guarded("screenshot", () => capture.screenshot(args)),
  );

  server.registerTool(
    "evaluate",
    {
      title: "Evaluate JavaScript in page",
      description: TOOL_DESCRIPTIONS.evaluate,
      inputSchema: TOOL_SHAPES.evaluate,
    },
    (args) => guarded("evaluate", () => capture.evaluate(args)),
  );

  server.registerTool(
    "a11y",
    {
      title: "Accessibility snapshot",
      description: TOOL_DESCRIPTIONS.a11y,
      inputSchema: TOOL_SHAPES.a11y,
    },
    (args) => guarded("a11y", () => capture.a11y(args)),
  );

  server.registerTool(
    "run_flow",
    {
      title: "Run interaction flow",
      description: TOOL_DESCRIPTIONS.run_flow,
      inputSchema: TOOL_SHAPES.run_flow,
    },
    (args) => guarded("run_flow", () => capture.runFlow(args)),
  );

  return server;
}

export interface ToolDoc {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export function toolDocs(): ToolDoc[] {
  return (Object.keys(TOOL_SHAPES) as Array<keyof typeof TOOL_SHAPES>).map((name) => ({
    name,
    description: TOOL_DESCRIPTIONS[name],
    inputSchema: z.toJSONSchema(z.object(TOOL_SHAPES[name])) as Record<string, unknown>,
  }));
}
