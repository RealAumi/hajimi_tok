/**
 * Input: vitest、node:child_process、node:fs、node:os、node:path、node:zlib 与 deploy/remote-board/server.mjs。
 * Output: 端到端验证远程看板服务端的静态 Logo 公开访问、口令门禁、全量/增量 gzip 推送、本地磁盘持久化与重启恢复。
 * Pos: GCP Cloud Run / 自有 VPS 通用远程看板服务端集成测试（tests/remoteBoard.test.ts）。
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
import { createPeerLedgerScanner, hashAccountEmail, sanitizeConversationForPeer, writePeerLedgersToDir } from "../server/peerLedger";

const SERVER_SCRIPT = path.resolve(process.cwd(), "deploy", "remote-board", "server.mjs");

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => {
        if (addr && typeof addr === "object") resolve(addr.port);
        else reject(new Error("failed to allocate free port"));
      });
    });
    srv.on("error", reject);
  });
}

async function waitForHealth(baseUrl: string): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(`${baseUrl}/api/healthz`);
      if (res.ok) return;
    } catch {
      /* 等待进程启动 */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`remote board did not become ready at ${baseUrl}`);
}

const activeProcs: ChildProcess[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (activeProcs.length > 0) {
    const proc = activeProcs.pop();
    if (proc && proc.exitCode === null) {
      proc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 120));
      if (proc.exitCode === null) proc.kill("SIGKILL");
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("deploy/remote-board/server.mjs (VPS disk persistence mode)", () => {
  it("enforces login gate, serves public MiTok assets, accepts full+delta gzip pushes, and recovers from disk", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-remote-test-"));
    tempDirs.push(tmp);

    const distDir = path.join(tmp, "dist");
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, "index.html"), "<!doctype html><html><head><title>MiTok</title></head><body>ok</body></html>");
    fs.writeFileSync(path.join(distDir, "mitok-logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(distDir, "mitok-logo-dark.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(distDir, "mitok-logo-2b-dark.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(distDir, "favicon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(distDir, "favicon-dark.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const snapshotFile = path.join(tmp, "data", "snapshot.json.gz");

    const spawnBoard = async (port: number) => {
      const proc = spawn(process.execPath, [SERVER_SCRIPT], {
        env: {
          ...process.env,
          HOST: "127.0.0.1",
          PORT: String(port),
          DIST_DIR: distDir,
          SNAPSHOT_FILE: snapshotFile,
          VIEW_PASSWORD: "test-view-pass-999",
          PUSH_TOKEN: "test-push-token-abc",
          COOKIE_SECRET: "test-cookie-secret-xyz",
          GCS_BUCKET: "",
        },
        stdio: "ignore",
      });
      activeProcs.push(proc);
      const base = `http://127.0.0.1:${port}`;
      await waitForHealth(base);
      return { proc, base };
    };

    const port1 = await getFreePort();
    const { proc: proc1, base: base1 } = await spawnBoard(port1);

    // 1. Public assets & healthz work without login; /api/summary requires auth
    const health0 = (await (await fetch(`${base1}/api/healthz`)).json()) as { ok: boolean; storage: string; hasSnapshot: boolean };
    expect(health0).toMatchObject({ ok: true, storage: "disk", hasSnapshot: false });

    const logoRes = await fetch(`${base1}/mitok-logo.png`);
    expect(logoRes.status).toBe(200);
    expect(logoRes.headers.get("content-type")).toBe("image/png");

    const darkLogoRes = await fetch(`${base1}/mitok-logo-dark.png`);
    expect(darkLogoRes.status).toBe(200);
    expect(darkLogoRes.headers.get("content-type")).toBe("image/png");

    const milestoneLogoRes = await fetch(`${base1}/mitok-logo-2b-dark.png`);
    expect(milestoneLogoRes.status).toBe(200);
    expect(milestoneLogoRes.headers.get("content-type")).toBe("image/png");

    const darkFavRes = await fetch(`${base1}/favicon-dark.png`);
    expect(darkFavRes.status).toBe(200);
    expect(darkFavRes.headers.get("content-type")).toBe("image/png");

    const unauthSummary = await fetch(`${base1}/api/summary`);
    expect(unauthSummary.status).toBe(401);

    const swRes = await fetch(`${base1}/sw.js`);
    expect(swRes.status).toBe(200);
    expect(swRes.headers.get("content-type")).toContain("application/javascript");
    expect(swRes.headers.get("cache-control")).toBe("no-cache");
    expect(await swRes.text()).toContain("mitok-shell-");

    const unauthRoot = await fetch(`${base1}/`);
    expect(unauthRoot.status).toBe(200);
    expect(unauthRoot.headers.get("x-mitok-app")).toBeNull();

    // 2. Push full gzipped snapshot using Bearer token
    const fullSnap = {
      mode: "full",
      schemaVersion: 2,
      revision: "rev-001",
      syncedAt: "2026-11-29T08:00:00.000Z",
      sources: [{ id: "all", label: "全部账号" }],
      health: { all: { dataDir: "", exists: true } },
      resets: { all: { resets: [] } },
      calibrations: { all: { calibrations: {}, initialized: true } },
      summaries: {
        "all|7d|": {
          totals: { totalTokens: 1000, callCount: 1, estimatedCostUsd: 0.1 },
          conversations: [{ conversationId: "c1", title: "Demo", totalTokens: 1000, callCount: 1 }],
          callTimeline: [{ seq: 1, conversationId: "c1", totalTokens: 1000, timestamp: "2026-11-29T08:00:00.000Z" }],
        },
      },
    };
    const pushFullRes = await fetch(`${base1}/api/push`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-push-token-abc",
        "Content-Type": "application/json",
        "Content-Encoding": "gzip",
      },
      body: zlib.gzipSync(JSON.stringify(fullSnap)),
    });
    expect(pushFullRes.status).toBe(200);
    expect(await pushFullRes.json()).toMatchObject({ ok: true, mode: "full", revision: "rev-001", persisted: true });
    expect(fs.existsSync(snapshotFile)).toBe(true);

    // 3. Push delta patch using X-Push-Token
    const deltaPatch = {
      mode: "delta",
      baseRevision: "rev-001",
      nextRevision: "rev-002",
      syncedAt: "2026-11-29T08:01:00.000Z",
      viewPatches: {
        "all|7d|": {
          fields: { totals: { totalTokens: 2500, callCount: 2, estimatedCostUsd: 0.25 } },
          callTimelineDelta: {
            mode: "splice",
            startIdx: 0,
            keepCount: 1,
            tailNodes: [{ seq: 2, conversationId: "c1", totalTokens: 1500, timestamp: "2026-11-29T08:01:00.000Z" }],
          },
        },
      },
    };
    const pushDeltaRes = await fetch(`${base1}/api/push`, {
      method: "POST",
      headers: {
        "X-Push-Token": "test-push-token-abc",
        "Content-Type": "application/json",
        "Content-Encoding": "gzip",
      },
      body: zlib.gzipSync(JSON.stringify(deltaPatch)),
    });
    expect(pushDeltaRes.status).toBe(200);
    expect(await pushDeltaRes.json()).toMatchObject({ ok: true, mode: "delta", revision: "rev-002", persisted: true });

    // 4. Restart server on a new port and verify snapshot auto-restores from disk + login cookie unlocks summary
    proc1.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 150));

    const port2 = await getFreePort();
    const { base: base2 } = await spawnBoard(port2);
    const loginRes = await fetch(`${base2}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "test-view-pass-999" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];
    expect(cookie).toContain("mitok_auth=");

    const authedRoot = await fetch(`${base2}/`, { headers: { Cookie: cookie } });
    expect(authedRoot.status).toBe(200);
    expect(authedRoot.headers.get("x-mitok-app")).toBe("1");
    expect(await authedRoot.text()).toContain('serviceWorker.register("/sw.js"');

    const summaryRes = await fetch(`${base2}/api/summary?cycle=7d`, { headers: { Cookie: cookie } });
    expect(summaryRes.status).toBe(200);
    const summaryData = (await summaryRes.json()) as { totals: { totalTokens: number }; callTimeline: Array<{ seq: number }> };
    expect(summaryData.totals.totalTokens).toBe(2500);
    expect(summaryData.callTimeline.map((n) => n.seq)).toEqual([1, 2]);
  });

  it("merges peer Mac ledger in cloud live (even when home Mac is offline) and never double-counts after home sync", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-peer-merge-test-"));
    tempDirs.push(tmp);

    const distDir = path.join(tmp, "dist");
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, "index.html"), "<!doctype html><html><head><title>MiTok</title></head><body>ok</body></html>");
    const snapshotFile = path.join(tmp, "data", "snapshot.json.gz");
    const port = await getFreePort();
    const proc = spawn(process.execPath, [SERVER_SCRIPT], {
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(port),
        DIST_DIR: distDir,
        SNAPSHOT_FILE: snapshotFile,
        VIEW_PASSWORD: "pass-peer-1",
        PUSH_TOKEN: "tok-peer-1",
        COOKIE_SECRET: "sec-peer-1",
        GCS_BUCKET: "",
      },
      stdio: "ignore",
    });
    activeProcs.push(proc);
    const base = `http://127.0.0.1:${port}`;
    await waitForHealth(base);

    const acctKey = hashAccountEmail("alice@example.com")!;
    const homeSnap = {
      mode: "full",
      schemaVersion: 2,
      revision: "home-rev-1",
      syncedAt: "2026-11-29T08:00:00.000Z",
      sources: [{ id: "t3:main", label: "自用", kind: "t3", accountKey: acctKey, conversationCount: 1, callCount: 1, totalTokens: 1000, estimatedCostUsd: 0.1, todayTotalTokens: 1000, todayEstimatedCostUsd: 0.1, cacheHitRate: 0, lastActiveAt: "2026-11-29T08:00:00.000Z" }],
      health: { all: { dataDir: "", exists: true }, "t3:main": { dataDir: "", exists: true } },
      resets: { all: { resets: [] } },
      calibrations: { all: { calibrations: {}, initialized: true } },
      summaries: {
        "all|7d|": {
          quotaWindow: { mode: "7d", label: "7d", windowStart: "2026-11-25T00:00:00.000Z", windowEnd: "2026-12-02T00:00:00.000Z", resetsInMs: 0, isIdleReset: false, active5hTokens: 0, active5hResetsAt: "", active7dTokens: 1000, active7dResetsAt: "" },
          totals: { conversationCount: 1, subagentCount: 0, callCount: 1, inputTokens: 800, cacheReadTokens: 0, outputTokens: 200, thinkingTokens: 0, responseTokens: 200, totalTokens: 1000, cacheHitRate: 0, avgLatencyMs: 0, avgTtftMs: 0, avgOutputTps: 0, avgStreamingTps: 0, estimatedCostUsd: 0.1, cacheSavedUsd: 0, todayTotalTokens: 1000, todayEstimatedCostUsd: 0.1 },
          byModel: [{ modelName: "Gemini 4 Neon", modelId: "gemini-4-neon", conversationCount: 1, callCount: 1, inputTokens: 800, cacheReadTokens: 0, outputTokens: 200, thinkingTokens: 0, responseTokens: 200, totalTokens: 1000, cacheHitRate: 0, avgLatencyMs: 0, avgOutputTps: 0, avgStreamingTps: 0, estimatedCostUsd: 0.1, cacheSavedUsd: 0, shareOfTotalTokens: 1 }],
          byWorkspace: [{ workspaceName: "home_proj", workspacePath: "", conversationCount: 1, subagentCount: 0, callCount: 1, inputTokens: 800, cacheReadTokens: 0, outputTokens: 200, totalTokens: 1000, cacheHitRate: 0, estimatedCostUsd: 0.1, lastActiveAt: "2026-11-29T08:00:00.000Z", shareOfTotalTokens: 1 }],
          dailyTrend: [{ bucketKey: "2026-11-29", label: "11-29", callCount: 1, inputTokens: 800, cacheReadTokens: 0, outputTokens: 200, thinkingTokens: 0, totalTokens: 1000, estimatedCostUsd: 0.1, models: [{ modelName: "Gemini 4 Neon", modelId: "gemini-4-neon", callCount: 1, inputTokens: 800, cacheReadTokens: 0, outputTokens: 200, totalTokens: 1000, estimatedCostUsd: 0.1 }] }],
          conversations: [{ conversationId: "home-c1", title: "家里会话", firstPromptPreview: "", workspaceUri: "", workspaceName: "home_proj", workspacePath: "", parentConversationId: "", nestingDepth: 0, agentName: "", archived: false, status: "idle", createdAt: "2026-11-29T08:00:00.000Z", lastModifiedAt: "2026-11-29T08:00:00.000Z", models: ["Gemini 4 Neon"], primaryModel: "Gemini 4 Neon", callCount: 1, stepCount: 2, inputTokens: 800, cacheReadTokens: 0, outputTokens: 200, thinkingTokens: 0, responseTokens: 200, totalTokens: 1000, cacheHitRate: 0, peakContextUsed: 1000, contextLimit: 0, totalLatencyMs: 0, estimatedCostUsd: 0.1, cacheSavedUsd: 0, subagentCount: 0, sourceId: "t3:main", sourceLabel: "自用" }],
          callTimeline: [{ seq: 1, conversationId: "home-c1", conversationTitle: "家里会话", callIndex: 0, timestamp: "2026-11-29T08:00:00.000Z", modelName: "Gemini 4 Neon", inputTokens: 800, cacheReadTokens: 0, outputTokens: 200, totalTokens: 1000, cumulativeTokens: 1000, modelCumulativeTokens: 1000, latencyMs: 0, ttftMs: 0, outputTps: 0, estimatedCostUsd: 0.1 }],
          availableWorkspaces: ["home_proj"],
          availableModels: ["Gemini 4 Neon"],
        },
      },
    };
    const pushHome = await fetch(`${base}/api/push`, {
      method: "POST",
      headers: { "X-Push-Token": "tok-peer-1", "Content-Type": "application/json" },
      body: JSON.stringify(homeSnap),
    });
    expect(pushHome.status).toBe(200);

    // 1. 公司 Mac 推送脱敏账本（保留标题与项目名，强制剥离正文与本地路径）
    const officeConv = sanitizeConversationForPeer(
      {
        conversationId: "office-c1", title: "公司核心任务", firstPromptPreview: "TOP SECRET PROMPT",
        workspaceUri: "file:///Users/corp/secret", workspaceName: "corp_app", workspacePath: "/Users/corp/secret",
        parentConversationId: "", nestingDepth: 0, agentName: "", archived: false, status: "idle",
        createdAt: "2026-11-29T09:00:00.000Z", lastModifiedAt: "2026-11-29T09:00:00.000Z",
        models: ["Claude Opus 5.5"], primaryModel: "Claude Opus 5.5", callCount: 1, stepCount: 2,
        inputTokens: 1500, cacheReadTokens: 500, outputTokens: 300, thinkingTokens: 100, responseTokens: 200, totalTokens: 2300,
        cacheHitRate: 0.25, peakContextUsed: 2000, contextLimit: 200000, totalLatencyMs: 900, estimatedCostUsd: 0.4, cacheSavedUsd: 0.05,
        subagentCount: 0, toolUsageCounts: { read_file: 1 },
        steps: [{ callIndex: 0, stepIndex: 1, timestamp: "2026-11-29T09:00:00.000Z", modelId: "claude-opus-5-5", modelName: "Claude Opus 5.5", inputTokens: 1500, cacheReadTokens: 500, outputTokens: 300, thinkingTokens: 100, responseTokens: 200, totalTokens: 2300, contextUsed: 2000, contextLimit: 200000, latencyMs: 900, ttftMs: 200, toolNames: ["read_file"], estimatedCostUsd: 0.4, cacheSavedUsd: 0.05, dataSource: "hybrid" }],
      },
      { peerLabel: "公司 Mac", anonymize: false }
    );
    expect(officeConv.firstPromptPreview).toBe("");
    expect(officeConv.workspacePath).toBe("");
    expect(officeConv.title).toBe("公司核心任务");
    expect(officeConv.workspaceName).toBe("corp_app");

    const peerPayload = {
      schemaVersion: 1 as const,
      peerId: "office-mac",
      label: "公司 Mac",
      revision: "peer-rev-1",
      syncedAt: "2026-11-29T09:05:00.000Z",
      accounts: [{ sourceId: "native", label: "公司原生", accountKey: acctKey, conversations: [officeConv] }],
    };
    const pushPeer = await fetch(`${base}/api/peer-ledger`, {
      method: "POST",
      headers: { "X-Push-Token": "tok-peer-1", "Content-Type": "application/json", "Content-Encoding": "gzip" },
      body: zlib.gzipSync(JSON.stringify(peerPayload)),
    });
    expect(pushPeer.status).toBe(200);
    expect(await pushPeer.json()).toMatchObject({ ok: true, peerId: "office-mac", peerCount: 1, persisted: true });

    // 2. 家里 Mac 离线状态下，云端直合实时返回合并后的总 Token (1000 + 2300 = 3300) 与账号卡片归并
    const login = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "pass-peer-1" }),
    });
    const cookie = (login.headers.get("set-cookie") || "").split(";")[0];

    const liveSum = (await (await fetch(`${base}/api/summary?cycle=7d`, { headers: { Cookie: cookie } })).json()) as {
      totals: { totalTokens: number; estimatedCostUsd: number; conversationCount: number };
      conversations: Array<{ conversationId: string; sourceId?: string; title: string }>;
      sources: Array<{ id: string; totalTokens: number }>;
    };
    expect(liveSum.totals.totalTokens).toBe(3300);
    expect(liveSum.totals.estimatedCostUsd).toBeCloseTo(0.5, 6);
    expect(liveSum.totals.conversationCount).toBe(2);
    expect(liveSum.conversations.find((c) => c.conversationId === "office-c1")).toMatchObject({ sourceId: "t3:main", title: "公司核心任务" });
    expect(liveSum.sources.find((s) => s.id === "t3:main")?.totalTokens).toBe(3300);

    // 3. 详情接口直接返回副机完整 steps
    const detailRes = await fetch(`${base}/api/conversations/office-c1`, { headers: { Cookie: cookie } });
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as { steps: Array<{ totalTokens: number }> };
    expect(detail.steps).toHaveLength(1);
    expect(detail.steps[0].totalTokens).toBe(2300);

    // 4. 家里 Mac 拉回副机账本落盘至 peersDir，校验 createPeerLedgerScanner 匹配同 accountKey 并验证云端零双算
    const pullPeer = await fetch(`${base}/api/peer-ledger`, { headers: { "X-Push-Token": "tok-peer-1" } });
    expect(pullPeer.status).toBe(200);
    const pulled = (await pullPeer.json()) as {
      mode: string;
      epoch: string;
      seq: number;
      peers: Record<string, typeof peerPayload>;
    };
    expect(pulled.mode).toBe("full");
    expect(pulled.epoch).toBeTruthy();
    expect(pulled.seq).toBe(1);
    expect((pulled.peers["office-mac"].accounts[0].conversations[0] as unknown as Record<string, unknown>)._seq).toBeUndefined();
    const pullSameSeq = await fetch(`${base}/api/peer-ledger?sinceSeq=${pulled.seq}&sinceEpoch=${encodeURIComponent(pulled.epoch)}`, {
      headers: { "X-Push-Token": "tok-peer-1" },
    });
    expect(pullSameSeq.status).toBe(304);
    const peersDir = path.join(tmp, "peers");
    expect(writePeerLedgersToDir(peersDir, pulled.peers)).toEqual({ updated: 1, removed: 0 });
    const peerScanner = createPeerLedgerScanner(peersDir, { accountKey: acctKey, sourceId: "t3:main" });
    expect(peerScanner.scan(true).conversations.map((c) => c.conversationId)).toEqual(["office-c1"]);

    // 模拟家里 Mac 合并后推回包含 office-c1 的新主快照，云端必须零双算（仍为 3300 而非 5600）
    const mergedHomeSnap = structuredClone(homeSnap);
    mergedHomeSnap.revision = "home-rev-2";
    mergedHomeSnap.sources[0].totalTokens = 3300;
    mergedHomeSnap.sources[0].estimatedCostUsd = 0.5;
    mergedHomeSnap.summaries["all|7d|"].totals.totalTokens = 3300;
    mergedHomeSnap.summaries["all|7d|"].totals.estimatedCostUsd = 0.5;
    mergedHomeSnap.summaries["all|7d|"].totals.conversationCount = 2;
    const { steps: _s, toolUsageCounts: _t, ...officeSummary } = officeConv;
    mergedHomeSnap.summaries["all|7d|"].conversations.push({ ...officeSummary, sourceId: "t3:main", sourceLabel: "自用" });
    expect((await fetch(`${base}/api/push`, {
      method: "POST",
      headers: { "X-Push-Token": "tok-peer-1", "Content-Type": "application/json" },
      body: JSON.stringify(mergedHomeSnap),
    })).status).toBe(200);

    const afterHomeSync = (await (await fetch(`${base}/api/summary?cycle=7d`, { headers: { Cookie: cookie } })).json()) as {
      totals: { totalTokens: number; estimatedCostUsd: number; conversationCount: number };
    };
    expect(afterHomeSync.totals.totalTokens).toBe(3300);
    expect(afterHomeSync.totals.estimatedCostUsd).toBeCloseTo(0.5, 6);
    expect(afterHomeSync.totals.conversationCount).toBe(2);

    // 5. 验证按会话真增量 Delta Upsert 与 409 冲突检测，以及默认完全匿名模式零公司词泄露
    const anonConv = sanitizeConversationForPeer(
      {
        ...officeConv,
        conversationId: "abcdef12-3456-7890-abcd-ef1234567890",
        title: "绝密公司项目标题",
        workspaceName: "secret_corp_repo",
        agentName: "secret-agent",
        lastModifiedAt: "2026-11-29T10:00:00.000Z",
        totalTokens: 700,
        inputTokens: 500,
        cacheReadTokens: 0,
        outputTokens: 200,
        estimatedCostUsd: 0.2,
        steps: [{ ...officeConv.steps[0], timestamp: "2026-11-29T10:00:00.000Z", inputTokens: 500, cacheReadTokens: 0, outputTokens: 200, totalTokens: 700, estimatedCostUsd: 0.2, toolNames: ["read_file"] }],
      },
      { peerLabel: "公司 Mac" }
    );
    expect(anonConv.title).toBe("公司 Mac 会话 (abcdef)");
    expect(anonConv.workspaceName).toBe("公司 Mac");
    expect(anonConv.agentName).toBe("");
    expect(anonConv.toolUsageCounts).toEqual({});
    expect(anonConv.steps[0].toolNames).toEqual([]);

    // 5.1 错误 baseRevision 返回 409 needFull
    const badDelta = await fetch(`${base}/api/peer-ledger`, {
      method: "POST",
      headers: { "X-Push-Token": "tok-peer-1", "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "delta", peerId: "office-mac", baseRevision: "wrong-rev", nextRevision: "peer-rev-2", accounts: [] }),
    });
    expect(badDelta.status).toBe(409);
    expect(await badDelta.json()).toMatchObject({ ok: false, needFull: true });

    // 5.2 正确 baseRevision 只上传 1 条新匿名会话（Delta Upsert）
    const okDelta = await fetch(`${base}/api/peer-ledger`, {
      method: "POST",
      headers: { "X-Push-Token": "tok-peer-1", "Content-Type": "application/json", "Content-Encoding": "gzip" },
      body: zlib.gzipSync(JSON.stringify({
        mode: "delta",
        schemaVersion: 1,
        peerId: "office-mac",
        label: "公司 Mac",
        baseRevision: "peer-rev-1",
        nextRevision: "peer-rev-2",
        syncedAt: "2026-11-29T10:05:00.000Z",
        accounts: [{ sourceId: "native", label: "公司原生", accountKey: acctKey, upsert: [anonConv], removeIds: [] }],
      })),
    });
    expect(okDelta.status).toBe(200);
    expect(await okDelta.json()).toMatchObject({ ok: true, mode: "delta", upserted: 1, removed: 0 });

    const afterDelta = (await (await fetch(`${base}/api/summary?cycle=7d`, { headers: { Cookie: cookie } })).json()) as {
      totals: { totalTokens: number; estimatedCostUsd: number; conversationCount: number };
      conversations: Array<{ conversationId: string; title: string; workspaceName: string }>;
    };
    expect(afterDelta.totals.totalTokens).toBe(4000);
    expect(afterDelta.totals.estimatedCostUsd).toBeCloseTo(0.7, 6);
    expect(afterDelta.totals.conversationCount).toBe(3);
    expect(afterDelta.conversations.find((c) => c.conversationId === anonConv.conversationId)).toMatchObject({
      title: "公司 Mac 会话 (abcdef)",
      workspaceName: "公司 Mac",
    });

    // 5.3 下载方向 Delta Pull：携带 sinceSeq=1&sinceEpoch 仅下发新增的 1 条会话（绝不重传 office-c1）
    const deltaPull = await fetch(`${base}/api/peer-ledger?sinceSeq=${pulled.seq}&sinceEpoch=${encodeURIComponent(pulled.epoch)}`, {
      headers: { "X-Push-Token": "tok-peer-1" },
    });
    expect(deltaPull.status).toBe(200);
    const deltaBody = (await deltaPull.json()) as {
      mode: string;
      epoch: string;
      seq: number;
      peers: Record<string, { accounts: Array<{ keepIds: string[]; upsert: Array<{ conversationId: string; _seq?: number }> }> }>;
    };
    expect(deltaBody.mode).toBe("delta");
    expect(deltaBody.epoch).toBe(pulled.epoch);
    expect(deltaBody.seq).toBe(2);
    const accDelta = deltaBody.peers["office-mac"].accounts[0];
    expect(accDelta.keepIds).toEqual([anonConv.conversationId, "office-c1"]);
    expect(accDelta.upsert.map((c) => c.conversationId)).toEqual([anonConv.conversationId]);
    expect(accDelta.upsert[0]._seq).toBeUndefined();

    // 5.4 即使副机触发全量重传（移除 office-c1、保留未变的 anonConv），下载方向仍只传 keepIds、upsert 为空
    const fullResync = await fetch(`${base}/api/peer-ledger`, {
      method: "POST",
      headers: { "X-Push-Token": "tok-peer-1", "Content-Type": "application/json" },
      body: JSON.stringify({
        schemaVersion: 1,
        peerId: "office-mac",
        label: "公司 Mac",
        revision: "peer-rev-3",
        syncedAt: "2026-11-29T10:10:00.000Z",
        accounts: [{ sourceId: "native", label: "公司原生", accountKey: acctKey, conversations: [anonConv] }],
      }),
    });
    expect(fullResync.status).toBe(200);
    const deltaAfterFull = (await (await fetch(
      `${base}/api/peer-ledger?sinceSeq=${deltaBody.seq}&sinceEpoch=${encodeURIComponent(pulled.epoch)}`,
      { headers: { "X-Push-Token": "tok-peer-1" } }
    )).json()) as typeof deltaBody;
    expect(deltaAfterFull.mode).toBe("delta");
    expect(deltaAfterFull.seq).toBe(3);
    expect(deltaAfterFull.peers["office-mac"].accounts[0].keepIds).toEqual([anonConv.conversationId]);
    expect(deltaAfterFull.peers["office-mac"].accounts[0].upsert).toEqual([]);

    // 5.5 epoch 不匹配或 sinceSeq 越界时自动安全回退全量响应
    const fallbackEpoch = (await (await fetch(
      `${base}/api/peer-ledger?sinceSeq=2&sinceEpoch=stale-epoch`,
      { headers: { "X-Push-Token": "tok-peer-1" } }
    )).json()) as { mode: string };
    expect(fallbackEpoch.mode).toBe("full");
    const fallbackSeq = (await (await fetch(
      `${base}/api/peer-ledger?sinceSeq=99&sinceEpoch=${encodeURIComponent(pulled.epoch)}`,
      { headers: { "X-Push-Token": "tok-peer-1" } }
    )).json()) as { mode: string };
    expect(fallbackSeq.mode).toBe("full");
  });

  it("builds a valid XML-escaped Show Web Page iOS Shortcut plist and rejects non-HTTP(S) URLs", async () => {
    const mod = (await import(pathToFileURL(path.resolve(process.cwd(), "scripts", "remote-setup.mjs")).href)) as {
      buildIosShortcutPlistXml: (url: string) => string;
    };
    const xml = mod.buildIosShortcutPlistXml("https://mitok.example.com/?a=1&b=2/");
    expect(xml).toContain("<string>is.workflow.actions.showwebpage</string>");
    expect(xml).toContain("<key>WFEnterSafariReader</key>");
    expect(xml).toContain("<false/>");
    expect(xml).toContain("<string>https://mitok.example.com/?a=1&amp;b=2</string>");
    expect(() => mod.buildIosShortcutPlistXml("javascript:alert(1)")).toThrow(/仅支持 http\/https/);
    expect(() => mod.buildIosShortcutPlistXml("not-a-url")).toThrow(/无效/);
  });
});
