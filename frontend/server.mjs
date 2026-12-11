// VestFlow frontend server: static files + /config.json.
//
// The only configuration is an optional Blockfrost preprod project key,
// read from the environment or frontend/.env (gitignored; see .env.example).
// Without a key the frontend uses Koios' public preprod API, so it works
// out of the box; with a key it uses your Blockfrost project instead.
// The key is served to the browser because Blockfrost browser apps call the
// API directly — use a preprod-only key, never a mainnet one.

import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, "public");
const port = Number(process.env.PORT ?? 5173);

function readEnvFile() {
  const values = {};
  const path = join(here, ".env");
  if (!existsSync(path)) return values;
  for (const line of readFileSync(path, "utf-8").split("\n")) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (match) values[match[1]] = match[2];
  }
  return values;
}

const envFile = readEnvFile();
const blockfrostKey =
  process.env.BLOCKFROST_PREPROD_KEY ?? envFile.BLOCKFROST_PREPROD_KEY ?? "";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
};

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  // Same-origin proxy to Koios' public preprod API, so the browser app
  // needs no CORS cooperation or API key for its default provider.
  if (url.pathname.startsWith("/koios/")) {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const upstream = await fetch(
        `https://preprod.koios.rest/api/v1/${url.pathname.slice(7)}${url.search}`,
        {
          method: req.method,
          headers: { "content-type": req.headers["content-type"] ?? "application/json" },
          body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks),
        },
      );
      res.writeHead(upstream.status, {
        "content-type": upstream.headers.get("content-type") ?? "application/json",
      });
      res.end(Buffer.from(await upstream.arrayBuffer()));
    } catch (error) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `Koios proxy failed: ${error.message}` }));
    }
    return;
  }
  if (url.pathname === "/config.json") {
    res.writeHead(200, { "content-type": MIME[".json"] });
    res.end(JSON.stringify(blockfrostKey ? { blockfrostKey } : {}));
    return;
  }
  const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  if (name.includes("..") || name.includes("/")) {
    res.writeHead(404).end("not found");
    return;
  }
  const path = join(publicDir, name);
  if (!existsSync(path)) {
    res.writeHead(404).end("not found");
    return;
  }
  res.writeHead(200, {
    "content-type": MIME[extname(path)] ?? "application/octet-stream",
  });
  res.end(readFileSync(path));
}).listen(port, () => {
  console.log(`VestFlow frontend: http://localhost:${port}`);
  console.log(
    blockfrostKey
      ? "Provider: Blockfrost (BLOCKFROST_PREPROD_KEY set)"
      : "Provider: Koios public preprod API (set BLOCKFROST_PREPROD_KEY to use Blockfrost)",
  );
});
