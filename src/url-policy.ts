import dns from "node:dns/promises";
import net from "node:net";

/**
 * URL / SSRF policy for browser-qa-mcp.
 *
 * Rules:
 *  - http: and https: only. No credentials in the URL. No file:, data:,
 *    javascript:, chrome:, about:, view-source:, etc.
 *  - Every resolved IP address is checked. If ANY resolved address is denied the
 *    whole URL is rejected (prevents mixed-answer DNS rebinding).
 *  - Precedence: ALWAYS_DENIED -> DENIED_CIDRS -> (ALLOWED_HOSTS) -> ALLOWED_CIDRS
 *    -> DEFAULT_PRIVATE_DENY -> allow (public internet).
 *
 * The browser never resolves or connects directly: all browser traffic goes
 * through the egress proxy (src/proxy.ts), which calls checkUrl() again for
 * every request (including redirects) and connects to the validated IP.
 */

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

export interface PolicyConfig {
  allowedCidrs: string[];
  deniedCidrs: string[];
  allowedHosts: string[];
}

export type PolicyVerdict =
  | { allowed: true; url: URL; hostname: string; addresses: ResolvedAddress[]; matchedAllowedHost: boolean }
  | { allowed: false; code: string; reason: string };

export interface UrlPolicy {
  checkUrl(input: string): Promise<PolicyVerdict>;
  readonly config: PolicyConfig;
}

/**
 * Ranges that are ALWAYS denied - not even ALLOWED_CIDRS or ALLOWED_HOSTS can
 * open them. Covers link-local (including 169.254.169.254 cloud metadata),
 * multicast, reserved, unspecified, NAT64 and 6to4.
 */
export const ALWAYS_DENIED_CIDRS: readonly string[] = [
  "169.254.0.0/16", // IPv4 link-local, incl. 169.254.169.254 cloud metadata
  "0.0.0.0/8", // "this network" / unspecified
  "224.0.0.0/4", // multicast
  "240.0.0.0/4", // reserved / broadcast
  "fe80::/10", // IPv6 link-local
  "fd00:ec2::254/128", // AWS IPv6 instance metadata
  "ff00::/8", // IPv6 multicast
  "::/96", // IPv4-compatible IPv6 (deprecated) incl. :: and ::1
  "::ffff:0:0:0/96", // IPv4-translated IPv6
  "64:ff9b::/96", // NAT64 (can embed IPv4)
  "2002::/16", // 6to4 (can embed IPv4)
  "100::/64", // discard-only
];

/**
 * Private / special ranges denied by default. ALLOWED_CIDRS (or ALLOWED_HOSTS)
 * can explicitly open them; DENIED_CIDRS always wins.
 */
export const DEFAULT_PRIVATE_DENY_CIDRS: readonly string[] = [
  "127.0.0.0/8", // loopback
  "::1/128", // IPv6 loopback
  "10.0.0.0/8", // RFC1918
  "172.16.0.0/12", // RFC1918
  "192.168.0.0/16", // RFC1918
  "100.64.0.0/10", // CGNAT
  "fc00::/7", // IPv6 unique local
  "192.0.0.0/24", // IETF protocol assignments
  "192.0.2.0/24", // TEST-NET-1
  "192.88.99.0/24", // deprecated 6to4 relay anycast
  "198.18.0.0/15", // benchmarking
  "198.51.100.0/24", // TEST-NET-2
  "203.0.113.0/24", // TEST-NET-3
];

/** Loopback is only ever opened by an explicit ALLOWED_CIDRS entry, never by ALLOWED_HOSTS alone. */
const LOOPBACK_CIDRS: readonly string[] = ["127.0.0.0/8", "::1/128"];

const MAX_URL_LENGTH = 2048;

function splitCidr(cidr: string): { address: string; prefix: number } {
  const trimmed = cidr.trim();
  const slash = trimmed.lastIndexOf("/");
  if (slash < 0) {
    throw new Error(`Invalid CIDR ${JSON.stringify(cidr)}: expected address/prefix.`);
  }
  const address = trimmed.slice(0, slash);
  const prefixStr = trimmed.slice(slash + 1);
  const prefix = Number(prefixStr);
  if (!/^\d{1,3}$/.test(prefixStr) || !Number.isInteger(prefix)) {
    throw new Error(`Invalid CIDR ${JSON.stringify(cidr)}: bad prefix.`);
  }
  return { address, prefix };
}

