import type { BrowserContext, Page, Request, Response } from "playwright";
import type { BrowserManager, Viewport } from "./browser.js";
import type { AppConfig } from "./config.js";
import { BusyError } from "./limits.js";

export type WaitUntil = "load" | "domcontentloaded" | "networkidle" | "commit";

export type FlowStep =
  | { action: "goto"; url: string; wait_until?: WaitUntil; timeout_ms?: number }
  | { action: "click"; selector: string; timeout_ms?: number }
  | { action: "fill"; selector: string; value: string; timeout_ms?: number }
  | { action: "press"; selector?: string; key: string; timeout_ms?: number }
  | { action: "wait_for"; selector: string; state?: "visible" | "attached" | "hidden" | "detached"; timeout_ms?: number }
  | { action: "evaluate"; expression: string; timeout_ms?: number }
  | { action: "screenshot"; name?: string; selector?: string; full_page?: boolean; timeout_ms?: number };

export interface InspectArgs {
  url: string;
  viewport?: ViewportInput;
  wait_until?: WaitUntil;
  wait_for_selector?: string;
  timeout_ms?: number;
  include_requests?: boolean;
}

export interface ScreenshotArgs {
  url: string;
  viewport?: ViewportInput;
  full_page?: boolean;
  selector?: string;
  color_scheme?: "light" | "dark";
  wait_for_selector?: string;
  timeout_ms?: number;
}

export interface EvaluateArgs {
  url: string;
  expression: string;
  viewport?: ViewportInput;
  wait_for_selector?: string;
  timeout_ms?: number;
}

export interface A11yArgs {
  url: string;
  viewport?: ViewportInput;
  wait_until?: WaitUntil;
  wait_for_selector?: string;
  timeout_ms?: number;
}

export interface RunFlowArgs {
  steps: FlowStep[];
  viewport?: ViewportInput;
  timeout_ms?: number;
}

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface ToolResult {
  [key: string]: unknown;
  content: ContentBlock[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export type ViewportInput = string | Viewport | undefined;

export class ToolError extends Error {
  constructor(
    message: string,
    readonly code: string = "tool_error",
  ) {
    super(message);
    this.name = "ToolError";
  }
}

export const DEFAULT_VIEWPORT: Viewport = { width: 1440, height: 900 };

export function parseViewport(value: ViewportInput): Viewport {
  if (value === undefined) return DEFAULT_VIEWPORT;
  if (typeof value === "string") {
    const match = /^(\d{2,4})x(\d{2,4})$/i.exec(value.trim());
    if (!match) throw new ToolError(`Invalid viewport ${JSON.stringify(value)}: expected WIDTHxHEIGHT, e.g. 1440x900.`, "invalid_viewport");
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (width < 100 || width > 4000 || height < 100 || height > 4000) {
      throw new ToolError("Viewport width and height must be between 100 and 4000.", "invalid_viewport");
    }
    return { width, height };
  }
  if (
    !Number.isInteger(value.width) ||
    !Number.isInteger(value.height) ||
    value.width < 100 ||
    value.width > 4000 ||
    value.height < 100 ||
    value.height > 4000
  ) {
    throw new ToolError("Viewport width and height must be integers between 100 and 4000.", "invalid_viewport");
  }
  return { width: value.width, height: value.height };
}

export function pngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < signature.length; i += 1) {
    if (buf[i] !== signature[i]) return null;
  }
  if (buf.toString("ascii", 12, 16) !== "IHDR") return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function jsonText(data: unknown): ContentBlock {
  return { type: "text", text: JSON.stringify(data) };
}

function okResult(data: Record<string, unknown>, extraContent: ContentBlock[] = []): ToolResult {
  return { content: [jsonText(data), ...extraContent], structuredContent: data };
}

export function errorResult(message: string, code?: string): ToolResult {
  const payload = code ? { error: message, code } : { error: message };
  return { isError: true, content: [jsonText(payload)] };
}

function errorMessage(err: unknown): string {
  if (err instanceof ToolError) return err.message;
  if (err instanceof BusyError) return err.message;
  if (err instanceof Error) {
    // Keep the first line only; Playwright stack traces contain container paths.
    return err.message.split("\n")[0] ?? err.message;
  }
  return String(err);
}

function clampTimeout(requested: number | undefined, defaultMs: number, maxMs: number): number {
  const value = requested ?? defaultMs;
  if (!Number.isFinite(value)) return defaultMs;
  return Math.min(Math.max(Math.round(value), 1000), maxMs);
}

function truncate(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: text.slice(0, max), truncated: true };
}

