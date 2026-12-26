import { chromium, type Browser, type BrowserContext } from "playwright";
import type { AppConfig } from "./config.js";
import { Semaphore } from "./limits.js";
import { logger } from "./logger.js";
import { startEgressProxy, type EgressProxy } from "./proxy.js";
import { createUrlPolicy, type Resolver, type UrlPolicy } from "./url-policy.js";

export interface Viewport {
  width: number;
  height: number;
}

export interface ContextOptions {
  viewport: Viewport;
  colorScheme?: "light" | "dark" | "no-preference";
  timeoutMs: number;
}

/**
 * Owns the single headless Chromium process and the egress proxy.
 *
 * Stateless per call: every tool call gets a fresh BrowserContext (no cookies,
 * storage or cache carried between calls) and closes it afterwards. The browser
 * is launched lazily on first use; /healthz never triggers a launch.
 */
export class BrowserManager {
  readonly policy: UrlPolicy;
  readonly semaphore: Semaphore;
  private browser: Browser | null = null;
  private launchPromise: Promise<Browser> | null = null;
  private proxy: EgressProxy | null = null;
  private closed = false;

  constructor(
    private readonly config: AppConfig,
    resolver?: Resolver,
  ) {
    this.policy = createUrlPolicy(
      {
        allowedCidrs: config.allowedCidrs,
        deniedCidrs: config.deniedCidrs,
        allowedHosts: config.allowedHosts,
      },
      resolver,
    );
    this.semaphore = new Semaphore(config.maxConcurrency, config.queueTimeoutMs);
  }

  private launchArgs(proxyPort: number): string[] {
    return [
      // Chromium's own sandbox cannot operate under cap_drop ALL +
      // no-new-privileges + non-root in this container. Justified in
      // docs/threat-models/browser-qa-mcp.md (accepted risk AR-1).
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      // Route every request through the policy-enforcing egress proxy.
      `--proxy-server=http://127.0.0.1:${proxyPort}`,
      "--proxy-bypass-list=<-loopback>",
      // Make the browser unable to resolve or reach anything directly: DNS
      // happens only inside the egress proxy, which pins the validated IP.
      // (127.0.0.1 is excluded so Chromium can reach the local proxy itself.)
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      // Reduce background chatter.
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--disable-default-apps",
      "--disable-domain-reliability",
      "--no-first-run",
      "--no-default-browser-check",
      "--metrics-recording-only",
      "--disable-features=Translate,MediaRouter,OptimizationHints,InterestFeedContentSuggestions,AutofillServerCommunication",
    ];
  }

  async ensureBrowser(): Promise<Browser> {
    if (this.closed) throw new Error("Browser manager is shut down.");
    if (this.browser?.isConnected()) return this.browser;
    if (!this.launchPromise) {
      this.launchPromise = this.launch().finally(() => {
        this.launchPromise = null;
      });
    }
    return this.launchPromise;
  }

  private async launch(): Promise<Browser> {
    if (!this.proxy) {
      this.proxy = await startEgressProxy(this.policy, { maxResponseBytes: this.config.maxResponseBytes });
      logger.info("egress_proxy_started", { port: this.proxy.port });
    }
    const browser = await chromium.launch({
      headless: true,
      args: this.launchArgs(this.proxy.port),
    });
    if (this.closed) {
      // close() ran while the launch was in flight; do not leak the process.
      await browser.close().catch(() => undefined);
      throw new Error("Browser manager is shut down.");
    }
    browser.on("disconnected", () => {
      if (this.browser === browser) this.browser = null;
      logger.warn("browser_disconnected", {});
    });
    this.browser = browser;
    logger.info("browser_started", {});
    return browser;
  }

  async newContext(options: ContextOptions): Promise<BrowserContext> {
    const browser = await this.ensureBrowser();
    const context = await browser.newContext({
      viewport: { width: options.viewport.width, height: options.viewport.height },
      deviceScaleFactor: 1,
      colorScheme: options.colorScheme ?? "light",
      ignoreHTTPSErrors: this.config.ignoreHttpsErrors,
      serviceWorkers: "block",
      acceptDownloads: false,
      locale: "en-US",
      timezoneId: "UTC",
    });
    context.setDefaultTimeout(options.timeoutMs);
    context.setDefaultNavigationTimeout(options.timeoutMs);
    return context;
  }

  async close(): Promise<void> {
    this.closed = true;
    const browser = this.browser;
    this.browser = null;
    if (browser) {
      await browser.close().catch(() => undefined);
    }
    const proxy = this.proxy;
    this.proxy = null;
    if (proxy) {
      await proxy.close().catch(() => undefined);
    }
  }
}
