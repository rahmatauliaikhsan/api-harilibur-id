/**
 * Updater: menjaga data tetap sinkron dengan SKB 3 Menteri terbaru.
 *
 * Sumber dan prioritas:
 *   1. official  -> artikel resmi setkab/setneg/kemenkopmk (hasil parse otomatis)
 *   2. community -> feed komunitas (deteksi dini, pelengkap, penanda "belum pasti")
 *
 * Deteksi artikel resmi:
 *   a. RSS resmi (setkab.go.id/feed/, kemenkopmk.go.id/rss.xml)
 *   b. pola URL artikel SKB yang sudah terverifikasi (untuk tahun baru)
 *   c. halaman hasil pencarian situs resmi (fallback)
 */

import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

import {
  COMMUNITY_SOURCES,
  FETCH_DELAY_MS,
  OFFICIAL_FEEDS,
  OFFICIAL_SEARCHES,
  OFFICIAL_SLUG_TEMPLATES,
  extractCandidateArticleUrls,
  fetchJson,
  fetchText,
  normalizeGuangreiCalendar,
  normalizeNagerDate,
  parseRssItems,
  selectSkbFeedItems,
  sleep,
} from "./sources.js";
import { parseOfficialHolidayPage } from "./parse-official.js";
import { sortByDate, todayISO, uniqueBy, yearOf } from "./utils.js";

const CACHE_FILES = {
  community: "community.json",
  official: "official.json",
  state: "state.json",
};

export const DEFAULT_REFRESH_TTL_MS = Number(process.env.REFRESH_TTL_MS || 6 * 60 * 60 * 1000);
const MIN_ACCEPTED_ENTRIES = 4;
// URL yang ditolak (bukan 404 slug) dicoba ulang paling cepat seminggu sekali,
// supaya berita yang tidak relevan tidak memenuhi kuota fetch harian.
export const REJECTED_RETRY_MS = 7 * 24 * 60 * 60 * 1000;

function hashId(value) {
  return createHash("sha1").update(String(value)).digest("hex").slice(0, 12);
}

/**
 * Pilih kandidat artikel yang layak di-fetch dengan prioritas:
 *   0. item feed baru yang belum pernah dilihat
 *   1. slug tahun baru yang belum pernah dilihat (tahun terbaru dulu)
 *   2. artikel accepted yang sudah basi (atau mode force) untuk verifikasi ulang
 *   3. kandidat hasil pencarian yang belum pernah dilihat
 *   4. URL yang dulu ditolak dan sudah lewat masa tenggang
 *
 * Kandidat baru selalu didahulukan dari kandidat cache, sehingga kuota fetch
 * (maxArticles) tidak habis untuk mem-fetch ulang artikel lama sementara URL
 * tahun baru (mis. 2028/2029) tidak pernah dicoba.
 */
export function selectPendingDetections(
  detections,
  {
    articles = [],
    rejected = [],
    force = false,
    maxArticles = 16,
    ttlMs = DEFAULT_REFRESH_TTL_MS,
    rejectedRetryMs = REJECTED_RETRY_MS,
    now = Date.now(),
  } = {},
) {
  const cachedByUrl = new Map(articles.map((article) => [article.url, article]));
  const rejectedByUrl = new Map();
  for (const article of rejected) {
    if (article?.url && !rejectedByUrl.has(article.url)) rejectedByUrl.set(article.url, article);
  }

  const candidates = [];
  detections.forEach((detection, order) => {
    const cached = cachedByUrl.get(detection.url);
    const rejectedItem = rejectedByUrl.get(detection.url);
    const yearWeight = Number(detection.year) || 0;
    let priority;
    let rank = 0;

    if (cached) {
      const age = now - Date.parse(cached.fetchedAt ?? 0);
      if (!force && Number.isFinite(age) && age <= ttlMs) return;
      priority = 2;
      rank = -yearWeight;
    } else if (rejectedItem) {
      // Mode force pun tetap menghormati masa tenggang URL yang ditolak.
      const age = now - Date.parse(rejectedItem.fetchedAt ?? 0);
      if (Number.isFinite(age) && age <= rejectedRetryMs) return;
      priority = 4;
      rank = -yearWeight;
    } else if (String(detection.via ?? "").includes("feed")) {
      priority = 0;
    } else if (detection.via === "slug") {
      priority = 1;
      rank = -yearWeight;
    } else {
      priority = 3;
      rank = -yearWeight;
    }
    candidates.push({ detection, priority, rank, order });
  });

  candidates.sort(
    (a, b) => a.priority - b.priority || a.rank - b.rank || a.order - b.order,
  );
  return candidates.slice(0, Math.max(0, Number(maxArticles) || 0)).map((item) => item.detection);
}