function chainDepth(request: Request): number {
  let depth = 0;
  let current = request.redirectedFrom();
  while (current) {
    depth += 1;
    current = current.redirectedFrom();
  }
  return depth;
}

async function installRequestGuards(page: Page, maxRedirects: number): Promise<void> {
  await page.route("**/*", async (route) => {
    const request = route.request();
    // Inline schemes are page content, not network egress; everything else
    // (file:, chrome:, view-source:, ftp:, ...) is aborted outright.
    if (!/^(https?|data|blob|about):/i.test(request.url())) {
      await route.abort("blockedbyclient").catch(() => undefined);
      return;
    }
    if (/^https?:/i.test(request.url()) && chainDepth(request) > maxRedirects) {
      await route.abort("blockedbyclient").catch(() => undefined);
      return;
    }
    await route.continue().catch(() => undefined);
  });
}

interface PageCapture {
  consoleErrors: string[];
  consoleWarnings: string[];
  consoleTruncated: boolean;
  pageErrors: string[];
  failedRequests: Array<Record<string, unknown>>;
  failedTruncated: boolean;
  requests: Array<Record<string, unknown>>;
  requestsTruncated: boolean;
}

function attachCaptureWithLimits(page: Page, config: AppConfig, includeRequests: boolean): PageCapture {
  const capture: PageCapture = {
    consoleErrors: [],
    consoleWarnings: [],
    consoleTruncated: false,
    pageErrors: [],
    failedRequests: [],
    failedTruncated: false,
    requests: [],
    requestsTruncated: false,
  };
  const requestEntries = new Map<Request, Record<string, unknown>>();

  page.on("console", (message) => {
    const type = message.type();
    if (type !== "error" && type !== "warning") return;
    const target = type === "error" ? capture.consoleErrors : capture.consoleWarnings;
    if (target.length >= config.maxConsoleMessages) {
      capture.consoleTruncated = true;
      return;
    }
    target.push(message.text().slice(0, 2000));
  });

  page.on("pageerror", (err) => {
    if (capture.pageErrors.length >= config.maxConsoleMessages) return;
    capture.pageErrors.push(String(err.message ?? err).slice(0, 2000));
  });

  page.on("requestfailed", (request) => {
    if (capture.failedRequests.length >= config.maxFailedRequests) {
      capture.failedTruncated = true;
      return;
    }
    capture.failedRequests.push({
      type: "request_failed",
      url: request.url(),
      method: request.method(),
      resource_type: request.resourceType(),
      error: request.failure()?.errorText ?? "failed",
    });
  });

  page.on("response", (response: Response) => {
    const entry = requestEntries.get(response.request());
    if (entry) entry.status = response.status();
    if (response.status() >= 400) {
      if (capture.failedRequests.length >= config.maxFailedRequests) {
        capture.failedTruncated = true;
        return;
      }
      capture.failedRequests.push({
        type: "http_error",
        url: response.url(),
        method: response.request().method(),
        resource_type: response.request().resourceType(),
        status: response.status(),
      });
    }
  });

  if (includeRequests) {
    page.on("request", (request) => {
      if (capture.requests.length >= config.maxRequests) {
        capture.requestsTruncated = true;
        return;
      }
      const entry: Record<string, unknown> = {
        url: request.url(),
        method: request.method(),
        resource_type: request.resourceType(),
      };
      requestEntries.set(request, entry);
      capture.requests.push(entry);
    });
  }

  return capture;
}

export class CaptureService {
  constructor(
    private readonly manager: BrowserManager,
    private readonly config: AppConfig,
  ) {}

  private async precheck(url: string): Promise<void> {
    const verdict = await this.manager.policy.checkUrl(url);
    if (!verdict.allowed) {
      throw new ToolError(`URL rejected (${verdict.code}): ${verdict.reason}`, verdict.code);
    }
  }

