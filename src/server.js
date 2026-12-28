/**
 * api-harilibur-id — server HTTP tanpa dependensi eksternal.
 *
 * Endpoint tersedia di /api/*, dokumentasi lengkap di /api.
 */

import http from "node:http";
import path from "node:path";
import { createHash, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";

import { HOLIDAY_TYPES, HolidayStore } from "./lib/store.js";
import { COMMUNITY_SOURCES, OFFICIAL_FEEDS, OFFICIAL_PROVIDERS } from "./lib/sources.js";
import { DEFAULT_REFRESH_TTL_MS } from "./lib/updater.js";
import {
  REFERENCE_TIMEZONE,
  addDaysISO,
  escapeICS,
  normalizeDateString,
  nowISO,
  todayISO,
} from "./lib/utils.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

function envNumber(value, fallback, { min = -Infinity, max = Infinity } = {}) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

export const config = {
  port: envNumber(process.env.PORT, 3000, { min: 1, max: 65535 }),
  host: process.env.HOST || "0.0.0.0",
  dataDir: process.env.DATA_DIR || path.join(ROOT_DIR, "data"),
  cacheDir: process.env.CACHE_DIR || path.join(ROOT_DIR, "data", "cache"),
  // 0 berarti tanpa cache HTTP; nilai non-numerik/negatif jatuh ke default 6 jam.
  cacheTtlSeconds: envNumber(process.env.CACHE_TTL_SECONDS, 21600, { min: 0 }),
  corsOrigin: process.env.CORS_ORIGIN || "*",
  adminToken: process.env.ADMIN_TOKEN || "",
  autoRefresh: (process.env.AUTO_REFRESH ?? "true") !== "false",
  refreshIntervalMs: envNumber(process.env.REFRESH_INTERVAL_MS, 12 * 60 * 60 * 1000, { min: 1000 }),
  refreshTtlMs: envNumber(process.env.REFRESH_TTL_MS, DEFAULT_REFRESH_TTL_MS, { min: 0 }),
  rateLimitPerMinute: envNumber(process.env.RATE_LIMIT_PER_MINUTE, 0, { min: 0 }),
  // Aktifkan hanya di belakang reverse proxy tepercaya (X-Forwarded-For dipakai
  // untuk rate limit & pengecekan lokal /api/refresh).
  trustProxy: process.env.TRUST_PROXY === "true",
  timezone: REFERENCE_TIMEZONE,
};

const SERVER_VERSION = "1.0.0";

/* --------------------------------- helper --------------------------------- */

function parseQuery(requestUrl) {
  const raw = requestUrl || "/";
  try {
    // Request target origin-form ("/...") harus selalu diperlakukan sebagai path,
    // termasuk bila diawali "//" (tanpa ini `//[` dianggap host tidak valid).
    const url = raw.startsWith("/")
      ? new URL(`http://localhost${raw}`)
      : new URL(raw, "http://localhost");
    return { url, query: url.searchParams };
  } catch {
    const error = new Error("URL permintaan tidak valid");
    error.status = 400;
    error.code = "invalid_url";
    throw error;
  }
}

function hashBody(body) {
  return `"${createHash("sha1").update(body).digest("base64url").slice(0, 22)}"`;
}

function etagMatches(header, etag) {
  if (!header) return false;
  return String(header)
    .split(",")
    .some((raw) => {
      const tag = raw.trim();
      if (tag === "*") return true;
      return tag.replace(/^W\//, "") === etag;
    });
}

function safeEqual(a, b) {
  // Bandingkan digest berpanjang tetap agar panjang token asli tidak bocor.
  const left = createHash("sha256").update(String(a ?? "")).digest();
  const right = createHash("sha256").update(String(b ?? "")).digest();
  return timingSafeEqual(left, right);
}

function send(req, res, status, body, { contentType = "application/json; charset=utf-8", ttl = null } = {}) {
  const headers = {
    "content-type": contentType,
    "access-control-allow-origin": config.corsOrigin,
    "access-control-allow-methods": "GET,HEAD,POST,OPTIONS",
    "access-control-allow-headers": "content-type,x-api-key",
    "x-server": `api-harilibur-id/${SERVER_VERSION}`,
    ...(config.corsOrigin !== "*" ? { vary: "Origin" } : {}),
  };
  if (ttl) {
    headers["cache-control"] = `public, max-age=${ttl}, stale-while-revalidate=${ttl * 2}`;
    // ETag dihitung tanpa kolom volatil (generatedAt/dataLoadedAt/DTSTAMP) supaya
    // cache tetap valid antar permintaan dan antar cold start.
    headers.etag = hashBody(
      body
        .replace(/"generatedAt":\s*"[^"]+",?/g, "")
        .replace(/"dataLoadedAt":\s*"[^"]+",?/g, "")
        .replace(/^DTSTAMP:[^\r\n]*\r?\n?/gm, ""),
    );
    if (etagMatches(req.headers["if-none-match"], headers.etag)) {
      res.writeHead(304, {
        "content-type": headers["content-type"],
        "cache-control": headers["cache-control"],
        etag: headers.etag,
        "access-control-allow-origin": headers["access-control-allow-origin"],
        ...(headers.vary ? { vary: headers.vary } : {}),
        "x-server": headers["x-server"],
      });
      res.end();
      return;
    }
  } else {
    headers["cache-control"] = "no-store";
  }
  headers["content-length"] = Buffer.byteLength(body);
  res.writeHead(status, headers);
  res.end(req.method === "HEAD" ? undefined : body);
}

function sendJson(req, res, status, payload, { ttl = config.cacheTtlSeconds } = {}) {
  send(req, res, status, `${JSON.stringify(payload, null, 2)}\n`, { ttl: status === 200 ? ttl : 0 });
}

function sendError(req, res, status, code, message, extra = {}) {
  sendJson(req, res, status, { ok: false, error: { code, message, ...extra } }, { ttl: 0 });
}

function envelope(data, extraMeta = {}) {
  return {
    ok: true,
    data,
    meta: {
      generatedAt: nowISO(),
      referenceTimezone: config.timezone,
      cacheTtlSeconds: config.cacheTtlSeconds,
      ...extraMeta,
    },
  };
}

function badRequest(message, code = "invalid_parameter") {
  const error = new Error(message);
  error.status = 400;
  error.code = code;
  return error;
}

function parseTypesParam(value) {
  if (!value) return null;
  const types = String(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) =>
      item === "libur_nasional" ? "national_holiday" : item === "cuti_bersama" ? "joint_leave" : item,
    );
  for (const type of types) {
    if (!HOLIDAY_TYPES.includes(type)) {
      throw badRequest(`type tidak dikenal: ${type}. Pilihan: ${HOLIDAY_TYPES.join(", ")}`);
    }
  }
  return types;
}

function parseDateParam(value, { field = "date", fallback = null } = {}) {
  if (!value) return fallback;
  const normalized = normalizeDateString(value);
  if (!normalized) throw badRequest(`format ${field} harus YYYY-MM-DD, diterima: ${value}`);
  return normalized;
}

function parseBooleanParam(value, fallback = false) {
  if (value === null || value === undefined || value === "") return fallback;
  return !["false", "0", "no", "off"].includes(String(value).toLowerCase());
}

function parseIntParam(value, { fallback, min, max, field }) {
  if (value === null || value === undefined || value === "") return fallback;
  const raw = String(value).trim();
  if (!/^-?\d+$/.test(raw)) throw badRequest(`${field} harus berupa angka`);
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) throw badRequest(`${field} harus berupa angka`);
  if (min !== undefined && parsed < min) throw badRequest(`${field} minimal ${min}`);
  if (max !== undefined && parsed > max) throw badRequest(`${field} maksimal ${max}`);
  return parsed;
}

