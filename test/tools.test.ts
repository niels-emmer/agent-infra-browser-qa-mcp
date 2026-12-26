import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BrowserManager } from "../src/browser.js";
import { CaptureService } from "../src/capture.js";
import { startFixtureServer, type FixtureServer } from "./fixture-server.js";
import { testConfig } from "./helpers.js";

let fixture: FixtureServer;
let manager: BrowserManager;
let capture: CaptureService;
const config = testConfig();

before(async () => {
  fixture = await startFixtureServer();
  manager = new BrowserManager(config);
  capture = new CaptureService(manager, config);
});

after(async () => {
  await manager.close();
  await fixture.close();
});

test("inspect_page returns status, title and a clean report for a healthy page", async () => {
  const result = await capture.inspectPage({ url: `${fixture.url}/` });
  assert.notEqual(result.isError, true);
  const data = result.structuredContent as {
    status: number;
    title: string;
    final_url: string;
    console: { errors: string[]; warnings: string[] };
    page_errors: string[];
    failed_requests: unknown[];
    timing_ms: number;
  };
  assert.equal(data.status, 200);
  assert.equal(data.title, "Browser QA Fixture");
  assert.equal(data.final_url, `${fixture.url}/`);
  assert.deepEqual(data.console.errors, []);
  assert.deepEqual(data.console.warnings, []);
  assert.deepEqual(data.page_errors, []);
  assert.deepEqual(data.failed_requests, []);
  assert.ok(data.timing_ms >= 0);
});

test("inspect_page detects console errors, warnings and failed requests", async () => {
  const result = await capture.inspectPage({ url: `${fixture.url}/noisy`, timeout_ms: 15000 });
  const data = result.structuredContent as {
    console: { errors: string[]; warnings: string[] };
    failed_requests: Array<Record<string, unknown>>;
  };
  assert.ok(data.console.errors.some((text) => text.includes("boom: fixture console error")));
  assert.ok(data.console.warnings.some((text) => text.includes("careful: fixture console warning")));
  assert.ok(
    data.failed_requests.some((entry) => entry.type === "http_error" && entry.status === 404 && String(entry.url).endsWith("/missing")),
    "404 fetch should be reported as a failed request",
  );
  assert.ok(
    data.failed_requests.some((entry) => String(entry.url).includes("refused.png")),
    "unreachable image should be reported as a failed request",
  );
});

test("inspect_page include_requests returns the request list with statuses", async () => {
  const result = await capture.inspectPage({ url: `${fixture.url}/`, include_requests: true });
  const data = result.structuredContent as { requests: Array<{ url: string; status?: number; method: string }> };
  assert.ok(data.requests.length >= 1);
  const documentRequest = data.requests.find((entry) => entry.url === `${fixture.url}/`);
  assert.ok(documentRequest, "document request should be listed");
  assert.equal(documentRequest?.status, 200);
  assert.equal(documentRequest?.method, "GET");
});

test("inspect_page wait_for_selector reports found and missing selectors", async () => {
  const found = await capture.inspectPage({ url: `${fixture.url}/flow`, wait_for_selector: "#go" });
  const foundData = found.structuredContent as { wait_for_selector?: { found: boolean } };
  assert.equal(foundData.wait_for_selector?.found, true);

  const missing = await capture.inspectPage({ url: `${fixture.url}/`, wait_for_selector: "#does-not-exist", timeout_ms: 1200 });
  const missingData = missing.structuredContent as { wait_for_selector?: { found: boolean } };
  assert.equal(missingData.wait_for_selector?.found, false);
});

