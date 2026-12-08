/**
 * Input: DashboardSummaryPayload / QuotaCycleOption 类型与浏览器原生 CacheStorage API。
 * Output: 导出 isLoopbackOrigin、isSealedHistoricalCycle、buildSummaryQueryString、resolveCycleSelectLabels、pickPrefetchHistoryCycles、readPersistentSummary、writePersistentSummary、clearPersistentSummaryCache、createSummaryViewCache（内存 LRU + CacheStorage + 预热在途请求合并）与 readBootSummarySnapshot、readInitialBootSummary、writeBootSummarySnapshot、consumeInlineSummary、consumeBootSummaryFetch、syncViewPrefCookie（1-RTT HTML 内联数据复用、无损 ETag 持久化与视图偏好 Cookie 同步）。
 * Pos: 前端运行源判定、历史周期持久化缓存（Cache API）、1-RTT 首屏秒开数据复用、查询串构建与下拉预热调度模块（src/lib/summaryCache.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import type { DashboardSummaryPayload, QuotaCycleMode, QuotaCycleOption } from "@/types/telemetry";

export const CYCLE_STORAGE_KEY = "agy_quota_cycle_v2";
const VALID_CYCLE_SET = new Set<QuotaCycleMode>(["7d", "prev-7d", "all"]);
const WINDOW_CYCLE_RE = /^window:\d+:\d+$/;

/** 读取初始配额周期模式（优先 localStorage，非法时回退当前 7d 周周期） */
export function resolveInitialCycle(): QuotaCycleMode {
  try {
    const saved = window.localStorage.getItem(CYCLE_STORAGE_KEY);
    return saved && (VALID_CYCLE_SET.has(saved as QuotaCycleMode) || WINDOW_CYCLE_RE.test(saved))
      ? (saved as QuotaCycleMode)
      : "7d";
  } catch {
    return "7d";
  }
}

export const HISTORY_CACHE_NAME = "mitok-history-v1";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const SEALED_WINDOW_RE = /^window:(\d+):(\d+)$/;
const SEALED_GRACE_MS = 5 * 60_000;
const MAX_PERSISTENT_ENTRIES = 24;

export interface PersistentSummaryRecord {
  data: DashboardSummaryPayload;
  etag?: string;
}

/** 判定当前运行来源是否为本机环回地址（用于区分本地直连与远程只读镜像的轮询和本地探测策略） */
export function isLoopbackOrigin(hostname?: string): boolean {
  const host = (
    hostname !== undefined
      ? hostname
      : typeof window !== "undefined" && window.location
        ? window.location.hostname
        : "127.0.0.1"
  ).toLowerCase();
  return LOOPBACK_HOSTS.has(host);
}

/** 判定周期标识是否为已封板的历史 window:<start>:<end> 窗口（结束时间早于当前 5 分钟以上） */
export function isSealedHistoricalCycle(cycle: string, nowMs = Date.now()): boolean {
  const m = SEALED_WINDOW_RE.exec(String(cycle || "").trim());
  if (!m) return false;
  const startMs = Number(m[1]);
  const endMs = Number(m[2]);
  return Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs && endMs < nowMs - SEALED_GRACE_MS;
}

/** 统一构造 /api/summary 查询串，供主拉取、配额池预热与历史下拉预热共用 */
export function buildSummaryQueryString(opts: {
  source: string;
  peer?: string;
  cycle: string;
  workspace: string;
  model: string;
  nodeLimit: string;
  refresh?: boolean;
}): string {
  const params = new URLSearchParams();
  if (opts.source) params.set("source", opts.source);
  if (opts.peer) params.set("peer", opts.peer);
  params.set("cycle", opts.cycle);
  if (opts.workspace) params.set("workspace", opts.workspace);
  if (opts.model) params.set("model", opts.model);
  if (opts.nodeLimit) params.set("nodeLimit", opts.nodeLimit);
  if (opts.refresh) params.set("refresh", "1");
  return params.toString();
}

