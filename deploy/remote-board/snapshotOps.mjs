/**
 * Input: Node 22 内置 crypto/fs/path/zlib、主快照视图对象、增量补丁 payload、副机账本状态、筛选参数与目标会话 ID。
 * Output: 导出 formatBeijingTime、applyViewPatch、applyDeltaSnapshot、applySyncLabel、stampFullViewRevs、parseSealedWindowBounds、resolveSummaryViewKey、getPeerConvIndex、buildPeerScopedViewShell、finalizePeerScopedView、filterSummaryInMemory、slimSummaryForWire、parseViewCookie、buildSummaryQueryStringServer、optimizeAppHtml、buildInlineBootHtml、sendCompressedHtml、buildRemotePeerSyncStatuses 与 buildSyntheticConversationDetail。
 * Pos: 远程只读镜像的纯函数快照增量合并、单视图指纹、副机步时间戳预索引、单副机视图壳构造、内存筛选、1-RTT HTML 内联压缩直出、副机健康状态汇总与合成详情模块（deploy/remote-board/snapshotOps.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const SEALED_WINDOW_RE = /^window:(\d+):(\d+)$/;
const SEALED_GRACE_MS = 5 * 60_000;
const peerConvIndexCache = new WeakMap();

/** 解析 window:<start>:<end> 并判定是否为已封板历史周期（结束时间早于当前 5 分钟以上） */
export function parseSealedWindowBounds(cycle, nowMs = Date.now()) {
  const m = SEALED_WINDOW_RE.exec(String(cycle || "").trim());
  if (!m) return { startMs: NaN, endMs: NaN, isSealed: false };
  const startMs = Number(m[1]);
  const endMs = Number(m[2]);
  const valid = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs;
  return { startMs: valid ? startMs : NaN, endMs: valid ? endMs : NaN, isSealed: valid && endMs < nowMs - SEALED_GRACE_MS };
}

/** 按既有回退优先级定位快照中的目标视图键（不存在则返回 null） */
export function resolveSummaryViewKey(summaries, sourceParam, cycle, model) {
  if (!summaries || typeof summaries !== "object") return null;
  const candidates = [
    `${sourceParam}|${cycle}|${model}`,
    `${sourceParam}|${cycle}|`,
    `${sourceParam}|7d|${model}`,
    `${sourceParam}|7d|`,
    `all|${cycle}|${model}`,
    `all|${cycle}|`,
    "all|7d|",
  ];
  for (const key of candidates) {
    if (summaries[key]) return key;
  }
  return null;
}

/** 计算单视图稳定内容短指纹（剔除动态同步时间标签 health.dataDir，避免未变历史视图被误刷失效） */
function hashSummaryView(view) {
  if (!view || typeof view !== "object") return "empty";
  const stable = view.health ? { ...view, health: { ...view.health, dataDir: "" } } : view;
  return crypto.createHash("sha1").update(JSON.stringify(stable)).digest("hex").slice(0, 12);
}

/** 为全量快照补齐逐视图独立内容指纹 viewRevs，确保全量重推后未变历史视图的 ETag 仍保持稳定 */
export function stampFullViewRevs(snap) {
  if (!snap || typeof snap !== "object" || !snap.summaries) return snap;
  const viewRevs = {};
  for (const [k, v] of Object.entries(snap.summaries)) {
    viewRevs[k] = hashSummaryView(v);
  }
  snap.viewRevs = viewRevs;
  snap.sourcesRev = crypto.createHash("sha1").update(JSON.stringify(snap.sources || [])).digest("hex").slice(0, 10);
  return snap;
}

/** 为副机单会话构建并 WeakMap 缓存预解析时间戳与时间边界（零污染原始持久化 JSON） */
export function getPeerConvIndex(conv) {
  if (!conv || typeof conv !== "object") return { minTs: Infinity, maxTs: -Infinity, steps: [] };
  const hit = peerConvIndexCache.get(conv);
  if (hit) return hit;
  const rawSteps = Array.isArray(conv.steps) ? conv.steps : [];
  const steps = [];
  let minTs = Infinity;
  let maxTs = -Infinity;
  for (const s of rawSteps) {
    if (!s) continue;
    const ts = Date.parse(s.timestamp || "");
    if (!Number.isFinite(ts)) continue;
    if (ts < minTs) minTs = ts;
    if (ts > maxTs) maxTs = ts;
    steps.push({ ...s, _ts: ts });
  }
  const idx = { minTs, maxTs, steps };
  peerConvIndexCache.set(conv, idx);
  return idx;
}

