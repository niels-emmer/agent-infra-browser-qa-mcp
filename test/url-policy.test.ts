import assert from "node:assert/strict";
import { test } from "node:test";
import { createUrlPolicy, normalizeIp, type ResolvedAddress, type Resolver } from "../src/url-policy.js";

const DNS: Record<string, ResolvedAddress[]> = {
  "example.com": [{ address: "93.184.216.34", family: 4 }],
  "www.example.com": [{ address: "93.184.216.34", family: 4 }],
  localhost: [{ address: "127.0.0.1", family: 4 }],
  "internal.test": [{ address: "10.10.10.10", family: 4 }],
  "sub.internal.test": [{ address: "10.10.10.11", family: 4 }],
  "lan.test": [{ address: "192.168.101.50", family: 4 }],
  "other-lan.test": [{ address: "192.168.1.50", family: 4 }],
  "rebind.test": [
    { address: "93.184.216.34", family: 4 },
    { address: "127.0.0.1", family: 4 },
  ],
  "v6-public.test": [{ address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }],
  "v6-loopback.test": [{ address: "::1", family: 6 }],
  "metadata.test": [{ address: "169.254.169.254", family: 4 }],
  "loop.test": [{ address: "127.0.0.1", family: 4 }],
  "evilinternal.test": [{ address: "10.0.0.5", family: 4 }],
  "a.b.internal.test": [{ address: "10.0.0.12", family: 4 }],
};

const resolver: Resolver = async (hostname) => {
  const rows = DNS[hostname];
  if (!rows) throw new Error("ENOTFOUND");
  return rows;
};

function policy(overrides: Partial<{ allowedCidrs: string[]; deniedCidrs: string[]; allowedHosts: string[] }> = {}) {
  return createUrlPolicy(
    {
      allowedCidrs: overrides.allowedCidrs ?? ["192.168.101.0/24"],
      deniedCidrs: overrides.deniedCidrs ?? [],
      allowedHosts: overrides.allowedHosts ?? [],
    },
    resolver,
  );
}

async function expectRejected(url: string, code: string | RegExp, p = policy()): Promise<void> {
  const verdict = await p.checkUrl(url);
  assert.equal(verdict.allowed, false, `expected ${url} to be rejected`);
  if (verdict.allowed) return;
  if (typeof code === "string") assert.equal(verdict.code, code);
  else assert.match(verdict.code, code);
}

test("allows public internet URLs and the LAN allow-list", async () => {
  const p = policy();
  for (const url of [
    "https://example.com/",
    "http://example.com:8080/path?q=1#frag",
    "http://8.8.8.8/",
    "https://lan.test/",
    "http://192.168.101.5:3000/",
    "https://v6-public.test/",
  ]) {
    const verdict = await p.checkUrl(url);
    assert.equal(verdict.allowed, true, `expected ${url} allowed (${verdict.allowed ? "" : verdict.reason})`);
  }
});

test("rejects non-http(s) schemes", async () => {
  for (const url of [
    "file:///etc/passwd",
    "data:text/html,<h1>hi</h1>",
    "javascript:alert(1)",
    "chrome://settings",
    "about:blank",
    "view-source:http://example.com",
    "ftp://example.com/file",
    "ws://example.com/socket",
    "wss://example.com/socket",
    "blob:https://example.com/abc",
  ]) {
    await expectRejected(url, "scheme_not_allowed");
  }
});

test("rejects credentials in the URL", async () => {
  await expectRejected("http://user:pass@example.com/", "credentials_not_allowed");
  await expectRejected("https://user@example.com/", "credentials_not_allowed");
  await expectRejected("http://:pass@example.com/", "credentials_not_allowed");
});

test("rejects malformed and empty URLs", async () => {
  for (const url of ["", "   ", "not a url", "http://", "http://exa mple.com/", "example.com"]) {
    const verdict = await policy().checkUrl(url);
    assert.equal(verdict.allowed, false, `expected ${JSON.stringify(url)} rejected`);
  }
});

test("rejects loopback by IP, hostname and IPv4-mapped IPv6", async () => {
  await expectRejected("http://127.0.0.1/", "ip_private_denied");
  await expectRejected("http://127.1.2.3:3000/", "ip_private_denied");
  await expectRejected("http://[::1]/", "ip_denied");
  await expectRejected("http://localhost/", "ip_private_denied");
  await expectRejected("http://[::ffff:127.0.0.1]/", "ip_private_denied");
  await expectRejected("http://v6-loopback.test/", "ip_denied");
});

test("rejects link-local and cloud metadata targets", async () => {
  await expectRejected("http://169.254.169.254/latest/meta-data/", "ip_denied");
  await expectRejected("http://[fd00:ec2::254]/", "ip_denied");
  await expectRejected("http://[fe80::1]/", "ip_denied");
  await expectRejected("http://metadata.test/", "ip_denied");
  await expectRejected("http://0.0.0.0/", "ip_denied");
  await expectRejected("http://100.64.0.1/", "ip_private_denied");
});