/** 计算周期下拉框的完整回退文案与移动端紧凑文案 */
export function resolveCycleSelectLabels(
  cycle: string,
  quotaLabel: string | undefined,
  formatDateTimeFn: (iso: string) => string
): { fallbackCycleLabel: string; compactCycleLabel: string } {
  let fallbackCycleLabel = quotaLabel || "当前 7d 周周期";
  let compactCycleLabel =
    cycle === "all" ? "全部周期" : cycle === "prev-7d" ? "上一 7d" : cycle === "7d" ? "当前 7d" : fallbackCycleLabel;
  if (cycle.startsWith("window:")) {
    const [, sStr, eStr] = cycle.split(":");
    const sMs = Number(sStr);
    const eMs = Number(eStr);
    if (Number.isFinite(sMs) && Number.isFinite(eMs)) {
      const sFmt = formatDateTimeFn(new Date(sMs).toISOString());
      const eFmt = formatDateTimeFn(new Date(eMs).toISOString());
      fallbackCycleLabel = `${sFmt.slice(0, 11)} ~ ${eFmt.slice(0, 11)}`;
      compactCycleLabel = `${sFmt.slice(0, 5)}~${eFmt.slice(0, 5)}`;
    }
  }
  return { fallbackCycleLabel, compactCycleLabel };
}

/** 从当前可用 7d 周期列表中挑选最常访问的近期历史周期用于下拉打开时静默预热 */
export function pickPrefetchHistoryCycles(
  cycles: readonly QuotaCycleOption[] | undefined,
  currentCycle: string,
  maxCount = 2
): string[] {
  if (!Array.isArray(cycles) || maxCount <= 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const opt of cycles) {
    if (!opt || opt.isCurrent || !opt.key || opt.key === currentCycle) continue;
    if (!opt.key.startsWith("window:") || seen.has(opt.key)) continue;
    seen.add(opt.key);
    out.push(opt.key);
    if (out.length >= maxCount) break;
  }
  return out;
}

const BOOT_SNAP_STORAGE_KEY = "agy_dashboard_boot_snap_v1"; // 首屏秒开快照 localStorage 键名
const MAX_BOOT_CONVS = 120; // 秒开快照保留的最大会话数（超出即视为截断快照，不携带 ETag）

interface BootSnapshotRecord {
  key?: string;
  data?: DashboardSummaryPayload;
  etag?: string;
  full?: boolean;
}

declare global {
  interface Window {
    __mitokBootFetch?: { qs: string; etag: string; promise: Promise<Response | null> };
    __mitokInlineSummary?: { qs: string; etag?: string; fresh?: boolean; data: DashboardSummaryPayload };
  }
}

let lastViewCookieVal = "";

/** 同步当前视图筛选至轻量一方 Cookie（mitok_v），供远程服务端 GET / 精准内联预热 JSON（零敏感信息） */
export function syncViewPrefCookie(opts: {
  source: string;
  cycle: string;
  workspace: string;
  model: string;
  nodeLimit: string;
}): void {
  try {
    if (typeof document === "undefined" || isLoopbackOrigin()) return;
    const val = [
      encodeURIComponent(opts.source || "all"),
      encodeURIComponent(opts.cycle || "7d"),
      encodeURIComponent(opts.workspace || ""),
      encodeURIComponent(opts.model || ""),
      encodeURIComponent(opts.nodeLimit || "all"),
    ].join("|");
    if (val === lastViewCookieVal) return;
    lastViewCookieVal = val;
    document.cookie = `mitok_v=${val}; Path=/; Max-Age=7776000; SameSite=Lax`;
  } catch {
    /* 忽略受限存储环境 */
  }
}

/** 优先读取服务端 GET / 内联直出的首屏汇总（0ms），未命中时回退至 localStorage 秒开快照 */
export function readInitialBootSummary(expectedKey: string, initQs: string): PersistentSummaryRecord | null {
  try {
    if (typeof window !== "undefined") {
      const inl = window.__mitokInlineSummary;
      if (inl && inl.qs === initQs && inl.data?.totals) {
        return { data: inl.data, ...(inl.etag ? { etag: inl.etag } : {}) };
      }
    }
  } catch {
    /* 忽略异常并回退 */
  }
  return readBootSummarySnapshot(expectedKey);
}

