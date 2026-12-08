/**
 * Input: vitest、node:child_process/fs/os/path/url，scripts/remote-push.mjs、deploy/remote-board/{snapshotOps,peerMerge,server}.mjs 与 src/lib/summaryCache.ts。
 * Output: 覆盖按池全量历史窗口提取、单视图独立指纹防 60s delta 误杀缓存与 304 复用、严格 nodeLimit 裁剪、出网与推送死字段瘦身、`/api/family` ETag/304、副机步时间戳 WeakMap 预索引 O(1) 剪枝，以及前端环回源判定、CacheStorage 持久历史缓存与下拉预热在途合并回归测试。
 * Pos: 历史周期完整性、载荷瘦身与切换加速专项测试套件（tests/historyPerf.test.ts）。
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
import { parseSummaryQuery } from "../server/app";
import { createPersistentScanCache, internStepRecords } from "../server/scanCache";
import {
  buildSummaryQueryString,
  clearPersistentSummaryCache,
  createSummaryViewCache,
  HISTORY_CACHE_NAME,
  isLoopbackOrigin,
  isSealedHistoricalCycle,
  pickPrefetchHistoryCycles,
  readPersistentSummary,
  writePersistentSummary,
} from "../src/lib/summaryCache";
import type { DashboardSummaryPayload } from "../src/types/telemetry";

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
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/api/healthz`);
      if (res.ok) return;
    } catch {
      /* 等待启动 */
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error("remote-board healthz timeout");
}

function makeMinimalSummary(cycle: string, totalTokens: number, winStart?: string, winEnd?: string): DashboardSummaryPayload {
  return {
    generatedAt: "2026-12-06T03:00:00.000Z",
    health: {
      dataDir: "",
      exists: true,
      summaryDbAvailable: true,
      conversationDbCount: 1,
      transcriptCount: 1,
      scanDurationMs: 1,
      scannedAt: "2026-12-06T03:00:00.000Z",
      sqliteReadMode: "wal-readonly",
      warnings: [],
    },
    totals: {
      conversationCount: 1,
      subagentCount: 0,
      callCount: 1,
      inputTokens: totalTokens,
      cacheReadTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      responseTokens: 0,
      totalTokens,
      cacheHitRate: 0,
      estimatedCostUsd: 1,
      cacheSavedUsd: 0,
    },
    byModel: [],
    byWorkspace: [],
    dailyTrend: [],
    callTimeline: [],
    conversations: [],
    availableModels: [],
    availableWorkspaces: [],
    quotaWindow: {
      mode: cycle as DashboardSummaryPayload["quotaWindow"] extends { mode: infer M } ? M : never,
      label: cycle,
      ...(winStart ? { windowStart: winStart } : {}),
      ...(winEnd ? { windowEnd: winEnd } : {}),
      resetsInMs: 0,
    },
  } as unknown as DashboardSummaryPayload;
}

describe("remote-push collectPoolHistoricalWindows", () => {
  it("extracts all non-current window keys per pool with dedupe and cap", async () => {
    const mod = (await import(pathToFileURL(path.resolve("scripts/remote-push.mjs")).href)) as {
      collectPoolHistoricalWindows: (s: unknown, maxPerPool?: number) => string[];
    };
    const cycles = [
      { key: "7d", isCurrent: true },
      { key: "window:1796283710000:1796517974000", isCurrent: false },
      { key: "window:1796283710000:1796517974000", isCurrent: false },
      { key: "window:1796113085000:1796283710000", isCurrent: false },
      { key: "prev-7d", isCurrent: false },
      { key: "window:1795676688000:1796105247000", isCurrent: false },
    ];
    expect(mod.collectPoolHistoricalWindows({ quotaWindow: { available7dCycles: cycles } }, 16)).toEqual([
      "window:1796283710000:1796517974000",
      "window:1796113085000:1796283710000",
      "window:1795676688000:1796105247000",
    ]);
    expect(mod.collectPoolHistoricalWindows({ quotaWindow: { available7dCycles: cycles } }, 2)).toEqual([
      "window:1796283710000:1796517974000",
      "window:1796113085000:1796283710000",
    ]);
  });
});