/** 构造单台副机独立视角空壳：保留宿主权威周期边界、可用模型池与全机成就累计，清零统计数组等待单副机账本直合 */
export function buildPeerScopedViewShell(templateView, filterSources, syncLabel) {
  const qw = templateView?.quotaWindow
    ? { ...templateView.quotaWindow, active5hTokens: 0, active7dTokens: 0 }
    : undefined;
  const out = {
    ...templateView,
    health: { ...(templateView?.health || {}), dataDir: syncLabel },
    ...(qw ? { quotaWindow: qw } : {}),
    totals: {
      conversationCount: 0, subagentCount: 0, callCount: 0,
      inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, totalTokens: 0,
      cacheHitRate: 0, avgLatencyMs: 0, avgTtftMs: 0, avgOutputTps: 0, avgStreamingTps: 0,
      estimatedCostUsd: 0, cacheSavedUsd: 0, todayTotalTokens: 0, todayEstimatedCostUsd: 0,
    },
    callTimeline: [], dailyTrend: [], byModel: [], byWorkspace: [], conversations: [],
    availableWorkspaces: [],
    availableModels: Array.isArray(templateView?.availableModels) ? [...templateView.availableModels] : [],
    sources: Array.isArray(filterSources) ? filterSources : (templateView?.sources || []),
  };
  delete out.liveQuota;
  delete out.prevCycleComparison;
  delete out.cacheTtl;
  return out;
}

/** 收尾单台副机直合视图：按会话与时间线回填平均耗时/输出 TPS，并剥离单机冗余的本机/远端拆分与整池 liveQuota */
export function finalizePeerScopedView(merged) {
  if (!merged || typeof merged !== "object") return merged;
  let latSum = 0;
  let outSum = 0;
  let callSum = 0;
  for (const c of merged.conversations || []) {
    const lat = Number(c?.totalLatencyMs) || 0;
    const out = Number(c?.outputTokens) || 0;
    const calls = Number(c?.callCount) || 0;
    if (lat > 0 && out > 0) {
      latSum += lat;
      outSum += out;
    }
    callSum += calls;
  }
  const avgOutputTps = latSum > 0 ? Number((outSum / (latSum / 1000)).toFixed(1)) : 0;
  const avgLatencyMs = callSum > 0 && latSum > 0 ? Math.round(latSum / callSum) : 0;
  const nextTotals = { ...(merged.totals || {}), avgLatencyMs, avgOutputTps, avgStreamingTps: avgOutputTps };
  delete nextTotals.localTotalTokens;
  delete nextTotals.peerTotalTokens;
  const out = { ...merged, totals: nextTotals };
  delete out.liveQuota;
  return out;
}

