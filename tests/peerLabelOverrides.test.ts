/**
 * Input: vitest 断言工具、node:fs/os/path/http，以及 deploy/remote-board/{peerLabelOverrides,peerStore,peerMerge,snapshotOps}.mjs。
 * Output: 验证远程看板服务端 PEER_LABEL_OVERRIDES 解析与覆写、upsert/applyDelta rawRevision 兼容、映射变更驱动 epoch/revision/ETag 防 304 漏拉，以及云端直合引擎 Pi 源严格隔离。
 * Pos: 云端看板服务端副机别名覆写与 Pi 源隔离自动化测试套件（tests/peerLabelOverrides.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error — deploy/remote-board 为纯 Node MJS 运行时模块，无 .d.ts
import { parsePeerLabelOverrides, resolveEffectivePeerLabel, rewriteConvForPeerLabel } from "../deploy/remote-board/peerLabelOverrides.mjs";
// @ts-expect-error — deploy/remote-board 为纯 Node MJS 运行时模块，无 .d.ts
import { createPeerLedgerStore, handlePeerLedgerRoute } from "../deploy/remote-board/peerStore.mjs";
// @ts-expect-error — deploy/remote-board 为纯 Node MJS 运行时模块，无 .d.ts
import { mergePeerLedgersIntoSources, mergePeerLedgersIntoSummary } from "../deploy/remote-board/peerMerge.mjs";
// @ts-expect-error — deploy/remote-board 为纯 Node MJS 运行时模块，无 .d.ts
import { buildRemotePeerSyncStatuses } from "../deploy/remote-board/snapshotOps.mjs";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConv(id: string, title: string, workspaceName: string, tsIso: string, tokens = 10_000, cost = 0.05) {
  return {
    conversationId: id,
    title,
    firstPromptPreview: "",
    workspaceUri: "",
    workspaceName,
    workspacePath: "",
    parentConversationId: "",
    nestingDepth: 0,
    agentName: "",
    archived: false,
    status: "done",
    createdAt: tsIso,
    lastModifiedAt: tsIso,
    models: ["Gemini 4 Neon (High)"],
    primaryModel: "Gemini 4 Neon (High)",
    callCount: 1,
    stepCount: 1,
    inputTokens: Math.round(tokens * 0.2),
    cacheReadTokens: Math.round(tokens * 0.7),
    outputTokens: Math.round(tokens * 0.1),
    thinkingTokens: Math.round(tokens * 0.05),
    responseTokens: Math.round(tokens * 0.05),
    totalTokens: tokens,
    cacheHitRate: 0.78,
    peakContextUsed: Math.round(tokens * 0.9),
    latestContextUsed: Math.round(tokens * 0.9),
    contextLimit: 1_048_576,
    totalLatencyMs: 2500,
    estimatedCostUsd: cost,
    cacheSavedUsd: 0.02,
    subagentCount: 0,
    toolUsageCounts: {},
    steps: [
      {
        callIndex: 0,
        stepIndex: 0,
        timestamp: tsIso,
        modelId: "gemini-4-neon",
        modelName: "Gemini 4 Neon (High)",
        inputTokens: Math.round(tokens * 0.2),
        cacheReadTokens: Math.round(tokens * 0.7),
        outputTokens: Math.round(tokens * 0.1),
        thinkingTokens: Math.round(tokens * 0.05),
        responseTokens: Math.round(tokens * 0.05),
        totalTokens: tokens,
        contextUsed: Math.round(tokens * 0.9),
        contextLimit: 1_048_576,
        latencyMs: 2500,
        ttftMs: 0,
        toolNames: [],
        estimatedCostUsd: cost,
        cacheSavedUsd: 0.02,
        dataSource: "jsonl",
      },
    ],
  };
}

/** 模拟调用 handlePeerLedgerRoute 的 GET /api/peer-ledger 并捕获状态码、响应头与 JSON 体 */
async function invokePeerGet(
  peerStore: ReturnType<typeof createPeerLedgerStore>,
  urlPath: string,
  headers: Record<string, string> = {}
) {
  let status = 0;
  let respHeaders: Record<string, string> = {};
  let body: unknown = null;
  const req = {
    method: "GET",
    url: urlPath,
    headers: { "x-push-token": "secret-token", ...headers },
  } as unknown as http.IncomingMessage;
  const res = {
    writeHead(code: number, hdrs?: Record<string, string>) {
      status = code;
      respHeaders = { ...(hdrs || {}) };
    },
    end() {
      /* noop */
    },
  } as unknown as http.ServerResponse;

  await handlePeerLedgerRoute(req, res, "/api/peer-ledger", peerStore, {
    extractToken: (r: http.IncomingMessage) => String(r.headers["x-push-token"] || ""),
    isTokenValid: (t: string) => t === "secret-token",
    readBody: async () => Buffer.alloc(0),
    sendJson: (_res: http.ServerResponse, code: number, obj: unknown, _req?: unknown, extra?: Record<string, string>) => {
      status = code;
      respHeaders = { ...(extra || {}) };
      body = obj;
    },
  });

  return { status, headers: respHeaders, body: body as Record<string, unknown> | null };
}

