/**
 * Input: vitest 断言工具、node:fs/http/net/os/path/url/child_process/zlib 模块，以及本次性能与功能迭代涉及的服务端、远程看板与前端纯函数模块。
 * Output: 验证远程静态资源 br/gzip 压缩与 HEAD 支持、GCS ifGenerationNotMatch 304 轻校验、push 后热视图预热命中与 304 复用、首屏秒开快照无损 ETag 持久化与早启动 fetch 复用、本地 /api/summary SWR 与写操作失效、副机 .json.gz 读写与同步状态、7d 周期环比、配额燃尽预测、可选低配额告警冷却、CSV/JSON 导出及 TelemetryAdapter 注册表。
 * Pos: 性能与核心功能迭代的端到端自动化回归测试套件（tests/perfAndFeatures.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { createAdapterRegistry } from "../server/adapter";
import { computePrevCycleComparison } from "../server/aggregatorHelpers";
import { createTelemetryHttpServer } from "../server/app";
import {
  createPeerLedgerScanner,
  readPeerSyncStatuses,
  writePeerLedgersToDir,
  type PeerLedgerPayload,
} from "../server/peerLedger";
import { evaluateQuotaAlerts, parseQuotaAlertConfig } from "../server/quotaAlert";
import { createWakeQuotaRefresher } from "../server/quotaWake";
import { createResetStore } from "../server/resetStore";
import { consumeBootSummaryFetch, readBootSummarySnapshot, writeBootSummarySnapshot } from "../src/lib/summaryCache";
import {
  buildExportFilename,
  resolveGroupPeakContext,
  serializeGroupsToCsv,
  serializeGroupsToJson,
} from "../src/lib/exportTelemetry";
import {
  computeQuotaBurnForecast,
  formatDeltaText,
  formatPeerAgeShort,
  formatRunwayShort,
} from "../src/lib/quotaForecast";
import type {
  ConversationDetail,
  ConversationUsageSummary,
  DashboardSummaryPayload,
  DataSourceInfo,
  TelemetryProvider,
} from "../src/types/telemetry";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const REMOTE_SERVER = path.join(REPO_ROOT, "deploy", "remote-board", "server.mjs");
const PEER_STORE_URL = pathToFileURL(path.join(REPO_ROOT, "deploy", "remote-board", "peerStore.mjs")).href;
const SNAPSHOT_OPS_URL = pathToFileURL(path.join(REPO_ROOT, "deploy", "remote-board", "snapshotOps.mjs")).href;

const tmpDirs: string[] = [];
const activeProcs: ChildProcess[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as AddressInfo;
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
    srv.on("error", reject);
  });
}

async function waitHealth(base: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${base}/api/healthz`);
      if (r.ok) return;
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for ${base}/api/healthz`);
}

afterEach(() => {
  while (activeProcs.length > 0) {
    try { activeProcs.pop()?.kill("SIGTERM"); } catch { /* ignore */ }
  }
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function makeConv(id: string, overrides: Partial<ConversationDetail> = {}): ConversationDetail {
  return {
    conversationId: id,
    title: `会话 ${id}`,
    firstPromptPreview: "",
    workspaceUri: "",
    workspaceName: "hajimi_tok",
    workspacePath: "/tmp/hajimi_tok",
    parentConversationId: "",
    nestingDepth: 0,
    agentName: "",
    archived: false,
    status: "completed",
    createdAt: "2026-12-01T10:00:00.000Z",
    lastModifiedAt: "2026-12-01T10:05:00.000Z",
    models: ["Gemini 4 Neon"],
    primaryModel: "Gemini 4 Neon",
    callCount: 2,
    stepCount: 2,
    inputTokens: 1000,
    cacheReadTokens: 9000,
    outputTokens: 500,
    thinkingTokens: 100,
    responseTokens: 400,
    totalTokens: 10500,
    cacheHitRate: 0.9,
    peakContextUsed: 50000,
    latestContextUsed: 50000,
    contextLimit: 256000,
    totalLatencyMs: 2000,
    estimatedCostUsd: 0.12,
    cacheSavedUsd: 0.25,
    subagentCount: 0,
    steps: [],
    toolUsageCounts: {},
    ...overrides,
  };
}