/** 一次性消费服务端 GET / 内联的 __mitokInlineSummary（查询串匹配才采纳，消费后必删） */
export function consumeInlineSummary(qs: string): { data: DashboardSummaryPayload; etag?: string; fresh: boolean } | null {
  if (typeof window === "undefined") return null;
  const entry = window.__mitokInlineSummary;
  delete window.__mitokInlineSummary;
  if (entry && entry.qs === qs && entry.data?.totals) {
    return { data: entry.data, etag: entry.etag || undefined, fresh: entry.fresh === true };
  }
  return null;
}

/** 读取 localStorage 首屏秒开快照（校验键匹配与 totals 完整；仅无损快照携带 ETag 供 304 复验） */
export function readBootSummarySnapshot(expectedKey: string): PersistentSummaryRecord | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = window.localStorage.getItem(BOOT_SNAP_STORAGE_KEY);
    if (!raw) return null;
    const snap = JSON.parse(raw) as BootSnapshotRecord | null;
    if (!snap || snap.key !== expectedKey || !snap.data?.totals) return null;
    return {
      data: snap.data,
      ...(snap.full === true && typeof snap.etag === "string" && snap.etag ? { etag: snap.etag } : {}),
    };
  } catch {
    return null;
  }
}

/** 持久化首屏秒开快照（会话上限 120、时间轴按 bootKeep 截断；仅无损快照写入 ETag 防 304 锁死截断会话列表） */
export function writeBootSummarySnapshot(key: string, data: DashboardSummaryPayload, bootKeep: number, etag?: string | null): void {
  try {
    if (typeof window === "undefined") return;
    const full = data.conversations.length <= MAX_BOOT_CONVS && data.callTimeline.length <= bootKeep;
    window.localStorage.setItem(BOOT_SNAP_STORAGE_KEY, JSON.stringify({
      key,
      data: {
        ...data,
        callTimeline: data.callTimeline.slice(-bootKeep),
        conversations: data.conversations.slice(0, MAX_BOOT_CONVS),
      },
      full,
      ...(full && etag ? { etag } : {}),
    }));
  } catch {
    /* 忽略受限存储异常 */
  }
}

/** 一次性消费 index.html 内联脚本的早启动 /api/summary fetch（查询串精确匹配才复用，检查后必删防陈旧复用） */
export function consumeBootSummaryFetch(qs: string): { promise: Promise<Response | null>; etag?: string } | null {
  if (typeof window === "undefined") return null;
  const entry = window.__mitokBootFetch;
  delete window.__mitokBootFetch;
  if (entry && entry.qs === qs && entry.promise) {
    return { promise: entry.promise, etag: entry.etag || undefined };
  }
  return null;
}

function resolveCacheRequestUrl(cacheKey: string): string {
  const origin =
    typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null"
      ? window.location.origin
      : "http://localhost";
  return `${origin}/__mitok_history_cache__/${encodeURIComponent(cacheKey)}`;
}

function getCacheStorage(): CacheStorage | null {
  try {
    if (typeof window === "undefined" || !("caches" in window) || !window.caches) return null;
    return window.caches;
  } catch {
    return null;
  }
}

/** 异步读取浏览器 CacheStorage 中已持久化的封板历史周期快照与 ETag */
export async function readPersistentSummary(cacheKey: string): Promise<PersistentSummaryRecord | null> {
  const storage = getCacheStorage();
  if (!storage) return null;
  try {
    const cache = await storage.open(HISTORY_CACHE_NAME);
    const res = await cache.match(resolveCacheRequestUrl(cacheKey));
    if (!res) return null;
    const parsed = (await res.json()) as { data?: DashboardSummaryPayload; etag?: string } | null;
    if (!parsed?.data?.totals) return null;
    return {
      data: parsed.data,
      ...(typeof parsed.etag === "string" && parsed.etag ? { etag: parsed.etag } : {}),
    };
  } catch {
    return null;
  }
}