/** Buang bookkeeping rejected yang sudah tidak valid (URL accepted / duplikat). */
function sanitizeRejected(rejected, articles) {
  const acceptedUrls = new Set((articles ?? []).filter((item) => item?.url).map((item) => item.url));
  return uniqueBy(
    (rejected ?? []).filter((item) => item?.url && !acceptedUrls.has(item.url)),
    (item) => item.url,
  );
}

export class Updater {
  constructor({
    cacheDir,
    curatedYears = [],
    log = console,
    fetchJson: fetchJsonImpl = fetchJson,
    fetchText: fetchTextImpl = fetchText,
    delayMs = FETCH_DELAY_MS,
  }) {
    this.cacheDir = cacheDir;
    this.curatedYears = [...curatedYears].map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    this.log = log;
    this.fetchJson = fetchJsonImpl;
    this.fetchText = fetchTextImpl;
    const delay = Number(delayMs);
    this.delayMs = Number.isFinite(delay) ? Math.max(0, delay) : FETCH_DELAY_MS;
    this.queue = Promise.resolve();
  }

  async wait() {
    if (this.delayMs > 0) await sleep(this.delayMs);
  }

  /* ---------------------------- cache helpers ---------------------------- */

  async ensureCacheDir() {
    await fs.mkdir(this.cacheDir, { recursive: true });
  }

