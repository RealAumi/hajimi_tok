/**
 * Input: 浏览器 Service Worker 生命周期事件、CacheStorage API 与服务端注入的 __MITOK_BUILD_ID__ 构建指纹。
 * Output: 为 MiTok 远程看板提供 App Shell 秒开（Stale-While-Revalidate）与静态指纹资源 Cache-First 缓存，绝不缓存 /api/* 隐私接口。
 * Pos: 远程只读看板前端离线壳 Service Worker（deploy/remote-board/sw.js），消除手机端重复打开时的跨洋 HTML 白屏等待。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
const CACHE_PREFIX = "mitok-shell-";
const HISTORY_CACHE_PREFIX = "mitok-history-";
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

  // 1. 静态指纹产物与图标：Cache-First（0ms 命中本地盘）
  if (url.pathname.startsWith("/assets/") || PUBLIC_PNG_RE.test(url.pathname) || url.pathname === "/manifest.json") {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res && res.ok && res.type === "basic") {
          cache.put(req, res.clone()).catch(() => {});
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
                await cache.put(cacheKey, res.clone());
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
