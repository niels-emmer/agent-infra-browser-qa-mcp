import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import { logger } from "./logger.js";
import type { UrlPolicy } from "./url-policy.js";

/**
 * In-process forward proxy used as the ONLY network path for the browser.
 *
 * Chromium is launched with --proxy-server=http://127.0.0.1:<port> and
 * --proxy-bypass-list=<-loopback> (plus a host-resolver rule that makes direct
 * DNS fail), so every HTTP, HTTPS (CONNECT) and WS request is validated here
 * and connected to the exact IP that passed the policy - redirects and DNS
 * rebinding cannot bypass the check.
 */
export interface EgressProxy {
  port: number;
  close(): Promise<void>;
}

export interface ProxyOptions {
  maxResponseBytes: number;
}

const UPSTREAM_TIMEOUT_MS = 20000;

function logBlocked(host: string, code: string, reason: string): void {
  logger.warn("egress_blocked", { host, code, reason });
}

function parseAuthority(authority: string): { host: string; port: number } | null {
  const raw = authority.trim();
  if (raw.length === 0) return null;
  let host: string;
  let portText: string;
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end < 0) return null;
    host = raw.slice(1, end);
    const rest = raw.slice(end + 1);
    if (!rest.startsWith(":")) return null;
    portText = rest.slice(1);
  } else {
    const idx = raw.lastIndexOf(":");
    if (idx < 0) return null;
    host = raw.slice(0, idx);
    portText = raw.slice(idx + 1);
    if (host.includes(":")) return null; // unbracketed IPv6 or malformed authority
  }
  const port = Number(portText);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

function urlForAuthority(scheme: "http" | "https", host: string, port: number): string {
  const hostPart = host.includes(":") ? `[${host}]` : host;
  return `${scheme}://${hostPart}:${port}/`;
}

function rejectHttp(res: http.ServerResponse, status: number, message: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  res.end(message);
}

function rejectBlockedHttp(res: http.ServerResponse, message: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(403, {
    "content-type": "text/plain; charset=utf-8",
    "x-browser-qa-blocked": "1",
  });
  res.end(message);
}