/** Parses an IPv6 address into 8 16-bit groups, or null when invalid. */
function parseIpv6Groups(addr: string): number[] | null {
  let text = addr.toLowerCase();
  if (text.includes("%")) text = text.slice(0, text.indexOf("%"));
  // Embedded IPv4 tail (e.g. ::ffff:127.0.0.1)
  const lastColon = text.lastIndexOf(":");
  if (lastColon >= 0 && text.slice(lastColon + 1).includes(".")) {
    const v4 = text.slice(lastColon + 1);
    if (!net.isIPv4(v4)) return null;
    const parts = v4.split(".").map((p) => Number(p));
    const hi = ((parts[0] ?? 0) << 8) | (parts[1] ?? 0);
    const lo = ((parts[2] ?? 0) << 8) | (parts[3] ?? 0);
    text = `${text.slice(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parseGroups = (part: string): number[] | null => {
    if (part === "") return [];
    const out: number[] = [];
    for (const g of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const left = parseGroups(halves[0] ?? "");
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseGroups(halves[1] ?? "");
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * Normalises an IP literal. IPv4-mapped IPv6 (dotted or hex form) collapses to
 * IPv4 so that ::ffff:127.0.0.1 is subjected to the IPv4 rules.
 */
export function normalizeIp(raw: string): ResolvedAddress | null {
  let addr = raw.trim();
  if (addr.startsWith("[") && addr.endsWith("]")) addr = addr.slice(1, -1);
  if (addr.includes("%")) addr = addr.slice(0, addr.indexOf("%"));
  if (net.isIPv4(addr)) return { address: addr, family: 4 };
  if (net.isIPv6(addr)) {
    const groups = parseIpv6Groups(addr);
    if (!groups) return null;
    // ::ffff:0:0/96 -> IPv4-mapped
    if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
      const a = (groups[6]! >> 8) & 0xff;
      const b = groups[6]! & 0xff;
      const c = (groups[7]! >> 8) & 0xff;
      const d = groups[7]! & 0xff;
      return { address: `${a}.${b}.${c}.${d}`, family: 4 };
    }
    return { address: addr.toLowerCase(), family: 6 };
  }
  return null;
}

function buildBlockList(cidrs: readonly string[]): net.BlockList {
  const list = new net.BlockList();
  for (const cidr of cidrs) {
    const { address, prefix } = splitCidr(cidr);
    const normalized = normalizeIp(address);
    if (!normalized) throw new Error(`Invalid CIDR ${JSON.stringify(cidr)}: bad address.`);
    const maxPrefix = normalized.family === 4 ? 32 : 128;
    if (prefix < 0 || prefix > maxPrefix) {
      throw new Error(`Invalid CIDR ${JSON.stringify(cidr)}: prefix out of range.`);
    }
    list.addSubnet(normalized.address, prefix, normalized.family === 4 ? "ipv4" : "ipv6");
  }
  return list;
}

function blockListContains(list: net.BlockList, addr: ResolvedAddress): boolean {
  return list.check(addr.address, addr.family === 4 ? "ipv4" : "ipv6");
}

function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.$/, "");
}

function matchAllowedHost(hostname: string, allowedHosts: readonly string[]): boolean {
  for (const raw of allowedHosts) {
    const entry = normalizeHostname(raw);
    if (entry === hostname) return true;
    if (entry.startsWith("*.") && hostname.endsWith(entry.slice(1)) && hostname.length > entry.length - 1) return true;
  }
  return false;
}

const defaultResolver: Resolver = async (hostname) => {
  const rows = await dns.lookup(hostname, { all: true, verbatim: true });
  return rows.map((row) => ({ address: row.address, family: row.family === 6 ? 6 : 4 }));
};

function validateHostnameSyntax(hostname: string): string | null {
  if (hostname.length === 0 || hostname.length > 253) return "hostname length invalid";
  if (hostname.includes("..") || hostname.startsWith(".") || hostname.includes(" ")) return "hostname syntax invalid";
  // Allow IDN in punycode form and ordinary host labels.
  if (!/^[a-z0-9._~-]+$/.test(hostname)) return "hostname contains unsupported characters";
  return null;
}

export function createUrlPolicy(config: PolicyConfig, resolver: Resolver = defaultResolver): UrlPolicy {
  const alwaysDenied = buildBlockList(ALWAYS_DENIED_CIDRS);
  const denied = buildBlockList(config.deniedCidrs);
  const allowed = buildBlockList(config.allowedCidrs);
  const defaultPrivateDeny = buildBlockList(DEFAULT_PRIVATE_DENY_CIDRS);
  const loopback = buildBlockList(LOOPBACK_CIDRS);

  async function checkUrl(input: string): Promise<PolicyVerdict> {
    if (typeof input !== "string") {
      return { allowed: false, code: "invalid_url", reason: "URL must be a string." };
    }
    const raw = input.trim();
    if (raw.length === 0) return { allowed: false, code: "invalid_url", reason: "URL is empty." };
    if (raw.length > MAX_URL_LENGTH) return { allowed: false, code: "invalid_url", reason: `URL exceeds ${MAX_URL_LENGTH} characters.` };
    if ([...raw].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f || /\s/.test(ch))) {
      return { allowed: false, code: "invalid_url", reason: "URL contains whitespace or control characters." };
    }
    if (!/^https?:\/\//i.test(raw)) {
      return { allowed: false, code: "scheme_not_allowed", reason: "Only http:// and https:// URLs are allowed." };
    }

    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return { allowed: false, code: "invalid_url", reason: "URL could not be parsed." };
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { allowed: false, code: "scheme_not_allowed", reason: "Only http:// and https:// URLs are allowed." };
    }
    if (url.username !== "" || url.password !== "") {
      return { allowed: false, code: "credentials_not_allowed", reason: "Credentials in the URL are not allowed." };
    }

    const hostname = normalizeHostname(url.hostname);
    if (hostname === "") return { allowed: false, code: "invalid_url", reason: "URL has no hostname." };

    const bracketed = hostname.startsWith("[") && hostname.endsWith("]");
    const unbracketed = bracketed ? hostname.slice(1, -1) : hostname;
    const literal = normalizeIp(unbracketed);

    let addresses: ResolvedAddress[];
    if (literal) {
      addresses = [literal];
    } else {
      const syntaxError = validateHostnameSyntax(hostname);
      if (syntaxError) return { allowed: false, code: "invalid_url", reason: syntaxError };
      let resolved: ResolvedAddress[];
      try {
        resolved = await resolver(unbracketed);
      } catch {
        return { allowed: false, code: "dns_resolution_failed", reason: `Host ${hostname} could not be resolved.` };
      }
      const normalised = resolved
        .map((row) => normalizeIp(row.address))
        .filter((row): row is ResolvedAddress => row !== null);
      if (normalised.length === 0) {
        return { allowed: false, code: "dns_resolution_failed", reason: `Host ${hostname} did not resolve to a usable address.` };
      }
      const unique = new Map<string, ResolvedAddress>();
      for (const row of normalised) unique.set(row.address, row);
      addresses = [...unique.values()];
    }

    const hostAllowed = matchAllowedHost(hostname, config.allowedHosts);

    for (const addr of addresses) {
      if (blockListContains(alwaysDenied, addr) || blockListContains(denied, addr)) {
        return { allowed: false, code: "ip_denied", reason: `Address ${addr.address} (${hostname}) is blocked by policy.` };
      }
      // ALLOWED_HOSTS opens private hosts, but loopback still needs an explicit ALLOWED_CIDRS entry.
      if (hostAllowed && !blockListContains(loopback, addr)) continue;
      if (blockListContains(allowed, addr)) continue;
      if (blockListContains(defaultPrivateDeny, addr)) {
        return { allowed: false, code: "ip_private_denied", reason: `Address ${addr.address} (${hostname}) is private and not allow-listed.` };
      }
      // Otherwise public internet: allowed.
    }

    return { allowed: true, url, hostname, addresses, matchedAllowedHost: hostAllowed };
  }

  return { checkUrl, config };
}
