import { readFileSync } from "node:fs";

export interface AppConfig {
  token: string;
  port: number;
  bindHost: string;
  allowedCidrs: string[];
  deniedCidrs: string[];
  allowedHosts: string[];
  maxConcurrency: number;
  queueTimeoutMs: number;
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
  maxRedirects: number;
  maxResponseBytes: number;
  maxConsoleMessages: number;
  maxFailedRequests: number;
  maxRequests: number;
  maxEvaluateResultBytes: number;
  maxScreenshotBytes: number;
  maxSnapshotsChars: number;
  maxFlowSteps: number;
  ignoreHttpsErrors: boolean;
  debugLogging: boolean;
}

const MIN_TOKEN_LENGTH = 16;

function parseList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseIntVar(env: Record<string, string | undefined>, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max} (got ${JSON.stringify(raw)}).`);
  }
  return value;
}

function parseBoolVar(env: Record<string, string | undefined>, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  throw new Error(`${name} must be a boolean (true/false).`);
}

/**
 * Loads the bearer token. Fail-closed: the process refuses to start when
 * neither MCP_TOKEN nor MCP_TOKEN_FILE yields a usable token.
 */
export function loadToken(env: Record<string, string | undefined>): string {
  const tokenFile = env.MCP_TOKEN_FILE?.trim();
  if (tokenFile) {
    let token: string;
    try {
      token = readFileSync(tokenFile, "utf8").trim();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "error";
      throw new Error(`MCP_TOKEN_FILE (${tokenFile}) could not be read (${code}); refusing to start without a bearer token.`, {
        cause: err,
      });
    }
    if (token.length < MIN_TOKEN_LENGTH) {
      throw new Error(`MCP_TOKEN_FILE (${tokenFile}) is empty or shorter than ${MIN_TOKEN_LENGTH} characters; refusing to start.`);
    }
    return token;
  }

  const token = env.MCP_TOKEN?.trim();
  if (!token || token.length < MIN_TOKEN_LENGTH) {
    throw new Error(
      `MCP_TOKEN (or MCP_TOKEN_FILE) is required and must be at least ${MIN_TOKEN_LENGTH} characters; refusing to start without a bearer token. See .env.example.`,
    );
  }
  return token;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  return {
    token: loadToken(env),
    port: parseIntVar(env, "PORT", 8788, 1, 65535),
    bindHost: env.BIND_HOST?.trim() || "0.0.0.0",
    allowedCidrs: parseList(env.ALLOWED_CIDRS ?? "192.168.101.0/24"),
    deniedCidrs: parseList(env.DENIED_CIDRS),
    allowedHosts: parseList(env.ALLOWED_HOSTS),
    maxConcurrency: parseIntVar(env, "MAX_CONCURRENCY", 1, 1, 2),
    queueTimeoutMs: parseIntVar(env, "QUEUE_TIMEOUT_MS", 30000, 1000, 300000),
    defaultTimeoutMs: parseIntVar(env, "DEFAULT_TIMEOUT_MS", 30000, 1000, 60000),
    maxTimeoutMs: parseIntVar(env, "MAX_TIMEOUT_MS", 60000, 1000, 120000),
    maxRedirects: parseIntVar(env, "MAX_REDIRECTS", 5, 0, 20),
    maxResponseBytes: parseIntVar(env, "MAX_RESPONSE_BYTES", 10 * 1024 * 1024, 1024, 100 * 1024 * 1024),
    maxConsoleMessages: parseIntVar(env, "MAX_CONSOLE_MESSAGES", 50, 1, 500),
    maxFailedRequests: parseIntVar(env, "MAX_FAILED_REQUESTS", 50, 1, 500),
    maxRequests: parseIntVar(env, "MAX_REQUESTS", 100, 1, 1000),
    maxEvaluateResultBytes: parseIntVar(env, "MAX_EVALUATE_RESULT_BYTES", 64 * 1024, 1024, 1024 * 1024),
    maxScreenshotBytes: parseIntVar(env, "MAX_SCREENSHOT_BYTES", 10 * 1024 * 1024, 1024, 50 * 1024 * 1024),
    maxSnapshotsChars: parseIntVar(env, "MAX_SNAPSHOT_CHARS", 50000, 1000, 500000),
    maxFlowSteps: parseIntVar(env, "MAX_FLOW_STEPS", 12, 1, 24),
    ignoreHttpsErrors: parseBoolVar(env, "IGNORE_HTTPS_ERRORS", false),
    debugLogging: parseBoolVar(env, "DEBUG_LOGGING", false),
  };
}