/**
 * Ringkasan kesegaran data untuk monitoring mandiri konsumen.
 * `staleWarning` diisi bila data melewati ambang sehingga aplikasi bisa
 * melakukan alerting sendiri tanpa perlu mengecek GitHub Actions.
 */
function buildFreshness(store, state, { now = Date.now() } = {}) {
  const ageDays = (iso) => {
    if (!iso) return null;
    const ms = now - Date.parse(iso);
    return Number.isFinite(ms) ? Math.max(0, Math.round(ms / 86_400_000)) : null;
  };
  const timestamps = [
    store.community?.fetchedAt,
    store.official?.fetchedAt,
    state?.community?.refreshedAt,
    state?.official?.refreshedAt,
  ].filter(Boolean);
  const oldest = timestamps.length
    ? timestamps.reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b))
    : null;
  const dataAgeDays = ageDays(oldest);
  const ttlDays = Math.max(1, Math.round(config.refreshTtlMs / 86_400_000));
  const draftYears = store
    .listYears()
    .filter(isDraftYear)
    .map((item) => item.year);
  const staleWarning =
    dataAgeDays === null
      ? "Belum ada data hasil refresh; API memakai dataset SKB terkurasi."
      : dataAgeDays > ttlDays
        ? `Data hasil refresh berumur ${dataAgeDays} hari (ambang ${ttlDays} hari). Periksa GitHub Actions.`
        : null;
  return {
    dataAgeDays,
    communityAgeDays: ageDays(store.community?.fetchedAt ?? state?.community?.refreshedAt),
    officialAgeDays: ageDays(store.official?.fetchedAt ?? state?.official?.refreshedAt),
    oldestFetchedAt: oldest,
    ttlDays,
    draftYears,
    staleWarning,
  };
}