test("rejects other RFC1918 ranges by default", async () => {
  await expectRejected("http://10.0.0.1/", "ip_private_denied");
  await expectRejected("http://172.16.5.5/", "ip_private_denied");
  await expectRejected("http://192.168.1.1/", "ip_private_denied");
  await expectRejected("http://internal.test/", "ip_private_denied");
  await expectRejected("http://other-lan.test/", "ip_private_denied");
  await expectRejected("http://[fc00::1]/", "ip_private_denied");
});

test("rejects when ANY resolved address is denied (DNS rebinding / mixed answers)", async () => {
  await expectRejected("http://rebind.test/", "ip_private_denied");
});

test("rejects when DNS resolution fails", async () => {
  await expectRejected("http://does-not-exist.invalid/", "dns_resolution_failed");
});

test("ALLOWED_CIDRS can explicitly open a private range", async () => {
  const p = policy({ allowedCidrs: ["192.168.101.0/24", "10.0.0.0/8"] });
  assert.equal((await p.checkUrl("http://10.5.5.5/")).allowed, true);
  assert.equal((await p.checkUrl("http://internal.test/")).allowed, true);
  // Still private unless allow-listed:
  await expectRejected("http://172.16.5.5/", "ip_private_denied", p);
});

test("DENIED_CIDRS wins over ALLOWED_CIDRS", async () => {
  const p = policy({ allowedCidrs: ["192.168.101.0/24"], deniedCidrs: ["192.168.101.50/32"] });
  await expectRejected("http://192.168.101.50/", "ip_denied", p);
  assert.equal((await p.checkUrl("http://192.168.101.51/")).allowed, true);
});

test("always-denied ranges cannot be opened by ALLOWED_CIDRS", async () => {
  const p = policy({ allowedCidrs: ["169.254.0.0/16"] });
  await expectRejected("http://169.254.169.254/", "ip_denied", p);
});

test("ALLOWED_HOSTS opens a private hostname but never metadata ranges or loopback", async () => {
  const p = policy({ allowedHosts: ["internal.test", "*.internal.test", "metadata.test", "loop.test"] });
  assert.equal((await p.checkUrl("http://internal.test/")).allowed, true);
  assert.equal((await p.checkUrl("http://sub.internal.test/")).allowed, true);
  assert.equal((await p.checkUrl("http://a.b.internal.test/")).allowed, true);
  await expectRejected("http://metadata.test/", "ip_denied", p);
  await expectRejected("http://other-lan.test/", "ip_private_denied", p);
  // loopback needs an explicit ALLOWED_CIDRS entry, even when the host is in ALLOWED_HOSTS
  await expectRejected("http://loop.test/", "ip_private_denied", p);
  await expectRejected("http://evilinternal.test/", "ip_private_denied", p);
  await expectRejected("http://internal.test.evil.test/", "dns_resolution_failed", p);

  const loopAllowed = policy({ allowedHosts: ["loop.test"], allowedCidrs: ["192.168.101.0/24", "127.0.0.0/8"] });
  assert.equal((await loopAllowed.checkUrl("http://loop.test/")).allowed, true);
});

test("DENIED_CIDRS wins over ALLOWED_HOSTS", async () => {
  const p = policy({ allowedHosts: ["internal.test"], deniedCidrs: ["10.10.10.10/32"] });
  await expectRejected("http://internal.test/", "ip_denied", p);
});

test("rejects IPv4-compatible and IPv4-translated IPv6 forms", async () => {
  await expectRejected("http://[::127.0.0.1]/", "ip_denied");
  await expectRejected("http://[::ffff:169.254.169.254]/", "ip_denied");
  await expectRejected("http://[::ffff:0:169.254.169.254]/", "ip_denied");
});

test("normalizeIp collapses IPv4-mapped IPv6 and strips zone ids", () => {
  assert.deepEqual(normalizeIp("::ffff:127.0.0.1"), { address: "127.0.0.1", family: 4 });
  assert.deepEqual(normalizeIp("::ffff:7f00:1"), { address: "127.0.0.1", family: 4 });
  assert.deepEqual(normalizeIp("[::1]"), { address: "::1", family: 6 });
  assert.deepEqual(normalizeIp("fe80::1%en0"), { address: "fe80::1", family: 6 });
  assert.equal(normalizeIp("not-an-ip"), null);
});

test("invalid CIDR configuration fails fast", () => {
  assert.throws(() => createUrlPolicy({ allowedCidrs: ["nonsense"], deniedCidrs: [], allowedHosts: [] }, resolver), /Invalid CIDR/);
  assert.throws(() => createUrlPolicy({ allowedCidrs: ["10.0.0.0/99"], deniedCidrs: [], allowedHosts: [] }, resolver), /Invalid CIDR/);
});