  private async withContext<T>(
    options: { viewport: Viewport; colorScheme?: "light" | "dark"; timeoutMs: number },
    fn: (context: BrowserContext) => Promise<T>,
  ): Promise<T> {
    let release: () => void;
    try {
      release = await this.manager.semaphore.acquire();
    } catch (err) {
      if (err instanceof BusyError) throw new ToolError(err.message, err.code);
      throw err;
    }
    let context: BrowserContext | null = null;
    const watchdog = setTimeout(() => {
      void context?.close().catch(() => undefined);
    }, options.timeoutMs + 5000);
    try {
      context = await this.manager.newContext(options);
      return await fn(context);
    } finally {
      clearTimeout(watchdog);
      if (context) await context.close().catch(() => undefined);
      release();
    }
  }

  private async navigate(
    page: Page,
    url: string,
    waitUntil: WaitUntil,
    timeoutMs: number,
  ): Promise<Response | null> {
    const response = await page.goto(url, { waitUntil, timeout: timeoutMs });
    // Let late console messages / request failures settle briefly.
    await page.waitForTimeout(100);
    await this.throwIfBlocked(response);
    return response;
  }

  /**
   * A redirect (or subresource navigation) to a disallowed target is answered
   * by the egress proxy with 403 + x-browser-qa-blocked; surface that as a
   * clear policy error instead of a rendered 403 body.
   */
  private async throwIfBlocked(response: Response | null): Promise<void> {
    if (!response || response.headers()["x-browser-qa-blocked"] !== "1") return;
    let detail = "";
    try {
      detail = (await response.text()).trim();
    } catch {
      // ignore: blocked responses always carry a plain-text explanation
    }
    throw new ToolError(`Navigation blocked by URL policy${detail ? `: ${detail}` : ""}`, "url_blocked");
  }

  async inspectPage(args: InspectArgs): Promise<ToolResult> {
    const started = Date.now();
    const timeoutMs = clampTimeout(args.timeout_ms, this.config.defaultTimeoutMs, this.config.maxTimeoutMs);
    const deadline = started + timeoutMs;
    const left = () => Math.max(500, deadline - Date.now());
    await this.precheck(args.url);
    const viewport = parseViewport(args.viewport);
    const waitUntil = args.wait_until ?? "load";

    return this.withContext({ viewport, timeoutMs }, async (context) => {
      const page = await context.newPage();
      const capture = this.attachCaptureScoped(page, args.include_requests === true);
      await installRequestGuards(page, this.config.maxRedirects);

      let response: Response | null;
      try {
        response = await this.navigate(page, args.url, waitUntil, timeoutMs);
      } catch (err) {
        throw new ToolError(`Navigation failed: ${errorMessage(err)}`, "navigation_failed");
      }

      let selectorResult: Record<string, unknown> | undefined;
      if (args.wait_for_selector) {
        try {
          await page.waitForSelector(args.wait_for_selector, { timeout: left(), state: "visible" });
          selectorResult = { selector: args.wait_for_selector, found: true };
        } catch {
          selectorResult = { selector: args.wait_for_selector, found: false, error: "selector not found before timeout" };
        }
      }

      const title = await page.title().catch(() => "");
      const result: Record<string, unknown> = {
        status: response?.status() ?? null,
        title,
        final_url: page.url(),
        console: {
          errors: capture.consoleErrors,
          warnings: capture.consoleWarnings,
          truncated: capture.consoleTruncated,
        },
        page_errors: capture.pageErrors,
        failed_requests: capture.failedRequests,
        failed_requests_truncated: capture.failedTruncated,
        timing_ms: Date.now() - started,
      };
      if (selectorResult) result.wait_for_selector = selectorResult;
      if (args.include_requests) {
        result.requests = capture.requests;
        result.requests_truncated = capture.requestsTruncated;
      }
      return okResult(result);
    });
  }

  private attachCaptureScoped(page: Page, includeRequests: boolean): PageCapture {
    return attachCaptureWithLimits(page, this.config, includeRequests);
  }

