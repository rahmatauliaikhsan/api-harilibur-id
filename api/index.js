import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HolidayStore } from "../src/lib/store.js";
import { createServer, config } from "../src/server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

let serverPromise = null;

function resolveDataPaths() {
  const candidates = [
    process.env.DATA_DIR,
    path.join(process.cwd(), "data"),
    path.join(ROOT_DIR, "data"),
    path.join("/var/task", "data"),
  ].filter(Boolean);

  let dataDir = path.join(ROOT_DIR, "data");
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      dataDir = c;
      break;
    }
  }

  const cacheCandidates = [
    process.env.CACHE_DIR,
    path.join(dataDir, "cache"),
    path.join(process.cwd(), "data", "cache"),
  ].filter(Boolean);

  let cacheDir = path.join(dataDir, "cache");
  for (const c of cacheCandidates) {
    if (fs.existsSync(c)) {
      cacheDir = c;
      break;
    }
  }

  return { dataDir, cacheDir };
}

async function getServer() {
  if (!serverPromise) {
    serverPromise = (async () => {
      const { dataDir, cacheDir } = resolveDataPaths();
      const store = await new HolidayStore({
        dataDir,
        cacheDir,
        refreshTtlMs: config.refreshTtlMs,
      }).init();

      return createServer({ store });
    })();
  }
  return serverPromise;
}

export default async function handler(req, res) {
  try {
    const parsed = new URL(req.url, "http://localhost");
    const pathParam = parsed.searchParams.get("__path");

    if (pathParam !== null) {
      // Rekonstruksi URL dari __path yang dioper oleh rewrite
      parsed.searchParams.delete("__path");
      const search = parsed.searchParams.toString();
      const normalizedPath = pathParam.startsWith("/") ? pathParam : `/${pathParam}`;
      req.url = `${normalizedPath}${search ? `?${search}` : ""}`;
    } else {
      const originalUrl =
        req.headers["x-matched-path"] ||
        req.headers["x-vercel-matched-path"] ||
        req.headers["x-forwarded-uri"];

      if (originalUrl && !originalUrl.startsWith("/api/index")) {
        req.url = originalUrl;
      }
    }

    const server = await getServer();
    server.emit("request", req, res);
  } catch (err) {
    console.error("[vercel-handler] Error:", err);
    // Detail error (message/stack) hanya untuk log server, bukan untuk klien.
    if (res.headersSent) {
      res.end();
      return;
    }
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(
      JSON.stringify({
        ok: false,
        error: { code: "internal_error", message: "Internal Server Error" },
      }),
    );
  }
}



