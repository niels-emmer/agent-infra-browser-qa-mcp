import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Local HTTP fixture server used by the test-suite and for manual exploration
 * (`npm run fixture`). Serves a small set of pages that exercise the tools and
 * the URL policy.
 */

const PAGES: Record<string, { status?: number; type?: string; body: string; headers?: Record<string, string> }> = {
  "/": {
    type: "text/html; charset=utf-8",
    body: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Browser QA Fixture</title>
  <link rel="icon" href="data:,">
</head>
<body>
  <nav aria-label="Main"><a href="/flow">Flow</a></nav>
  <main>
    <h1>Browser QA Fixture</h1>
    <p id="intro">Fixture page for browser-qa-mcp tests.</p>
    <div id="count">0</div>
    <button id="go" type="button">Go</button>
    <form>
      <label for="name">Name</label>
      <input id="name" name="name" aria-label="Name">
    </form>
  </main>
</body>
</html>`,
  },
  "/flow": {
    type: "text/html; charset=utf-8",
    body: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Flow Fixture</title>
  <link rel="icon" href="data:,">
</head>
<body>
  <main>
    <h1>Flow Fixture</h1>
    <label for="name">Name</label>
    <input id="name" aria-label="Name">
    <button id="go" type="button">Go</button>
    <div id="out"></div>
  </main>
  <script>
    var button = document.getElementById('go');
    button.addEventListener('click', function () {
      var name = document.getElementById('name').value;
      var out = document.getElementById('out');
      out.textContent = 'Hello ' + name;
      if (!document.getElementById('done')) {
        var done = document.createElement('div');
        done.id = 'done';
        done.textContent = 'done';
        document.body.appendChild(done);
      }
    });
    document.getElementById('name').addEventListener('keydown', function (event) {
      if (event.key === 'Enter') button.click();
    });
  </script>
</body>
</html>`,
  },
  "/noisy": {
    type: "text/html; charset=utf-8",
    body: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Noisy Fixture</title>
  <link rel="icon" href="data:,">
</head>
<body>
  <main><h1>Noisy Fixture</h1></main>
  <script>
    console.error('boom: fixture console error');
    console.warn('careful: fixture console warning');
    fetch('/missing').catch(function () {});
    window.addEventListener('load', function () {
      var img = new Image();
      img.src = 'http://127.0.0.1:1/refused.png';
      document.body.appendChild(img);
    });
  </script>
</body>
</html>`,
  },
  "/tall": {
    type: "text/html; charset=utf-8",
    body: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Tall Fixture</title>
  <link rel="icon" href="data:,">
</head>
<body style="margin:0">
  <main><h1>Tall Fixture</h1><div id="tall" style="height:3000px;background:linear-gradient(#fff,#000)">tall</div></main>
</body>
</html>`,
  },
  "/loopback-fetch": {
    type: "text/html; charset=utf-8",
    body: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Loopback Probe</title>
  <link rel="icon" href="data:,">
</head>
<body>
  <main><h1>Loopback Probe</h1><div id="status">pending</div></main>
  <img src="http://[::1]:18080/probe.png" alt="">
  <script>
    fetch('http://[::1]:18080/probe.json')
      .then(function (r) { document.getElementById('status').textContent = 'status:' + r.status; })
      .catch(function (e) { document.getElementById('status').textContent = 'rejected:' + e.message; });
  </script>
</body>
</html>`,
  },
  "/blocked-subresource": {
    type: "text/html; charset=utf-8",
    body: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Blocked Subresource</title>
  <link rel="icon" href="data:,">
</head>
<body>
  <main><h1>Blocked Subresource</h1></main>
  <img src="http://169.254.169.254/probe.png" alt="">
</body>
</html>`,
  },
  "/console-flood": {
    type: "text/html; charset=utf-8",
    body: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Console Flood</title>
  <link rel="icon" href="data:,">
</head>
<body>
  <main><h1>Console Flood</h1></main>
  <script>
    for (var i = 0; i < 80; i++) console.error('flood error ' + i);
  </script>
</body>
</html>`,
  },
  "/huge": {
    type: "text/plain; charset=utf-8",
    body: "x".repeat(64 * 1024),
  },
  "/redirect-metadata": {
    status: 302,
    type: "text/plain",
    headers: { Location: "http://169.254.169.254/latest/meta-data/" },
    body: "redirecting to metadata",
  },
  "/redirect-file": {
    status: 302,
    type: "text/plain",
    headers: { Location: "file:///etc/passwd" },
    body: "redirecting to file",
  },
  "/redirect-ok": {
    status: 302,
    type: "text/plain",
    headers: { Location: "/" },
    body: "redirecting home",
  },
  "/redirect-loop": {
    status: 302,
    type: "text/plain",
    headers: { Location: "/redirect-loop" },
    body: "looping",
  },
  "/api/data": {
    type: "application/json",
    body: JSON.stringify({ ok: true, items: [1, 2, 3] }),
  },
};

export interface FixtureServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

export async function startFixtureServer(port = 0): Promise<FixtureServer> {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const page = PAGES[pathname];
    if (!page) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("not found");
      return;
    }
    res.writeHead(page.status ?? 200, {
      "content-type": page.type ?? "text/plain; charset=utf-8",
      "cache-control": "no-store",
      ...(page.headers ?? {}),
    });
    res.end(page.body);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop() ?? "")) {
  const server = await startFixtureServer(Number(process.env.FIXTURE_PORT ?? 0));
  console.log(`fixture server listening on ${server.url}`);
}