  async screenshot(args: ScreenshotArgs): Promise<ToolResult> {
    const started = Date.now();
    const timeoutMs = clampTimeout(args.timeout_ms, this.config.defaultTimeoutMs, this.config.maxTimeoutMs);
    const deadline = started + timeoutMs;
    const left = () => Math.max(500, deadline - Date.now());
    await this.precheck(args.url);
    const viewport = parseViewport(args.viewport);
    const fullPage = args.full_page === true;

    return this.withContext({ viewport, colorScheme: args.color_scheme ?? "light", timeoutMs }, async (context) => {
      const page = await context.newPage();
      await installRequestGuards(page, this.config.maxRedirects);

      let response: Response | null;
      try {
        response = await this.navigate(page, args.url, "load", timeoutMs);
      } catch (err) {
        throw new ToolError(`Navigation failed: ${errorMessage(err)}`, "navigation_failed");
      }

      if (args.wait_for_selector) {
        try {
          await page.waitForSelector(args.wait_for_selector, { state: "visible", timeout: left() });
        } catch {
          throw new ToolError(`wait_for_selector timed out: ${args.wait_for_selector}`, "selector_timeout");
        }
      }

      let buffer: Buffer;
      try {
        if (args.selector) {
          const locator = page.locator(args.selector).first();
          await locator.waitFor({ state: "visible", timeout: left() });
          buffer = await locator.screenshot({ type: "png", timeout: left() });
        } else {
          buffer = await page.screenshot({ type: "png", fullPage, timeout: left() });
        }
      } catch (err) {
        throw new ToolError(`Screenshot failed: ${errorMessage(err)}`, "screenshot_failed");
      }

      if (buffer.length > this.config.maxScreenshotBytes) {
        throw new ToolError(
          `Screenshot is ${buffer.length} bytes, exceeding the ${this.config.maxScreenshotBytes} byte cap.`,
          "screenshot_too_large",
        );
      }

      const dims = pngDimensions(buffer);
      const meta: Record<string, unknown> = {
        url: args.url,
        final_url: page.url(),
        status: response?.status() ?? null,
        title: await page.title().catch(() => ""),
        width: dims?.width ?? null,
        height: dims?.height ?? null,
        bytes: buffer.length,
        full_page: fullPage,
        selector: args.selector ?? null,
        color_scheme: args.color_scheme ?? "light",
        viewport: { width: viewport.width, height: viewport.height },
        timing_ms: Date.now() - started,
      };

      return {
        content: [
          jsonText(meta),
          { type: "image", data: buffer.toString("base64"), mimeType: "image/png" },
        ],
        structuredContent: meta,
      };
    });
  }

  async evaluate(args: EvaluateArgs): Promise<ToolResult> {
    const started = Date.now();
    const timeoutMs = clampTimeout(args.timeout_ms, this.config.defaultTimeoutMs, this.config.maxTimeoutMs);
    const deadline = started + timeoutMs;
    const left = () => Math.max(500, deadline - Date.now());
    await this.precheck(args.url);
    const viewport = parseViewport(args.viewport);

    return this.withContext({ viewport, timeoutMs }, async (context) => {
      const page = await context.newPage();
      await installRequestGuards(page, this.config.maxRedirects);

      let response: Response | null;
      try {
        response = await this.navigate(page, args.url, "load", timeoutMs);
      } catch (err) {
        throw new ToolError(`Navigation failed: ${errorMessage(err)}`, "navigation_failed");
      }
      if (args.wait_for_selector) {
        try {
          await page.waitForSelector(args.wait_for_selector, { state: "visible", timeout: left() });
        } catch {
          throw new ToolError(`wait_for_selector timed out: ${args.wait_for_selector}`, "selector_timeout");
        }
      }

      let value: unknown;
      try {
        value = await page.evaluate(args.expression);
      } catch (err) {
        throw new ToolError(`evaluate failed: ${errorMessage(err)}`, "evaluate_failed");
      }

      let serialized: string;
      try {
        serialized = JSON.stringify(value === undefined ? null : value) ?? "null";
      } catch {
        throw new ToolError("evaluate result is not JSON-serialisable.", "result_not_serialisable");
      }
      const byteLength = Buffer.byteLength(serialized, "utf8");
      if (byteLength > this.config.maxEvaluateResultBytes) {
        throw new ToolError(
          `evaluate result is ${byteLength} bytes, exceeding the ${this.config.maxEvaluateResultBytes} byte cap.`,
          "result_too_large",
        );
      }

      const result: Record<string, unknown> = {
        url: args.url,
        final_url: page.url(),
        status: response?.status() ?? null,
        title: await page.title().catch(() => ""),
        result: value === undefined ? null : value,
        is_undefined: value === undefined,
        bytes: byteLength,
        timing_ms: Date.now() - started,
      };
      return { content: [jsonText(result)], structuredContent: result };
    });
  }