describe("snapshotOps per-view revisions and peerMerge pre-indexed pruning", () => {
  it("keeps untouched historical viewRev stable across 7d delta pushes and full re-pushes", async () => {
    const ops = (await import(pathToFileURL(path.resolve("deploy/remote-board/snapshotOps.mjs")).href)) as {
      parseSealedWindowBounds: (c: string, nowMs?: number) => { startMs: number; endMs: number; isSealed: boolean };
      resolveSummaryViewKey: (s: Record<string, unknown>, src: string, cyc: string, mod: string) => string | null;
      stampFullViewRevs: (snap: Record<string, unknown>) => Record<string, unknown>;
      applyDeltaSnapshot: (prev: Record<string, unknown>, delta: Record<string, unknown>) => { ok: boolean; snapshot?: Record<string, unknown> };
      getPeerConvIndex: (c: Record<string, unknown>) => { minTs: number; maxTs: number; steps: Array<{ _ts: number }> };
    };

    const nowMs = Date.parse("2026-12-06T03:00:00.000Z");
    const histKey = "window:1795676688000:1796105247000";
    expect(ops.parseSealedWindowBounds(histKey, nowMs).isSealed).toBe(true);
    expect(ops.parseSealedWindowBounds("7d", nowMs).isSealed).toBe(false);
    expect(ops.parseSealedWindowBounds(`window:${nowMs - 3600_000}:${nowMs + 3600_000}`, nowMs).isSealed).toBe(false);

    const histView = makeMinimalSummary(histKey, 9_000_000, "2026-11-26T07:04:48.000Z", "2026-12-01T06:07:27.000Z");
    const curView = makeMinimalSummary("7d", 1_000_000, "2026-12-06T00:46:14.000Z", "2026-12-13T00:46:14.000Z");
    const snap1 = ops.stampFullViewRevs({
      revision: "rev-1",
      syncedAt: "2026-12-06T03:00:00.000Z",
      sources: [{ id: "t3:minyi_anti" }],
      summaries: {
        "all|7d|": curView,
        [`all|${histKey}|pool:gemini`]: histView,
      },
    }) as { viewRevs: Record<string, string> };

    expect(ops.resolveSummaryViewKey(
      { "all|7d|": curView, [`all|${histKey}|pool:gemini`]: histView },
      "t3:minyi_anti",
      histKey,
      "pool:gemini"
    )).toBe(`all|${histKey}|pool:gemini`);

    const deltaApplied = ops.applyDeltaSnapshot(snap1, {
      baseRevision: "rev-1",
      nextRevision: "rev-2",
      syncedAt: "2026-12-06T03:01:00.000Z",
      viewPatches: {
        "all|7d|": { mode: "full", data: makeMinimalSummary("7d", 2_500_000) },
      },
    });
    expect(deltaApplied.ok).toBe(true);
    const revs2 = (deltaApplied.snapshot as { viewRevs: Record<string, string> }).viewRevs;
    expect(revs2[`all|${histKey}|pool:gemini`]).toBe(snap1.viewRevs[`all|${histKey}|pool:gemini`]);
    expect(revs2["all|7d|"]).not.toBe(snap1.viewRevs["all|7d|"]);

    // Full re-push with different health.dataDir label still keeps exact same historical viewRev
    const snapRePush = ops.stampFullViewRevs({
      revision: "rev-full-new",
      syncedAt: "2026-12-06T04:00:00.000Z",
      sources: [{ id: "t3:minyi_anti" }],
      summaries: {
        [`all|${histKey}|pool:gemini`]: { ...histView, health: { ...histView.health, dataDir: "远程只读镜像 · 同步于 12:00:00" } },
      },
    }) as { viewRevs: Record<string, string> };
    expect(snapRePush.viewRevs[`all|${histKey}|pool:gemini`]).toBe(snap1.viewRevs[`all|${histKey}|pool:gemini`]);

    // WeakMap peer conv index does not mutate original conv JSON
    const rawConv = {
      conversationId: "c-peer",
      steps: [
        { timestamp: "2026-11-28T01:00:00.000Z", totalTokens: 100 },
        { timestamp: "2026-11-29T01:00:00.000Z", totalTokens: 200 },
      ],
    };
    const beforeJson = JSON.stringify(rawConv);
    const idx1 = ops.getPeerConvIndex(rawConv);
    const idx2 = ops.getPeerConvIndex(rawConv);
    expect(idx1).toBe(idx2);
    expect(idx1.minTs).toBe(Date.parse("2026-11-28T01:00:00.000Z"));
    expect(idx1.maxTs).toBe(Date.parse("2026-11-29T01:00:00.000Z"));
    expect(JSON.stringify(rawConv)).toBe(beforeJson);
  });

  it("prunes out-of-window peer conversations while accurately merging in-window steps", async () => {
    const pm = (await import(pathToFileURL(path.resolve("deploy/remote-board/peerMerge.mjs")).href)) as {
      mergePeerLedgersIntoSummary: (base: unknown, peerState: unknown, opts?: Record<string, unknown>) => {
        totals: { totalTokens: number; callCount: number };
        conversations: Array<{ conversationId: string }>;
      };
    };
    const baseView = {
      ...makeMinimalSummary("window:1795676688000:1796105247000", 1000, "2026-11-26T07:04:48.000Z", "2026-12-01T06:07:27.000Z"),
      sources: [{ id: "t3:main", label: "Main", accountKey: "acct-1" }],
    };
    const peerState = {
      revision: "p1",
      peers: {
        office: {
          peerId: "office",
          label: "Office",
          syncedAt: "2026-12-06T02:00:00.000Z",
          accounts: [
            {
              sourceId: "s1",
              accountKey: "acct-1",
              conversations: [
                {
                  conversationId: "before-win",
                  primaryModel: "Gemini 4 Neon",
                  steps: [{ timestamp: "2026-11-20T00:00:00.000Z", modelName: "Gemini 4 Neon", inputTokens: 5000, cacheReadTokens: 0, outputTokens: 0, totalTokens: 5000 }],
                },
                {
                  conversationId: "in-win",
                  primaryModel: "Gemini 4 Neon",
                  steps: [{ timestamp: "2026-11-28T10:00:00.000Z", modelName: "Gemini 4 Neon", inputTokens: 4000, cacheReadTokens: 0, outputTokens: 0, totalTokens: 4000 }],
                },
                {
                  conversationId: "after-win",
                  primaryModel: "Gemini 4 Neon",
                  steps: [{ timestamp: "2026-12-05T10:00:00.000Z", modelName: "Gemini 4 Neon", inputTokens: 9000, cacheReadTokens: 0, outputTokens: 0, totalTokens: 9000 }],
                },
              ],
            },
          ],
        },
      },
    };
    const merged = pm.mergePeerLedgersIntoSummary(baseView, peerState, { sourceParam: "all", model: "pool:gemini" });
    expect(merged.totals.totalTokens).toBe(5000);
    expect(merged.conversations.map((c) => c.conversationId)).toEqual(["in-win"]);
  });
});