describe("Server-side PEER_LABEL_OVERRIDES & Remote Pi Isolation", () => {
  it("parses comma/semicolon/newline/JSON/object overrides deterministically and rewrites anonymized titles safely", () => {
    const fromCsv = parsePeerLabelOverrides("office-mac=公司,helena-macbook-air=air,peer-2=微软");
    const fromJson = parsePeerLabelOverrides('{"peer-2":"微软","Office-Mac":"公司","helena-macbook-air":"air"}');
    const fromObj = parsePeerLabelOverrides({ "office-mac": "公司", "helena-macbook-air": "air", "peer-2": "微软" });
    const fromLines = parsePeerLabelOverrides("office-mac=公司;\nhelena-macbook-air=air\n=ignored\ninvalid_no_eq\npeer-2=微软");

    expect(fromCsv.map).toEqual({ "office-mac": "公司", "helena-macbook-air": "air", "peer-2": "微软" });
    expect(fromJson.sig).toBe(fromCsv.sig);
    expect(fromObj.sig).toBe(fromCsv.sig);
    expect(fromLines.sig).toBe(fromCsv.sig);
    expect(fromCsv.sig).toHaveLength(8);
    expect(parsePeerLabelOverrides("")).toEqual({ map: {}, sig: "" });

    expect(resolveEffectivePeerLabel("office-mac", "公司 Mac", fromCsv.map)).toBe("公司");
    expect(resolveEffectivePeerLabel("other-mac", "Home Mac", fromCsv.map)).toBe("Home Mac");

    const anonMain = rewriteConvForPeerLabel(
      { title: "公司 Mac 会话 (11aa22)", workspaceName: "公司 Mac" },
      "公司",
      "公司 Mac"
    );
    expect(anonMain).toEqual({ title: "公司 会话 (11aa22)", workspaceName: "公司" });

    const anonSub = rewriteConvForPeerLabel(
      { title: "MacBook Air 子代理 (def456)", workspaceName: "旧标签" },
      "air",
      "MacBook Air"
    );
    expect(anonSub).toEqual({ title: "air 子代理 (def456)", workspaceName: "air" });

    // 非匿名真实项目与标题（workspaceName 不等于旧 label 且标题非匿名模板）不误伤真实项目名
    const realConv = { title: "修复支付对账单", workspaceName: "hajimi_tok" };
    expect(rewriteConvForPeerLabel(realConv, "公司", "公司 Mac")).toBe(realConv);
  });

  it("applies overrides on upsert and applyDelta without spurious 409 and busts 304 when overrides change", async () => {
    const dir = mkTempDir("mitok-peer-ov-");
    const diskFile = path.join(dir, "peer-ledgers.json.gz");
    const t1 = "2026-12-10T01:00:00.000Z";
    const t2 = "2026-12-10T02:00:00.000Z";

    // 1. 先无覆写落盘旧数据
    const storePlain = createPeerLedgerStore({ diskFile });
    const up0 = await storePlain.upsert({
      peerId: "office-mac",
      label: "公司 Mac",
      revision: "rev-001",
      syncedAt: t1,
      accounts: [
        {
          sourceId: "t3:antigravity",
          label: "antigravity",
          accountKey: "acct-aaa",
          conversations: [makeConv("conv-111111", "公司 Mac 会话 (conv-1)", "公司 Mac", t1)],
        },
      ],
    });
    expect(up0.ok).toBe(true);
    const get0 = await invokePeerGet(storePlain, "/api/peer-ledger");
    expect(get0.status).toBe(200);
    const etag0 = get0.headers.ETag;
    const epoch0 = String(get0.body?.epoch || "");
    const seq0 = Number(get0.body?.seq || 0);
    const rev0 = ((get0.body?.peers as Record<string, { revision: string }>)["office-mac"]).revision;

    // 未变时同 ETag 正常命中 304
    const hit304 = await invokePeerGet(storePlain, `/api/peer-ledger?sinceSeq=${seq0}&sinceEpoch=${epoch0}`, {
      "if-none-match": etag0,
    });
    expect(hit304.status).toBe(304);

    // 2. 使用同一持久化文件 + PEER_LABEL_OVERRIDES 重建 store：必须穿透旧 ETag 与 sinceEpoch/sinceSeq 返回 200 full
    const storeOv1 = createPeerLedgerStore({
      diskFile,
      labelOverrides: "office-mac=公司,helena-macbook-air=air,peer-2=微软",
    });
    const get1 = await invokePeerGet(storeOv1, `/api/peer-ledger?sinceSeq=${seq0}&sinceEpoch=${epoch0}`, {
      "if-none-match": etag0,
    });
    expect(get1.status).toBe(200);
    expect(get1.body?.mode).toBe("full");
    expect(get1.headers.ETag).not.toBe(etag0);
    expect(get1.body?.epoch).not.toBe(epoch0);
    const peer1 = (get1.body?.peers as Record<string, Record<string, unknown>>)["office-mac"];
    expect(peer1.label).toBe("公司");
    expect(peer1.revision).not.toBe(rev0);
    expect("rawRevision" in peer1).toBe(false);
    const acc1 = (peer1.accounts as Array<{ conversations: Array<{ title: string; workspaceName: string }> }>)[0];
    expect(acc1.conversations[0].title).toBe("公司 会话 (conv-1)");
    expect(acc1.conversations[0].workspaceName).toBe("公司");

    // 3. 副机仍用本地原始 baseRevision="rev-001" 与本地旧 label 发送 applyDelta：绝不误报 409，且新旧会话均统一为 "公司"
    const deltaRes = await storeOv1.applyDelta({
      peerId: "office-mac",
      label: "公司 Mac",
      baseRevision: "rev-001",
      nextRevision: "rev-002",
      syncedAt: t2,
      accounts: [
        {
          sourceId: "t3:antigravity",
          label: "antigravity",
          accountKey: "acct-aaa",
          upsert: [makeConv("conv-222222", "公司 Mac 子代理 (conv-2)", "公司 Mac", t2)],
          removeIds: [],
        },
      ],
      removedAccountSources: [],
    });
    expect(deltaRes.ok).toBe(true);
    const getAfterDelta = await invokePeerGet(storeOv1, "/api/peer-ledger");
    const peerAfterDelta = (getAfterDelta.body?.peers as Record<string, Record<string, unknown>>)["office-mac"];
    expect(peerAfterDelta.label).toBe("公司");
    const convsAfterDelta = (peerAfterDelta.accounts as Array<{ conversations: Array<{ conversationId: string; title: string; workspaceName: string }> }>)[0].conversations;
    expect(convsAfterDelta).toHaveLength(2);
    for (const c of convsAfterDelta) {
      expect(c.workspaceName).toBe("公司");
      expect(c.title.startsWith("公司 ")).toBe(true);
    }

    // 4. 再次修改覆盖映射（公司 -> 总部）：epoch 不串接重复后缀，ETag 变化，显示名即时切换为 "总部"
    const storeOv2 = createPeerLedgerStore({ diskFile, labelOverrides: "office-mac=总部" });
    const get2 = await invokePeerGet(storeOv2, `/api/peer-ledger?sinceSeq=${getAfterDelta.body?.seq}&sinceEpoch=${getAfterDelta.body?.epoch}`, {
      "if-none-match": getAfterDelta.headers.ETag,
    });
    expect(get2.status).toBe(200);
    expect(get2.body?.mode).toBe("full");
    expect(get2.headers.ETag).not.toBe(getAfterDelta.headers.ETag);
    const epoch2 = String(get2.body?.epoch || "");
    expect(epoch2).not.toBe(String(getAfterDelta.body?.epoch || ""));
    expect(epoch2.startsWith(`${epoch0}-`)).toBe(true);
    expect(epoch2.split("-").length).toBe(2);
    const peer2 = (get2.body?.peers as Record<string, Record<string, unknown>>)["office-mac"];
    expect(peer2.label).toBe("总部");
    const convs2 = (peer2.accounts as Array<{ conversations: Array<{ title: string; workspaceName: string }> }>)[0].conversations;
    for (const c of convs2) {
      expect(c.workspaceName).toBe("总部");
      expect(c.title.startsWith("总部 ")).toBe(true);
    }
  });

  it("renders overridden labels in remote peer statuses and isolates remote Pi peer accounts from Antigravity", async () => {
    const dir = mkTempDir("mitok-remote-pi-");
    const diskFile = path.join(dir, "peer-ledgers.json.gz");
    const nowIso = "2026-12-10T03:00:00.000Z";
    const nowMs = Date.parse(nowIso);

    const store = createPeerLedgerStore({
      diskFile,
      labelOverrides: "office-mac=公司,helena-macbook-air=air,peer-2=微软",
    });

    await store.upsert({
      peerId: "helena-macbook-air",
      label: "Helena MacBook Air",
      revision: "air-r1",
      syncedAt: nowIso,
      accounts: [
        {
          sourceId: "t3:antigravity",
          label: "antigravity",
          accountKey: "acct-agy",
          conversations: [makeConv("agy-peer-1", "Helena MacBook Air 会话 (agy-p1)", "Helena MacBook Air", nowIso, 20_000, 0.12)],
        },
        {
          // 即使恶意/旧端给 Pi 账号误带了 accountKey / weeklyQuota / liveQuota，云端合并层也必须严格隔离
          sourceId: "pi:google-ai-ultra",
          label: "Pi · Google AI Ultra",
          kind: "pi",
          accountKey: "acct-agy",
          weeklyQuota: { gemini: { remainingPct: 12, source: "live", updatedAt: nowIso } },
          liveQuota: { "pool:gemini": { remainingPct: 12, resetTime: "2026-12-17T00:00:00.000Z", updatedAt: nowIso } },
          conversations: [makeConv("pi-peer-1", "Helena MacBook Air 会话 (pi-p1)", "Helena MacBook Air", nowIso, 50_000, 0.35)],
        },
      ],
    });
    await store.upsert({
      peerId: "peer-2",
      label: "Windows PC",
      revision: "win-r1",
      syncedAt: nowIso,
      accounts: [],
    });

    const peerState = await store.get(false);
    const statuses = buildRemotePeerSyncStatuses(peerState, nowMs);
    expect(statuses.map((s: { peerId: string; label: string }) => [s.peerId, s.label])).toEqual([
      ["helena-macbook-air", "air"],
      ["peer-2", "微软"],
    ]);

    const baseSources = [
      {
        id: "t3:antigravity",
        label: "antigravity",
        kind: "t3",
        dataDir: "",
        exists: true,
        accountKey: "acct-agy",
        conversationCount: 1,
        callCount: 1,
        totalTokens: 10_000,
        todayTotalTokens: 10_000,
        todayEstimatedCostUsd: 0.05,
        estimatedCostUsd: 0.05,
        cacheHitRate: 0.8,
        lastActiveAt: nowIso,
        weeklyQuota: { gemini: { remainingPct: 88, source: "live", updatedAt: "2026-12-10T02:00:00.000Z" } },
      },
    ];
    const mergedSources = mergePeerLedgersIntoSources(baseSources, peerState);
    const agyCard = mergedSources.find((s: { id: string }) => s.id === "t3:antigravity");
    const piCard = mergedSources.find((s: { id: string }) => s.id === "peer:helena-macbook-air:pi:google-ai-ultra");
    expect(agyCard).toBeDefined();
    expect(agyCard.weeklyQuota?.gemini?.remainingPct).toBe(88); // 未被 Pi 误带的 12% 覆盖
    expect(piCard).toBeDefined();
    expect(piCard.kind).toBe("pi");
    expect(piCard.label).toBe("Pi · Google AI Ultra (air)");
    expect(piCard.weeklyQuota).toBeUndefined();

    const baseView = {
      health: { dataDir: "云端镜像", exists: true },
      totals: {
        conversationCount: 1, subagentCount: 0, callCount: 1,
        inputTokens: 2000, cacheReadTokens: 7000, outputTokens: 1000, thinkingTokens: 500, responseTokens: 500,
        totalTokens: 10_000, cacheHitRate: 0.78, avgLatencyMs: 2500, avgTtftMs: 0, avgOutputTps: 4, avgStreamingTps: 4,
        estimatedCostUsd: 0.05, cacheSavedUsd: 0.02, todayTotalTokens: 10_000, todayEstimatedCostUsd: 0.05,
      },
      liveQuota: { "pool:gemini": { remainingPct: 88, resetTime: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-10T02:00:00.000Z" } },
      callTimeline: [],
      dailyTrend: [],
      byModel: [],
      byWorkspace: [],
      conversations: [],
      availableWorkspaces: [],
      availableModels: [],
      sources: baseSources,
    };

    // 单看 Antigravity 源时绝不混入 Pi 会话，且 liveQuota 保持 88%
    const mergedAgy = mergePeerLedgersIntoSummary(baseView, peerState, { sourceParam: "t3:antigravity", nowMs });
    expect(mergedAgy.conversations.map((c: { conversationId: string }) => c.conversationId)).toEqual(["agy-peer-1"]);
    expect(mergedAgy.conversations[0].title).toBe("air 会话 (agy-p1)");
    expect(mergedAgy.conversations[0].workspaceName).toBe("air");
    expect(mergedAgy.liveQuota?.["pool:gemini"]?.remainingPct).toBe(88);

    // 按当前源与模型池过滤副机徽标：无数据的副机（如 peer-2 在 Antigravity/Pi 下、全部副机在 Claude 池下）一律隐藏
    const sourcesWithPi = [...baseSources, { id: "pi:google-ai-ultra", label: "Pi · Google AI Ultra", kind: "pi" }];
    const piGeminiPeers = buildRemotePeerSyncStatuses(peerState, nowMs, {
      sourceParam: "pi:google-ai-ultra",
      baseSources: sourcesWithPi,
      modelQuery: "pool:gemini",
      quotaWindow: { mode: "7d", windowStart: "2026-12-03T03:00:00.000Z", windowEnd: "2026-12-10T04:00:00.000Z" },
    });
    expect(piGeminiPeers.map((p: { peerId: string; conversationCount: number }) => [p.peerId, p.conversationCount])).toEqual([
      ["helena-macbook-air", 1],
    ]);
    const piClaudePeers = buildRemotePeerSyncStatuses(peerState, nowMs, {
      sourceParam: "pi:google-ai-ultra",
      baseSources: sourcesWithPi,
      modelQuery: "pool:claude",
      quotaWindow: { mode: "7d", windowStart: "2026-12-03T03:00:00.000Z", windowEnd: "2026-12-10T04:00:00.000Z" },
    });
    expect(piClaudePeers).toEqual([]);
  });
});