function storeMeta(store) {
  return {
    dataVersion: store.version,
    dataLoadedAt: store.loadedAt,
    curatedYears: store.curatedYears(),
    communityFetchedAt: store.community?.fetchedAt ?? null,
    officialFetchedAt: store.official?.fetchedAt ?? null,
  };
}

/** Tahun dianggap draft/belum resmi bila SKB belum terbit atau hanya dari feed komunitas. */
function isDraftYear(item) {
  return item?.status === "draft" || item?.sourceKind === "community";
}

/* ------------------------------- dokumentasi ------------------------------- */

function apiDocs() {
  return {
    name: "api-harilibur-id",
    version: SERVER_VERSION,
    description:
      "API hari libur nasional dan cuti bersama Indonesia berdasarkan SKB 3 Menteri (Menag, Menaker, PANRB) yang dipantau otomatis dari sumber resmi.",
    referenceTimezone: config.timezone,
    endpoints: [
      { method: "GET", path: "/api/holidays?year=2026", description: "Daftar hari libur + cuti bersama satu tahun" },
      { method: "GET", path: "/api/holidays/2026", description: "Sama seperti di atas (path langsung)" },
      { method: "GET", path: "/api/holidays?year=2026&format=ics", description: "Ekspor kalender iCalendar" },
      { method: "GET", path: "/api/years", description: "Tahun-tahun tersedia beserta jumlahnya" },
      { method: "GET", path: "/api/today", description: "Status tanggal hari ini (Asia/Jakarta)" },
      { method: "GET", path: "/api/check?date=2026-08-17", description: "Cek satu tanggal" },
      { method: "GET", path: "/api/check/2026-08-17", description: "Sama seperti di atas (path langsung)" },
      { method: "GET", path: "/api/next?from=2026-09-26&limit=5", description: "Tanggal merah berikutnya" },
      { method: "GET", path: "/api/upcoming?days=45", description: "Tanggal merah dalam rentang hari ke depan" },
      { method: "GET", path: "/api/meta", description: "Sumber data, versi SKB, konflik, riwayat refresh" },
      { method: "GET", path: "/api/ical?year=2026", description: "Ekspor iCalendar satu tahun" },
      {
        method: "POST",
        path: "/api/refresh",
        description: "Paksa pemutakhiran data (butuh X-API-Key bila ADMIN_TOKEN diset)",
      },
      { method: "GET", path: "/health", description: "Health check" },
    ],
    queryParameters: {
      year: "tahun 4 digit (2000-2100)",
      type: `filter tipe: ${HOLIDAY_TYPES.join(" | ")} (bisa dipisah koma)`,
      include: "tambahkan 'observance' untuk menyertakan hari perayaan dari feed komunitas",
      from: "YYYY-MM-DD (batas bawah)",
      to: "YYYY-MM-DD (batas atas)",
      format: "json (default) | ics",
      limit: "jumlah maksimum hasil (/api/next, /api/upcoming)",
      days: "rentang hari ke depan (/api/next, /api/upcoming)",
      inclusive: "sertakan tanggal 'from' (/api/upcoming, default true)",
    },
    dataSources: [
      "data/skb/<tahun>.json — data SKB 3 Menteri terkurasi (baseline terverifikasi)",
      "Artikel resmi setkab.go.id / setneg.go.id / kemenkopmk.go.id (hasil parse otomatis)",
      "Feed komunitas (guangrei/APIHariLibur_V2, nager.date) sebagai pelengkap & deteksi dini",
    ],
    disclaimer:
      "Selalu rujuk lampiran SKB 3 Menteri terbaru. Cuti bersama bersifat fakultatif bagi pekerja swasta dan mengurangi hak cuti tahunan.",
  };
}

/* ---------------------------------- router ---------------------------------- */