/** 将已封板的历史周期快照与 ETag 写入 CacheStorage，并按 LRU 上限淘汰最旧条目 */
export async function writePersistentSummary(
  cacheKey: string,
  data: DashboardSummaryPayload,
  etag?: string | null
): Promise<void> {
  const storage = getCacheStorage();
  if (!storage) return;
  try {
    const cache = await storage.open(HISTORY_CACHE_NAME);
    const reqUrl = resolveCacheRequestUrl(cacheKey);
    await cache.delete(reqUrl);
    const payload = JSON.stringify({
      data,
      ...(etag ? { etag } : {}),
      cachedAt: Date.now(),
    });
    await cache.put(
      reqUrl,
      new Response(payload, { headers: { "Content-Type": "application/json; charset=utf-8" } })
    );
    const keys = await cache.keys();
    if (keys.length > MAX_PERSISTENT_ENTRIES) {
      const overflow = keys.length - MAX_PERSISTENT_ENTRIES;
      await Promise.all(keys.slice(0, overflow).map((req) => cache.delete(req)));
    }
  } catch {
    /* 隐私模式或配额受限时静默忽略 */
  }
}

/** 会话失效（401）或登出时清空浏览器内持久化的历史周期缓存 */
export async function clearPersistentSummaryCache(): Promise<void> {
  const storage = getCacheStorage();
  if (!storage) return;
  try {
    await storage.delete(HISTORY_CACHE_NAME);
  } catch {
    /* 忽略受限存储异常 */
  }
}

/** 创建带内存 LRU、ETag 追踪、已封板历史落盘回源与在途预热请求复用的前端视图缓存 */
export function createSummaryViewCache(maxEntries = 32) {
  const dataMap = new Map<string, DashboardSummaryPayload>();
  const etagMap = new Map<string, string>();
  const inFlight = new Map<string, Promise<PersistentSummaryRecord | null>>();

  const put = (key: string, data: DashboardSummaryPayload, etag?: string | null) => {
    if (etag) etagMap.set(key, etag);
    dataMap.delete(key);
    dataMap.set(key, data);
    if (dataMap.size > maxEntries) {
      const oldest = dataMap.keys().next().value;
      if (oldest !== undefined) {
        dataMap.delete(oldest);
        etagMap.delete(oldest);
      }
    }
  };

  const get = (key: string): PersistentSummaryRecord | null => {
    const data = dataMap.get(key);
    return data ? { data, etag: etagMap.get(key) } : null;
  };

  const has = (key: string): boolean => dataMap.has(key);

  const hydrateFromDisk = async (key: string, cycle: string): Promise<PersistentSummaryRecord | null> => {
    if (!isSealedHistoricalCycle(cycle)) return null;
    const hit = await readPersistentSummary(key);
    if (!hit) return null;
    put(key, hit.data, hit.etag);
    return hit;
  };

  const prefetch = (
    key: string,
    opts: { source: string; peer?: string; cycle: string; workspace: string; model: string; nodeLimit: string },
    allowNetwork = true,
    signal?: AbortSignal,
    fetchImpl: typeof fetch = fetch
  ): void => {
    if (dataMap.has(key) || inFlight.has(key)) return;
    const sealed = isSealedHistoricalCycle(opts.cycle);
    const task = (async (): Promise<PersistentSummaryRecord | null> => {
      if (sealed) {
        const hit = await readPersistentSummary(key);
        if (hit) {
          put(key, hit.data, hit.etag);
          return hit;
        }
      }
      if (!allowNetwork) return null;
      const res = await fetchImpl(`/api/summary?${buildSummaryQueryString(opts)}`, signal ? { signal } : undefined);
      if (!res.ok) return null;
      const etag = res.headers.get("ETag") || undefined;
      const data = (await res.json()) as DashboardSummaryPayload;
      put(key, data, etag);
      if (sealed) void writePersistentSummary(key, data, etag);
      return { data, etag };
    })()
      .catch(() => null)
      .finally(() => {
        inFlight.delete(key);
      });
    inFlight.set(key, task);
  };

  const awaitInFlight = (key: string): Promise<PersistentSummaryRecord | null> | null => inFlight.get(key) ?? null;

  return { get, has, put, hydrateFromDisk, prefetch, awaitInFlight };
}
