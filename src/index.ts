import { BrowserManager } from "./browser.js";
import { loadConfig } from "./config.js";
import { logger, setDebugLogging } from "./logger.js";
import { startServer } from "./server.js";
import { SERVER_NAME, VERSION } from "./version.js";

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  setDebugLogging(config.debugLogging);
  const manager = new BrowserManager(config);
  const advertisedHost = config.bindHost === "0.0.0.0" ? "127.0.0.1" : config.bindHost;
  const publicBaseUrl = process.env.PUBLIC_BASE_URL?.trim() || `http://${advertisedHost}:${config.port}`;
  const handle = await startServer({ config, manager, publicBaseUrl });

  logger.info("started", {
    service: SERVER_NAME,
    version: VERSION,
    listen: `${config.bindHost}:${config.port}`,
    allowed_cidrs: config.allowedCidrs,
    denied_cidrs: config.deniedCidrs,
    allowed_hosts: config.allowedHosts,
    max_concurrency: config.maxConcurrency,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("shutdown", { signal });
    await handle.close().catch(() => undefined);
    await manager.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  await new Promise<void>((resolve) => handle.server.once("close", () => resolve()));
}

main().catch((err: unknown) => {
  logger.error("fatal", { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