const routes = [
  { method: "GET", pattern: /^\/$/, handler: (ctx) => sendJson(ctx.req, ctx.res, 200, apiDocs()) },
  { method: "GET", pattern: /^\/api$/, handler: (ctx) => sendJson(ctx.req, ctx.res, 200, apiDocs()) },
  { method: "GET", pattern: /^\/health$/, handler: (ctx) => ctx.handleHealth() },
  { method: "GET", pattern: /^\/api\/holidays$/, handler: (ctx) => ctx.handleHolidays() },
  { method: "GET", pattern: /^\/api\/holidays\/(\d{4})$/, handler: (ctx) => ctx.handleHolidays(ctx.params[0]) },
  { method: "GET", pattern: /^\/api\/years$/, handler: (ctx) => ctx.handleYears() },
  { method: "GET", pattern: /^\/api\/meta$/, handler: (ctx) => ctx.handleMeta() },
  {
    method: "GET",
    pattern: /^\/api\/today$/,
    handler: (ctx) => ctx.handleCheck(todayISO(config.timezone), { relative: true }),
  },
  // Catatan: /api/today sengaja no-store karena bergantung pada tanggal hari ini.
  { method: "GET", pattern: /^\/api\/check$/, handler: (ctx) => ctx.handleCheck() },
  {
    method: "GET",
    pattern: /^\/api\/check\/(\d{4}-\d{2}-\d{2})$/,
    handler: (ctx) => ctx.handleCheck(ctx.params[0]),
  },
  { method: "GET", pattern: /^\/api\/next$/, handler: (ctx) => ctx.handleNext() },
  { method: "GET", pattern: /^\/api\/upcoming$/, handler: (ctx) => ctx.handleUpcoming() },
  { method: "GET", pattern: /^\/api\/ical$/, handler: (ctx) => ctx.handleIcal() },
  { method: "POST", pattern: /^\/api\/refresh$/, handler: (ctx) => ctx.handleRefresh() },
];

/* ---------------------------------- handler ---------------------------------- */

function includeObservance(ctx) {
  const raw = ctx.query.get("include") ?? ctx.query.get("include_observance");
  if (raw && raw.toLowerCase().includes("observance")) return true;
  return parseBooleanParam(ctx.query.get("include_observance"), false);
}

async function handleHealth(ctx) {
  const years = ctx.store.listYears();
  sendJson(
    ctx.req,
    ctx.res,
    200,
    {
      ok: true,
      status: "up",
      service: "api-harilibur-id",
      version: SERVER_VERSION,
      uptimeSeconds: Math.round(process.uptime()),
      referenceTimezone: config.timezone,
      dataVersion: ctx.store.version,
      curatedYears: ctx.store.curatedYears(),
      availableYears: years.map((item) => item.year),
      lastRefresh: { community: ctx.store.community?.fetchedAt ?? null, official: ctx.store.official?.fetchedAt ?? null },
    },
    { ttl: 0 },
  );
}

async function handleHolidays(ctx, yearFromPath) {
  const currentYear = Number(todayISO(config.timezone).slice(0, 4));
  const yearQuery = ctx.query.get("year");
  // Tanpa year eksplisit, respons bergantung pada tahun berjalan: jangan di-cache lama.
  const relative = !yearFromPath && (yearQuery === null || yearQuery === "");
  const yearRaw = yearFromPath ?? yearQuery ?? String(currentYear);
  const year = parseIntParam(yearRaw, { field: "year", min: 2000, max: 2100 });
  const types = parseTypesParam(ctx.query.get("type"));
  const from = parseDateParam(ctx.query.get("from"), { field: "from" });
  const to = parseDateParam(ctx.query.get("to"), { field: "to" });
  const data = ctx.store.yearData(year, { includeObservance: includeObservance(ctx), types, from, to });
  const ttl = relative ? 0 : config.cacheTtlSeconds;

  // 404 harus dicek sebelum cabang format: tahun tanpa data tidak boleh
  // mengembalikan kalender iCalendar kosong dengan status 200.
  if (!data.entries.length && data.sourceKind === "none") {
    return sendError(
      ctx.req,
      ctx.res,
      404,
      "data_not_found",
      `Data SKB 3 Menteri untuk tahun ${year} belum tersedia. Tahun tersedia: ${ctx.store
        .listYears()
        .map((item) => item.year)
        .join(", ")}`,
    );
  }

  const format = String(ctx.query.get("format") ?? "json").toLowerCase();
  if (format === "ics" || format === "ical") {
    const body = buildIcal(data.entries, { year });
    send(ctx.req, ctx.res, 200, body, { contentType: "text/calendar; charset=utf-8", ttl });
    return;
  }
  if (format !== "json") throw badRequest(`format tidak dikenal: ${format}. Pilihan: json, ics`);

  sendJson(
    ctx.req,
    ctx.res,
    200,
    envelope(
      {
        year,
        status: data.status,
        sourceKind: data.sourceKind,
        skb: data.skb,
        verification: data.verification,
        counts: data.counts,
        holidays: data.entries,
        conflicts: data.conflicts,
      },
      storeMeta(ctx.store),
    ),
    { ttl },
  );
}