/** 将 ISO 时间格式化为北京时间 HH:mm:ss */
export function formatBeijingTime(iso) {
  const ms = Date.parse(iso || "");
  const bj = new Date((Number.isFinite(ms) ? ms : Date.now()) + 8 * 3600_000);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}:${p(bj.getUTCSeconds())}`;
}

/** 将单个视图的字段/时间线/会话增量补丁合入前序视图 */
export function applyViewPatch(prevView, patch) {
  if (!patch || typeof patch !== "object") return prevView;
  if (patch.mode === "full" && patch.data) return patch.data;
  if (!prevView) return null;

  const next = { ...prevView };
  for (const [k, v] of Object.entries(patch.fields || {})) {
    if (v === null) delete next[k];
    else next[k] = v;
  }
  if (patch.callTimelineDelta) {
    const d = patch.callTimelineDelta;
    if (d.mode === "replace" && Array.isArray(d.nodes)) {
      next.callTimeline = d.nodes;
    } else if (d.mode === "splice" && Array.isArray(d.tailNodes)) {
      const prevNodes = Array.isArray(prevView.callTimeline) ? prevView.callTimeline : [];
      const startIdx = d.startIdx || 0;
      const keepCount = d.keepCount || 0;
      next.callTimeline = [...prevNodes.slice(startIdx, startIdx + keepCount), ...d.tailNodes];
    } else if (d.mode === "append" && Array.isArray(d.nodes)) {
      const prevNodes = Array.isArray(prevView.callTimeline) ? prevView.callTimeline : [];
      const minSeq = Number.isFinite(d.minSeq) ? d.minSeq : -Infinity;
      next.callTimeline = [...prevNodes.filter((n) => n.seq >= minSeq && n.seq <= d.afterSeq), ...d.nodes];
    }
  }
  if (patch.conversationsDelta) {
    const cd = patch.conversationsDelta;
    if (cd.mode === "replace" && Array.isArray(cd.items)) {
      next.conversations = cd.items;
    } else if (cd.mode === "patch") {
      const byId = new Map((prevView.conversations || []).map((c) => [c.conversationId, c]));
      for (const c of cd.upsert || []) byId.set(c.conversationId, c);
      next.conversations = Array.isArray(cd.orderIds)
        ? cd.orderIds.map((id) => byId.get(id)).filter(Boolean)
        : [...byId.values()];
    }
  }
  return next;
}

/** 为快照中各视图写入远程同步时间标签 */
export function applySyncLabel(snap) {
  const syncLabel = `远程只读镜像 · 同步于 ${formatBeijingTime(snap.syncedAt || snap.receivedAt)}`;
  if (snap.health) {
    for (const sid of Object.keys(snap.health)) {
      if (snap.health[sid]) snap.health[sid] = { ...snap.health[sid], dataDir: syncLabel };
    }
  }
  for (const key of Object.keys(snap.summaries || {})) {
    const v = snap.summaries[key];
    if (v?.health) snap.summaries[key] = { ...v, health: { ...v.health, dataDir: syncLabel } };
  }
}

/** 将整包增量补丁合入内存主快照 */
export function applyDeltaSnapshot(prevSnap, payload) {
  if (!prevSnap || !prevSnap.summaries) return { ok: false, reason: "no_base" };
  if (!payload.baseRevision || prevSnap.revision !== payload.baseRevision) {
    return { ok: false, reason: "revision_mismatch", serverRevision: prevSnap.revision || null };
  }
  const nextSummaries = { ...prevSnap.summaries };
  const nextViewRevs = { ...(prevSnap.viewRevs || {}) };
  for (const existingKey of Object.keys(prevSnap.summaries)) {
    if (!nextViewRevs[existingKey]) nextViewRevs[existingKey] = prevSnap.revision || "init";
  }
  for (const key of payload.removedViewKeys || []) {
    delete nextSummaries[key];
    delete nextViewRevs[key];
  }
  for (const [key, patch] of Object.entries(payload.viewPatches || {})) {
    const merged = applyViewPatch(prevSnap.summaries[key], patch);
    if (!merged) return { ok: false, reason: `missing_view_base:${key}`, serverRevision: prevSnap.revision };
    nextSummaries[key] = merged;
    nextViewRevs[key] = hashSummaryView(merged);
  }

  let nextSourcesByFilter = prevSnap.sourcesByFilter;
  if (payload.sourcesByFilter !== undefined || Array.isArray(payload.prunedSourceFilterKeys)) {
    nextSourcesByFilter = payload.replaceSourcesByFilter ? {} : { ...(prevSnap.sourcesByFilter || {}) };
    for (const [k, v] of Object.entries(payload.sourcesByFilter || {})) {
      if (v === null) delete nextSourcesByFilter[k];
      else nextSourcesByFilter[k] = v;
    }
    for (const k of payload.prunedSourceFilterKeys || []) delete nextSourcesByFilter[k];
  }

  const nextSources = payload.sources ?? prevSnap.sources;
  const nextSourcesRev =
    payload.sources !== undefined
      ? crypto.createHash("sha1").update(JSON.stringify(nextSources || [])).digest("hex").slice(0, 10)
      : prevSnap.sourcesRev || "";

  const nextSnap = {
    schemaVersion: prevSnap.schemaVersion || 2,
    revision: payload.nextRevision,
    syncedAt: payload.syncedAt || new Date().toISOString(),
    receivedAt: new Date().toISOString(),
    sources: nextSources,
    sourcesRev: nextSourcesRev,
    sourcesByFilter: nextSourcesByFilter,
    resets: payload.resets !== undefined ? payload.resets : prevSnap.resets,
    calibrations: payload.calibrations !== undefined ? payload.calibrations : prevSnap.calibrations,
    health: payload.health !== undefined ? payload.health : prevSnap.health,
    summaries: nextSummaries,
    viewRevs: nextViewRevs,
  };
  applySyncLabel(nextSnap);
  return { ok: true, snapshot: nextSnap };
}

/** 按工作区、关键字、归档标记与节点窗口裁剪远程汇总视图 */
export function filterSummaryInMemory(base, workspace, search, includeArchived, nodeLimit) {
  let out = base;
  if (workspace || search || includeArchived === false) {
    const q = (search || "").toLowerCase();
    const convs = (base.conversations || []).filter((c) => {
      if (includeArchived === false && c.archived) return false;
      if (workspace && c.workspaceName !== workspace) return false;
      if (q && !`${c.title || ""} ${c.workspaceName || ""} ${c.primaryModel || ""}`.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
    const convIdSet = new Set(convs.map((c) => c.conversationId));
    const sum = (fn) => convs.reduce((a, c) => a + (Number(fn(c)) || 0), 0);
    const inputTokens = sum((c) => c.inputTokens);
    const cacheReadTokens = sum((c) => c.cacheReadTokens);
    const denom = inputTokens + cacheReadTokens;
    out = {
      ...base,
      conversations: convs,
      callTimeline: (base.callTimeline || []).filter((n) => convIdSet.has(n.conversationId)),
      totals: {
        ...base.totals,
        conversationCount: convs.length,
        subagentCount: convs.filter((c) => Boolean(c.parentConversationId)).length,
        callCount: sum((c) => c.callCount),
        inputTokens,
        cacheReadTokens,
        outputTokens: sum((c) => c.outputTokens),
        thinkingTokens: sum((c) => c.thinkingTokens),
        responseTokens: sum((c) => c.responseTokens),
        totalTokens: sum((c) => c.totalTokens),
        cacheHitRate: denom > 0 ? cacheReadTokens / denom : 0,
        estimatedCostUsd: sum((c) => c.estimatedCostUsd),
        cacheSavedUsd: sum((c) => c.cacheSavedUsd),
      },
    };
  }
  if (Number.isFinite(nodeLimit) && nodeLimit >= 0 && Array.isArray(out.callTimeline) && out.callTimeline.length > nodeLimit) {
    out = { ...out, callTimeline: nodeLimit === 0 ? [] : out.callTimeline.slice(-nodeLimit) };
  }
  return out;
}

/** 响应出网前剥离前端零引用死字段与子代理/空 cacheTtl（保持桌面/移动端视觉 100% 无损，显著压缩网络载荷） */
export function slimSummaryForWire(summary) {
  if (!summary || typeof summary !== "object") return summary;
  const slimConvs = Array.isArray(summary.conversations)
    ? summary.conversations.map((c) => {
        if (!c || typeof c !== "object") return c;
        const {
          workspaceUri: _wu,
          workspacePath: _wp,
          stepCount: _sc,
          createdAt: _ca,
          sourceUpdatedAt: _su,
          status: _st,
          firstPromptPreview: _fp,
          cacheTtl,
          ...rest
        } = c;
        const keepTtl =
          !rest.parentConversationId &&
          cacheTtl &&
          typeof cacheTtl === "object" &&
          (cacheTtl.lastEventGapMs !== null || cacheTtl.maxKeptGapMs !== null);
        if (!keepTtl) return rest;
        const { buckets: _b, ...compactTtl } = cacheTtl;
        return { ...rest, cacheTtl: compactTtl };
      })
    : summary.conversations;
  const slimTimeline = Array.isArray(summary.callTimeline)
    ? summary.callTimeline.map((n) => {
        if (!n || typeof n !== "object") return n;
        const {
          rootConversationId: _ri,
          rootConversationTitle: _rt,
          cumulativeTokens: _ct,
          modelCumulativeTokens: _mt,
          ...rest
        } = n;
        return rest;
      })
    : summary.callTimeline;
  const slimWs = Array.isArray(summary.byWorkspace)
    ? summary.byWorkspace.map((w) => {
        if (!w || typeof w !== "object" || !("workspacePath" in w)) return w;
        const { workspacePath: _wp, ...rest } = w;
        return rest;
      })
    : summary.byWorkspace;
  return { ...summary, conversations: slimConvs, callTimeline: slimTimeline, byWorkspace: slimWs };
}

/** 从远程汇总快照与调用时间线合成单会话脱敏详情 */
export function buildSyntheticConversationDetail(snap, convId, source) {
  const summaries = snap?.summaries || {};
  const candidates = [
    summaries[`${source}|all|`],
    summaries["all|all|"],
    summaries[`${source}|7d|`],
    summaries["all|7d|"],
  ].filter(Boolean);
  for (const s of candidates) {
    const found = (s.conversations || []).find((c) => c.conversationId === convId);
    if (!found) continue;
    const steps = (s.callTimeline || [])
      .filter((n) => n.conversationId === convId)
      .map((n, i) => {
        const inputTokens = Number(n.inputTokens) || 0;
        const cacheReadTokens = Number(n.cacheReadTokens) || 0;
        const outputTokens = Number(n.outputTokens) || 0;
        const thinkingTokens = Number(n.thinkingTokens) || 0;
        const callIndex = Number.isFinite(Number(n.callIndex)) ? Number(n.callIndex) : i;
        return {
          callIndex,
          stepIndex: Number.isFinite(Number(n.stepIndex)) ? Number(n.stepIndex) : callIndex + 1,
          timestamp: n.timestamp || "",
          modelName: n.modelName || found.primaryModel || "",
          modelId: n.modelId || "",
          inputTokens,
          cacheReadTokens,
          outputTokens,
          thinkingTokens,
          responseTokens: Number(n.responseTokens) || (thinkingTokens > 0 ? Math.max(0, outputTokens - thinkingTokens) : outputTokens),
          totalTokens: Number(n.totalTokens) || inputTokens + cacheReadTokens + outputTokens,
          contextUsed: Number(n.contextUsed) || inputTokens + cacheReadTokens,
          contextLimit: Number(n.contextLimit) || Number(found.contextLimit) || 0,
          cacheHitRate: Number(n.cacheHitRate) || (inputTokens + cacheReadTokens > 0 ? cacheReadTokens / (inputTokens + cacheReadTokens) : 0),
          estimatedCostUsd: Number(n.estimatedCostUsd) || 0,
          cacheSavedUsd: Number(n.cacheSavedUsd) || 0,
          latencyMs: Number(n.latencyMs) || 0,
          ttftMs: Number(n.ttftMs) || 0,
          outputTps: Number(n.outputTps) || 0,
          streamingTps: Number(n.streamingTps) || 0,
          dataSource: "hybrid",
          toolNames: Array.isArray(n.toolNames) ? n.toolNames : [],
        };
      });
    return { ...found, steps, toolUsageCounts: {} };
  }
  return null;
}

const PEER_ONLINE_MAX_AGE_MS = 30 * 60_000;
const PEER_STALE_MAX_AGE_MS = 6 * 3_600_000;

/** 从云端 peerStore 状态提取各台副机的同步健康摘要（与本机 peerLedger.ts 保持一致阈值） */
export function buildRemotePeerSyncStatuses(peerState, nowMs = Date.now()) {
  const peers = peerState?.peers && typeof peerState.peers === "object" ? Object.values(peerState.peers) : [];
  if (peers.length === 0) return [];
  return peers
    .filter((p) => p && typeof p === "object" && Array.isArray(p.accounts))
    .map((p) => {
      const peerId = String(p.peerId || "").trim() || "peer";
      const syncedAt = typeof p.syncedAt === "string" ? p.syncedAt : "";
      const syncedMs = Date.parse(syncedAt);
      const ageMs = Number.isFinite(syncedMs) ? Math.max(0, nowMs - syncedMs) : -1;
      const status =
        ageMs >= 0 && ageMs <= PEER_ONLINE_MAX_AGE_MS
          ? "online"
          : ageMs >= 0 && ageMs <= PEER_STALE_MAX_AGE_MS
            ? "stale"
            : "offline";
      let conversationCount = 0;
      let hasLifetimeBaseline = false;
      for (const acc of p.accounts) {
        if (Array.isArray(acc?.conversations)) conversationCount += acc.conversations.length;
        if (Number.isFinite(Number(acc?.lifetimeTotalTokens)) && Number(acc?.lifetimeTotalTokens) > 0) {
          hasLifetimeBaseline = true;
        }
      }
      return {
        peerId,
        label: (typeof p.label === "string" && p.label.trim()) || peerId,
        syncedAt,
        ageMs,
        status,
        conversationCount,
        hasLifetimeBaseline,
      };
    })
    .sort((a, b) => a.peerId.localeCompare(b.peerId));
}

const VALID_COOKIE_CYCLES = new Set(["7d", "prev-7d", "all"]);
const WINDOW_COOKIE_RE = /^window:\d+:\d+$/;

function safeDecodeCookiePart(raw) {
  try { return decodeURIComponent(String(raw || "")).trim().slice(0, 128); } catch { return ""; }
}

/** 解析客户端一方视图偏好 Cookie（mitok_v=source|cycle|workspace|model|nodeLimit），供 GET / 精准内联预热首屏 JSON */
export function parseViewCookie(rawCookieVal) {
  const parts = String(rawCookieVal || "").split("|");
  const sourceParam = safeDecodeCookiePart(parts[0]) || "all";
  const rawCycle = safeDecodeCookiePart(parts[1]);
  const cycle = VALID_COOKIE_CYCLES.has(rawCycle) || WINDOW_COOKIE_RE.test(rawCycle) ? rawCycle : "7d";
  const workspace = safeDecodeCookiePart(parts[2]);
  const rawModel = safeDecodeCookiePart(parts[3]);
  const model = rawModel === "orchestrator" ? "" : rawModel;
  const lim = safeDecodeCookiePart(parts[4]);
  const rawLimit = lim === "150" ? "150" : lim === "all" || lim === "" && parts.length >= 5 ? "" : "60";
  const nodeLimit = rawLimit ? Number(rawLimit) : NaN;
  return { sourceParam, cycle, workspace, model, rawLimit, nodeLimit };
}

/** 与前端 buildSummaryQueryString 100% 同序构造 /api/summary 查询串 */
export function buildSummaryQueryStringServer({ sourceParam, cycle, workspace, model, rawLimit }) {
  const params = new URLSearchParams();
  if (sourceParam) params.set("source", sourceParam);
  params.set("cycle", cycle || "7d");
  if (workspace) params.set("workspace", workspace);
  if (model) params.set("model", model);
  if (rawLimit) params.set("nodeLimit", rawLimit);
  return params.toString();
}

function escapeJsonForScript(jsonStr) {
  return String(jsonStr || "null")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function fmtCompactTok(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}

function fmtCompactUsd(n) {
  const v = Number(n) || 0;
  return `$${v >= 100 ? v.toFixed(2) : v.toFixed(2)}`;
}

/** 剥离同源 /assets/* 上的 crossorigin（避免 Safari 为匿名连接重做跨洋第二次 TLS 握手）并内联主 CSS 消除样式外链 RTT */
export function optimizeAppHtml(rawHtml, distDir) {
  let out = rawHtml.replace(/(<(?:script|link)\b[^>]*?)\s+crossorigin(?:="[^"]*")?([^>]*?\b(?:src|href)="\/assets\/[^>]*>)/gi, "$1$2");
  out = out.replace(/<link\b[^>]*rel="stylesheet"[^>]*href="(\/assets\/index-[^"]+\.css)"[^>]*>/i, (full, href) => {
    try {
      const abs = path.resolve(distDir, href.replace(/^\/+/, ""));
      if (!abs.startsWith(distDir + path.sep)) return full;
      const css = fs.readFileSync(abs, "utf8");
      if (css.length > 262_144) return full;
      return `<style>${css.replace(/<\/style/gi, "<\\/style")}</style>`;
    } catch {
      return full;
    }
  });
  return out;
}

/** 按客户端 Accept-Encoding 以 Brotli/Gzip 压缩并缓存 HTML 响应，避免大内联 HTML 未压缩跨洋传输 */
export function sendCompressedHtml(res, status, html, extraHeaders = {}, req = null, htmlCache = null, cacheKey = "") {
  const baseHeaders = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", ...extraHeaders };
  const ae = String(req?.headers?.["accept-encoding"] || "");
  const wantBr = /\bbr\b/i.test(ae);
  const wantGz = !wantBr && /\bgzip\b/i.test(ae);
  if (htmlCache && cacheKey) {
    let hit = htmlCache.get(cacheKey);
    if (!hit) {
      hit = { raw: Buffer.from(html, "utf8"), br: null, gz: null };
      if (htmlCache.size >= 24) htmlCache.delete(htmlCache.keys().next().value);
      htmlCache.set(cacheKey, hit);
    }
    if (wantBr) {
      if (!hit.br) hit.br = zlib.brotliCompressSync(hit.raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
      res.writeHead(status, { ...baseHeaders, "Content-Encoding": "br", Vary: "Accept-Encoding", "Content-Length": String(hit.br.length) });
      res.end(hit.br);
      return;
    }
    if (wantGz) {
      if (!hit.gz) hit.gz = zlib.gzipSync(hit.raw, { level: 4 });
      res.writeHead(status, { ...baseHeaders, "Content-Encoding": "gzip", Vary: "Accept-Encoding", "Content-Length": String(hit.gz.length) });
      res.end(hit.gz);
      return;
    }
    res.writeHead(status, { ...baseHeaders, Vary: "Accept-Encoding", "Content-Length": String(hit.raw.length) });
    res.end(hit.raw);
    return;
  }
  const raw = Buffer.from(html, "utf8");
  if (wantBr && raw.length >= 1024) {
    const br = zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
    res.writeHead(status, { ...baseHeaders, "Content-Encoding": "br", Vary: "Accept-Encoding", "Content-Length": String(br.length) });
    res.end(br);
    return;
  }
  if (wantGz && raw.length >= 1024) {
    const gz = zlib.gzipSync(raw, { level: 4 });
    res.writeHead(status, { ...baseHeaders, "Content-Encoding": "gzip", Vary: "Accept-Encoding", "Content-Length": String(gz.length) });
    res.end(gz);
    return;
  }
  res.writeHead(status, { ...baseHeaders, "Content-Length": String(raw.length) });
  res.end(raw);
}

/** 将首屏预热 JSON 与零 JS 真数值 KPI 预览注入 GET / HTML，实现 1-RTT 极速首屏直出（严格转义防脚本注入） */
export function buildInlineBootHtml(baseHtml, { qs, etag, bodyJson, totals }) {
  if (!baseHtml || !bodyJson) return baseHtml;
  const inlineScript = `<script id="mitok-inline-data">window.__mitokInlineSummary={"qs":${escapeJsonForScript(JSON.stringify(qs))},"etag":${escapeJsonForScript(JSON.stringify(etag || ""))},"fresh":true,"data":${escapeJsonForScript(bodyJson)}};</script>`;
  let html = baseHtml.includes("</title>")
    ? baseHtml.replace("</title>", `</title>\n    ${inlineScript}`)
    : baseHtml.replace("</head>", `    ${inlineScript}\n  </head>`);
  if (totals && html.includes('<div id="root"></div>')) {
    const hitPct = `${((Number(totals.cacheHitRate) || 0) * 100).toFixed(1)}%`;
    const preview = `<div id="root"><div style="max-width:80rem;margin:0 auto;padding:12px;font-family:system-ui,-apple-system,sans-serif"><div style="display:flex;align-items:center;justify-content:space-between;height:40px;margin-bottom:12px"><span style="font-weight:700;font-size:15px">MiTok</span><span style="font-size:12px;opacity:.55">同步中...</span></div><div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1px;border-radius:14px;overflow:hidden;border:1px solid rgba(148,163,184,.25);background:rgba(148,163,184,.18)"><div style="padding:14px 16px;background:var(--theme-surface-solid,#fff)"><div style="font-size:11px;opacity:.6">总消耗 Token</div><div style="font-size:24px;font-weight:700;margin-top:4px;font-variant-numeric:tabular-nums">${fmtCompactTok(totals.totalTokens)}</div></div><div style="padding:14px 16px;background:var(--theme-surface-solid,#fff)"><div style="font-size:11px;opacity:.6">缓存命中率</div><div style="font-size:24px;font-weight:700;margin-top:4px;font-variant-numeric:tabular-nums">${hitPct}</div></div><div style="padding:14px 16px;background:var(--theme-surface-solid,#fff)"><div style="font-size:11px;opacity:.6">输出与速率</div><div style="font-size:24px;font-weight:700;margin-top:4px;font-variant-numeric:tabular-nums">${fmtCompactTok(totals.outputTokens)}</div></div><div style="padding:14px 16px;background:var(--theme-surface-solid,#fff)"><div style="font-size:11px;opacity:.6">等效成本</div><div style="font-size:24px;font-weight:700;margin-top:4px;font-variant-numeric:tabular-nums">${fmtCompactUsd(totals.estimatedCostUsd)}</div></div></div></div></div>`;
    html = html.replace('<div id="root"></div>', preview);
  }
  return html;
}
