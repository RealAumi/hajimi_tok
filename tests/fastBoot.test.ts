/**
 * Input: vitest、node:child_process/fs/net/os/path/url/zlib，deploy/remote-board/{snapshotOps,server}.mjs、server/aggregator.ts 与 src/lib/summaryCache.ts。
 * Output: 覆盖同源资产去除 crossorigin 且保持外链 CSS 不膨胀 HTML、轻量 Brotli GET /、单源 ETag 规范去重、远程 GET /api/calibrations 实时 liveQuota 叠加、本地 aggregator 自动刷盘更新周校准、以及早启动 fetch 不匹配自动中止测试。
 * Pos: 远程看板轻量高速首屏、Safari H2 复用与周剩实时同步专项测试套件（tests/fastBoot.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { createTelemetryService } from "../server/aggregator";
import { consumeBootSummaryFetch } from "../src/lib/summaryCache";

const children: ChildProcess[] = [];
const tmpDirs: string[] = [];

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => (typeof addr === "object" && addr ? resolve(addr.port) : reject(new Error("no port"))));
    });
    srv.on("error", reject);
  });
}

async function waitHealthz(baseUrl: string, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/healthz`);
      if (res.ok) return;
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error("remote server did not start in time");
}

afterEach(() => {
  while (children.length > 0) {
    const c = children.pop();
    try { c?.kill("SIGKILL"); } catch { /* ignore */ }
  }
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop();
    try { if (d) fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  if (typeof globalThis.window !== "undefined") {
    delete (globalThis.window as { __mitokBootFetch?: unknown }).__mitokBootFetch;
  }
});