async function handleYears(ctx) {
  const years = ctx.store.listYears().filter((item) => item.sourceKind !== "none");
  sendJson(
    ctx.req,
    ctx.res,
    200,
    envelope(
      {
        currentYear: Number(todayISO(config.timezone).slice(0, 4)),
        count: years.length,
        years: years.map((item) => ({ ...item, isDraft: isDraftYear(item) })),
      },
      storeMeta(ctx.store),
    ),
  );
}

async function handleMeta(ctx) {
  const state = await ctx.store.updater.readState();
  const years = ctx.store.listYears().filter((item) => item.sourceKind !== "none");
  sendJson(
    ctx.req,
    ctx.res,
    200,
    envelope(
      {
        years: years.map(({ year, status, sourceKind, counts, skb }) => ({
          year,
          status,
          sourceKind,
          isDraft: isDraftYear({ status, sourceKind }),
          counts,
          skbNumbers: skb?.numbers ?? [],
          skbSignedAt: skb?.signedAt ?? null,
          skbSourceUrl: skb?.sourceUrl ?? null,
          amendments: skb?.amendments ?? [],
        })),
        sources: {
          officialProviders: OFFICIAL_PROVIDERS,
          officialFeeds: OFFICIAL_FEEDS.map((feed) => ({ id: feed.id, label: feed.label, url: feed.url })),
          community: COMMUNITY_SOURCES.map((source) => ({
            id: source.id,
            label: source.label,
            homepage: source.homepage,
          })),
        },
        officialArticles: (ctx.store.official.articles ?? []).map((article) => ({
          url: article.url,
          year: article.year,
          status: article.status,
          via: article.via,
          fetchedAt: article.fetchedAt,
          isAmendment: Boolean(article.isAmendment),
          counts: article.counts,
          warnings: article.warnings ?? [],
        })),
        rejectedArticles: (ctx.store.official.rejected ?? []).map((article) => ({
          url: article.url,
          year: article.year,
          status: article.status,
          warnings: article.warnings ?? [],
        })),
        communitySources: ctx.store.community?.sources ?? [],
        conflicts: ctx.store.conflictReport(),
        refreshState: {
          community: state.community ?? null,
          official: state.official ?? null,
          lastRun: state.lastRun ?? null,
          errors: (state.errors ?? []).slice(0, 10),
        },
        schedule: {
          autoRefresh: config.autoRefresh,
          intervalMs: config.refreshIntervalMs,
          ttlMs: config.refreshTtlMs,
        },
        freshness: buildFreshness(ctx.store, state),
        disclaimer:
          "Data komunitas hanya pelengkap. Untuk keputusan resmi, rujuk lampiran SKB 3 Menteri terbaru.",
      },
      storeMeta(ctx.store),
    ),
  );
}

async function handleCheck(ctx, dateFromPath, { relative = false } = {}) {
  const dateQuery = ctx.query.get("date");
  const raw = dateFromPath ?? dateQuery ?? todayISO(config.timezone);
  // /api/today, /api/check tanpa ?date=, atau tanggal yang sama dengan hari ini
  // tidak boleh di-cache lama karena bergantung pada jam dinding.
  const isRelative = relative || (!dateFromPath && (dateQuery === null || dateQuery === ""));
  const date = parseDateParam(raw, { field: "date" });
  if (!date) throw badRequest("parameter date wajib diisi, contoh: /api/check?date=2026-08-17");
  const info = ctx.store.checkDate(date);
  if (!info) throw badRequest(`tanggal tidak valid: ${raw}`);
  if (info.dataAvailable === false) {
    return sendError(
      ctx.req,
      ctx.res,
      404,
      "data_not_found",
      `Data hari libur untuk tahun ${info.year} belum tersedia, jadi status hari kerja tanggal ${date} tidak diketahui.`,
    );
  }
  sendJson(
    ctx.req,
    ctx.res,
    200,
    envelope(info, storeMeta(ctx.store)),
    { ttl: isRelative ? 0 : config.cacheTtlSeconds },
  );
}

