/**
 * Input: vitest、node:child_process、node:fs、node:http、node:net、node:os、node:path、node:url、node:zlib、deploy/remote-board/familyStore.mjs、server/familyLocal.ts、server/app.ts 与 scripts/family-budget-hook.mjs。
 * Output: 覆盖 1~N 人家庭车配置与分摊算法、未归因黑洞检测、重置前宽限期、远程看板成员令牌权限隔离与 Webhook 推送、本地模式预算控制器及 PreInvocation 本地预算软提醒去重回归单测。
 * Pos: 家庭拼车 / 共享配额池全链路自动化测试套件（tests/familyPool.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { createTelemetryHttpServer } from "../server/app";
import { createLocalFamilyController } from "../server/familyLocal";
import type { DashboardSummaryPayload, TelemetryProvider } from "../src/types/telemetry";

const FAMILY_STORE_URL = pathToFileURL(path.resolve(process.cwd(), "deploy", "remote-board", "familyStore.mjs")).href;
const FAMILY_HOOK_URL = pathToFileURL(path.resolve(process.cwd(), "scripts", "family-budget-hook.mjs")).href;
const COMPACT_HOOK_URL = pathToFileURL(path.resolve(process.cwd(), "scripts", "compact-reminder-hook.mjs")).href;
const SERVER_SCRIPT = path.resolve(process.cwd(), "deploy", "remote-board", "server.mjs");

const tempDirs: string[] = [];
const childProcs: ChildProcess[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function waitForHealth(baseUrl: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/healthz`);
      if (res.ok) return;
    } catch { /* retrying */ }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Remote server did not start in time: ${baseUrl}`);
}

afterAll(() => {
  for (const p of childProcs) {
    try { p.kill("SIGTERM"); } catch { /* ignore */ }
  }
  for (const d of tempDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("Family pool calculation, unattributed hole detection, and grace period", () => {
  it("computes fair share, unattributed cost hole, high-context calls, and pre-reset grace window", async () => {
    const mod = await import(FAMILY_STORE_URL);
    const nowMs = Date.parse("2026-12-07T10:00:00.000Z");
    const resetIso = new Date(nowMs + 48 * 3600_000).toISOString();
    const stepTs = new Date(nowMs - 2 * 3600_000).toISOString();

    const cfg = mod.normalizeFamilyConfig({
      enabled: true,
      rules: {
        poolName: "Google 20X 家庭车",
        poolWeeklyCapUsd: 200,
        warnPct: 80,
        limitPct: 100,
        poolTightPct: 50,
        graceHoursBeforeReset: 24,
        graceMinPoolRemainingPct: 40,
      },
      members: [
        { id: "owner", label: "车主", weight: 2, isOwner: true },
        { id: "alice", label: "Alice", weight: 1 },
        { id: "bob", label: "Bob", weight: 1 },
      ],
    });
    expect(cfg.members).toHaveLength(3);
    expect(cfg.members.every((m: { token?: string }) => typeof m.token === "string" && m.token.startsWith("mtk_"))).toBe(true);

    const snap = {
      syncedAt: new Date(nowMs - 60_000).toISOString(),
      receivedAt: new Date(nowMs - 60_000).toISOString(),
      summaries: {
        "all|7d|": {
          liveQuota: { "pool:gemini": { remainingPct: 40, resetTime: resetIso, updatedAt: new Date(nowMs - 60_000).toISOString() } },
          quotaWindow: { windowStart: new Date(nowMs - 5 * 86_400_000).toISOString(), windowEnd: resetIso },
          conversations: [
            { conversationId: "c-owner", estimatedCostUsd: 30, totalTokens: 300_000, callCount: 3, inputTokens: 100_000, cacheReadTokens: 150_000, peakContextUsed: 120_000, lastModifiedAt: stepTs },
          ],
          callTimeline: [{ conversationId: "c-owner", timestamp: stepTs, estimatedCostUsd: 30, modelName: "Gemini 4" }],
        },
      },
    };
    const peerState = {
      peers: {
        "alice__mac": {
          peerId: "alice__mac",
          label: "Alice",
          syncedAt: new Date(nowMs - 300_000).toISOString(),
          receivedAt: new Date(nowMs - 300_000).toISOString(),
          accounts: [
            {
              sourceId: "native",
              conversations: [
                {
                  conversationId: "c-alice",
                  steps: [
                    { timestamp: stepTs, modelName: "Gemini 4", inputTokens: 120_000, cacheReadTokens: 320_000, outputTokens: 20_000, totalTokens: 460_000, estimatedCostUsd: 55 },
                  ],
                },
              ],
            },
          ],
        },
      },
    };

    const dash = mod.computeFamilyDashboard({ config: cfg, snap, peerState, cycle: "7d", model: "", canManage: false, nowMs });
    expect(dash.configured).toBe(true);
    // 非管理员严禁暴露成员 token
    expect(dash.config.members.every((m: { token?: string; hasToken?: boolean }) => m.token === undefined && m.hasToken === true)).toBe(true);
    // 官方剩 40% × $200 = 推算掉血 $120，全车已报 $85 ($30+$55) → 未归因黑洞 $35 (29.2%)
    expect(dash.pool.impliedPoolUsedUsd).toBe(120);
    expect(dash.pool.reportedTotalCostUsd).toBe(85);
    expect(dash.pool.unattributedCostUsd).toBe(35);
    expect(dash.pool.unattributedPct).toBeCloseTo(29.2, 1);

    const alice = dash.members.find((m: { id: string }) => m.id === "alice");
    const owner = dash.members.find((m: { id: string }) => m.id === "owner");
    expect(owner.baseSharePct).toBe(50);
    expect(owner.budgetUsd).toBe(100);
    expect(owner.status).toBe("ok");
    // Alice 权重 1/4 = 25% → $50 预算，已用 $55 = 110% → over 且命中 1 次 >400K 上下文
    expect(alice.budgetUsd).toBe(50);
    expect(alice.usedPctOfFairShare).toBe(110);
    expect(alice.status).toBe("over");
    expect(alice.highContextCalls).toBe(1);

    // 切到重置前 10h 且总池剩 45% → 触发重置前宽限放开，Alice 转为 grace 不打扰
    const graceResetIso = new Date(nowMs + 10 * 3600_000).toISOString();
    const graceSnap = structuredClone(snap);
    graceSnap.summaries["all|7d|"].liveQuota["pool:gemini"] = { remainingPct: 45, resetTime: graceResetIso, updatedAt: new Date(nowMs - 60_000).toISOString() };
    const graceDash = mod.computeFamilyDashboard({ config: cfg, snap: graceSnap, peerState, cycle: "7d", model: "", canManage: false, nowMs });
    expect(graceDash.pool.graceActive).toBe(true);
    expect(graceDash.members.find((m: { id: string }) => m.id === "alice").status).toBe("grace");
  });
});

describe("deploy/remote-board/server.mjs family token isolation, admin auth, and webhook", () => {
  it("enforces admin unlock, member token isolation, forced anonymization, token rotation, and webhook delivery", async () => {
    const tmp = mkTmp("mitok-family-remote-");
    const distDir = path.join(tmp, "dist");
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, "index.html"), "<!doctype html><html><head><title>MiTok</title></head><body>ok</body></html>");

    // 起一个本地接收 Webhook 的测试服务
    const receivedWebhooks: Array<Record<string, unknown>> = [];
    const webhookPort = await getFreePort();
    const webhookSrv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        try { receivedWebhooks.push(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { /* ignore */ }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => webhookSrv.listen(webhookPort, "127.0.0.1", () => resolve()));

    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const proc = spawn(process.execPath, [SERVER_SCRIPT], {
      env: {
        ...process.env,
        PORT: String(port),
        HOST: "127.0.0.1",
        VIEW_PASSWORD: "view-secret",
        PUSH_TOKEN: "owner-push-token",
        ADMIN_PASSWORD: "owner-admin-secret",
        COOKIE_SECRET: "cookie-sec-123",
        DIST_DIR: distDir,
        SNAPSHOT_FILE: path.join(tmp, "data", "snapshot-full.json.gz"),
        MITOK_ALLOW_LOCAL_WEBHOOK: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    childProcs.push(proc);

    try {
      await waitForHealth(baseUrl);

      // 1. 普通成员登录只读看板，无法写配置且看不到 Token
      const loginRes = await fetch(`${baseUrl}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: "view-secret" }),
      });
      expect(loginRes.status).toBe(200);
      const viewCookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];

      const forbiddenPut = await fetch(`${baseUrl}/api/family/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Cookie: viewCookie },
        body: JSON.stringify({ enabled: true, members: [{ id: "m1", label: "A", weight: 1 }] }),
      });
      expect(forbiddenPut.status).toBe(403);

      // 2. 车主口令解锁管理态，创建 2 人车队并配置 Webhook
      const unlockRes = await fetch(`${baseUrl}/api/family/unlock`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: viewCookie },
        body: JSON.stringify({ password: "owner-admin-secret" }),
      });
      expect(unlockRes.status).toBe(200);
      const adminCookie = `${viewCookie}; ${(unlockRes.headers.get("set-cookie") || "").split(";")[0]}`;

      const webhookUrl = `http://127.0.0.1:${webhookPort}/hook`;
      const saveRes = await fetch(`${baseUrl}/api/family/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({
          enabled: true,
          rules: { poolName: "测试20X家庭车", poolWeeklyCapUsd: 100, warnPct: 80, limitPct: 100, poolTightPct: 100, webhookUrl },
          members: [
            { id: "owner", label: "车主", weight: 1, isOwner: true },
            { id: "member-b", label: "乘客B", weight: 1 },
          ],
        }),
      });
      expect(saveRes.status).toBe(200);
      const savedDash = await saveRes.json();
      expect(savedDash.configured).toBe(true);
      const memberB = savedDash.config.members.find((m: { id: string }) => m.id === "member-b");
      expect(memberB?.token).toMatch(/^mtk_/);

      // 普通访客读 /api/family 不暴露 member token 与 webhook 明文
      const readonlyDash = await fetch(`${baseUrl}/api/family`, { headers: { Cookie: viewCookie } }).then((r) => r.json());
      expect(readonlyDash.canManage).toBe(false);
      expect(readonlyDash.config.members.every((m: { token?: string }) => m.token === undefined)).toBe(true);
      expect(readonlyDash.config.rules.webhookUrl).toBeUndefined();
      expect(readonlyDash.config.rules.webhookConfigured).toBe(true);

      // 3. 乘客 B 用独立 Token 尝试 GET /api/peer-ledger 或越权删他人记录，必须被 403 拦截
      const blockedGet = await fetch(`${baseUrl}/api/peer-ledger`, { headers: { "X-Push-Token": memberB.token } });
      expect(blockedGet.status).toBe(403);
      const blockedDel = await fetch(`${baseUrl}/api/peer-ledger/owner__mac`, { method: "DELETE", headers: { "X-Push-Token": memberB.token } });
      expect(blockedDel.status).toBe(403);

      // 4. 乘客 B 上报含敏感正文/路径的账本，服务端强制脱敏、锁定归属并返回超额 familyBudget + 触发 Webhook
      const nowIso = new Date().toISOString();
      const rawMemberLedger = {
        mode: "full",
        schemaVersion: 1,
        peerId: "macbook",
        label: "私人电脑",
        revision: "rev1",
        syncedAt: nowIso,
        accounts: [
          {
            sourceId: "native",
            label: "B账号",
            conversations: [
              {
                conversationId: "conv-b-1",
                title: "机密商业计划",
                firstPromptPreview: "绝密提示词正文",
                workspacePath: "/Users/secret/project",
                workspaceName: "secret-repo",
                lastModifiedAt: nowIso,
                steps: [
                  { timestamp: nowIso, modelName: "Gemini 4", inputTokens: 100_000, cacheReadTokens: 100_000, outputTokens: 10_000, totalTokens: 210_000, estimatedCostUsd: 52, toolNames: ["secret_tool"] },
                ],
              },
            ],
          },
        ],
      };
      const postRes = await fetch(`${baseUrl}/api/peer-ledger`, {
        method: "POST",
        headers: { "X-Push-Token": memberB.token, "Content-Type": "application/json", "Content-Encoding": "gzip" },
        body: zlib.gzipSync(JSON.stringify(rawMemberLedger)),
      });
      expect(postRes.status).toBe(200);
      const postJson = await postRes.json();
      expect(postJson.memberId).toBe("member-b");
      expect(postJson.peerId).toBe("member-b__macbook");
      expect(postJson.familyBudget.status).toBe("over");
      expect(postJson.familyBudget.usedPctOfShare).toBe(104);

      // 验证存储的副机账本已彻底脱敏
      const storedPeers = await fetch(`${baseUrl}/api/peer-ledger`, { headers: { "X-Push-Token": "owner-push-token" } }).then((r) => r.json());
      const storedConv = storedPeers.peers["member-b__macbook"].accounts[0].conversations[0];
      expect(storedConv.firstPromptPreview).toBe("");
      expect(storedConv.workspacePath).toBe("");
      expect(storedConv.title).not.toContain("机密");
      expect(storedConv.steps[0].toolNames).toEqual([]);

      // 5. 车主给乘客 B 标记暂停并检查 /api/family/my-budget 立刻同步
      const actRes = await fetch(`${baseUrl}/api/family/members/member-b/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({ action: "pause", bonusPct: 10 }),
      });
      expect(actRes.status).toBe(200);
      const myBudget = await fetch(`${baseUrl}/api/family/my-budget`, { headers: { "X-Push-Token": memberB.token } }).then((r) => r.json());
      expect(myBudget.familyBudget.ownerAction).toBe("pause");
      expect(myBudget.familyBudget.bonusPct).toBe(10);
      expect(myBudget.familyBudget.status).toBe("paused");

      // 6. 测试 Webhook 连通与告警接收
      const whTest = await fetch(`${baseUrl}/api/family/webhook/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({}),
      }).then((r) => r.json());
      expect(whTest.ok).toBe(true);
      expect(receivedWebhooks.length).toBeGreaterThanOrEqual(1);

      // 7. 重置乘客 B 的 Token，旧令牌立即失效
      const rotRes = await fetch(`${baseUrl}/api/family/members/member-b/rotate-token`, {
        method: "POST",
        headers: { Cookie: adminCookie },
      });
      expect(rotRes.status).toBe(200);
      const oldTokCheck = await fetch(`${baseUrl}/api/family/my-budget`, { headers: { "X-Push-Token": memberB.token } });
      expect(oldTokCheck.status).toBe(401);
    } finally {
      webhookSrv.close();
    }
  });
});

describe("Local family controller + local Hook budget guardrails", () => {
  it("supports 1-person local budget mode, writes local budget snapshot, and triggers deduplicated PreInvocation reminders", async () => {
    const tmp = mkTmp("mitok-family-local-");
    const stateRoot = path.join(tmp, "state");
    const configDir = path.join(tmp, "cfg");
    const nowIso = new Date().toISOString();

    const mockSummary: DashboardSummaryPayload = {
      health: { dataDir: tmp, exists: true, summaryDbAvailable: true, conversationDbCount: 1, transcriptCount: 1, sqliteReadMode: "wal-readonly", scanDurationMs: 1, scannedAt: nowIso, warnings: [] },
      totals: { conversationCount: 1, subagentCount: 0, callCount: 4, inputTokens: 100_000, cacheReadTokens: 200_000, outputTokens: 20_000, thinkingTokens: 0, responseTokens: 20_000, totalTokens: 320_000, cacheHitRate: 0.66, avgLatencyMs: 1000, avgTtftMs: 200, avgOutputTps: 20, avgStreamingTps: 25, estimatedCostUsd: 45, cacheSavedUsd: 5, todayTotalTokens: 320_000, todayEstimatedCostUsd: 45 },
      callTimeline: [{ seq: 1, conversationId: "c1", conversationTitle: "T", callIndex: 0, timestamp: nowIso, modelName: "Gemini 4", inputTokens: 100_000, cacheReadTokens: 200_000, outputTokens: 20_000, totalTokens: 320_000, cumulativeTokens: 320_000, modelCumulativeTokens: 320_000, latencyMs: 1000, ttftMs: 200, outputTps: 20, estimatedCostUsd: 45 }],
      dailyTrend: [],
      byModel: [],
      byWorkspace: [],
      conversations: [{ conversationId: "c1", title: "T", firstPromptPreview: "", workspaceUri: "", workspaceName: "proj", workspacePath: "", parentConversationId: "", nestingDepth: 0, agentName: "", archived: false, status: "done", createdAt: nowIso, lastModifiedAt: nowIso, models: ["Gemini 4"], primaryModel: "Gemini 4", callCount: 4, stepCount: 4, inputTokens: 100_000, cacheReadTokens: 200_000, outputTokens: 20_000, thinkingTokens: 0, responseTokens: 20_000, totalTokens: 320_000, cacheHitRate: 0.66, peakContextUsed: 200_000, contextLimit: 512_000, totalLatencyMs: 1000, estimatedCostUsd: 45, cacheSavedUsd: 5, subagentCount: 0 }],
      availableWorkspaces: [],
      availableModels: [],
    };
    const mockProvider: TelemetryProvider = {
      getSummary: () => mockSummary,
      getConversationDetail: () => null,
      getHealth: () => mockSummary.health,
    };

    const fc = createLocalFamilyController(mockProvider, { stateRootDir: stateRoot, configDir });
    const srv = createTelemetryHttpServer(mockProvider, { familyController: fc });
    const port = await getFreePort();
    await new Promise<void>((resolve) => srv.listen(port, "127.0.0.1", () => resolve()));

    try {
      // 保存 1 人自用预算（$50 上限，当前已用 $45 = 90% → warn）
      const putRes = await fetch(`http://127.0.0.1:${port}/api/family/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          rules: { poolName: "个人周预算", poolWeeklyCapUsd: 50, warnPct: 80, limitPct: 100, poolTightPct: 100 },
          members: [{ id: "owner", label: "我自己", weight: 1, isOwner: true }],
        }),
      });
      expect(putRes.status).toBe(200);
      const dash = await putRes.json();
      expect(dash.configured).toBe(true);
      expect(dash.members[0].usedPctOfFairShare).toBe(90);
      expect(dash.members[0].status).toBe("warn");

      // 本地预算文件已自动写入，PreInvocation Hook 首次触发 80% 预警、二次同周期自动去重
      const budgetPath = path.join(configDir, "family-budget.json");
      const hookStatePath = path.join(stateRoot, "family-hook-state.json");
      expect(fs.existsSync(budgetPath)).toBe(true);

      const compactHook = await import(COMPACT_HOOK_URL);
      const familyHook = await import(FAMILY_HOOK_URL);
      const res1 = compactHook.handlePreInvocation({}, { budgetPath, statePath: hookStatePath });
      expect(res1.injectSteps?.[0]?.systemMessage?.systemMessage).toContain(familyHook.FAMILY_BUDGET_MARKER);
      expect(res1.terminationBehavior).toBe("");
      const res2 = compactHook.handlePreInvocation({}, { budgetPath, statePath: hookStatePath });
      expect(res2).toEqual({});

      // 切换为暂停状态 → 立即触发红灯暂停提醒
      familyHook.writeFamilyBudgetSnapshot({
        ...JSON.parse(fs.readFileSync(budgetPath, "utf8")),
        ownerAction: "pause",
        status: "paused",
        updatedAt: new Date().toISOString(),
      }, budgetPath);
      const resPause = compactHook.handlePreInvocation({}, { budgetPath, statePath: hookStatePath });
      expect(resPause.injectSteps?.[0]?.systemMessage?.systemMessage).toContain("暂停提醒");
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