export async function startEgressProxy(policy: UrlPolicy, options: ProxyOptions): Promise<EgressProxy> {
  const server = http.createServer();

  server.on("request", (req, res) => {
    void handleHttpRequest(req, res, policy, options).catch((err: unknown) => {
      rejectHttp(res, 502, `proxy error: ${err instanceof Error ? err.message : "unknown"}`);
    });
  });

  server.on("connect", (req, clientSocket, head) => {
    void handleConnect(req, clientSocket, head, policy).catch(() => {
      clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
  });

  server.on("upgrade", (req, socket, head) => {
    void handleUpgrade(req, socket, head, policy).catch(() => {
      socket.destroy();
    });
  });

  server.on("clientError", (_err, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    else socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Egress proxy did not bind a TCP port.");
  }

  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function handleHttpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  policy: UrlPolicy,
  options: ProxyOptions,
): Promise<void> {
  let target: URL;
  try {
    target = new URL(req.url ?? "");
  } catch {
    rejectHttp(res, 400, "bad proxy request URL");
    return;
  }

  const verdict = await policy.checkUrl(target.toString());
  if (!verdict.allowed) {
    logBlocked(target.hostname, verdict.code, verdict.reason);
    rejectBlockedHttp(res, `Blocked by URL policy: ${verdict.reason}`);
    return;
  }

  const pinned = verdict.addresses[0];
  if (!pinned) {
    rejectBlockedHttp(res, "Blocked by URL policy: no address");
    return;
  }

  const headers: http.OutgoingHttpHeaders = { ...req.headers };
  // Strip hop-by-hop headers (plus proxy credentials) before forwarding.
  for (const name of [
    "proxy-connection",
    "proxy-authorization",
    "connection",
    "keep-alive",
    "transfer-encoding",
    "te",
    "trailer",
    "upgrade",
  ]) {
    delete headers[name];
  }
  headers.host = target.host;

  const upstream = http.request({
    host: pinned.address,
    port: Number(target.port || 80),
    family: pinned.family,
    method: req.method,
    path: `${target.pathname || "/"}${target.search}`,
    headers,
    timeout: UPSTREAM_TIMEOUT_MS,
  });

  let receivedBytes = 0;
  let capped = false;

  upstream.on("response", (upstreamRes) => {
    if (res.headersSent) {
      upstreamRes.destroy();
      return;
    }
    res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
    upstreamRes.on("data", (chunk: Buffer) => {
      receivedBytes += chunk.length;
      if (receivedBytes > options.maxResponseBytes) {
        capped = true;
        logger.warn("proxy_response_capped", { host: target.hostname, limit_bytes: options.maxResponseBytes });
        upstreamRes.destroy();
        res.destroy();
        return;
      }
      res.write(chunk);
    });
    upstreamRes.on("end", () => {
      if (!capped) res.end();
    });
    upstreamRes.on("error", () => res.destroy());
  });

  upstream.on("timeout", () => {
    upstream.destroy(new Error("upstream timeout"));
  });

  upstream.on("error", (err: NodeJS.ErrnoException) => {
    const detail = err.code ?? err.message;
    logger.debug("proxy_upstream_error", { host: target.hostname, detail });
    rejectHttp(res, 502, `Upstream error: ${detail}`);
  });

  req.on("error", () => upstream.destroy());
  req.pipe(upstream);
}

async function handleConnect(
  req: http.IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  policy: UrlPolicy,
): Promise<void> {
  const authority = parseAuthority(req.url ?? "");
  if (!authority) {
    clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    return;
  }

  const verdict = await policy.checkUrl(urlForAuthority("https", authority.host, authority.port));
  if (!verdict.allowed) {
    logBlocked(authority.host, verdict.code, verdict.reason);
    clientSocket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }

  const pinned = verdict.addresses[0];
  if (!pinned) {
    clientSocket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }

  const upstream = net.connect({ host: pinned.address, port: authority.port, family: pinned.family });
  let connected = false;

  upstream.setTimeout(UPSTREAM_TIMEOUT_MS, () => upstream.destroy(new Error("upstream timeout")));

  upstream.once("connect", () => {
    connected = true;
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) upstream.write(head);
    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
  });

  upstream.on("error", (err: NodeJS.ErrnoException) => {
    logger.debug("proxy_connect_error", { host: authority.host, detail: err.code ?? err.message });
    if (!connected && clientSocket.writable) {
      clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    } else {
      // Never write HTTP text into an already-established tunnel.
      clientSocket.destroy();
    }
  });

  clientSocket.on("error", () => upstream.destroy());
  clientSocket.on("close", () => upstream.destroy());
}

async function handleUpgrade(
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
  policy: UrlPolicy,
): Promise<void> {
  let target: URL;
  try {
    target = new URL(req.url ?? "");
  } catch {
    socket.destroy();
    return;
  }

  const isSecure = target.protocol === "wss:";
  if (target.protocol === "ws:") target.protocol = "http:";
  else if (target.protocol === "wss:") target.protocol = "https:";

  const verdict = await policy.checkUrl(target.toString());
  if (!verdict.allowed) {
    logBlocked(target.hostname, verdict.code, verdict.reason);
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }

  const pinned = verdict.addresses[0];
  if (!pinned) {
    socket.destroy();
    return;
  }

  if (isSecure) {
    // wss:// should arrive as CONNECT; refuse plain upgrade on a TLS port.
    socket.destroy();
    return;
  }

  const upstream = net.connect({ host: pinned.address, port: Number(target.port || 80), family: pinned.family });
  upstream.setTimeout(UPSTREAM_TIMEOUT_MS, () => upstream.destroy(new Error("upstream timeout")));

  upstream.once("connect", () => {
    const lines: string[] = [`${req.method ?? "GET"} ${target.pathname || "/"}${target.search} HTTP/1.1`];
    for (const [name, value] of Object.entries(req.headers)) {
      if (name === "proxy-connection" || name === "proxy-authorization" || name === "host" || value === undefined) continue;
      const joined = Array.isArray(value) ? value.join(", ") : value;
      lines.push(`${name}: ${joined}`);
    }
    // Pin Host to the validated target (never trust a page-supplied Host header).
    lines.push(`host: ${target.host}`);
    upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (head.length > 0) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });

  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
  socket.on("close", () => upstream.destroy());
}