async function handleNext(ctx) {
  const fromParam = ctx.query.get("from");
  const from = parseDateParam(fromParam, { field: "from", fallback: todayISO(config.timezone) });
  const limit = parseIntParam(ctx.query.get("limit"), { field: "limit", fallback: 1, min: 1, max: 100 });
  const days = parseIntParam(ctx.query.get("days"), { field: "days", fallback: null, min: 1, max: 800 });
  const types = parseTypesParam(ctx.query.get("type"));
  const holidays = ctx.store.findUpcoming({
    from,
    limit,
    days,
    types,
    includeObservance: includeObservance(ctx),
  });
  sendJson(
    ctx.req,
    ctx.res,
    200,
    envelope(
      { from, count: holidays.length, holidays },
      storeMeta(ctx.store),
    ),
    { ttl: fromParam ? config.cacheTtlSeconds : 0 },
  );
}

async function handleUpcoming(ctx) {
  const fromParam = ctx.query.get("from");
  const from = parseDateParam(fromParam, { field: "from", fallback: todayISO(config.timezone) });
  const days = parseIntParam(ctx.query.get("days"), { field: "days", fallback: 30, min: 1, max: 800 });
  const limit = parseIntParam(ctx.query.get("limit"), { field: "limit", fallback: null, min: 1, max: 200 });
  const types = parseTypesParam(ctx.query.get("type"));
  const holidays = ctx.store.findUpcoming({
    from,
    days,
    limit,
    types,
    includeObservance: includeObservance(ctx),
    inclusive: parseBooleanParam(ctx.query.get("inclusive"), true),
  });
  sendJson(
    ctx.req,
    ctx.res,
    200,
    envelope({ from, days, count: holidays.length, holidays }, storeMeta(ctx.store)),
    { ttl: fromParam ? config.cacheTtlSeconds : 0 },
  );
}

async function handleIcal(ctx) {
  const currentYear = Number(todayISO(config.timezone).slice(0, 4));
  const year = parseIntParam(ctx.query.get("year") ?? String(currentYear), { field: "year", min: 2000, max: 2100 });
  const types = parseTypesParam(ctx.query.get("type"));
  const data = ctx.store.yearData(year, { includeObservance: includeObservance(ctx), types });
  if (!data.entries.length || data.sourceKind === "none") {
    return sendError(ctx.req, ctx.res, 404, "data_not_found", `Belum ada data untuk tahun ${year}`);
  }
  const body = buildIcal(data.entries, { year });
  send(ctx.req, ctx.res, 200, body, { contentType: "text/calendar; charset=utf-8", ttl: config.cacheTtlSeconds });
}

async function handleRefresh(ctx) {
  // Filesystem serverless (Vercel/Netlify) bersifat read-only: refresh hanya bisa
  // dilakukan lewat cron/GitHub Actions yang meng-commit data/cache.
  if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) {
    return sendError(
      ctx.req,
      ctx.res,
      501,
      "read_only_environment",
      "Lingkungan ini read-only. Jalankan `node src/scripts/refresh.js --force` lewat GitHub Actions/cron lalu deploy ulang.",
    );
  }
  if (config.adminToken) {
    // Token hanya diterima lewat header (bukan ?token= agar tidak bocor ke log/riwayat).
    const token = ctx.req.headers["x-api-key"];
    if (typeof token !== "string" || !safeEqual(token, config.adminToken)) {
      return sendError(ctx.req, ctx.res, 401, "unauthorized", "Header X-API-Key tidak valid.");
    }
  } else {
    const remote = ctx.req.socket.remoteAddress ?? "";
    const isLocal = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remote);
    // Di belakang reverse proxy lokal (nginx/caddy), semua request tampak dari
    // loopback. Tolak request yang membawa header proxy agar tidak membuka akses
    // anonim ke /api/refresh hanya karena bind ke localhost.
    const viaProxy = Boolean(
      ctx.req.headers["x-forwarded-for"] ||
        ctx.req.headers.forwarded ||
        ctx.req.headers["x-real-ip"] ||
        ctx.req.headers["cf-connecting-ip"],
    );
    if (!isLocal || viaProxy) {
      return sendError(
        ctx.req,
        ctx.res,
        403,
        "forbidden",
        "Set variabel ADMIN_TOKEN untuk mengizinkan refresh dari luar localhost atau di belakang reverse proxy.",
      );
    }
  }
  const force = parseBooleanParam(ctx.query.get("force"), true);
  const sources = String(ctx.query.get("sources") ?? "official,community")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => ["official", "community"].includes(item));
  const summary = await ctx.store.updater.run({
    force,
    sources: sources.length ? sources : ["official", "community"],
    ttlMs: force ? 0 : config.refreshTtlMs,
  });
  await ctx.store.reloadCaches();
  sendJson(
    ctx.req,
    ctx.res,
    200,
    envelope({ refresh: summary, years: ctx.store.listYears().filter((item) => item.sourceKind !== "none") }, storeMeta(ctx.store)),
    { ttl: 0 },
  );
}

