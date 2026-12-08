/**
 * Input: 浏览器 Service Worker 生命周期事件、CacheStorage API 与服务端注入的 __MITOK_BUILD_ID__ 构建指纹。
 * Output: 为 MiTok 远程看板提供 App Shell 秒开（Stale-While-Revalidate，落盘时自动将内联首屏 JSON 标记为需后台 304 复验）与跨版本持久静态指纹资产缓存（mitok-assets-v1），绝不缓存 /api/* 隐私接口。
 * Pos: 远程只读看板前端离线壳 Service Worker（deploy/remote-board/sw.js），消除手机端重复打开与发版后的跨洋白屏和 vendor 重复下载。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
const CACHE_PREFIX = "mitok-shell-";
const HISTORY_CACHE_PREFIX = "mitok-history-";
const ASSET_CACHE_NAME = "mitok-assets-v1";
const MAX_ASSET_ENTRIES = 64;
const CACHE_NAME = `${CACHE_PREFIX}__MITOK_BUILD_ID__`;
const PUBLIC_PNG_RE = /^\/(?:mitok-logo(?:-[a-z0-9_]+)*|favicon(?:-dark)?|apple-touch-icon)\.png$/;

async function clearShellCaches() {
  const keys = await caches.keys();
  await Promise.all(
    keys
      .filter((k) => k.startsWith(CACHE_PREFIX) || k.startsWith(HISTORY_CACHE_PREFIX))
      .map((k) => caches.delete(k))
  );
}

async function trimAssetCache(cache) {
  try {
    const keys = await cache.keys();
    if (keys.length > MAX_ASSET_ENTRIES) {
      await Promise.all(keys.slice(0, keys.length - MAX_ASSET_ENTRIES).map((k) => cache.delete(k)));
    }
  } catch {}
}

/** 写入 SW 壳缓存前将内联首屏数据的 fresh 置为 false，保证下次热开 0ms 秒显并同时触发后台 304 复验 */
async function markCachedShellStale(res) {
  try {
    const ct = res.headers.get("content-type") || "";
    if (!ct.includes("text/html")) return res;
    const text = await res.text();
    const patched = text.replace('"fresh":true,"data":', '"fresh":false,"data":');
    const headers = new Headers(res.headers);
    headers.delete("content-encoding");
    headers.delete("content-length");
    return new Response(patched, { status: res.status, statusText: res.statusText, headers });
  } catch {
    return res;
  }
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "CLEAR_SHELL_CACHE") {
    event.waitUntil(clearShellCaches());
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname === "/sw.js") return;

  // 1. 静态指纹产物与公开图标：跨版本持久 Cache-First（发版后 vendor-react / vendor-radix / PNG 零重下）
  if (url.pathname.startsWith("/assets/") || PUBLIC_PNG_RE.test(url.pathname) || url.pathname === "/manifest.json") {
    event.respondWith(
      caches.open(ASSET_CACHE_NAME).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res && res.ok && res.type === "basic") {
          cache.put(req, res.clone()).then(() => trimAssetCache(cache)).catch(() => {});
        }
        return res;
      })
    );
    return;
  }

  // 2. 已登录主页面外壳（/ 与 /calendar，排除 ?k= 口令登录跳转）：Stale-While-Revalidate 秒开
  if ((url.pathname === "/" || url.pathname === "/calendar") && !url.searchParams.has("k")) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cacheKey = url.pathname;
        const cached = await cache.match(cacheKey);
        const networkPromise = fetch(req)
          .then(async (res) => {
            if (res && res.ok) {
              if (res.headers.get("X-Mitok-App") === "1") {
                const storable = await markCachedShellStale(res.clone());
                await cache.put(cacheKey, storable);
              } else {
                // 登录态失效回落登录页：立即清空外壳缓存，防止下次仍吐旧壳
                await clearShellCaches();
              }
            }
            return res;
          })
          .catch(() => null);

        if (cached) {
          event.waitUntil(networkPromise);
          return cached;
        }
        const fresh = await networkPromise;
        return fresh || fetch(req);
      })
    );
  }
});