  async a11y(args: A11yArgs): Promise<ToolResult> {
    const started = Date.now();
    const timeoutMs = clampTimeout(args.timeout_ms, this.config.defaultTimeoutMs, this.config.maxTimeoutMs);
    const deadline = started + timeoutMs;
    const left = () => Math.max(500, deadline - Date.now());
    await this.precheck(args.url);
    const viewport = parseViewport(args.viewport);
    const waitUntil = args.wait_until ?? "load";

    return this.withContext({ viewport, timeoutMs }, async (context) => {
      const page = await context.newPage();
      await installRequestGuards(page, this.config.maxRedirects);
      try {
        await this.navigate(page, args.url, waitUntil, timeoutMs);
      } catch (err) {
        throw new ToolError(`Navigation failed: ${errorMessage(err)}`, "navigation_failed");
      }
      if (args.wait_for_selector) {
        try {
          await page.waitForSelector(args.wait_for_selector, { state: "visible", timeout: left() });
        } catch {
          throw new ToolError(`wait_for_selector timed out: ${args.wait_for_selector}`, "selector_timeout");
        }
      }

      let snapshot: string;
      try {
        snapshot = await page.locator("body").ariaSnapshot({ timeout: left() });
      } catch (err) {
        throw new ToolError(`a11y snapshot failed: ${errorMessage(err)}`, "a11y_failed");
      }
      const clipped = truncate(snapshot, this.config.maxSnapshotsChars);
      const result: Record<string, unknown> = {
        url: args.url,
        final_url: page.url(),
        title: await page.title().catch(() => ""),
        format: "playwright-aria-snapshot",
        snapshot: clipped.text,
        chars: snapshot.length,
        truncated: clipped.truncated,
        timing_ms: Date.now() - started,
      };
      return { content: [jsonText(result)], structuredContent: result };
    });
  }