describe("远程看板静态压缩、HEAD 支持与 GCS ifGenerationNotMatch 304", () => {
  it("serves brotli/gzip compressed JS assets and handles HEAD cleanly", async () => {
    const tmp = mkTmp("mitok-remote-comp-");
    const distDir = path.join(tmp, "dist");
    const assetsDir = path.join(distDir, "assets");
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, "index.html"), "<html><head><title>MiTok</title></head><body>ok</body></html>");
    const bigJs = `export const payload = "${"hello-mitok-telemetry-".repeat(250)}";`;
    fs.writeFileSync(path.join(assetsDir, "bundle.js"), bigJs);

    const port = await getFreePort();
    const proc = spawn(process.execPath, [REMOTE_SERVER], {
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(port),
        DIST_DIR: distDir,
        SNAPSHOT_FILE: path.join(tmp, "snap.json.gz"),
        VIEW_PASSWORD: "secret",
        PUSH_TOKEN: "tok",
      },
      stdio: "ignore",
    });
    activeProcs.push(proc);
    const base = `http://127.0.0.1:${port}`;
    await waitHealth(base);

    // 1) gzip request
    const gzRes = await fetch(`${base}/assets/bundle.js`, { headers: { "Accept-Encoding": "gzip" } });
    expect(gzRes.status).toBe(200);
    expect(gzRes.headers.get("content-encoding")).toBe("gzip");
    expect(gzRes.headers.get("vary")).toContain("Accept-Encoding");
    expect(await gzRes.text()).toBe(bigJs);

    // 2) brotli preferred when offered
    const brRes = await fetch(`${base}/assets/bundle.js`, { headers: { "Accept-Encoding": "gzip, br" } });
    expect(brRes.status).toBe(200);
    expect(brRes.headers.get("content-encoding")).toBe("br");
    expect(await brRes.text()).toBe(bigJs);

    // 3) HEAD returns 200 with JS content-type and empty body (not login HTML!)
    const headRes = await fetch(`${base}/assets/bundle.js`, { method: "HEAD", headers: { "Accept-Encoding": "gzip" } });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toContain("javascript");
    expect(headRes.headers.get("content-encoding")).toBe("gzip");
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);
  });

  it("POST /api/push pre-warms hot views so the next GET /api/summary serves 200+ETag then 304", async () => {
    const tmp = mkTmp("mitok-remote-prewarm-");
    const distDir = path.join(tmp, "dist");
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, "index.html"), "<html><head><title>MiTok</title></head><body>ok</body></html>");
    const port = await getFreePort();
    const proc = spawn(process.execPath, [REMOTE_SERVER], { env: { ...process.env, HOST: "127.0.0.1", PORT: String(port), DIST_DIR: distDir, SNAPSHOT_FILE: path.join(tmp, "snap.json.gz"), VIEW_PASSWORD: "secret", PUSH_TOKEN: "tok" }, stdio: "ignore" });
    activeProcs.push(proc);
    const base = `http://127.0.0.1:${port}`;
    await waitHealth(base);
    const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "secret" }) });
    const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
    const fullSnap = { mode: "full", schemaVersion: 2, revision: "rev-pw-1", syncedAt: new Date().toISOString(), sources: [{ id: "all", label: "全部账号" }], health: { all: { dataDir: "", exists: true } }, summaries: { "all|7d|": { totals: { totalTokens: 1000, callCount: 1, estimatedCostUsd: 0.1 }, conversations: [{ conversationId: "c1", title: "Demo", totalTokens: 1000, callCount: 1 }], callTimeline: [{ seq: 1, conversationId: "c1", totalTokens: 1000, timestamp: new Date().toISOString() }] } } };
    expect((await fetch(`${base}/api/push`, { method: "POST", headers: { "X-Push-Token": "tok", "Content-Type": "application/json" }, body: JSON.stringify(fullSnap) })).status).toBe(200);
    const sumUrl = `${base}/api/summary?source=all&cycle=7d&nodeLimit=60`;
    const r1 = await fetch(sumUrl, { headers: { Cookie: cookie } });
    expect(r1.status).toBe(200);
    const etag = r1.headers.get("etag");
    expect(etag).toBeTruthy();
    expect((await fetch(sumUrl, { headers: { Cookie: cookie, "If-None-Match": etag as string } })).status).toBe(304);
  });

  it("readGcsObject short-circuits with notModified on HTTP 304 when ifGenerationNotMatch matches", async () => {
    const ps = (await import(PEER_STORE_URL)) as {
      readGcsObject: (opts: {
        bucket: string;
        object: string;
        getGcpToken: () => Promise<string>;
        ifGenerationNotMatch?: string | null;
      }) => Promise<{ ok: boolean; notModified?: boolean; generation: string | null }>;
    };
    const origFetch = globalThis.fetch;
    let seenUrl = "";
    globalThis.fetch = (async (input: string | URL | Request) => {
      seenUrl = String(input);
      return new Response(null, { status: 304 });
    }) as typeof fetch;
    try {
      const out = await ps.readGcsObject({
        bucket: "bkt",
        object: "snapshot-full.json.gz",
        getGcpToken: async () => "tok",
        ifGenerationNotMatch: "42",
      });
      expect(seenUrl).toContain("ifGenerationNotMatch=42");
      expect(out).toEqual({ ok: true, notModified: true, empty: false, data: null, generation: "42" });
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("本机 /api/summary SWR 非阻塞回源与写操作即时失效", () => {
  it("serves stale snapshot immediately and invalidates on write mutation", async () => {
    let calls = 0;
    const makeSummary = (n: number): DashboardSummaryPayload => ({
      health: {
        dataDir: "/tmp",
        exists: true,
        summaryDbAvailable: true,
        conversationDbCount: n,
        transcriptCount: 0,
        sqliteReadMode: "wal-readonly",
        scanDurationMs: 1,
        scannedAt: new Date().toISOString(),
        warnings: [],
      },
      totals: {
        conversationCount: n,
        subagentCount: 0,
        callCount: n,
        inputTokens: n * 100,
        cacheReadTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        responseTokens: 0,
        totalTokens: n * 100,
        cacheHitRate: 0,
        avgLatencyMs: 0,
        avgTtftMs: 0,
        avgOutputTps: 0,
        avgStreamingTps: 0,
        estimatedCostUsd: 0,
        cacheSavedUsd: 0,
        todayTotalTokens: 0,
        todayEstimatedCostUsd: 0,
      },
      callTimeline: [],
      dailyTrend: [],
      byModel: [],
      byWorkspace: [],
      conversations: [],
      availableWorkspaces: [],
      availableModels: [],
    });

    const provider: TelemetryProvider = {
      getSummary: () => makeSummary(++calls),
      getConversationDetail: () => null,
      getHealth: () => makeSummary(calls).health,
      addReset: () => [],
    };
    const srv = createTelemetryHttpServer(provider, { enableSwr: true, swrFreshMs: 80, swrStaleMs: 5000 });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const r1 = (await (await fetch(`${base}/api/summary?cycle=7d`)).json()) as DashboardSummaryPayload;
      expect(r1.totals.conversationCount).toBe(1);

      // Wait past fresh window (80ms) into stale window -> returns stale (1) immediately and triggers bg refresh (2)
      await new Promise((r) => setTimeout(r, 100));
      const r2 = (await (await fetch(`${base}/api/summary?cycle=7d`)).json()) as DashboardSummaryPayload;
      expect(r2.totals.conversationCount).toBe(1);

      // Give setImmediate background refresh a tick to complete (still well inside 80ms fresh window)
      await new Promise((r) => setTimeout(r, 20));
      const r3 = (await (await fetch(`${base}/api/summary?cycle=7d`)).json()) as DashboardSummaryPayload;
      expect(r3.totals.conversationCount).toBe(2);

      // Write mutation clears SWR cache even inside the 80ms fresh window -> synchronous fresh call (3)
      const postRes = await fetch(`${base}/api/resets`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ timestamp: "2026-12-05T10:00:00.000Z", pool: "all", note: "test" }),
      });
      expect(postRes.status).toBe(201);
      const r4 = (await (await fetch(`${base}/api/summary?cycle=7d`)).json()) as DashboardSummaryPayload;
      expect(r4.totals.conversationCount).toBe(3);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});

describe("副机 .json.gz 压缩账本与同步健康状态", () => {
  it("writes gzipped peer ledgers, removes legacy plain .json, and computes online/stale/offline statuses", async () => {
    const dir = mkTmp("mitok-peers-gz-");
    const legacyPath = path.join(dir, "office-mac.json");
    fs.writeFileSync(legacyPath, JSON.stringify({ schemaVersion: 1, peerId: "office-mac", label: "旧文件", revision: "old", syncedAt: "2026-12-01T00:00:00Z", accounts: [] }));

    const nowMs = Date.parse("2026-12-06T00:00:00.000Z");
    const peers: Record<string, PeerLedgerPayload> = {
      "office-mac": {
        schemaVersion: 1,
        peerId: "office-mac",
        label: "公司 Mac",
        revision: "rev-gz-1",
        syncedAt: new Date(nowMs - 5 * 60_000).toISOString(),
        accounts: [{ sourceId: "native", label: "Native", lifetimeTotalTokens: 5_000_000, conversations: [makeConv("c1")] }],
      },
      "lab-mac": {
        schemaVersion: 1,
        peerId: "lab-mac",
        label: "实验室 Mac",
        revision: "rev-gz-2",
        syncedAt: new Date(nowMs - 2 * 3_600_000).toISOString(),
        accounts: [{ sourceId: "native", label: "Native", conversations: [] }],
      },
    };

    const res = writePeerLedgersToDir(dir, peers);
    expect(res).toEqual({ updated: 2, removed: 0 });
    expect(fs.existsSync(legacyPath)).toBe(false);
    const gzPath = path.join(dir, "office-mac.json.gz");
    expect(fs.existsSync(gzPath)).toBe(true);
    const rawBuf = fs.readFileSync(gzPath);
    expect(rawBuf[0]).toBe(0x1f);
    expect(rawBuf[1]).toBe(0x8b);
    expect(JSON.parse(zlib.gunzipSync(rawBuf).toString("utf8")).revision).toBe("rev-gz-1");

    const scanner = createPeerLedgerScanner(dir, { matchAll: true });
    expect(scanner.scan(false).conversations).toHaveLength(1);

    const statuses = readPeerSyncStatuses(dir, nowMs);
    expect(statuses).toHaveLength(2);
    expect(statuses.find((s) => s.peerId === "office-mac")).toMatchObject({
      status: "online",
      conversationCount: 1,
      hasLifetimeBaseline: true,
    });
    expect(statuses.find((s) => s.peerId === "lab-mac")).toMatchObject({
      status: "stale",
      conversationCount: 0,
      hasLifetimeBaseline: false,
    });

    // Remote snapshotOps parity check
    const ops = (await import(SNAPSHOT_OPS_URL)) as {
      buildRemotePeerSyncStatuses: (st: { peers: Record<string, PeerLedgerPayload> }, nowMs: number) => Array<{ peerId: string; status: string; hasLifetimeBaseline: boolean }>;
    };
    const remoteStatuses = ops.buildRemotePeerSyncStatuses({ peers }, nowMs);
    expect(remoteStatuses.map((s) => [s.peerId, s.status, s.hasLifetimeBaseline])).toEqual([
      ["lab-mac", "stale", false],
      ["office-mac", "online", true],
    ]);
  });
});

describe("周期环比、配额燃尽预测、低配额预警、CSV/JSON 导出与适配器注册表", () => {
  it("computes previous 7d cycle comparison deltas and skips empty baseline", () => {
    const prevStepTs = "2026-11-25T10:00:00.000Z";
    const conv = makeConv("hist-1", {
      steps: [
        {
          callIndex: 0,
          stepIndex: 0,
          timestamp: prevStepTs,
          modelId: "gemini-4-neon",
          modelName: "Gemini 4 Neon",
          inputTokens: 2000,
          cacheReadTokens: 8000,
          outputTokens: 1000,
          thinkingTokens: 0,
          responseTokens: 1000,
          totalTokens: 11000,
          contextUsed: 10000,
          contextLimit: 256000,
          latencyMs: 1000,
          ttftMs: 200,
          toolNames: [],
          estimatedCostUsd: 0.5,
          cacheSavedUsd: 0.2,
          dataSource: "db",
        },
      ],
    });
    const cmp = computePrevCycleComparison(
      [conv],
      "",
      { totalTokens: 16500, estimatedCostUsd: 0.75, cacheHitRate: 0.85, callCount: 2 },
      "2026-11-29T00:00:00.000Z",
      "2026-12-06T00:00:00.000Z"
    );
    expect(cmp).toBeDefined();
    expect(cmp?.tokensDeltaPct).toBe(50);
    expect(cmp?.costDeltaPct).toBe(50);
    expect(cmp?.cacheHitRateDeltaPp).toBe(5);
    expect(cmp?.callsDeltaPct).toBe(100);

    // Empty previous window returns undefined
    const none = computePrevCycleComparison(
      [],
      "",
      { totalTokens: 1000, estimatedCostUsd: 0.1, cacheHitRate: 0.9, callCount: 1 },
      "2026-11-29T00:00:00.000Z",
      "2026-12-06T00:00:00.000Z"
    );
    expect(none).toBeUndefined();
  });

  it("computes burn-rate forecast safely across safe, risk, and early-cycle states", () => {
    const start = "2026-12-01T00:00:00.000Z";
    const end = "2026-12-08T00:00:00.000Z";
    // After 2 days, 80% remaining (used 20% in 2d => 10%/day => 8d runway > 5d left => safe)
    const safe = computeQuotaBurnForecast({
      remainingPct: 80,
      fullTokens: 10_000_000,
      fullCostUsd: 100,
      windowStart: start,
      windowEnd: end,
      nowMs: Date.parse("2026-12-03T00:00:00.000Z"),
    });
    expect(safe?.status).toBe("safe");
    expect(safe?.canLastUntilReset).toBe(true);
    expect(safe?.burnPctPerDay).toBe(10);
    expect(Math.round(safe?.dailyBudgetTokens ?? 0)).toBe(1_600_000);

    // After 2 days, only 20% remaining (used 80% in 2d => 40%/day => 12h runway < 5d left => risk)
    const risk = computeQuotaBurnForecast({
      remainingPct: 20,
      fullTokens: 10_000_000,
      fullCostUsd: 100,
      windowStart: start,
      windowEnd: end,
      nowMs: Date.parse("2026-12-03T00:00:00.000Z"),
    });
    expect(risk?.status).toBe("risk");
    expect(risk?.canLastUntilReset).toBe(false);
    expect(formatRunwayShort(risk?.runwayMs ?? 0)).toBe("12h");

    // Too early (<3h elapsed or <3% used) => null
    expect(
      computeQuotaBurnForecast({
        remainingPct: 90,
        fullTokens: 10_000_000,
        fullCostUsd: 100,
        windowStart: start,
        windowEnd: end,
        nowMs: Date.parse("2026-12-01T02:30:00.000Z"),
      })
    ).toBeNull();
    expect(
      computeQuotaBurnForecast({
        remainingPct: 98.5,
        fullTokens: 10_000_000,
        fullCostUsd: 100,
        windowStart: start,
        windowEnd: end,
        nowMs: Date.parse("2026-12-02T00:00:00.000Z"),
      })
    ).toBeNull();

    expect(formatPeerAgeShort(30_000)).toBe("刚刚");
    expect(formatPeerAgeShort(5 * 60_000)).toBe("5m前");
    expect(formatDeltaText(18.4, "%")).toBe("+18%");
    expect(formatDeltaText(-2.4, "pp")).toBe("-2.4pp");
  });

  it("keeps quota alert dormant by default and enforces threshold + 6h cooldown when enabled", () => {
    expect(parseQuotaAlertConfig({}).enabled).toBe(false);
    const cfg = parseQuotaAlertConfig({ MITOK_QUOTA_ALERT_PCT: "25" });
    expect(cfg.enabled).toBe(true);
    expect(cfg.thresholdPct).toBe(25);

    const sources: DataSourceInfo[] = [
      {
        id: "native",
        label: "主账号",
        kind: "native",
        dataDir: "/tmp",
        exists: true,
        conversationCount: 1,
        callCount: 1,
        totalTokens: 100,
        todayTotalTokens: 100,
        todayEstimatedCostUsd: 1,
        estimatedCostUsd: 1,
        cacheHitRate: 0.9,
        lastActiveAt: "2026-12-05T10:00:00Z",
        weeklyQuota: {
          gemini: { remainingPct: 60, source: "live", resetTime: "2026-12-08T00:00:00Z" },
          claude: { remainingPct: 18, source: "live", resetTime: "2026-12-08T00:00:00Z" },
        },
      },
    ];
    const sent = new Map<string, number>();
    const t0 = Date.parse("2026-12-06T00:00:00Z");
    const ev1 = evaluateQuotaAlerts(sources, cfg, sent, t0);
    expect(ev1).toHaveLength(1);
    expect(ev1[0].pool).toBe("claude");
    sent.set(ev1[0].dedupKey, t0);

    // Within 6h cooldown -> no duplicate alert
    expect(evaluateQuotaAlerts(sources, cfg, sent, t0 + 3_600_000)).toHaveLength(0);
    // Past 6h cooldown -> allowed again
    expect(evaluateQuotaAlerts(sources, cfg, sent, t0 + 7 * 3_600_000)).toHaveLength(1);
  });

  it("serializes filtered groups to Excel-safe CSV (with BOM & formula guard) and JSON", () => {
    const root: ConversationUsageSummary = {
      ...makeConv("exp-1", { title: '=CMD("danger"), "quoted"', peakContextUsed: 120_000 }),
    };
    const child: ConversationUsageSummary = {
      ...makeConv("exp-1-sub", { parentConversationId: "exp-1", nestingDepth: 1, peakContextUsed: 450_000 }),
    };
    const group = {
      root,
      children: [child],
      siblingRunCount: 1,
      subagentChildCount: 1,
      rolledCallCount: 5,
      rolledInputTokens: 2000,
      rolledCacheReadTokens: 8000,
      rolledOutputTokens: 1000,
      rolledTotalTokens: 11000,
      rolledCacheHitRate: 0.8,
      rolledCostUsd: 0.42,
      rolledLastModifiedAt: "2026-12-05T10:00:00.000Z",
      allModels: ["Gemini 4 Neon"],
    };
    expect(resolveGroupPeakContext(group)).toBe(450_000);
    expect(buildExportFilename("csv", new Date("2026-12-06T00:42:00"))).toMatch(/^mitok-sessions-\d{8}-\d{4}\.csv$/);

    const csv = serializeGroupsToCsv([group]);
    expect(csv.startsWith("\uFEFFconversationId,")).toBe(true);
    expect(csv).toContain(`"'=CMD(""danger""), ""quoted"""`);
    expect(csv).toContain(",450000,");

    const json = JSON.parse(serializeGroupsToJson([group], { onlyOver400k: true }, "2026-12-06T00:00:00Z")) as {
      count: number;
      items: Array<{ peakContextUsed: number }>;
    };
    expect(json.count).toBe(1);
    expect(json.items[0].peakContextUsed).toBe(450_000);
  });

  it("registers and retrieves TelemetryAdapter instances cleanly", () => {
    const reg = createAdapterRegistry();
    reg.register({
      id: "codex-cli",
      label: "Codex CLI",
      kind: "custom",
      scan: () => ({
        conversations: [],
        health: {
          dataDir: "/tmp/codex",
          exists: true,
          summaryDbAvailable: false,
          conversationDbCount: 0,
          transcriptCount: 0,
          sqliteReadMode: "none",
          scanDurationMs: 0,
          scannedAt: "2026-12-06T00:00:00Z",
          warnings: [],
        },
        version: 1,
      }),
    });
    expect(reg.get("codex-cli")?.label).toBe("Codex CLI");
    expect(reg.list()).toHaveLength(1);
  });

  it("auto-detects early reset mid-way through a natural 7d rollover (Claude 12-03 case) without duplicating natural starts", () => {
    const dir = mkTmp("mitok-claude-early-");
    const resetsFile = path.join(dir, "resets.json");
    const store = createResetStore(resetsFile);
    store.add({ timestamp: "2026-11-24T23:55:17.000Z", pool: "claude", note: "old-claude" });
    const nowMs = Date.parse("2026-12-06T00:50:00.000Z");

    // 1) Natural 7d rollover: computed active window started 12-02T01:29:28Z, official says 12-02T01:29:46Z (+18s jitter) -> skip!
    const afterNatural = store.syncFromLiveQuota(
      { "pool:claude": { remainingPct: 90, resetTime: "2026-12-09T01:29:46Z", updatedAt: "2026-12-02T02:00:00Z" } },
      Date.parse("2026-12-02T02:05:00.000Z"),
      { claude: Date.parse("2026-12-02T01:29:28.000Z") }
    );
    expect(afterNatural.filter((r) => r.pool === "claude").map((r) => r.timestamp)).toEqual(["2026-11-24T23:55:17.000Z"]);

    // 2) Early reset on 12-03T09:34:08Z while active natural window was 12-02T01:29:28Z -> MUST auto-persist!
    const afterEarly = store.syncFromLiveQuota(
      { "pool:claude": { remainingPct: 99.8, resetTime: "2026-12-10T09:34:08Z", updatedAt: "2026-12-06T00:46:58Z" } },
      nowMs,
      { claude: Date.parse("2026-12-02T01:29:28.000Z") }
    );
    expect(afterEarly.filter((r) => r.pool === "claude").map((r) => r.timestamp)).toEqual([
      "2026-11-24T23:55:17.000Z",
      "2026-12-03T09:34:08.000Z",
    ]);
  });

  it("wakes official quota refresh on usage delta (>=5m stale) or browser wake (>=30m stale) with zero idle background calls", async () => {
    let fakeNow = Date.parse("2026-12-06T00:00:00.000Z");
    let quotaMtime = fakeNow - 2 * 3_600_000; // 2h stale
    let triggers = 0;
    let refreshedCallbacks = 0;
    const wake = createWakeQuotaRefresher({
      getLatestQuotaMtimeMs: () => quotaMtime,
      getUsageSig: () => "100",
      triggerRefresh: async () => {
        triggers += 1;
        quotaMtime = fakeNow;
        return { ok: true, refreshed: 1, total: 1 };
      },
      now: () => fakeNow,
    });

    // Non-browser idle polls (e.g. pusher) with unchanged usageSig -> NEVER trigger overnight
    expect(wake.maybeWake({ isBrowser: false, usageSig: "100" })).toBe(false);
    expect(wake.maybeWake({ isBrowser: false, usageSig: "100" })).toBe(false);
    expect(triggers).toBe(0);

    // Usage changes while quota is >=5m stale -> immediate background refresh!
    expect(wake.maybeWake({ isBrowser: false, usageSig: "105", onRefreshed: () => { refreshedCallbacks += 1; } })).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(triggers).toBe(1);
    expect(refreshedCallbacks).toBe(1);

    // Within 5m cooldown -> suppressed even for browser
    fakeNow += 2 * 60_000;
    quotaMtime = fakeNow - 60 * 60_000;
    expect(wake.maybeWake({ isBrowser: true, usageSig: "105" })).toBe(false);

    // Past cooldown + >=30m stale + browser open -> wakes immediately!
    fakeNow += 5 * 60_000;
    expect(wake.maybeWake({ isBrowser: true, usageSig: "105" })).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(triggers).toBe(2);
  });

  it("never leaks stale offline peer old-cycle tokens into a freshly reset host 7d window in peerMerge", async () => {
    const peerMergeUrl = pathToFileURL(path.join(REPO_ROOT, "deploy", "remote-board", "peerMerge.mjs")).href;
    const pm = (await import(peerMergeUrl)) as {
      mergePeerLedgersIntoSummary: (baseView: Record<string, unknown>, peerState: Record<string, unknown>, opts: Record<string, unknown>) => {
        totals: { totalTokens: number; peerTotalTokens?: number; estimatedCostUsd: number };
        conversations: Array<{ conversationId: string }>;
      };
    };
    const hostView = {
      sources: [{ id: "t3:minyi_anti", label: "主账号", kind: "t3", accountKey: "acct-same" }],
      quotaWindow: {
        mode: "7d",
        windowStart: "2026-12-06T00:46:14.000Z",
        windowEnd: "2026-12-13T00:46:14.000Z",
        isIdleReset: false,
      },
      totals: {
        conversationCount: 1,
        callCount: 2,
        inputTokens: 1000,
        cacheReadTokens: 9000,
        outputTokens: 500,
        totalTokens: 10_500,
        localTotalTokens: 10_500,
        peerTotalTokens: 0,
        cacheHitRate: 0.9,
        estimatedCostUsd: 0.5,
        cacheSavedUsd: 1,
        todayTotalTokens: 10_500,
        todayEstimatedCostUsd: 0.5,
      },
      conversations: [],
      callTimeline: [],
      dailyTrend: [],
      byModel: [],
      byWorkspace: [],
    };
    // Offline office-mac still holds stale liveQuota from old 12-03~12-10 cycle and huge 12-04 conversation
    const peerState = {
      peers: {
        "office-mac": {
          peerId: "office-mac",
          label: "公司 Mac",
          syncedAt: "2026-12-05T15:57:56.000Z",
          accounts: [
            {
              sourceId: "native",
              label: "Native",
              accountKey: "acct-same",
              liveQuota: {
                "pool:gemini": { remainingPct: 55.2, resetTime: "2026-12-10T07:41:50Z", updatedAt: "2026-12-05T15:57:00Z" },
              },
              conversations: [
                makeConv("old-peer-conv", {
                  createdAt: "2026-12-04T10:00:00.000Z",
                  lastModifiedAt: "2026-12-04T10:05:00.000Z",
                  totalTokens: 1_790_000_000,
                  estimatedCostUsd: 633.55,
                  steps: [
                    {
                      callIndex: 0,
                      stepIndex: 0,
                      timestamp: "2026-12-04T10:00:00.000Z",
                      modelId: "gemini-4-neon",
                      modelName: "Gemini 4 Neon",
                      inputTokens: 89_000_000,
                      cacheReadTokens: 1_700_000_000,
                      outputTokens: 1_000_000,
                      thinkingTokens: 0,
                      responseTokens: 1_000_000,
                      totalTokens: 1_790_000_000,
                      contextUsed: 200_000,
                      contextLimit: 1_000_000,
                      latencyMs: 1000,
                      ttftMs: 100,
                      toolNames: [],
                      estimatedCostUsd: 633.55,
                      cacheSavedUsd: 4000,
                      dataSource: "db",
                    },
                  ],
                }),
              ],
            },
          ],
        },
      },
    };
    const merged = pm.mergePeerLedgersIntoSummary(hostView, peerState, {
      sourceParam: "all",
      model: "pool:gemini",
      nowMs: Date.parse("2026-12-06T01:46:00.000Z"),
    });
    expect(merged.totals.totalTokens).toBe(10_500);
    expect(merged.totals.peerTotalTokens).toBe(0);
    expect(merged.totals.estimatedCostUsd).toBeCloseTo(0.5, 4);
    expect(merged.conversations).toHaveLength(0);
  });
});

describe("首屏秒开快照无损 ETag 持久化与早启动 fetch 复用", () => {
  const originalWindow = globalThis.window;
  afterEach(() => {
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else Object.defineProperty(globalThis, "window", { value: originalWindow, configurable: true, writable: true });
  });
  function installBootWindow() {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "window", { value: { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, String(v)); }, removeItem: (k: string) => { store.delete(k); } } }, configurable: true, writable: true });
    return store;
  }
  const makeBootPayload = (convCount: number, timelineCount: number): DashboardSummaryPayload => ({
    totals: { conversationCount: convCount, totalTokens: convCount * 100 },
    conversations: Array.from({ length: convCount }, (_, i) => ({ conversationId: `c${i}` })),
    callTimeline: Array.from({ length: timelineCount }, (_, i) => ({ seq: i })),
  }) as unknown as DashboardSummaryPayload;
  it("only lossless snapshots carry etag and consumeBootSummaryFetch matches exact qs once", () => {
    const store = installBootWindow();
    expect(readBootSummarySnapshot("all|7d||")).toBeNull();
    writeBootSummarySnapshot("all|7d||", makeBootPayload(120, 60), 60, 'W/"e1"');
    const full = readBootSummarySnapshot("all|7d||");
    expect(full?.etag).toBe('W/"e1"'); expect(full?.data.conversations).toHaveLength(120);
    // 截断快照（>120 会话）不携带 etag，防 304 锁死截断会话列表
    writeBootSummarySnapshot("all|7d||", makeBootPayload(150, 60), 60, 'W/"e2"');
    const trunc = readBootSummarySnapshot("all|7d||");
    expect(trunc?.etag).toBeUndefined(); expect(trunc?.data.conversations).toHaveLength(120);
    const promise = Promise.resolve(new Response(null, { status: 304 }));
    window.__mitokBootFetch = { qs: "cycle=7d&nodeLimit=60", etag: 'W/"e1"', promise };
    const hit = consumeBootSummaryFetch("cycle=7d&nodeLimit=60");
    expect(hit?.etag).toBe('W/"e1"'); expect(hit?.promise).toBe(promise);
    expect(consumeBootSummaryFetch("cycle=7d&nodeLimit=60")).toBeNull();
    expect(consumeBootSummaryFetch("cycle=7d")).toBeNull();
    expect(store.has("agy_dashboard_boot_snap_v1")).toBe(true);
  });
});