test("screenshot returns a real PNG (magic bytes + dimensions) and metadata", async () => {
  const result = await capture.screenshot({ url: `${fixture.url}/` });
  assert.notEqual(result.isError, true);
  const image = (result.content as Array<{ type: string; data?: string; mimeType?: string }>).find((block) => block.type === "image");
  assert.ok(image, "screenshot should return an image content block");
  assert.equal(image?.mimeType, "image/png");
  const buffer = Buffer.from(image?.data ?? "", "base64");
  assert.deepEqual([...buffer.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const meta = result.structuredContent as { width: number; height: number; bytes: number };
  assert.equal(meta.width, 1440);
  assert.equal(meta.height, 900);
  assert.equal(meta.bytes, buffer.length);
  assert.ok(meta.bytes > 0);
});

test("screenshot honours a custom viewport and full_page + selector", async () => {
  const custom = await capture.screenshot({ url: `${fixture.url}/`, viewport: "800x600" });
  assert.equal((custom.structuredContent as { width: number }).width, 800);
  assert.equal((custom.structuredContent as { height: number }).height, 600);

  const full = await capture.screenshot({ url: `${fixture.url}/tall`, full_page: true });
  const fullMeta = full.structuredContent as { width: number; height: number };
  assert.equal(fullMeta.width, 1440);
  assert.ok(fullMeta.height > 900, `full_page height should exceed the viewport (got ${fullMeta.height})`);

  const element = await capture.screenshot({ url: `${fixture.url}/tall`, selector: "#tall" });
  const elementMeta = element.structuredContent as { width: number; height: number };
  assert.ok(elementMeta.height >= 3000, `element screenshot should cover the 3000px element (got ${elementMeta.height})`);
});

test("evaluate returns JSON-serialisable results and handles undefined", async () => {
  const title = await capture.evaluate({ url: `${fixture.url}/`, expression: "document.title" });
  assert.equal((title.structuredContent as { result: unknown }).result, "Browser QA Fixture");

  const object = await capture.evaluate({ url: `${fixture.url}/`, expression: "({a: 1, b: [2, 3], c: 'x'})" });
  assert.deepEqual((object.structuredContent as { result: unknown }).result, { a: 1, b: [2, 3], c: "x" });

  const undef = await capture.evaluate({ url: `${fixture.url}/`, expression: "void 0" });
  const undefData = undef.structuredContent as { result: unknown; is_undefined: boolean };
  assert.equal(undefData.result, null);
  assert.equal(undefData.is_undefined, true);
});

test("a11y returns a non-empty ARIA snapshot describing the page", async () => {
  const result = await capture.a11y({ url: `${fixture.url}/` });
  const data = result.structuredContent as { snapshot: string; chars: number; truncated: boolean };
  assert.ok(data.snapshot.length > 20, "snapshot should not be empty");
  assert.equal(data.truncated, false);
  assert.match(data.snapshot, /heading "Browser QA Fixture"/);
  assert.match(data.snapshot, /button "Go"/);
});

test("run_flow completes a click sequence and returns per-step results and screenshots", async () => {
  const result = await capture.runFlow({
    steps: [
      { action: "goto", url: `${fixture.url}/flow` },
      { action: "fill", selector: "#name", value: "Ada" },
      { action: "click", selector: "#go" },
      { action: "wait_for", selector: "#done" },
      { action: "evaluate", expression: "document.querySelector('#out').textContent" },
      { action: "screenshot", name: "after-click" },
    ],
  });
  assert.notEqual(result.isError, true);
  const data = result.structuredContent as {
    ok: boolean;
    final_url: string;
    steps: Array<{ ok: boolean; action: string; result?: unknown }>;
    screenshots: Array<{ name: string; width: number; height: number; bytes: number }>;
  };
  assert.equal(data.ok, true);
  assert.equal(data.steps.length, 6);
  assert.ok(data.steps.every((step) => step.ok));
  assert.equal(data.steps[4]?.result, "Hello Ada");
  assert.equal(data.screenshots.length, 1);
  assert.equal(data.screenshots[0]?.name, "after-click");
  assert.equal(data.screenshots[0]?.width, 1440);
  assert.equal(data.screenshots[0]?.height, 900);
  assert.match(data.final_url, /\/flow$/);

  const image = (result.content as Array<{ type: string; data?: string; mimeType?: string }>).find((block) => block.type === "image");
  assert.ok(image, "run_flow should return the screenshot as an image content block");
  assert.equal(Buffer.from(image?.data ?? "", "base64").subarray(0, 4).toString("hex"), "89504e47");
});

test("run_flow can press Enter and stops at the first failed step", async () => {
  const enterFlow = await capture.runFlow({
    steps: [
      { action: "goto", url: `${fixture.url}/flow` },
      { action: "fill", selector: "#name", value: "Grace" },
      { action: "press", selector: "#name", key: "Enter" },
      { action: "wait_for", selector: "#done" },
      { action: "evaluate", expression: "document.querySelector('#out').textContent" },
    ],
  });
  const enterData = enterFlow.structuredContent as { ok: boolean; steps: Array<{ result?: unknown }> };
  assert.equal(enterData.ok, true);
  assert.equal(enterData.steps[4]?.result, "Hello Grace");

  const failed = await capture.runFlow({
    steps: [
      { action: "goto", url: `${fixture.url}/flow` },
      { action: "click", selector: "#nope", timeout_ms: 500 },
      { action: "screenshot" },
    ],
  });
  assert.equal(failed.isError, true);
  const failedData = failed.structuredContent as { ok: boolean; error: string | null; steps: Array<{ ok: boolean }> };
  assert.equal(failedData.ok, false);
  assert.equal(failedData.steps.length, 2, "steps after the failure are not executed");
  assert.equal(failedData.steps[1]?.ok, false);
  assert.match(failedData.error ?? "", /Step 2/);
});

test("URL guard rejects dangerous URLs before opening a browser", async () => {
  await assert.rejects(capture.inspectPage({ url: "file:///etc/passwd" }), /URL rejected .*scheme_not_allowed/);
  await assert.rejects(capture.inspectPage({ url: "http://169.254.169.254/latest/meta-data/" }), /URL rejected .*ip_denied/);
  await assert.rejects(capture.evaluate({ url: "data:text/html,<h1>x</h1>", expression: "1" }), /URL rejected/);
  await assert.rejects(capture.a11y({ url: "javascript:alert(1)" }), /URL rejected/);
  await assert.rejects(
    capture.runFlow({ steps: [{ action: "goto", url: "file:///etc/passwd" }] }),
    /URL rejected|Step 1/,
  );
});

test("redirect to a metadata address is blocked by the egress proxy", async () => {
  await assert.rejects(capture.inspectPage({ url: `${fixture.url}/redirect-metadata` }), /blocked by URL policy/i);
  await assert.rejects(capture.evaluate({ url: `${fixture.url}/redirect-metadata`, expression: "1" }), /blocked by URL policy/i);
});

test("redirect to file:// is refused by the browser", async () => {
  await assert.rejects(capture.inspectPage({ url: `${fixture.url}/redirect-file` }), /Navigation failed/);
});

test("redirect to an allowed target succeeds", async () => {
  const result = await capture.inspectPage({ url: `${fixture.url}/redirect-ok` });
  const data = result.structuredContent as { status: number; final_url: string };
  assert.equal(data.status, 200);
  assert.equal(data.final_url, `${fixture.url}/`);
});

test("redirect loops are cut off by the MAX_REDIRECTS guard", async () => {
  // Chromium's own limit is 20 redirects; with MAX_REDIRECTS=2 the guard must fire first.
  const strictManager = new BrowserManager(testConfig({ maxRedirects: 2 }));
  try {
    const strictCapture = new CaptureService(strictManager, testConfig({ maxRedirects: 2 }));
    await assert.rejects(strictCapture.inspectPage({ url: `${fixture.url}/redirect-loop` }), /ERR_BLOCKED_BY_CLIENT|Navigation failed/);
  } finally {
    await strictManager.close();
  }
});

test("loopback requests from a page go through the egress proxy and are blocked by policy", async () => {
  // [::1] is loopback and NOT in the test ALLOWED_CIDRS (127.0.0.0/8 + 192.168.101.0/24).
  // If Chromium bypassed the proxy for loopback we would see ERRCONNECTIONREFUSED
  // (request_failed); going through the proxy yields a policy-blocked 403 response.
  const result = await capture.inspectPage({ url: `${fixture.url}/loopback-fetch`, timeout_ms: 15000 });
  const data = result.structuredContent as {
    failed_requests: Array<Record<string, unknown>>;
    console: { errors: string[] };
  };
  const blocked = data.failed_requests.filter((entry) => String(entry.url).startsWith("http://[::1]:18080/"));
  assert.ok(blocked.length >= 1, "expected loopback probe requests in failed_requests");
  assert.ok(
    blocked.some((entry) => entry.type === "http_error" && entry.status === 403),
    `expected a policy-blocked 403 from the proxy, got ${JSON.stringify(blocked)}`,
  );
  // The fetch() cross-origin response surfaces as ERR_FAILED after the 403; if the
  // browser had bypassed the proxy we would see ERR_CONNECTION_REFUSED instead.
  assert.ok(
    blocked.every(
      (entry) =>
        (entry.type === "http_error" && entry.status === 403) ||
        (entry.type === "request_failed" && entry.error === "net::ERR_FAILED"),
    ),
    `loopback requests must not reach the network directly: ${JSON.stringify(blocked)}`,
  );
});

test("subresources to disallowed addresses are blocked by the proxy", async () => {
  const result = await capture.inspectPage({ url: `${fixture.url}/blocked-subresource`, timeout_ms: 15000 });
  const data = result.structuredContent as { failed_requests: Array<Record<string, unknown>> };
  const blocked = data.failed_requests.find((entry) => String(entry.url).includes("169.254.169.254"));
  assert.ok(blocked, `expected blocked metadata subresource in failed_requests: ${JSON.stringify(data.failed_requests)}`);
  assert.equal(blocked?.type, "http_error");
  assert.equal(blocked?.status, 403);
});

test("console messages are capped and the truncation flag is set", async () => {
  const result = await capture.inspectPage({ url: `${fixture.url}/console-flood`, timeout_ms: 15000 });
  const data = result.structuredContent as { console: { errors: string[]; truncated: boolean } };
  assert.equal(data.console.errors.length, 50);
  assert.equal(data.console.truncated, true);
});

test("evaluate enforces the result byte cap and rejects non-serialisable values", async () => {
  await assert.rejects(
    capture.evaluate({ url: `${fixture.url}/`, expression: "'x'.repeat(70000)" }),
    /exceeding the .* byte cap|result_too_large/,
  );
  await assert.rejects(
    capture.evaluate({ url: `${fixture.url}/`, expression: "(() => { const a = {}; a.self = a; return a; })()" }),
    /not JSON-serialisable|evaluate failed/,
  );
});