  async runFlow(args: RunFlowArgs): Promise<ToolResult> {
    const started = Date.now();
    const timeoutMs = clampTimeout(args.timeout_ms, this.config.defaultTimeoutMs, this.config.maxTimeoutMs);
    const steps = args.steps;
    if (steps.length === 0) throw new ToolError("steps must contain at least one step.", "invalid_steps");
    if (steps.length > this.config.maxFlowSteps) {
      throw new ToolError(`Too many steps: ${steps.length} (max ${this.config.maxFlowSteps}).`, "invalid_steps");
    }
    // Validate every goto URL before opening a browser.
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i]!;
      if (step.action === "goto") {
        try {
          await this.precheck(step.url);
        } catch (err) {
          throw new ToolError(`Step ${i + 1} (goto): ${errorMessage(err)}`, "url_rejected");
        }
      }
      if (step.action === "evaluate" && (step.expression.length === 0 || step.expression.length > 10000)) {
        throw new ToolError(`Step ${i + 1} (evaluate): expression must be 1-10000 characters.`, "invalid_steps");
      }
    }

    const viewport = parseViewport(args.viewport);
    const deadline = started + timeoutMs;

    return this.withContext({ viewport, timeoutMs }, async (context) => {
      const page = await context.newPage();
      const capture = this.attachCaptureScoped(page, false);
      await installRequestGuards(page, this.config.maxRedirects);

      const stepResults: Array<Record<string, unknown>> = [];
      const screenshots: Array<Record<string, unknown>> = [];
      const imageBlocks: ContentBlock[] = [];
      let ok = true;
      let failure: string | null = null;
      let failureCode: string | null = null;

      for (let i = 0; i < steps.length; i += 1) {
        const step = steps[i]!;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          ok = false;
          failure = `Flow timeout after step ${i} (${timeoutMs} ms budget).`;
          stepResults.push({ index: i + 1, action: step.action, ok: false, error: "flow timeout" });
          break;
        }
        const stepTimeout = clampTimeout(step.timeout_ms, Math.min(10000, remaining), remaining);
        const stepStarted = Date.now();
        try {
          const detail = await this.executeStep(page, step, stepTimeout, imageBlocks);
          stepResults.push({ index: i + 1, action: step.action, ok: true, duration_ms: Date.now() - stepStarted, ...detail });
          if (step.action === "screenshot") {
            screenshots.push(detail);
          }
        } catch (err) {
          ok = false;
          const code = err instanceof ToolError ? err.code : null;
          failure = `Step ${i + 1} (${step.action}) failed: ${errorMessage(err)}`;
          failureCode = code;
          stepResults.push({
            index: i + 1,
            action: step.action,
            ok: false,
            duration_ms: Date.now() - stepStarted,
            error: errorMessage(err),
            ...(code ? { code } : {}),
          });
          break;
        }
      }

      const summary: Record<string, unknown> = {
        ok,
        error: failure,
        ...(failureCode ? { code: failureCode } : {}),
        final_url: page.url(),
        title: await page.title().catch(() => ""),
        steps: stepResults,
        screenshots,
        failed_requests: capture.failedRequests,
        console_errors: capture.consoleErrors,
        timing_ms: Date.now() - started,
      };

      const result: ToolResult = {
        content: [jsonText(summary), ...imageBlocks],
        structuredContent: summary,
      };
      if (!ok) result.isError = true;
      return result;
    });
  }

  private async executeStep(
    page: Page,
    step: FlowStep,
    timeoutMs: number,
    imageBlocks: ContentBlock[],
  ): Promise<Record<string, unknown>> {
    switch (step.action) {
      case "goto": {
        const response = await page.goto(step.url, { waitUntil: step.wait_until ?? "load", timeout: timeoutMs });
        await page.waitForTimeout(100);
        await this.throwIfBlocked(response);
        return { status: response?.status() ?? null, final_url: page.url() };
      }
      case "click": {
        await page.locator(step.selector).first().click({ timeout: timeoutMs });
        return {};
      }
      case "fill": {
        await page.locator(step.selector).first().fill(step.value, { timeout: timeoutMs });
        return {};
      }
      case "press": {
        if (step.selector) {
          await page.locator(step.selector).first().press(step.key, { timeout: timeoutMs });
        } else {
          await page.keyboard.press(step.key);
        }
        return {};
      }
      case "wait_for": {
        await page.locator(step.selector).first().waitFor({ state: step.state ?? "visible", timeout: timeoutMs });
        return { selector: step.selector, state: step.state ?? "visible" };
      }
      case "evaluate": {
        const value = await page.evaluate(step.expression);
        let serialized: string;
        try {
          serialized = JSON.stringify(value === undefined ? null : value) ?? "null";
        } catch {
          throw new ToolError("evaluate result is not JSON-serialisable.", "result_not_serialisable");
        }
        if (Buffer.byteLength(serialized, "utf8") > this.config.maxEvaluateResultBytes) {
          throw new ToolError("evaluate result exceeds the result byte cap.", "result_too_large");
        }
        return { result: value === undefined ? null : value, is_undefined: value === undefined };
      }
      case "screenshot": {
        let buffer: Buffer;
        if (step.selector) {
          const locator = page.locator(step.selector).first();
          await locator.waitFor({ state: "visible", timeout: timeoutMs });
          buffer = await locator.screenshot({ type: "png", timeout: timeoutMs });
        } else {
          buffer = await page.screenshot({ type: "png", fullPage: step.full_page === true, timeout: timeoutMs });
        }
        if (buffer.length > this.config.maxScreenshotBytes) {
          throw new ToolError("Screenshot exceeds the screenshot byte cap.", "screenshot_too_large");
        }
        const dims = pngDimensions(buffer);
        const name = step.name ?? `step-${imageBlocks.length + 1}`;
        imageBlocks.push({ type: "image", data: buffer.toString("base64"), mimeType: "image/png" });
        return {
          name,
          width: dims?.width ?? null,
          height: dims?.height ?? null,
          bytes: buffer.length,
          selector: step.selector ?? null,
          full_page: step.full_page === true,
        };
      }
      default: {
        const exhaustive: never = step;
        throw new ToolError(`Unknown step action: ${JSON.stringify(exhaustive)}`, "invalid_steps");
      }
    }
  }
}