describe("Lightweight fast boot, Safari H2 reuse & live weekly calibration sync", () => {
  it("optimizeAppHtml strips same-origin crossorigin while keeping CSS external (zero head bloat)", async () => {
    const snapOpsUrl = pathToFileURL(path.resolve("deploy/remote-board/snapshotOps.mjs")).href;
    const { optimizeAppHtml, extractEntryAssetUrls, overlayLiveCalibrations } = (await import(snapOpsUrl)) as {
      optimizeAppHtml: (raw: string) => string;
      extractEntryAssetUrls: (raw: string) => string[];
      overlayLiveCalibrations: (
        base: Record<string, { remainingPct: number; calibratedCostUsd: number; calibratedTokens: number; calibratedAt: string }>,
        snap: Record<string, unknown>,
        peerState: Record<string, unknown> | null,
        sourceParam?: string
      ) => Record<string, { remainingPct: number; calibratedCostUsd: number; calibratedTokens: number; calibratedAt: string }>;
    };

    const raw = `<!doctype html><html><head><title>MiTok</title><script type="module" crossorigin src="/assets/index-XYZ.js"></script><link rel="modulepreload" crossorigin href="/assets/vendor-react.js"><link rel="stylesheet" crossorigin href="/assets/index-ABC123.css"></head><body><div id="root"></div></body></html>`;
    const opt = optimizeAppHtml(raw);
    expect(opt).not.toContain("crossorigin");
    expect(opt).toContain('<script type="module" src="/assets/index-XYZ.js">');
    expect(opt).toContain('<link rel="modulepreload" href="/assets/vendor-react.js">');
    expect(opt).toContain('<link rel="stylesheet" href="/assets/index-ABC123.css">');
    expect(opt).not.toContain("<style>");
    expect(extractEntryAssetUrls(raw)).toEqual([
      "/assets/index-XYZ.js",
      "/assets/vendor-react.js",
      "/assets/index-ABC123.css",
    ]);

    const overlaid = overlayLiveCalibrations(
      {
        "pool:gemini:2026-12-06T00:46:14.000Z": {
          remainingPct: 92.2,
          calibratedCostUsd: 168.28,
          calibratedTokens: 438_160_161,
          calibratedAt: "2026-12-06T06:20:49.594Z",
        },
        "pool:gemini:2026-12-03T07:41:50.000Z": {
          remainingPct: 55.3,
          calibratedCostUsd: 966.3,
          calibratedTokens: 2_660_639_996,
          calibratedAt: "2026-12-05T16:45:42.716Z",
        },
      },
      {
        sources: [{ id: "t3:acct1", label: "主账号" }],
        summaries: {
          "all|7d|pool:gemini": {
            quotaWindow: { mode: "7d", windowStart: "2026-12-06T00:46:14.000Z", windowEnd: "2026-12-13T00:46:14.000Z", isIdleReset: false },
            totals: { estimatedCostUsd: 1650, totalTokens: 4_670_000_000 },
            liveQuota: {
              "pool:gemini": {
                remainingPct: 30.1,
                updatedAt: "2026-12-08T23:56:27.584Z",
                windowStart: "2026-12-06T00:46:14.000Z",
                poolCostUsdAtSample: 1649.17,
                poolTokensAtSample: 4_666_748_995,
              },
            },
          },
        },
      },
      null,
      "t3:acct1"
    );
    expect(overlaid["pool:gemini:2026-12-06T00:46:14.000Z"]?.remainingPct).toBe(30.1);
    expect(overlaid["pool:gemini:2026-12-06T00:46:14.000Z"]?.calibratedCostUsd).toBe(1649.17);
    expect(overlaid["pool:gemini:2026-12-03T07:41:50.000Z"]?.remainingPct).toBe(55.3);
  });

  it("consumeBootSummaryFetch aborts mismatched early boot fetch to free stalled H2 stream", () => {
    let aborted = 0;
    const prevWin = globalThis.window;
    (globalThis as unknown as { window: unknown }).window = {
      __mitokBootFetch: {
        qs: "source=all&cycle=7d&nodeLimit=60",
        etag: 'W/"abc"',
        abort: () => { aborted += 1; },
        promise: Promise.resolve(null),
      },
    };
    try {
      expect(consumeBootSummaryFetch("source=all&cycle=prev-7d&nodeLimit=60")).toBeNull();
      expect(aborted).toBe(1);
    } finally {
      (globalThis as unknown as { window: unknown }).window = prevWin;
    }
  });

  it("remote server serves lightweight Brotli GET /, deduplicates single-source ETag, and overlays liveQuota on /api/calibrations", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-fast-"));
    tmpDirs.push(tmp);
    const distDir = path.join(tmp, "dist");
    fs.mkdirSync(path.join(distDir, "assets"), { recursive: true });
    fs.writeFileSync(path.join(distDir, "assets", "index-TEST1.css"), ".mitok-ext{display:block}".repeat(400), "utf8");
    fs.writeFileSync(
      path.join(distDir, "index.html"),
      `<!doctype html><html><head><title>MiTok</title><script type="module" crossorigin src="/assets/index-TEST1.js"></script><link rel="stylesheet" crossorigin href="/assets/index-TEST1.css"></head><body><div id="root"></div></body></html>`,
      "utf8"
    );
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, [path.resolve("deploy/remote-board/server.mjs")], {
      env: {
        ...process.env,
        PORT: String(port),
        HOST: "127.0.0.1",
        DIST_DIR: distDir,
        SNAPSHOT_FILE: path.join(tmp, "snapshot-full.json.gz"),
        VIEW_PASSWORD: "fast-boot-view-pass",
        PUSH_TOKEN: "fast-boot-push-tok",
        COOKIE_SECRET: "fast-boot-cookie-sec",
      },
      stdio: "ignore",
    });
    children.push(child);
    await waitHealthz(baseUrl);

    const viewGem = {
      totals: { totalTokens: 4_670_000_000, cacheHitRate: 0.96, outputTokens: 25_000_000, estimatedCostUsd: 1650, callCount: 12 },
      quotaWindow: { mode: "7d", windowStart: "2026-12-06T00:46:14.000Z", windowEnd: "2026-12-13T00:46:14.000Z", isIdleReset: false },
      liveQuota: {
        "pool:gemini": {
          remainingPct: 30.1,
          updatedAt: "2026-12-08T23:56:27.584Z",
          windowStart: "2026-12-06T00:46:14.000Z",
          poolCostUsdAtSample: 1649.17,
          poolTokensAtSample: 4_666_748_995,
        },
      },
      callTimeline: [],
      dailyTrend: [],
      byModel: [],
      byWorkspace: [],
      conversations: [],
    };
    const pushRes = await fetch(`${baseUrl}/api/push`, {
      method: "POST",
      headers: { "X-Push-Token": "fast-boot-push-tok", "Content-Type": "application/json", "Content-Encoding": "gzip" },
      body: zlib.gzipSync(JSON.stringify({
        revision: "rev-fast-1",
        syncedAt: new Date().toISOString(),
        sources: [{ id: "t3:acct1", label: "主账号" }],
        calibrations: {
          all: {
            calibrations: {
              "pool:gemini:2026-12-06T00:46:14.000Z": {
                remainingPct: 92.2,
                calibratedCostUsd: 168.28,
                calibratedTokens: 438_160_161,
                calibratedAt: "2026-12-06T06:20:49.594Z",
              },
            },
            initialized: true,
          },
        },
        summaries: { "all|7d|": viewGem, "all|7d|pool:gemini": viewGem },
      })),
    });
    expect(pushRes.status).toBe(200);

    const login = await fetch(`${baseUrl}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "fast-boot-view-pass" }),
    });
    const authCookie = (login.headers.get("set-cookie") || "").split(";")[0];

    const pageRes = await fetch(`${baseUrl}/`, {
      headers: { Cookie: authCookie, "Accept-Encoding": "br, gzip" },
    });
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get("content-encoding")).toBe("br");
    const html = await pageRes.text();
    expect(html.length).toBeLessThan(4096);
    expect(html).not.toContain("<style>");
    expect(html).not.toContain("__mitokInlineSummary");
    expect(html).toContain('<link rel="stylesheet" href="/assets/index-TEST1.css">');
    expect(html).not.toContain('crossorigin src="/assets/');
    expect(html).toContain('crossorigin="use-credentials"');

    // /sw.js 注入了入口静态资源预热清单且无未替换占位符
    const swText = await (await fetch(`${baseUrl}/sw.js`)).text();
    expect(swText).not.toContain("__MITOK_BUILD_ID__");
    expect(swText).not.toContain("__MITOK_PRECACHE_ASSETS__");
    expect(swText).toContain('"/assets/index-TEST1.js"');
    expect(swText).toContain('"/assets/index-TEST1.css"');

    // 单源下 source=all 与 source=t3:acct1 共享同一 ETag（缓存去重）
    const sumAll = await fetch(`${baseUrl}/api/summary?source=all&cycle=7d&model=pool%3Agemini&nodeLimit=60`, { headers: { Cookie: authCookie } });
    const sumSingle = await fetch(`${baseUrl}/api/summary?source=t3%3Aacct1&cycle=7d&model=pool%3Agemini&nodeLimit=60`, { headers: { Cookie: authCookie } });
    expect(sumAll.status).toBe(200);
    expect(sumSingle.status).toBe(200);
    expect(sumSingle.headers.get("etag")).toBe(sumAll.headers.get("etag"));

    // 远程 /api/calibrations 实时叠加 liveQuota（30.1% 覆盖 92.2%）
    const calRes = await fetch(`${baseUrl}/api/calibrations?source=t3%3Aacct1`, { headers: { Cookie: authCookie } });
    const calJson = (await calRes.json()) as { calibrations: Record<string, { remainingPct: number }>; readOnly: boolean };
    expect(calJson.readOnly).toBe(true);
    expect(calJson.calibrations["pool:gemini:2026-12-06T00:46:14.000Z"]?.remainingPct).toBe(30.1);
  });

  it("local aggregator auto-persists fresher liveQuota into initialized calibrations.json without clobbering newer manual edits", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-cal-auto-"));
    tmpDirs.push(dir);
    const convDir = path.join(dir, "brain", "conv-1", ".system_generated", "logs");
    fs.mkdirSync(convDir, { recursive: true });
    fs.writeFileSync(
      path.join(convDir, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: "2026-12-06T01:00:00Z", content: "changed setting `Model Selection` from None to Gemini 4 Neon (High)." }),
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-12-06T01:01:00Z", input_tokens: 1000, cache_read_tokens: 9000, output_tokens: 500 }),
      ].join("\n"),
      "utf8"
    );
    const resetsPath = path.join(dir, "resets.json");
    fs.writeFileSync(resetsPath, JSON.stringify([{ id: "r1", timestamp: "2026-12-06T00:46:14.000Z", pool: "gemini", note: "" }]), "utf8");
    const calsPath = path.join(dir, "calibrations.json");
    fs.writeFileSync(
      calsPath,
      JSON.stringify({
        "pool:gemini:2026-12-06T00:46:14.000Z": {
          remainingPct: 92.2,
          calibratedCostUsd: 0.01,
          calibratedTokens: 1000,
          calibratedAt: "2026-12-06T02:00:00.000Z",
        },
      }),
      "utf8"
    );
    const livePath = path.join(dir, "live-quota.json");
    fs.writeFileSync(
      livePath,
      JSON.stringify({
        updatedAt: "2026-12-08T23:56:27.584Z",
        pools: {
          "pool:gemini": {
            remainingPct: 30.1,
            resetTime: "2026-12-13T00:46:14Z",
            updatedAt: "2026-12-08T23:56:27.584Z",
          },
        },
      }),
      "utf8"
    );

    const svc = createTelemetryService(dir, undefined, {
      isolated: true,
      resetsPath,
      calibrationsPath: calsPath,
      liveQuotaPath: livePath,
      useEnvAnchors: false,
    });
    svc.getSummary({ cycle: "7d", model: "pool:gemini", nowMs: Date.parse("2026-12-09T00:00:00.000Z") });
    const saved = JSON.parse(fs.readFileSync(calsPath, "utf8")) as Record<string, { remainingPct: number }>;
    expect(saved["pool:gemini:2026-12-06T00:46:14.000Z"]?.remainingPct).toBe(30.1);
  });
});