  async readCache(name, fallback) {
    try {
      const raw = await fs.readFile(path.join(this.cacheDir, CACHE_FILES[name]), "utf8");
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  }

  async writeCache(name, data) {
    await this.ensureCacheDir();
    const target = path.join(this.cacheDir, CACHE_FILES[name]);
    // Nama tmp unik agar dua proses (mis. cron dan server) tidak saling menimpa.
    const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    await fs.rename(tmp, target);
    return target;
  }

  async readCommunity() {
    return this.readCache("community", { fetchedAt: null, entries: [], sources: [] });
  }

  async readOfficial() {
    const cache = await this.readCache("official", { fetchedAt: null, articles: [], rejected: [], errors: [] });
    const articles = Array.isArray(cache.articles) ? cache.articles : [];
    return {
      ...cache,
      articles,
      // Cache lama bisa menyimpan URL accepted di daftar rejected atau duplikat;
      // bersihkan saat dibaca agar /api/meta selalu konsisten.
      rejected: sanitizeRejected(cache.rejected, articles),
    };
  }

  async readState() {
    return this.readCache("state", {
      community: { refreshedAt: null, ok: false },
      official: { refreshedAt: null, ok: false },
      errors: [],
    });
  }

  async isStale(kind, { ttlMs = DEFAULT_REFRESH_TTL_MS, now = Date.now() } = {}) {
    const state = await this.readState();
    const refreshedAt = state?.[kind]?.refreshedAt;
    if (!refreshedAt) return true;
    const age = now - Date.parse(refreshedAt);
    return !Number.isFinite(age) || age > ttlMs;
  }

  defaultYears() {
    const currentYear = Number(todayISO().slice(0, 4));
    // Jendela 3 tahun ke depan: SKB biasanya terbit sekitar Sep-Nov tahun
    // sebelumnya, jadi tahun berikutnya perlu dipantau lebih awal.
    const years = new Set([
      currentYear,
      currentYear + 1,
      currentYear + 2,
      currentYear + 3,
      ...this.curatedYears,
    ]);
    return [...years].filter((y) => y >= 2020 && y <= currentYear + 3).sort((a, b) => a - b);
  }

  /* ---------------------------- sumber komunitas ---------------------------- */

  async refreshCommunity({ years = null, only = null } = {}) {
    const targetYears = years ?? this.defaultYears();
    const previous = await this.readCommunity();
    const previousEntries = Array.isArray(previous.entries) ? previous.entries : [];
    const freshEntries = [];
    const sources = [];
    const errors = [];
    const succeededSources = new Set();
    const failedNagerYears = new Set();
    let succeededTargets = 0;

    for (const source of COMMUNITY_SOURCES) {
      if (only && !only.includes(source.id)) continue;
      const urls =
        source.id === "nager-date-id"
          ? targetYears.map((year) => ({ year, url: source.url(year) }))
          : [{ year: null, url: source.url() }];
      for (const target of urls) {
        try {
          const { json } = await this.fetchJson(target.url);
          const normalized =
            source.id === "guangrei-calendar"
              ? normalizeGuangreiCalendar(json)
              : normalizeNagerDate(json);
          freshEntries.push(...normalized);
          succeededTargets += 1;
          succeededSources.add(source.id);
          sources.push({
            id: source.id,
            label: source.label,
            url: target.url,
            ok: true,
            count: normalized.length,
            upstreamUpdated: normalized.find((e) => e.metadata?.upstreamUpdated)?.metadata
              ?.upstreamUpdated ?? null,
          });
        } catch (error) {
          errors.push({ source: source.id, url: target.url, error: error.message });
          if (source.id === "nager-date-id" && target.year != null) failedNagerYears.add(Number(target.year));
          sources.push({ id: source.id, label: source.label, url: target.url, ok: false, error: error.message });
        }
      }
    }

    const fetchedAt = new Date().toISOString();

    // Gagal total: jangan timpa cache komunitas dengan daftar kosong. Pertahankan
    // data lama dan kosongkan refreshedAt supaya percobaan berikutnya tidak
    // tertahan TTL.
    if (succeededTargets === 0) {
      if (errors.length) {
        await this.mergeState({
          community: { refreshedAt: null, ok: false },
          errors: errors.map((error) => ({ at: fetchedAt, ...error })),
        });
      }
      return {
        fetchedAt: previous.fetchedAt ?? null,
        entries: previousEntries,
        sources,
        errors,
        ok: false,
        preserved: previousEntries.length > 0,
      };
    }

    // Gabungkan: entri dari sumber yang berhasil diganti dengan data baru; entri
    // dari sumber/tahun yang gagal (atau tidak diminta) dipertahankan dari cache.
    const keptEntries = previousEntries.filter((entry) => {
      if (!entry || typeof entry.date !== "string") return false;
      const sourceId = entry.sourceId ?? null;
      if (sourceId === "guangrei-calendar") return !succeededSources.has("guangrei-calendar");
      if (sourceId === "nager-date-id") {
        if (failedNagerYears.has(Number(yearOf(entry.date)))) return true;
        return !succeededSources.has("nager-date-id");
      }
      // Sumber tidak dikenal (cache lama): pertahankan agar tidak hilang.
      return true;
    });
    const entries = uniqueBy(
      sortByDate([...freshEntries, ...keptEntries]),
      (entry) => `${entry.date}|${entry.type}|${entry.name}`,
    );

    const payload = {
      fetchedAt,
      entries,
      sources,
      errors,
      ok: errors.length === 0,
    };
    await this.writeCache("community", payload);
    await this.mergeState({
      community: { refreshedAt: payload.fetchedAt, ok: payload.ok },
      errors: errors.map((error) => ({ at: payload.fetchedAt, ...error })),
    });
    return payload;
  }
  /* ---------------------------- sumber resmi (SKB) ---------------------------- */

  /** Kumpulkan kandidat URL artikel resmi: RSS, pola slug tahun baru, dan pencarian. */
  async collectOfficialDetections({ years, cachedArticles, includeSearch = true }) {
    const detections = [];
    const errors = [];

    for (const feed of OFFICIAL_FEEDS) {
      try {
        await this.wait();
        const { text } = await this.fetchText(feed.url);
        const items = selectSkbFeedItems(parseRssItems(text)).slice(0, 40);
        for (const item of items) {
          detections.push({
            url: item.link,
            sourceId: feed.sourceId,
            via: feed.id,
            title: item.title,
            pubDate: item.pubDate,
            year: item.year,
            isAmendment: item.isAmendment,
          });
        }
      } catch (error) {
        errors.push({ source: feed.sourceId, url: feed.url, error: error.message });
      }
    }

    for (const year of years) {
      for (const template of OFFICIAL_SLUG_TEMPLATES) {
        detections.push({ url: template.url(year), sourceId: template.sourceId, via: "slug", year });
      }
    }

    const yearsWithData = new Set(
      cachedArticles.filter((a) => a.status === "accepted").map((a) => Number(a.year)),
    );
    if (includeSearch) {
      for (const year of years) {
        if (yearsWithData.has(year)) continue;
        for (const search of OFFICIAL_SEARCHES) {
          try {
            await this.wait();
            const { text, url } = await this.fetchText(search.url(year));
            for (const candidate of extractCandidateArticleUrls(text, url).slice(0, 5)) {
              detections.push({ url: candidate, sourceId: search.sourceId, via: "search", year });
            }
          } catch (error) {
            errors.push({ source: search.sourceId, url: search.url(year), error: error.message });
          }
        }
      }
    }

    return { detections: uniqueBy(detections, (d) => d.url), errors };
  }

  /** Ambil + parse satu artikel resmi, lalu tentukan diterima/ditolak. */
  async fetchAndParseArticle(detection) {
    const { text, url } = await this.fetchText(detection.url);
    const parsed = parseOfficialHolidayPage(text, { year: detection.year ?? null, url });
    const entries = parsed.entries.filter((entry) => entry.name);
    const counts = entries.reduce((acc, entry) => {
      acc[entry.type] = (acc[entry.type] ?? 0) + 1;
      return acc;
    }, {});
    const warnings = [...parsed.warnings];
    let status = "accepted";

    if (entries.length < MIN_ACCEPTED_ENTRIES) status = "rejected";
    const declared = parsed.metadata.declaredCounts;
    if (declared) {
      for (const [type, declaredCount] of Object.entries(declared)) {
        if ((counts[type] ?? 0) !== declaredCount) status = "rejected";
      }
    }
    if (entries.some((entry) => entry.warnings.some((w) => w.startsWith("hari_tidak_cocok")))) {
      status = "rejected";
    }
    if (!parsed.year) status = "rejected";

    return {
      id: hashId(url),
      url,
      sourceId: detection.sourceId,
      via: detection.via,
      title: detection.title ?? parsed.metadata.title ?? null,
      year: Number(detection.year ?? parsed.year),
      pubDate: detection.pubDate ?? null,
      fetchedAt: new Date().toISOString(),
      status,
      isAmendment: Boolean(parsed.metadata.isAmendment || detection.isAmendment),
      counts,
      warnings: uniqueBy(warnings, (w) => w),
      metadata: parsed.metadata,
      entries: entries.map(({ date, name, type }) => ({ date, name, type })),
    };
  }

  /** Orkestrasi pemutakhiran dari artikel resmi: deteksi -> parse -> simpan. */
  async refreshOfficial({ years = null, force = false, maxArticles = 16 } = {}) {
    const allYears = years ?? this.defaultYears();
    const currentYear = Number(todayISO().slice(0, 4));
    // Tahun tanpa data terkurasi + jendela verifikasi (tahun lalu s/d dua tahun ke depan).
    const verifyWindow = [currentYear - 1, currentYear, currentYear + 1, currentYear + 2];
    const slugYears = [...new Set([...allYears.filter((year) => !this.curatedYears.includes(Number(year))), ...verifyWindow])]
      .filter((year) => year >= 2020 && year <= currentYear + 3)
      .sort((a, b) => b - a);
    const cache = await this.readOfficial();

    const collected = await this.collectOfficialDetections({
      years: slugYears,
      cachedArticles: cache.articles ?? [],
    });
    const errors = [...collected.errors];

    const pending = selectPendingDetections(collected.detections, {
      articles: cache.articles ?? [],
      rejected: cache.rejected ?? [],
      force,
      maxArticles,
    });

    let articles = [...(cache.articles ?? [])];
    let rejected = [...(cache.rejected ?? [])];
    const results = [];
    let gotNetworkResponse = false;

    for (const detection of pending) {
      try {
        await this.wait();
        const article = await this.fetchAndParseArticle(detection);
        gotNetworkResponse = true;
        const index = articles.findIndex((item) => item.url === article.url);
        if (article.status === "accepted") {
          if (index >= 0) articles[index] = article;
          else articles.push(article);
          // URL yang kini diterima tidak boleh tertinggal di daftar rejected.
          rejected = rejected.filter((item) => item.url !== article.url);
        } else {
          if (index >= 0) articles.splice(index, 1);
          rejected = rejected.filter((item) => item.url !== article.url);
          rejected.unshift(article);
        }
        results.push({
          url: article.url,
          sourceId: article.sourceId,
          via: article.via,
          year: article.year,
          status: article.status,
          counts: article.counts,
          warnings: article.warnings,
        });
      } catch (error) {
        // 404 pada pola URL kandidat adalah hal normal (slug berubah tiap tahun).
        if (!(detection.via === "slug" && error.status === 404)) {
          errors.push({ source: detection.sourceId, url: detection.url, error: error.message });
        } else {
          gotNetworkResponse = true;
        }
      }
    }

    rejected = sanitizeRejected(rejected, articles).slice(0, 20);

    const payload = {
      fetchedAt: new Date().toISOString(),
      articles,
      rejected,
      errors: errors.slice(-20),
    };
    await this.writeCache("official", payload);
    // Bila semua fetch gagal total, jangan majukan refreshedAt agar dicoba lagi.
    const allFetchesFailed = pending.length > 0 && !gotNetworkResponse;
    await this.mergeState({
      ...(allFetchesFailed
        ? { official: { ok: false } }
        : { official: { refreshedAt: payload.fetchedAt, ok: errors.length === 0 } }),
      errors: errors.map((error) => ({ at: payload.fetchedAt, ...error })),
    });
    return { ...payload, results };
  }

  async mergeState(patch = {}) {
    const state = await this.readState();
    const next = {
      ...state,
      ...patch,
      community: { ...state.community, ...(patch.community ?? {}) },
      official: { ...state.official, ...(patch.official ?? {}) },
    };
    if (patch.errors) next.errors = [...patch.errors, ...(state.errors ?? [])].slice(0, 30);
    await this.writeCache("state", next);
    return next;
  }

  /**
   * Jalankan pemutakhiran lengkap (dipakai scheduler, CLI, dan endpoint admin).
   * Dijalankan berurutan agar scheduler dan POST /api/refresh tidak saling tumpang
   * tindih menulis cache yang sama.
   */
  run(options = {}) {
    const task = this.queue.then(() => this.runInternal(options));
    this.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  async runInternal({
    years = null,
    sources = ["official", "community"],
    force = false,
    ttlMs = DEFAULT_REFRESH_TTL_MS,
  } = {}) {
    const summary = {
      startedAt: new Date().toISOString(),
      finishedAt: null,
      skipped: [],
      results: {},
      errors: [],
    };

    if (sources.includes("community")) {
      if (force || (await this.isStale("community", { ttlMs }))) {
        const community = await this.refreshCommunity({ years });
        summary.results.community = {
          fetchedAt: community.fetchedAt,
          entryCount: community.entries.length,
          ok: community.ok ?? community.errors.length === 0,
          preserved: Boolean(community.preserved),
          sources: community.sources,
          errors: community.errors,
        };
        summary.errors.push(...community.errors);
      } else {
        summary.skipped.push("community");
      }
    }

    if (sources.includes("official")) {
      if (force || (await this.isStale("official", { ttlMs }))) {
        const official = await this.refreshOfficial({ years, force });
        summary.results.official = {
          fetchedAt: official.fetchedAt,
          articleCount: official.articles.length,
          results: official.results,
          errors: official.errors,
        };
        summary.errors.push(...official.errors);
      } else {
        summary.skipped.push("official");
      }
    }

    summary.finishedAt = new Date().toISOString();
    await this.mergeState({ lastRun: summary });
    return summary;
  }
}