describe("remote-board server sealed history ETag stability across 7d delta pushes", () => {
  const procs: ChildProcess[] = [];
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const p of procs.splice(0)) p.kill("SIGTERM");
    for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("serves exact historical pool view and returns 304 after unrelated 7d delta updates", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-hist-srv-"));
    tmpDirs.push(dir);
    const distDir = path.join(dir, "dist");
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, "index.html"), "<!doctype html><title>MiTok</title><body></body>");
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, [path.resolve("deploy/remote-board/server.mjs")], {
      env: {
        ...process.env,
        PORT: String(port),
        HOST: "127.0.0.1",
        VIEW_PASSWORD: "test-pass-hist",
        PUSH_TOKEN: "test-push-hist",
        DIST_DIR: distDir,
        SNAPSHOT_FILE: path.join(dir, "snapshot.json.gz"),
      },
      stdio: "ignore",
    });
    procs.push(child);
    await waitHealthz(baseUrl);

    const histCycle = "window:1795676688000:1796105247000";
    const fullPayload = {
      mode: "full",
      schemaVersion: 2,
      revision: "rev-init",
      syncedAt: "2026-12-06T03:00:00.000Z",
      sources: [{ id: "t3:minyi_anti", label: "Main", kind: "t3" }],
      sourcesByFilter: {},
      resets: { all: { resets: [] } },
      calibrations: { all: { calibrations: {}, initialized: true } },
      health: { all: { dataDir: "", exists: true } },
      summaries: {
        "all|7d|": makeMinimalSummary("7d", 100, "2026-12-06T00:46:14.000Z", "2026-12-13T00:46:14.000Z"),
        "all|7d|pool:gemini": makeMinimalSummary("7d", 100, "2026-12-06T00:46:14.000Z", "2026-12-13T00:46:14.000Z"),
        [`all|${histCycle}|pool:gemini`]: makeMinimalSummary(histCycle, 4_920_000, "2026-11-26T07:04:48.000Z", "2026-12-01T06:07:27.000Z"),
      },
    };
    const pushRes = await fetch(`${baseUrl}/api/push`, {
      method: "POST",
      headers: { "X-Push-Token": "test-push-hist", "Content-Type": "application/json", "Content-Encoding": "gzip" },
      body: zlib.gzipSync(JSON.stringify(fullPayload)),
    });
    expect(pushRes.status).toBe(200);

    const loginRes = await fetch(`${baseUrl}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "test-pass-hist" }),
    });
    const cookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];

    const histUrl = `${baseUrl}/api/summary?source=t3%3Aminyi_anti&cycle=${encodeURIComponent(histCycle)}&model=pool%3Agemini&nodeLimit=150`;
    const curUrl = `${baseUrl}/api/summary?source=t3%3Aminyi_anti&cycle=7d&model=pool%3Agemini&nodeLimit=150`;

    const rHist1 = await fetch(histUrl, { headers: { Cookie: cookie } });
    expect(rHist1.status).toBe(200);
    const histEtag = rHist1.headers.get("etag") || "";
    const histBody = (await rHist1.json()) as DashboardSummaryPayload;
    expect(histBody.totals.totalTokens).toBe(4_920_000);

    const rCur1 = await fetch(curUrl, { headers: { Cookie: cookie } });
    const curEtag = rCur1.headers.get("etag") || "";

    // Push a 60s delta that ONLY updates 7d
    const deltaRes = await fetch(`${baseUrl}/api/push`, {
      method: "POST",
      headers: { "X-Push-Token": "test-push-hist", "Content-Type": "application/json", "Content-Encoding": "gzip" },
      body: zlib.gzipSync(JSON.stringify({
        mode: "delta",
        baseRevision: "rev-init",
        nextRevision: "rev-60s",
        syncedAt: "2026-12-06T03:01:00.000Z",
        viewPatches: {
          "all|7d|": { mode: "full", data: makeMinimalSummary("7d", 250, "2026-12-06T00:46:14.000Z", "2026-12-13T00:46:14.000Z") },
          "all|7d|pool:gemini": { mode: "full", data: makeMinimalSummary("7d", 250, "2026-12-06T00:46:14.000Z", "2026-12-13T00:46:14.000Z") },
        },
      })),
    });
    expect(deltaRes.status).toBe(200);

    // Sealed historical view MUST still hit 304, while 7d MUST return fresh 200
    const rHist2 = await fetch(histUrl, { headers: { Cookie: cookie, "If-None-Match": histEtag } });
    expect(rHist2.status).toBe(304);

    const rCur2 = await fetch(curUrl, { headers: { Cookie: cookie, "If-None-Match": curEtag } });
    expect(rCur2.status).toBe(200);
    expect(((await rCur2.json()) as DashboardSummaryPayload).totals.totalTokens).toBe(250);
  });
});

describe("frontend summaryCache persistent storage and prefetch coalescing", () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, "window", { value: originalWindow, configurable: true, writable: true });
    }
  });

  function installMockCaches() {
    const stores = new Map<string, Map<string, Response>>();
    const cacheStorage = {
      async open(name: string) {
        let map = stores.get(name);
        if (!map) {
          map = new Map();
          stores.set(name, map);
        }
        return {
          async match(req: string | Request) {
            const k = typeof req === "string" ? req : req.url;
            const res = map!.get(k);
            return res ? res.clone() : undefined;
          },
          async put(req: string | Request, res: Response) {
            const k = typeof req === "string" ? req : req.url;
            map!.set(k, res.clone());
          },
          async delete(req: string | Request) {
            const k = typeof req === "string" ? req : req.url;
            return map!.delete(k);
          },
          async keys() {
            return [...map!.keys()].map((u) => new Request(u));
          },
        };
      },
      async delete(name: string) {
        return stores.delete(name);
      },
      async keys() {
        return [...stores.keys()];
      },
    };
    Object.defineProperty(globalThis, "window", {
      value: { location: { origin: "https://mitok.example" }, caches: cacheStorage },
      configurable: true,
      writable: true,
    });
    return stores;
  }

  it("persists sealed history across cache instances, coalesces in-flight prefetches, and clears on 401", async () => {
    const stores = installMockCaches();
    const histCycle = "window:1795676688000:1796105247000";
    expect(isSealedHistoricalCycle(histCycle, Date.parse("2026-12-06T03:00:00.000Z"))).toBe(true);
    expect(isSealedHistoricalCycle("7d", Date.parse("2026-12-06T03:00:00.000Z"))).toBe(false);
    expect(buildSummaryQueryString({ source: "all", cycle: histCycle, workspace: "", model: "pool:gemini", nodeLimit: "150" }))
      .toBe(`source=all&cycle=${encodeURIComponent(histCycle)}&model=pool%3Agemini&nodeLimit=150`);
    expect(
      pickPrefetchHistoryCycles(
        [
          { key: "7d", startMs: 3, endMs: 4, totalTokens: 1, isCurrent: true },
          { key: "window:10:20", startMs: 10, endMs: 20, totalTokens: 2, isCurrent: false },
          { key: "window:5:10", startMs: 5, endMs: 10, totalTokens: 3, isCurrent: false },
          { key: "window:1:5", startMs: 1, endMs: 5, totalTokens: 4, isCurrent: false },
        ],
        "7d",
        2
      )
    ).toEqual(["window:10:20", "window:5:10"]);

    const payload = makeMinimalSummary(histCycle, 7_777_000);
    await writePersistentSummary("k1", payload, 'W/"abc"');
    const diskRead = await readPersistentSummary("k1");
    expect(diskRead?.data.totals.totalTokens).toBe(7_777_000);
    expect(diskRead?.etag).toBe('W/"abc"');

    // Fresh cache instance hydrates from CacheStorage with zero network fetch
    const cacheA = createSummaryViewCache(32);
    const hydrated = await cacheA.hydrateFromDisk("k1", histCycle);
    expect(hydrated?.data.totals.totalTokens).toBe(7_777_000);
    expect(cacheA.get("k1")?.etag).toBe('W/"abc"');

    // In-flight prefetch coalescing avoids duplicate HTTP fetches
    let fetchCount = 0;
    let releaseFetch!: () => void;
    const gate = new Promise<void>((r) => { releaseFetch = r; });
    const mockFetch = (async () => {
      fetchCount += 1;
      await gate;
      return new Response(JSON.stringify(makeMinimalSummary("window:10:20", 888)), {
        status: 200,
        headers: { "Content-Type": "application/json", ETag: 'W/"p2"' },
      });
    }) as unknown as typeof fetch;

    const cacheB = createSummaryViewCache(32);
    cacheB.prefetch(
      "k2",
      { source: "all", cycle: "window:10:20", workspace: "", model: "pool:gemini", nodeLimit: "150" },
      true,
      undefined,
      mockFetch
    );
    const pending = cacheB.awaitInFlight("k2");
    expect(pending).not.toBeNull();
    releaseFetch();
    const resolved = await pending;
    expect(fetchCount).toBe(1);
    expect(resolved?.data.totals.totalTokens).toBe(888);
    expect(resolved?.etag).toBe('W/"p2"');

    // 401 cleanup wipes persisted history cache
    await clearPersistentSummaryCache();
    expect(stores.has(HISTORY_CACHE_NAME)).toBe(false);
  });
});

describe("per-peer isolated view (local aggregator + remote-board server)", () => {
  const procs: ChildProcess[] = [];
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const p of procs.splice(0)) p.kill("SIGTERM");
    for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("filters local summary by peerId without mutating cycle window or leaking redundant split", () => {
    expect(parseSummaryQuery(new URL("http://127.0.0.1:4318/api/summary?cycle=7d&peer=office-mac")).peer).toBe("office-mac");
    expect(parseSummaryQuery(new URL("http://127.0.0.1:4318/api/summary?cycle=7d&peer=all")).peer).toBeUndefined();

    const nowMs = Date.parse("2026-12-07T15:00:00.000Z");
    const mkStep = (ts: string, tok: number, out: number) => ({
      callIndex: 0, stepIndex: 1, timestamp: ts, modelName: "Gemini 4 Neon", modelId: "MODEL_PLACEHOLDER_M26",
      inputTokens: tok - out, cacheReadTokens: 0, outputTokens: out, thinkingTokens: 0, responseTokens: out,
      totalTokens: tok, contextUsed: tok - out, contextLimit: 1_000_000, cacheHitRate: 0,
      estimatedCostUsd: tok / 1e6, cacheSavedUsd: 0, latencyMs: 2000, ttftMs: 200, outputTps: out / 2, streamingTps: out / 2,
      dataSource: "hybrid" as const, toolNames: [],
    });
    const mkConv = (id: string, ts: string, tok: number, peerId?: string) => ({
      conversationId: id, title: id, firstPromptPreview: "", workspaceUri: "", workspaceName: peerId || "local",
      workspacePath: "", parentConversationId: "", nestingDepth: 0, agentName: "", archived: false, status: "IDLE",
      createdAt: ts, lastModifiedAt: ts, models: ["Gemini 4 Neon"], primaryModel: "Gemini 4 Neon",
      callCount: 1, stepCount: 1, subagentCount: 0, inputTokens: tok - 100, cacheReadTokens: 0, outputTokens: 100, thinkingTokens: 0,
      responseTokens: 100, totalTokens: tok, cacheHitRate: 0, peakContextUsed: tok - 100, latestContextUsed: tok - 100,
      contextLimit: 1_000_000, totalLatencyMs: 2000, estimatedCostUsd: tok / 1e6, cacheSavedUsd: 0,
      steps: [mkStep(ts, tok, 100)], toolUsageCounts: {}, ...(peerId ? { peerId } : {}),
    });

    const svc = createTelemetryService(undefined, undefined, {
      isolated: true,
      scanner: {
        scan: () => ({
          version: 1,
          health: {
            dataDir: "test", exists: true, summaryDbAvailable: true, conversationDbCount: 3, transcriptCount: 3,
            scanDurationMs: 1, scannedAt: "2026-12-07T15:00:00.000Z", sqliteReadMode: "wal-readonly" as const, warnings: [],
          },
          conversations: [
            mkConv("c-local", "2026-12-07T10:30:00.000Z", 10_000),
            mkConv("c-mac", "2026-12-07T11:00:00.000Z", 20_000, "office-mac"),
            mkConv("c-win", "2026-12-07T12:00:00.000Z", 5_000, "peer-2"),
          ],
        }),
      },
    });

    const all = svc.getSummary({ cycle: "7d", nowMs });
    expect(all.totals.totalTokens).toBe(35_000);
    expect(all.totals.peerTotalTokens).toBe(25_000);

    const macOnly = svc.getSummary({ cycle: "7d", peer: "office-mac", nowMs });
    expect(macOnly.totals.totalTokens).toBe(20_000);
    expect(macOnly.conversations.map((c) => c.conversationId)).toEqual(["c-mac"]);
    expect(macOnly.totals.peerTotalTokens).toBeUndefined();
    expect(macOnly.quotaWindow?.active7dTokens).toBe(20_000);
    expect(macOnly.quotaWindow?.active5hTokens).toBe(20_000);

    const winOnly = svc.getSummary({ cycle: "7d", peer: "peer-2", nowMs });
    expect(winOnly.totals.totalTokens).toBe(5_000);
    expect(winOnly.conversations.map((c) => c.conversationId)).toEqual(["c-win"]);
  });

  it("isolates a single peer on remote-board server with exact TPS, totals, and full peerStatuses preserved", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-peer-scope-"));
    tmpDirs.push(dir);
    const distDir = path.join(dir, "dist");
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, "index.html"), "<!doctype html><title>MiTok</title><body></body>");
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, [path.resolve("deploy/remote-board/server.mjs")], {
      env: {
        ...process.env,
        PORT: String(port),
        HOST: "127.0.0.1",
        VIEW_PASSWORD: "peer-scope-pass",
        PUSH_TOKEN: "peer-scope-push",
        DIST_DIR: distDir,
        SNAPSHOT_FILE: path.join(dir, "snapshot.json.gz"),
      },
      stdio: "ignore",
    });
    procs.push(child);
    await waitHealthz(baseUrl);

    const fullPayload = {
      mode: "full",
      schemaVersion: 2,
      revision: "rev-p1",
      syncedAt: "2026-12-07T15:00:00.000Z",
      sources: [{ id: "t3:minyi_anti", label: "Main", kind: "t3", accountKey: "acct-shared" }],
      sourcesByFilter: {},
      resets: { all: { resets: [] } },
      calibrations: { all: { calibrations: {}, initialized: true } },
      health: { all: { dataDir: "", exists: true } },
      summaries: {
        "all|7d|": {
          ...makeMinimalSummary("7d", 100_000, "2026-12-06T00:46:14.000Z", "2026-12-13T00:46:14.000Z"),
          availableModels: ["Gemini 4 Neon", "Claude Opus 4.6"],
          sources: [{ id: "t3:minyi_anti", label: "Main", kind: "t3", accountKey: "acct-shared" }],
        },
      },
    };
    const pSnap = await fetch(`${baseUrl}/api/push`, {
      method: "POST",
      headers: { "X-Push-Token": "peer-scope-push", "Content-Type": "application/json", "Content-Encoding": "gzip" },
      body: zlib.gzipSync(JSON.stringify(fullPayload)),
    });
    expect(pSnap.status).toBe(200);

    const pushPeer = async (peerId: string, label: string, convId: string, tok: number, out: number, latMs: number) => {
      const res = await fetch(`${baseUrl}/api/peer-ledger`, {
        method: "POST",
        headers: { "X-Push-Token": "peer-scope-push", "Content-Type": "application/json" },
        body: JSON.stringify({
          peerId,
          label,
          revision: `r-${peerId}`,
          syncedAt: "2026-12-07T15:00:00.000Z",
          accounts: [
            {
              sourceId: "native",
              label,
              accountKey: "acct-shared",
              conversations: [
                {
                  conversationId: convId,
                  title: `${label} 会话`,
                  primaryModel: "Gemini 4 Neon",
                  lastModifiedAt: "2026-12-07T12:00:00.000Z",
                  steps: [
                    {
                      callIndex: 0,
                      timestamp: "2026-12-07T12:00:00.000Z",
                      modelName: "Gemini 4 Neon",
                      inputTokens: tok - out,
                      cacheReadTokens: 0,
                      outputTokens: out,
                      totalTokens: tok,
                      estimatedCostUsd: 1.5,
                      latencyMs: latMs,
                    },
                  ],
                },
              ],
            },
          ],
        }),
      });
      expect(res.status).toBe(200);
    };
    await pushPeer("office-mac", "公司 Mac", "conv-mac", 60_000, 300, 3000);
    await pushPeer("peer-2", "副机 windows", "conv-win", 15_000, 120, 2000);

    const login = await fetch(`${baseUrl}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "peer-scope-pass" }),
    });
    const cookie = (login.headers.get("set-cookie") || "").split(";")[0];

    const rMac = await fetch(`${baseUrl}/api/summary?source=t3%3Aminyi_anti&cycle=7d&peer=office-mac`, { headers: { Cookie: cookie } });
    expect(rMac.status).toBe(200);
    const macBody = (await rMac.json()) as DashboardSummaryPayload;
    expect(macBody.totals.totalTokens).toBe(60_000);
    expect(macBody.totals.avgOutputTps).toBe(100);
    expect(macBody.totals.peerTotalTokens).toBeUndefined();
    expect(macBody.conversations.map((c) => c.conversationId)).toEqual(["conv-mac"]);
    expect(macBody.peerStatuses?.map((p) => p.peerId)).toEqual(["office-mac", "peer-2"]);
    expect(macBody.availableModels).toContain("Claude Opus 4.6");

    const rWin = await fetch(`${baseUrl}/api/summary?source=t3%3Aminyi_anti&cycle=7d&peer=peer-2`, { headers: { Cookie: cookie } });
    expect(rWin.status).toBe(200);
    const winBody = (await rWin.json()) as DashboardSummaryPayload;
    expect(winBody.totals.totalTokens).toBe(15_000);
    expect(winBody.totals.avgOutputTps).toBe(60);
    expect(winBody.conversations.map((c) => c.conversationId)).toEqual(["conv-win"]);
    expect(rWin.headers.get("etag")).not.toBe(rMac.headers.get("etag"));
    // 回归：出网载荷已剥离零引用死字段，且未配置 /api/family 支持快路径 ETag + 304
    expect("firstPromptPreview" in (winBody.conversations[0] as unknown as Record<string, unknown>)).toBe(false);
    expect("cumulativeTokens" in (winBody.callTimeline[0] as unknown as Record<string, unknown>)).toBe(false);
    const fam1 = await fetch(`${baseUrl}/api/family?cycle=7d`, { headers: { Cookie: cookie } });
    expect(fam1.status).toBe(200);
    const famEtag = fam1.headers.get("etag") || "";
    expect(famEtag).toContain("fam-empty");
    const fam2 = await fetch(`${baseUrl}/api/family?cycle=7d`, {
      headers: { Cookie: cookie, "If-None-Match": famEtag },
    });
    expect(fam2.status).toBe(304);
  });

  it("filterSummaryInMemory strictly honors nodeLimit without todayHead inflation", async () => {
    const snapOpsUrl = pathToFileURL(path.resolve("deploy/remote-board/snapshotOps.mjs")).href;
    const { filterSummaryInMemory, slimSummaryForWire } = (await import(snapOpsUrl)) as {
      filterSummaryInMemory: (base: Record<string, unknown>, ws: string, q: string, arch: boolean, limit: number) => Record<string, unknown>;
      slimSummaryForWire: (summary: Record<string, unknown>) => Record<string, unknown>;
    };
    const pushUrl = pathToFileURL(path.resolve("scripts/remote-push.mjs")).href;
    const { sanitizeSummary } = (await import(pushUrl)) as {
      sanitizeSummary: (raw: Record<string, unknown>) => Record<string, unknown>;
    };

    const todayIso = new Date().toISOString();
    const timeline = Array.from({ length: 180 }, (_, i) => ({
      seq: i + 1,
      timestamp: todayIso,
      conversationId: "c-root",
      rootConversationId: "c-root",
      rootConversationTitle: "主会话",
      totalTokens: 1000,
      cumulativeTokens: (i + 1) * 1000,
      modelCumulativeTokens: (i + 1) * 1000,
    }));
    const rawView = {
      sources: [{ id: "local" }],
      health: { ok: true },
      byWorkspace: [{ workspaceName: "app", workspacePath: "/Users/me/app", totalTokens: 1000 }],
      conversations: [
        {
          conversationId: "c-root",
          title: "主会话",
          firstPromptPreview: "secret prompt",
          workspacePath: "/Users/me/app",
          workspaceUri: "file:///Users/me/app",
          stepCount: 99,
          createdAt: todayIso,
          sourceUpdatedAt: todayIso,
          status: "completed",
          lastModifiedAt: todayIso,
          cacheTtl: { sampleCount: 5, expiredCount: 1, maxKeptGapMs: 60_000, minExpiredGapMs: 300_000, lastEventKind: "kept", lastEventGapMs: 60_000, lastEventAt: todayIso, buckets: [{ key: "1m" }] },
        },
        {
          conversationId: "c-sub",
          parentConversationId: "c-root",
          title: "子代理",
          firstPromptPreview: "sub prompt",
          workspacePath: "/Users/me/app",
          workspaceUri: "file:///Users/me/app",
          sourceUpdatedAt: todayIso,
          lastModifiedAt: todayIso,
          cacheTtl: { sampleCount: 2, expiredCount: 0, maxKeptGapMs: 30_000, minExpiredGapMs: null, lastEventKind: "kept", lastEventGapMs: 30_000, lastEventAt: todayIso },
        },
      ],
      callTimeline: timeline,
    };

    const cut60 = filterSummaryInMemory(rawView, "", "", true, 60) as { callTimeline: Array<{ seq: number }> };
    expect(cut60.callTimeline).toHaveLength(60);
    expect(cut60.callTimeline[0].seq).toBe(121);
    expect(cut60.callTimeline[59].seq).toBe(180);
    const cut0 = filterSummaryInMemory(rawView, "", "", true, 0) as { callTimeline: unknown[] };
    expect(cut0.callTimeline).toHaveLength(0);

    // sanitizeSummary 保留 peerMerge 所需 sourceUpdatedAt 与 cumulativeTokens，剥离死字段与子代理 cacheTtl
    const san = sanitizeSummary(rawView) as {
      byWorkspace: Array<Record<string, unknown>>;
      conversations: Array<Record<string, unknown>>;
      callTimeline: Array<Record<string, unknown>>;
    };
    expect("workspacePath" in san.byWorkspace[0]).toBe(false);
    expect(san.conversations[0].sourceUpdatedAt).toBe(todayIso);
    expect("firstPromptPreview" in san.conversations[0]).toBe(false);
    expect("stepCount" in san.conversations[0]).toBe(false);
    expect((san.conversations[0].cacheTtl as Record<string, unknown>).maxKeptGapMs).toBe(60_000);
    expect("buckets" in (san.conversations[0].cacheTtl as Record<string, unknown>)).toBe(false);
    expect("cacheTtl" in san.conversations[1]).toBe(false);
    expect(san.callTimeline[0].cumulativeTokens).toBe(1000);
    expect("rootConversationId" in san.callTimeline[0]).toBe(false);

    // slimSummaryForWire 出网前再剥离 sourceUpdatedAt 与 cumulativeTokens
    const wire = slimSummaryForWire(san) as {
      conversations: Array<Record<string, unknown>>;
      callTimeline: Array<Record<string, unknown>>;
    };
    expect("sourceUpdatedAt" in wire.conversations[0]).toBe(false);
    expect((wire.conversations[0].cacheTtl as Record<string, unknown>).maxKeptGapMs).toBe(60_000);
    expect("cumulativeTokens" in wire.callTimeline[0]).toBe(false);
    expect("modelCumulativeTokens" in wire.callTimeline[0]).toBe(false);
  });

  it("isLoopbackOrigin distinguishes localhost from remote mirror hostnames", () => {
    expect(isLoopbackOrigin("127.0.0.1")).toBe(true);
    expect(isLoopbackOrigin("localhost")).toBe(true);
    expect(isLoopbackOrigin("::1")).toBe(true);
    expect(isLoopbackOrigin("[::1]")).toBe(true);
    expect(isLoopbackOrigin("hajimi-board-589771501003.us-central1.run.app")).toBe(false);
    expect(isLoopbackOrigin("board.example.com")).toBe(false);
  });

  it("persists and reloads compact NDJSON v2 scanCache losslessly with shared interned step strings/tools", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-scancache-v2-"));
    const cachePath = path.join(tmp, "cache.json.gz");
    try {
      const sc = createPersistentScanCache(cachePath, tmp, []);
      const mkStep = (idx: number) => ({
        stepIndex: idx, timestamp: "2026-12-08T01:00:00.000Z", modelId: "m-1", modelName: "Model One",
        inputTokens: 100, cacheReadTokens: 200, outputTokens: 50, thinkingTokens: 10, responseTokens: 40,
        contextUsed: 300, contextLimit: 1000, latencyMs: 1200, ttftMs: 200,
        toolNames: ["read_file"], dataSource: "hybrid" as const, callIndex: idx, totalTokens: 350, estimatedCostUsd: 0.01, cacheSavedUsd: 0.02,
      });
      const steps = internStepRecords([mkStep(0), mkStep(1)]);
      expect(steps[0].toolNames).toBe(steps[1].toolNames);
      const detail = {
        conversationId: "c-v2", title: "T", firstPromptPreview: "", workspaceUri: "", workspaceName: "w", workspacePath: "",
        parentConversationId: "", nestingDepth: 0, agentName: "", archived: false, status: "done",
        createdAt: "2026-12-08T01:00:00.000Z", lastModifiedAt: "2026-12-08T01:00:00.000Z",
        models: ["Model One"], primaryModel: "Model One", callCount: 2, stepCount: 2,
        inputTokens: 200, cacheReadTokens: 400, outputTokens: 100, thinkingTokens: 20, responseTokens: 80, totalTokens: 700,
        cacheHitRate: 0.66, peakContextUsed: 300, contextLimit: 1000, totalLatencyMs: 2400, estimatedCostUsd: 0.02, cacheSavedUsd: 0.04,
        subagentCount: 0, steps, toolUsageCounts: { read_file: 2 },
      };
      sc.scheduleSave(new Map([["c-v2", { fingerprint: "fp-1", readMode: "wal-readonly", detail }]]), true);
      const reloaded = createPersistentScanCache(cachePath, tmp, []).load();
      const hit = reloaded.get("c-v2");
      expect(hit?.detail.steps).toHaveLength(2);
      expect(hit?.detail.steps[0]).toEqual(detail.steps[0]);
      expect(hit?.detail.steps[0].toolNames).toBe(hit?.detail.steps[1].toolNames);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