/* -------------------------------- iCalendar -------------------------------- */

function foldIcalLine(line, limit = 74) {
  if (Buffer.byteLength(line, "utf8") <= limit) return [line];
  const parts = [];
  let current = "";
  for (const char of line) {
    if (Buffer.byteLength(current + char, "utf8") > limit) {
      parts.push(current);
      current = char;
    } else {
      current += char;
    }
  }
  if (current) parts.push(current);
  return parts.map((part, index) => (index === 0 ? part : ` ${part}`));
}

export function buildIcal(entries, { year = null, calendarName = null } = {}) {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const title = calendarName ?? `Hari Libur Nasional dan Cuti Bersama Indonesia${year ? ` ${year}` : ""}`;
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//api-harilibur-id//Hari Libur Indonesia//ID",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeICS(title)}`,
    `X-WR-TIMEZONE:${config.timezone}`,
  ];
  for (const entry of entries) {
    const sourceLabel =
      entry.sourceKind === "community"
        ? "feed komunitas (belum terverifikasi SKB 3 Menteri)"
        : "SKB 3 Menteri";
    lines.push(
      "BEGIN:VEVENT",
      `UID:${entry.date}-${entry.type}@api-harilibur-id`,
      `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${entry.date.replace(/-/g, "")}`,
      `DTEND;VALUE=DATE:${(addDaysISO(entry.date, 1) ?? entry.date).replace(/-/g, "")}`,
      `SUMMARY:${escapeICS(entry.name ?? "Hari Libur")}`,
      `DESCRIPTION:${escapeICS(
        `${entry.type_label ?? entry.type}${entry.tentative ? " (belum pasti)" : ""} — sumber: ${sourceLabel}`,
      )}`,
      "TRANSP:TRANSPARENT",
      `STATUS:${entry.tentative ? "TENTATIVE" : "CONFIRMED"}`,
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  return `${lines.flatMap((line) => foldIcalLine(line)).join("\r\n")}\r\n`;
}

/* ------------------------------ rate limiter ------------------------------- */

function rateLimitKey(req) {
  if (config.trustProxy) {
    const forwarded = req.headers["x-forwarded-for"];
    if (typeof forwarded === "string" && forwarded.trim()) return forwarded.split(",")[0].trim();
  }
  return req.socket.remoteAddress ?? "unknown";
}

function createRateLimiter(limitPerMinute) {
  if (!Number.isFinite(limitPerMinute) || limitPerMinute <= 0) return null;
  const buckets = new Map();
  let lastSweep = Date.now();
  return (req) => {
    const now = Date.now();
    if (now - lastSweep >= 60000) {
      // Buang bucket kedaluwarsa supaya Map tidak tumbuh tanpa batas.
      for (const [key, bucket] of buckets) {
        if (now > bucket.resetAt) buckets.delete(key);
      }
      lastSweep = now;
    }
    const key = rateLimitKey(req);
    const bucket = buckets.get(key);
    if (!bucket || now > bucket.resetAt) {
      buckets.set(key, { count: 1, resetAt: now + 60000 });
      return true;
    }
    bucket.count += 1;
    return bucket.count <= limitPerMinute;
  };
}

/* ---------------------------------- server ---------------------------------- */

function createContext(req, res, query, url, store, params) {
  const ctx = { req, res, query, url, store, params };
  Object.assign(ctx, {
    handleHealth: () => handleHealth(ctx),
    handleHolidays: (yearFromPath) => handleHolidays(ctx, yearFromPath),
    handleYears: () => handleYears(ctx),
    handleMeta: () => handleMeta(ctx),
    handleCheck: (dateFromPath, options) => handleCheck(ctx, dateFromPath, options),
    handleNext: () => handleNext(ctx),
    handleUpcoming: () => handleUpcoming(ctx),
    handleIcal: () => handleIcal(ctx),
    handleRefresh: () => handleRefresh(ctx),
  });
  return ctx;
}

export async function createServer({ store: providedStore = null, log = console } = {}) {
  const store =
    providedStore ??
    (await new HolidayStore({
      dataDir: config.dataDir,
      cacheDir: config.cacheDir,
      refreshTtlMs: config.refreshTtlMs,
      log,
    }).init());
  const rateLimiter = createRateLimiter(config.rateLimitPerMinute);

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    let pathname = req.url ?? "/";
    try {
      // Parsing URL harus di dalam try: request target aneh (mis. "//[") dulu
      // melempar ERR_INVALID_URL di luar blok catch dan mematikan proses.
      const { url, query } = parseQuery(req.url ?? "/");
      pathname = url.pathname.replace(/\/+$/, "") || "/";
      if (req.method === "OPTIONS") {
        send(req, res, 204, "", { ttl: 0 });
        return;
      }
      const route = routes.find(
        (candidate) =>
          candidate.pattern.test(pathname) &&
          (candidate.method === req.method || (req.method === "HEAD" && candidate.method === "GET")),
      );
      if (!route) {
        sendError(
          req,
          res,
          404,
          "not_found",
          `Endpoint ${req.method} ${pathname} tidak ditemukan. Daftar endpoint ada di /api.`,
        );
        return;
      }
      if (rateLimiter && !rateLimiter(req)) {
        sendError(req, res, 429, "rate_limited", "Terlalu banyak permintaan, coba lagi sebentar lagi.");
        return;
      }
      const match = route.pattern.exec(pathname);
      const ctx = createContext(req, res, query, url, store, match ? match.slice(1) : []);
      await route.handler(ctx);
    } catch (error) {
      const status = error?.status ?? 500;
      if (status >= 500) log.error?.("[api] error:", error);
      if (res.headersSent) {
        res.end();
      } else {
        // Jangan bocorkan detail internal (message/stack) untuk error 5xx.
        const message =
          status >= 500 ? "Terjadi kesalahan pada server" : error?.message ?? "Permintaan tidak valid";
        sendError(req, res, status, error?.code ?? "internal_error", message);
      }
    } finally {
      log.info?.(`[api] ${req.method} ${pathname} ${res.statusCode} ${Date.now() - started}ms`);
    }
  });

  server.keepAliveTimeout = 65000;
  server.store = store;
  return server;
}

