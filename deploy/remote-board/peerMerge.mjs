/**
 * Input: Node 22 内置 crypto/fs/path/zlib 模块、主快照单视图对象与各副机上报的脱敏 PeerLedgerPayload 集合。
 * Output: 导出 sanitizePeerId、createPeerLedgerStore、mergePeerLedgersIntoSummary、mergePeerLedgersIntoSources 与 findPeerConversationDetail，实现远程看板多机云端直合（零重复计算、双存储持久化）。
 * Pos: GCP Cloud Run 与自有 VPS 远程看板的跨机云端实时合并引擎（deploy/remote-board/peerMerge.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const PEER_TTL_MS = 45_000;
const BJ_OFFSET_MS = 8 * 3600_000;

export function sanitizePeerId(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "peer";
}

function isClaudeModel(name, id = "") {
  return /claude|opus|sonnet|haiku/i.test(`${name || ""} ${id || ""}`);
}

function matchesModelFilter(step, modelQuery) {
  if (!modelQuery) return true;
  if (modelQuery === "pool:claude") return isClaudeModel(step.modelName, step.modelId);
  if (modelQuery === "pool:gemini") return !isClaudeModel(step.modelName, step.modelId);
  const q = modelQuery.toLowerCase();
  return `${step.modelName || ""} ${step.modelId || ""}`.toLowerCase().includes(q);
}

function toBjDayKey(ms) {
  const d = new Date(ms + BJ_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatBjClock(iso) {
  const ms = Date.parse(iso || "");
  const bj = new Date((Number.isFinite(ms) ? ms : Date.now()) + BJ_OFFSET_MS);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}:${p(bj.getUTCSeconds())}`;
}

function buildAccountKeyIndex(sources = []) {
  const keyToSource = new Map();
  const sourceById = new Map();
  for (const s of sources || []) {
    if (!s || !s.id) continue;
    sourceById.set(s.id, s);
    if (typeof s.accountKey === "string" && s.accountKey.trim()) {
      keyToSource.set(s.accountKey.trim(), s);
    }
  }
  return { keyToSource, sourceById };
}

function resolveTargetSource(acc, peer, { keyToSource, sourceById }) {
  if (acc.accountKey && keyToSource.has(acc.accountKey)) return keyToSource.get(acc.accountKey);
  if (acc.targetSourceId && sourceById.has(acc.targetSourceId)) return sourceById.get(acc.targetSourceId);
  if (!acc.accountKey && acc.sourceId && sourceById.has(acc.sourceId)) return sourceById.get(acc.sourceId);
  return {
    id: `peer:${peer.peerId}:${acc.sourceId || "default"}`,
    label: acc.label ? `${acc.label} (${peer.label || peer.peerId})` : peer.label || peer.peerId,
    kind: "custom",
    accountKey: acc.accountKey || undefined,
    isSyntheticPeer: true,
  };
}

function projectPeerConv(conv, startMs, endMs, modelQuery) {
  const steps = Array.isArray(conv.steps) ? conv.steps : [];
  const kept = [];
  for (const s of steps) {
    const ts = Date.parse(s.timestamp || "");
    if (!Number.isFinite(ts)) continue;
    if (Number.isFinite(startMs) && ts < startMs) continue;
    if (Number.isFinite(endMs) && ts > endMs) continue;
    if (!matchesModelFilter(s, modelQuery)) continue;
    kept.push({ ...s, _ts: ts });
  }
  if (kept.length === 0) return null;

  let inputTokens = 0, cacheReadTokens = 0, outputTokens = 0, thinkingTokens = 0, responseTokens = 0;
  let totalLatencyMs = 0, estimatedCostUsd = 0, cacheSavedUsd = 0, peakContextUsed = 0, contextLimit = 0;
  const modelTotals = new Map();
  for (const s of kept) {
    const inp = Number(s.inputTokens) || 0;
    const cr = Number(s.cacheReadTokens) || 0;
    const out = Number(s.outputTokens) || 0;
    const th = Number(s.thinkingTokens) || 0;
    const resp = Number(s.responseTokens) || (th > 0 ? Math.max(0, out - th) : out);
    inputTokens += inp; cacheReadTokens += cr; outputTokens += out; thinkingTokens += th; responseTokens += resp;
    totalLatencyMs += Number(s.latencyMs) || 0;
    estimatedCostUsd += Number(s.estimatedCostUsd) || 0;
    cacheSavedUsd += Number(s.cacheSavedUsd) || 0;
    if ((Number(s.contextUsed) || 0) > peakContextUsed) peakContextUsed = Number(s.contextUsed) || 0;
    if ((Number(s.contextLimit) || 0) > contextLimit) contextLimit = Number(s.contextLimit) || 0;
    const mn = s.modelName || conv.primaryModel || "Unknown Model";
    modelTotals.set(mn, (modelTotals.get(mn) || 0) + (Number(s.totalTokens) || inp + cr + out));
  }
  const totalTokens = inputTokens + cacheReadTokens + outputTokens;
  const promptSum = inputTokens + cacheReadTokens;
  const models = [...modelTotals.entries()].sort((a, b) => b[1] - a[1]).map(([m]) => m);
  const lastStep = kept[kept.length - 1];
  return {
    summary: {
      ...conv,
      steps: undefined,
      toolUsageCounts: undefined,
      firstPromptPreview: "",
      workspacePath: "",
      workspaceUri: "",
      models,
      primaryModel: models[0] || conv.primaryModel || "Unknown Model",
      callCount: kept.length,
      inputTokens, cacheReadTokens, outputTokens, thinkingTokens, responseTokens, totalTokens,
      cacheHitRate: promptSum > 0 ? cacheReadTokens / promptSum : 0,
      peakContextUsed,
      latestContextUsed: Number(lastStep?.contextUsed) || (Number(lastStep?.inputTokens) || 0) + (Number(lastStep?.cacheReadTokens) || 0),
      contextLimit: contextLimit || Number(conv.contextLimit) || 0,
      totalLatencyMs, estimatedCostUsd, cacheSavedUsd,
      lastModifiedAt: lastStep?.timestamp || conv.lastModifiedAt,
    },
    steps: kept,
  };
}

function pickFresherQuotaBadge(a, b) {
  if (!a) return b;
  if (!b) return a;
  const ta = Date.parse(a.updatedAt || "") || 0;
  const tb = Date.parse(b.updatedAt || "") || 0;
  return tb > ta ? b : a;
}

/** 将全部副机中尚未合入主快照的增量实时直合到单个视图（按 conversationId 严格去重，零双算） */
export function mergePeerLedgersIntoSummary(baseView, peerState, opts = {}) {
  const peers = peerState?.peers ? Object.values(peerState.peers) : [];
  if (!baseView || peers.length === 0) return baseView;

  const sourceParam = (opts.sourceParam || "all").trim() || "all";
  const modelQuery = (opts.model || "").trim();
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const todayKey = toBjDayKey(nowMs);
  const baseSources = Array.isArray(baseView.sources) ? baseView.sources : [];
  const keyIdx = buildAccountKeyIndex(baseSources);

  const winStartMs = baseView.quotaWindow?.windowStart ? Date.parse(baseView.quotaWindow.windowStart) : NaN;
  const winEndMs = baseView.quotaWindow?.windowEnd ? Date.parse(baseView.quotaWindow.windowEnd) : NaN;

  const existingById = new Map((baseView.conversations || []).map((c) => [c.conversationId, c]));
  const additions = []; // { target, prev, projected, deltaSteps, isNew }
  const mergedLiveQuota = baseView.liveQuota ? { ...baseView.liveQuota } : undefined;
  const peerQuotaBySource = new Map();
  let latestPeerSync = "";

  for (const peer of peers) {
    if (!peer || !Array.isArray(peer.accounts)) continue;
    if (peer.syncedAt && peer.syncedAt > latestPeerSync) latestPeerSync = peer.syncedAt;
    for (const acc of peer.accounts) {
      if (!acc || !Array.isArray(acc.conversations)) continue;
      const target = resolveTargetSource(acc, peer, keyIdx);
      if (sourceParam !== "all" && target.id !== sourceParam) continue;

      if (acc.weeklyQuota) {
        const curQ = peerQuotaBySource.get(target.id) || {};
        peerQuotaBySource.set(target.id, {
          ...(curQ.gemini || acc.weeklyQuota.gemini ? { gemini: pickFresherQuotaBadge(curQ.gemini, acc.weeklyQuota.gemini) } : {}),
          ...(curQ.claude || acc.weeklyQuota.claude ? { claude: pickFresherQuotaBadge(curQ.claude, acc.weeklyQuota.claude) } : {}),
        });
      }
      if (acc.liveQuota && mergedLiveQuota && (sourceParam !== "all" || baseSources.length <= 1)) {
        for (const [pk, lq] of Object.entries(acc.liveQuota)) {
          mergedLiveQuota[pk] = pickFresherQuotaBadge(mergedLiveQuota[pk], lq);
        }
      }

      for (const rawConv of acc.conversations) {
        if (!rawConv || !rawConv.conversationId) continue;
        const proj = projectPeerConv(rawConv, winStartMs, winEndMs, modelQuery);
        if (!proj) continue;
        const prev = existingById.get(rawConv.conversationId);
        if (prev && (prev.callCount || 0) >= proj.summary.callCount && (prev.totalTokens || 0) >= proj.summary.totalTokens) {
          continue; // 主快照已含相同或更新版本，跳过防双算
        }
        let deltaSteps = proj.steps;
        if (prev) {
          const prevCalls = Number(prev.callCount) || 0;
          const prevLastMs = Date.parse(prev.lastModifiedAt || "") || 0;
          deltaSteps = proj.steps.filter((s, idx) => idx >= prevCalls || s._ts > prevLastMs);
          if (deltaSteps.length === 0) continue;
        }
        const taggedSummary = {
          ...proj.summary,
          sourceId: target.id,
          sourceLabel: target.label,
        };
        existingById.set(rawConv.conversationId, taggedSummary);
        additions.push({ target, prev, projected: taggedSummary, deltaSteps, isNew: !prev });
      }
    }
  }

  const hasQuotaUpdates = peerQuotaBySource.size > 0;
  if (additions.length === 0 && !hasQuotaUpdates) return baseView;

  // 1. 合并 conversations、totals、byModel、byWorkspace、dailyTrend、callTimeline 与 sources
  const totals = { ...(baseView.totals || {}) };
  const byModelMap = new Map((baseView.byModel || []).map((m) => [m.modelName, { ...m }]));
  const byWsMap = new Map((baseView.byWorkspace || []).map((w) => [w.workspaceName, { ...w }]));
  const dayMap = new Map((baseView.dailyTrend || []).map((b) => [b.bucketKey, { ...b, models: (b.models || []).map((x) => ({ ...x })) }]));
  const sourcesMap = new Map(baseSources.map((s) => [s.id, { ...s }]));
  const convMap = new Map((baseView.conversations || []).map((c) => [c.conversationId, c]));
  const availWs = new Set(baseView.availableWorkspaces || []);
  const availModels = new Set(baseView.availableModels || []);
  const extraTimeline = [];

  for (const [sid, wq] of peerQuotaBySource.entries()) {
    const existingSrc = sourcesMap.get(sid);
    if (existingSrc) {
      const mergedWq = {
        ...(existingSrc.weeklyQuota?.gemini || wq.gemini ? { gemini: pickFresherQuotaBadge(existingSrc.weeklyQuota?.gemini, wq.gemini) } : {}),
        ...(existingSrc.weeklyQuota?.claude || wq.claude ? { claude: pickFresherQuotaBadge(existingSrc.weeklyQuota?.claude, wq.claude) } : {}),
      };
      sourcesMap.set(sid, { ...existingSrc, weeklyQuota: mergedWq });
    }
  }

  for (const { target, prev, projected, deltaSteps, isNew } of additions) {
    convMap.set(projected.conversationId, projected);
    if (projected.workspaceName) availWs.add(projected.workspaceName);
    for (const mn of projected.models || []) availModels.add(mn);

    if (isNew) {
      totals.conversationCount = (totals.conversationCount || 0) + 1;
      if (projected.parentConversationId) totals.subagentCount = (totals.subagentCount || 0) + 1;
    }

    let dCalls = 0, dInp = 0, dCr = 0, dOut = 0, dTh = 0, dResp = 0, dTot = 0, dCost = 0, dSaved = 0;
    let dTodayTok = 0, dTodayCost = 0;
    const seenModels = new Set();

    for (const s of deltaSteps) {
      const inp = Number(s.inputTokens) || 0;
      const cr = Number(s.cacheReadTokens) || 0;
      const out = Number(s.outputTokens) || 0;
      const th = Number(s.thinkingTokens) || 0;
      const resp = Number(s.responseTokens) || (th > 0 ? Math.max(0, out - th) : out);
      const tot = Number(s.totalTokens) || inp + cr + out;
      const cost = Number(s.estimatedCostUsd) || 0;
      const saved = Number(s.cacheSavedUsd) || 0;
      const mn = s.modelName || projected.primaryModel || "Unknown Model";
      const dayKey = toBjDayKey(s._ts);

      dCalls += 1; dInp += inp; dCr += cr; dOut += out; dTh += th; dResp += resp; dTot += tot; dCost += cost; dSaved += saved;
      if (dayKey === todayKey) { dTodayTok += tot; dTodayCost += cost; }

      // byModel
      let mb = byModelMap.get(mn);
      if (!mb) {
        mb = {
          modelName: mn, modelId: s.modelId || mn, conversationCount: 0, callCount: 0,
          inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, totalTokens: 0,
          cacheHitRate: 0, avgLatencyMs: 0, avgOutputTps: 0, avgStreamingTps: 0,
          estimatedCostUsd: 0, cacheSavedUsd: 0, shareOfTotalTokens: 0,
        };
        byModelMap.set(mn, mb);
      }
      if (isNew && !seenModels.has(mn)) { mb.conversationCount += 1; seenModels.add(mn); }
      mb.callCount += 1; mb.inputTokens += inp; mb.cacheReadTokens += cr; mb.outputTokens += out;
      mb.thinkingTokens += th; mb.responseTokens += resp; mb.totalTokens += tot;
      mb.estimatedCostUsd += cost; mb.cacheSavedUsd += saved;

      // dailyTrend
      let db = dayMap.get(dayKey);
      if (!db) {
        db = {
          bucketKey: dayKey, label: dayKey.slice(5), callCount: 0,
          inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, totalTokens: 0,
          estimatedCostUsd: 0, models: [],
        };
        dayMap.set(dayKey, db);
      }
      db.callCount += 1; db.inputTokens += inp; db.cacheReadTokens += cr; db.outputTokens += out;
      db.thinkingTokens += th; db.totalTokens += tot; db.estimatedCostUsd += cost;
      let dm = db.models.find((x) => x.modelName === mn);
      if (!dm) {
        dm = { modelName: mn, modelId: s.modelId || mn, callCount: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0 };
        db.models.push(dm);
      }
      dm.callCount += 1; dm.inputTokens += inp; dm.cacheReadTokens += cr; dm.outputTokens += out; dm.totalTokens += tot; dm.estimatedCostUsd += cost;

      extraTimeline.push({
        seq: 0,
        conversationId: projected.conversationId,
        conversationTitle: projected.title,
        rootConversationId: projected.parentConversationId || projected.conversationId,
        rootConversationTitle: projected.title,
        callIndex: Number(s.callIndex) || 0,
        timestamp: s.timestamp,
        modelName: mn,
        inputTokens: inp, cacheReadTokens: cr, outputTokens: out, totalTokens: tot,
        cumulativeTokens: 0, modelCumulativeTokens: 0,
        latencyMs: Number(s.latencyMs) || 0, ttftMs: Number(s.ttftMs) || 0, outputTps: 0,
        estimatedCostUsd: cost,
      });
    }

    totals.callCount = (totals.callCount || 0) + dCalls;
    totals.inputTokens = (totals.inputTokens || 0) + dInp;
    totals.cacheReadTokens = (totals.cacheReadTokens || 0) + dCr;
    totals.outputTokens = (totals.outputTokens || 0) + dOut;
    totals.thinkingTokens = (totals.thinkingTokens || 0) + dTh;
    totals.responseTokens = (totals.responseTokens || 0) + dResp;
    totals.totalTokens = (totals.totalTokens || 0) + dTot;
    totals.estimatedCostUsd = (totals.estimatedCostUsd || 0) + dCost;
    totals.cacheSavedUsd = (totals.cacheSavedUsd || 0) + dSaved;
    totals.todayTotalTokens = (totals.todayTotalTokens || 0) + dTodayTok;
    totals.todayEstimatedCostUsd = (totals.todayEstimatedCostUsd || 0) + dTodayCost;

    // byWorkspace
    const wsName = projected.workspaceName || "未归类";
    let wb = byWsMap.get(wsName);
    if (!wb) {
      wb = {
        workspaceName: wsName, workspacePath: "", conversationCount: 0, subagentCount: 0, callCount: 0,
        inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, cacheHitRate: 0,
        estimatedCostUsd: 0, lastActiveAt: projected.lastModifiedAt || "", shareOfTotalTokens: 0,
      };
      byWsMap.set(wsName, wb);
    }
    if (isNew) {
      wb.conversationCount += 1;
      if (projected.parentConversationId) wb.subagentCount += 1;
    }
    wb.callCount += dCalls; wb.inputTokens += dInp; wb.cacheReadTokens += dCr; wb.outputTokens += dOut;
    wb.totalTokens += dTot; wb.estimatedCostUsd += dCost;
    if ((projected.lastModifiedAt || "") > (wb.lastActiveAt || "")) wb.lastActiveAt = projected.lastModifiedAt;

    // sources card
    let srcCard = sourcesMap.get(target.id);
    if (!srcCard) {
      srcCard = {
        id: target.id, label: target.label, kind: target.kind || "custom", dataDir: "", exists: true,
        conversationCount: 0, callCount: 0, totalTokens: 0, todayTotalTokens: 0, todayEstimatedCostUsd: 0,
        estimatedCostUsd: 0, cacheHitRate: 0, lastActiveAt: "",
        ...(target.accountKey ? { accountKey: target.accountKey } : {}),
        ...(peerQuotaBySource.get(target.id) ? { weeklyQuota: peerQuotaBySource.get(target.id) } : {}),
      };
      sourcesMap.set(target.id, srcCard);
    }
    if (isNew) srcCard.conversationCount = (srcCard.conversationCount || 0) + 1;
    srcCard.callCount = (srcCard.callCount || 0) + dCalls;
    srcCard.totalTokens = (srcCard.totalTokens || 0) + dTot;
    srcCard.todayTotalTokens = (srcCard.todayTotalTokens || 0) + dTodayTok;
    srcCard.todayEstimatedCostUsd = (srcCard.todayEstimatedCostUsd || 0) + dTodayCost;
    srcCard.estimatedCostUsd = (srcCard.estimatedCostUsd || 0) + dCost;
    if ((projected.lastModifiedAt || "") > (srcCard.lastActiveAt || "")) srcCard.lastActiveAt = projected.lastModifiedAt;
    void prev;
  }

  const grandPrompt = (totals.inputTokens || 0) + (totals.cacheReadTokens || 0);
  totals.cacheHitRate = grandPrompt > 0 ? (totals.cacheReadTokens || 0) / grandPrompt : 0;
  const grandTotal = totals.totalTokens || 0;

  const byModel = [...byModelMap.values()]
    .map((m) => {
      const p = m.inputTokens + m.cacheReadTokens;
      return { ...m, cacheHitRate: p > 0 ? m.cacheReadTokens / p : 0, shareOfTotalTokens: grandTotal > 0 ? m.totalTokens / grandTotal : 0 };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const byWorkspace = [...byWsMap.values()]
    .map((w) => {
      const p = w.inputTokens + w.cacheReadTokens;
      return { ...w, cacheHitRate: p > 0 ? w.cacheReadTokens / p : 0, shareOfTotalTokens: grandTotal > 0 ? w.totalTokens / grandTotal : 0 };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const dailyTrend = [...dayMap.values()]
    .map((b) => ({ ...b, models: b.models.sort((a, c) => c.estimatedCostUsd - a.estimatedCostUsd) }))
    .sort((a, b) => a.bucketKey.localeCompare(b.bucketKey));

  const conversations = [...convMap.values()].sort((a, b) => (b.lastModifiedAt || "").localeCompare(a.lastModifiedAt || ""));

  let callTimeline = baseView.callTimeline || [];
  if (extraTimeline.length > 0) {
    const mergedTl = [...callTimeline, ...extraTimeline].sort((a, b) => (a.timestamp || "").localeCompare(b.timestamp || ""));
    let cum = 0;
    const perModel = new Map();
    callTimeline = mergedTl.map((n, i) => {
      const t = Number(n.totalTokens) || 0;
      cum += t;
      const mc = (perModel.get(n.modelName) || 0) + t;
      perModel.set(n.modelName, mc);
      return { ...n, seq: i + 1, cumulativeTokens: cum, modelCumulativeTokens: mc };
    });
  }

  const sources = [...sourcesMap.values()].sort((a, b) => (b.estimatedCostUsd || 0) - (a.estimatedCostUsd || 0) || (b.totalTokens || 0) - (a.totalTokens || 0));
  const peerSuffix = latestPeerSync ? ` · +${peers.length}台副机 (${formatBjClock(latestPeerSync)})` : ` · +${peers.length}台副机`;
  const nextHealth = baseView.health
    ? { ...baseView.health, dataDir: `${baseView.health.dataDir || "云端直合镜像"}${peerSuffix}` }
    : baseView.health;

  return {
    ...baseView,
    health: nextHealth,
    totals,
    byModel,
    byWorkspace,
    dailyTrend,
    conversations,
    callTimeline,
    availableWorkspaces: [...availWs].sort(),
    availableModels: [...availModels].sort(),
    sources,
    ...(mergedLiveQuota ? { liveQuota: mergedLiveQuota } : {}),
  };
}

/** 为副机独有账号构造空视图壳，保留主视图周期边界与全量账号卡片列表 */
export function buildEmptyPeerViewShell(templateView, allSources, syncLabel) {
  return {
    ...templateView,
    health: { ...(templateView?.health || {}), dataDir: syncLabel },
    totals: {
      conversationCount: 0, subagentCount: 0, callCount: 0,
      inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, totalTokens: 0,
      cacheHitRate: 0, avgLatencyMs: 0, avgTtftMs: 0, avgOutputTps: 0, avgStreamingTps: 0,
      estimatedCostUsd: 0, cacheSavedUsd: 0, todayTotalTokens: 0, todayEstimatedCostUsd: 0,
    },
    callTimeline: [], dailyTrend: [], byModel: [], byWorkspace: [], conversations: [],
    availableWorkspaces: [], availableModels: [],
    sources: allSources || [],
  };
}

/** 合并副机账号状态到 /api/sources 列表（补充独有账号卡片并择新合并 weeklyQuota） */
export function mergePeerLedgersIntoSources(baseSources, peerState) {
  const peers = peerState?.peers ? Object.values(peerState.peers) : [];
  if (peers.length === 0) return baseSources || [];
  const list = (baseSources || []).map((s) => ({ ...s }));
  const keyIdx = buildAccountKeyIndex(list);
  const byId = new Map(list.map((s) => [s.id, s]));
  for (const peer of peers) {
    for (const acc of peer?.accounts || []) {
      const target = resolveTargetSource(acc, peer, keyIdx);
      let card = byId.get(target.id);
      if (!card) {
        const totalTokens = (acc.conversations || []).reduce((a, c) => a + (Number(c.totalTokens) || 0), 0);
        const estimatedCostUsd = (acc.conversations || []).reduce((a, c) => a + (Number(c.estimatedCostUsd) || 0), 0);
        const callCount = (acc.conversations || []).reduce((a, c) => a + (Number(c.callCount) || 0), 0);
        card = {
          id: target.id, label: target.label, kind: target.kind || "custom", dataDir: "", exists: true,
          conversationCount: (acc.conversations || []).length, callCount, totalTokens,
          todayTotalTokens: 0, todayEstimatedCostUsd: 0, estimatedCostUsd, cacheHitRate: 0, lastActiveAt: peer.syncedAt || "",
          ...(target.accountKey ? { accountKey: target.accountKey } : {}),
        };
        byId.set(target.id, card);
      }
      if (acc.weeklyQuota) {
        card.weeklyQuota = {
          ...(card.weeklyQuota?.gemini || acc.weeklyQuota.gemini ? { gemini: pickFresherQuotaBadge(card.weeklyQuota?.gemini, acc.weeklyQuota.gemini) } : {}),
          ...(card.weeklyQuota?.claude || acc.weeklyQuota.claude ? { claude: pickFresherQuotaBadge(card.weeklyQuota?.claude, acc.weeklyQuota.claude) } : {}),
        };
      }
    }
  }
  return [...byId.values()].sort((a, b) => (b.estimatedCostUsd || 0) - (a.estimatedCostUsd || 0) || (b.totalTokens || 0) - (a.totalTokens || 0));
}

/** 统一处理 /api/peer-ledger 的 POST / GET / DELETE 请求（带 PUSH_TOKEN 鉴权） */
export async function handlePeerLedgerRoute(req, res, pathname, peerStore, { extractToken, isTokenValid, readBody, sendJson }) {
  if (pathname !== "/api/peer-ledger" && !pathname.startsWith("/api/peer-ledger/")) return false;
  const token = extractToken(req);
  if (!token || !isTokenValid(token)) {
    sendJson(res, 401, { error: "Unauthorized" });
    return true;
  }
  if (pathname === "/api/peer-ledger" && req.method === "GET") {
    const state = await peerStore.get(false);
    const etag = state?.revision ? `W/"peer-${state.revision}"` : `W/"peer-empty"`;
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, { ETag: etag, "Cache-Control": "no-store" });
      res.end();
      return true;
    }
    sendJson(res, 200, { ok: true, revision: state?.revision || "", peers: state?.peers || {} }, req, { ETag: etag });
    return true;
  }
  if (pathname === "/api/peer-ledger" && req.method === "POST") {
    const rawBuf = await readBody(req);
    const enc = String(req.headers["content-encoding"] || "").toLowerCase();
    let payload;
    try {
      payload = JSON.parse((enc === "gzip" ? zlib.gunzipSync(rawBuf) : rawBuf).toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "Invalid peer ledger JSON" });
      return true;
    }
    if (!payload || typeof payload !== "object" || !payload.peerId || !Array.isArray(payload.accounts)) {
      sendJson(res, 400, { error: "Invalid peer ledger shape" });
      return true;
    }
    const result = payload.mode === "delta" ? await peerStore.applyDelta(payload) : await peerStore.upsert(payload);
    sendJson(res, result.ok ? 200 : result.status || 409, result, req);
    return true;
  }
  if (pathname.startsWith("/api/peer-ledger/") && req.method === "DELETE") {
    const peerId = decodeURIComponent(pathname.slice("/api/peer-ledger/".length));
    const result = await peerStore.remove(peerId);
    sendJson(res, 200, result, req);
    return true;
  }
  sendJson(res, 405, { error: "Method not allowed" });
  return true;
}

/** 服务端安全护栏：按配置强制匿名化并裁剪超期历史会话 */
function sanitizePeerConvOnServer(conv, peerLabel, forceAnonymize) {
  if (!conv || typeof conv !== "object") return conv;
  const tag = peerLabel || "副机";
  const shortId = String(conv.conversationId || "").slice(0, 6) || "000000";
  return {
    ...conv,
    firstPromptPreview: "",
    workspaceUri: "",
    workspacePath: "",
    ...(forceAnonymize
      ? {
          title: `${tag} ${conv.parentConversationId ? "子代理" : "会话"} (${shortId})`,
          runTitle: undefined,
          agentName: "",
          workspaceName: tag,
          toolUsageCounts: {},
          steps: Array.isArray(conv.steps) ? conv.steps.map((s) => ({ ...s, toolNames: [] })) : [],
        }
      : {}),
  };
}

function normalizePeerAccountsOnServer(accounts, peerLabel, { forceAnonymize = false, maxDays = 0 } = {}) {
  const cutoffMs = maxDays > 0 ? Date.now() - maxDays * 24 * 3600_000 : -Infinity;
  return (Array.isArray(accounts) ? accounts : []).map((acc) => {
    const convs = (Array.isArray(acc?.conversations) ? acc.conversations : [])
      .filter((c) => {
        if (!c || !c.conversationId) return false;
        const ts = Date.parse(c.lastModifiedAt || "");
        return !Number.isFinite(ts) || ts >= cutoffMs;
      })
      .map((c) => sanitizePeerConvOnServer(c, peerLabel, forceAnonymize))
      .sort((a, b) => (b.lastModifiedAt || "").localeCompare(a.lastModifiedAt || ""));
    return { ...acc, conversations: convs };
  });
}

function computePeersRevision(peersMap) {
  const keys = Object.keys(peersMap || {}).sort();
  if (keys.length === 0) return "";
  return crypto
    .createHash("sha1")
    .update(keys.map((k) => `${k}:${peersMap[k]?.revision || ""}`).join("|"))
    .digest("hex")
    .slice(0, 16);
}

/** 从副机账本集合中按 conversationId 查找原始脱敏会话详情（含完整 steps[]） */
export function findPeerConversationDetail(peerState, convId) {
  const peers = peerState?.peers ? Object.values(peerState.peers) : [];
  let best = null;
  for (const peer of peers) {
    for (const acc of peer?.accounts || []) {
      for (const c of acc?.conversations || []) {
        if (c && c.conversationId === convId) {
          if (!best || (c.steps?.length || 0) > (best.steps?.length || 0)) best = c;
        }
      }
    }
  }
  return best;
}

/** 创建支持 GCS / 本地磁盘双模式持久化的副机账本存储管理器（支持全量与按会话增量 Delta Upsert） */
export function createPeerLedgerStore({
  gcsBucket,
  gcsObject = "peer-ledgers.json.gz",
  diskFile,
  getGcpToken,
  forceAnonymize = false,
  maxDays = 0,
}) {
  let cache = { revision: "", peers: {} };
  let loadedAt = 0;
  let loadingPromise = null;

  async function readFromStorage() {
    if (gcsBucket && getGcpToken) {
      try {
        const token = await getGcpToken();
        const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(gcsBucket)}/o/${encodeURIComponent(gcsObject)}?alt=media`;
        const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`GCS peer read HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        const raw = buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf) : buf;
        return JSON.parse(raw.toString("utf8"));
      } catch (err) {
        console.error("[mitok-peer] GCS read error:", err.message);
        return null;
      }
    }
    if (!diskFile) return null;
    try {
      if (!fs.existsSync(diskFile)) return null;
      const buf = fs.readFileSync(diskFile);
      const raw = buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf) : buf;
      return JSON.parse(raw.toString("utf8"));
    } catch (err) {
      console.error("[mitok-peer] Disk read error:", err.message);
      return null;
    }
  }

  async function writeToStorage(state) {
    const gz = zlib.gzipSync(JSON.stringify(state), { level: 6 });
    if (gcsBucket && getGcpToken) {
      try {
        const token = await getGcpToken();
        const url = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(gcsBucket)}/o?uploadType=media&name=${encodeURIComponent(gcsObject)}`;
        const res = await fetch(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/gzip" },
          body: gz,
          signal: AbortSignal.timeout(12_000),
        });
        if (!res.ok) throw new Error(`GCS peer write HTTP ${res.status}`);
        return true;
      } catch (err) {
        console.error("[mitok-peer] GCS write error:", err.message);
        return false;
      }
    }
    if (!diskFile) return false;
    try {
      fs.mkdirSync(path.dirname(diskFile), { recursive: true });
      const tmp = `${diskFile}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, gz, { mode: 0o600 });
      fs.renameSync(tmp, diskFile);
      return true;
    } catch (err) {
      console.error("[mitok-peer] Disk write error:", err.message);
      return false;
    }
  }

  function refreshInBackground() {
    if (!loadingPromise) {
      loadingPromise = readFromStorage()
        .then((loaded) => {
          if (loaded && typeof loaded === "object" && loaded.peers) cache = loaded;
          loadedAt = Date.now();
          return cache;
        })
        .finally(() => { loadingPromise = null; });
    }
    return loadingPromise;
  }

  return {
    async get(forceRefresh = false) {
      if (loadedAt === 0 || forceRefresh) return refreshInBackground();
      if (gcsBucket && Date.now() - loadedAt > PEER_TTL_MS) void refreshInBackground();
      return cache;
    },
    async upsert(payload) {
      const peerId = sanitizePeerId(payload.peerId);
      const label = String(payload.label || peerId).trim().slice(0, 64);
      const cur = await this.get(false);
      const cleanAccounts = normalizePeerAccountsOnServer(payload.accounts, label, { forceAnonymize, maxDays });
      const nextPeers = {
        ...(cur?.peers || {}),
        [peerId]: {
          schemaVersion: 1,
          peerId,
          label,
          revision: String(payload.revision || crypto.randomBytes(6).toString("hex")),
          syncedAt: payload.syncedAt || new Date().toISOString(),
          receivedAt: new Date().toISOString(),
          accounts: cleanAccounts,
        },
      };
      const nextRev = computePeersRevision(nextPeers);
      cache = { revision: nextRev, peers: nextPeers };
      loadedAt = Date.now();
      const persisted = await writeToStorage(cache);
      return { ok: true, mode: "full", peerId, revision: nextRev, peerRevision: nextPeers[peerId].revision, peerCount: Object.keys(nextPeers).length, persisted };
    },
    async applyDelta(payload) {
      const peerId = sanitizePeerId(payload.peerId);
      const cur = await this.get(false);
      const prevPeer = cur?.peers?.[peerId];
      if (!prevPeer || !payload.baseRevision || prevPeer.revision !== payload.baseRevision) {
        return { ok: false, status: 409, needFull: true, reason: prevPeer ? "revision_mismatch" : "no_base", serverPeerRevision: prevPeer?.revision || null };
      }
      const label = String(payload.label || prevPeer.label || peerId).trim().slice(0, 64);
      const prevAccBySource = new Map((prevPeer.accounts || []).map((a) => [a.sourceId, a]));
      const removedAccSet = new Set(Array.isArray(payload.removedAccountSources) ? payload.removedAccountSources : []);
      let upserted = 0;
      let removed = 0;

      for (const patch of Array.isArray(payload.accounts) ? payload.accounts : []) {
        if (!patch || !patch.sourceId) continue;
        const prevAcc = prevAccBySource.get(patch.sourceId);
        const convMap = new Map((prevAcc?.conversations || []).map((c) => [c.conversationId, c]));
        for (const id of Array.isArray(patch.removeIds) ? patch.removeIds : []) {
          if (convMap.delete(id)) removed += 1;
        }
        for (const c of Array.isArray(patch.upsert) ? patch.upsert : []) {
          if (!c || !c.conversationId) continue;
          convMap.set(c.conversationId, sanitizePeerConvOnServer(c, label, forceAnonymize));
          upserted += 1;
        }
        prevAccBySource.set(patch.sourceId, {
          ...(prevAcc || {}),
          sourceId: patch.sourceId,
          label: patch.label ?? prevAcc?.label ?? patch.sourceId,
          ...(patch.accountKey !== undefined ? { accountKey: patch.accountKey } : {}),
          ...(patch.targetSourceId !== undefined ? { targetSourceId: patch.targetSourceId } : {}),
          ...(patch.weeklyQuota !== undefined ? { weeklyQuota: patch.weeklyQuota } : {}),
          ...(patch.liveQuota !== undefined ? { liveQuota: patch.liveQuota } : {}),
          conversations: [...convMap.values()],
        });
      }
      for (const sid of removedAccSet) prevAccBySource.delete(sid);

      const cleanAccounts = normalizePeerAccountsOnServer([...prevAccBySource.values()], label, { forceAnonymize, maxDays });
      const peerRevision = String(payload.nextRevision || crypto.randomBytes(6).toString("hex"));
      const nextPeers = {
        ...(cur?.peers || {}),
        [peerId]: {
          schemaVersion: 1,
          peerId,
          label,
          revision: peerRevision,
          syncedAt: payload.syncedAt || new Date().toISOString(),
          receivedAt: new Date().toISOString(),
          accounts: cleanAccounts,
        },
      };
      const nextRev = computePeersRevision(nextPeers);
      cache = { revision: nextRev, peers: nextPeers };
      loadedAt = Date.now();
      const persisted = await writeToStorage(cache);
      return { ok: true, mode: "delta", peerId, revision: nextRev, peerRevision, upserted, removed, peerCount: Object.keys(nextPeers).length, persisted };
    },
    async remove(rawPeerId) {
      const peerId = sanitizePeerId(rawPeerId);
      const cur = await this.get(false);
      const nextPeers = { ...(cur?.peers || {}) };
      const existed = peerId in nextPeers;
      delete nextPeers[peerId];
      const nextRev = computePeersRevision(nextPeers);
      cache = { revision: nextRev, peers: nextPeers };
      loadedAt = Date.now();
      const persisted = await writeToStorage(cache);
      return { ok: true, peerId, existed, peerCount: Object.keys(nextPeers).length, persisted };
    },
  };
}