/* --------------------------------- startup --------------------------------- */

async function refreshAndReload(store, log = console) {
  try {
    const summary = await store.updater.run({ force: false, ttlMs: config.refreshTtlMs });
    await store.reloadCaches();
    const official = summary.results.official;
    log.info?.(
      `[api] pemutakhiran selesai: artikel resmi tersimpan=${official?.articleCount ?? 0}, entri komunitas=${
        summary.results.community?.entryCount ?? 0
      }`,
    );
    return summary;
  } catch (error) {
    log.warn?.(`[api] pemutakhiran gagal (tetap memakai data SKB terkurasi): ${error.message}`);
    return null;
  }
}

export async function start({ port = config.port, host = config.host, log = console } = {}) {
  const store = await new HolidayStore({
    dataDir: config.dataDir,
    cacheDir: config.cacheDir,
    refreshTtlMs: config.refreshTtlMs,
    log,
  }).init();
  const server = await createServer({ store, log });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  log.info?.(
    `[api] api-harilibur-id v${SERVER_VERSION} berjalan di http://localhost:${port} (timezone referensi ${config.timezone})`,
  );
  log.info?.(`[api] tahun tersedia: ${store.curatedYears().join(", ") || "(belum ada data terkurasi)"}`);

  let timer = null;
  if (config.autoRefresh) {
    refreshAndReload(store, log);
    timer = setInterval(() => refreshAndReload(store, log), config.refreshIntervalMs);
    timer.unref?.();
  }

  const shutdown = (signal) => {
    log.info?.(`[api] menerima ${signal}, menutup server...`);
    if (timer) clearInterval(timer);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => shutdown(signal));

  return { server, store };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  start().catch((error) => {
    console.error("[api] gagal start:", error);
    process.exit(1);
  });
}


export default async function vercelHandler(req, res) {
  const { default: handler } = await import("../api/index.js");
  return handler(req, res);
}






