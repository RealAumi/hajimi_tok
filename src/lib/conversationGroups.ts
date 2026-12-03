/**
 * Input: @/types/telemetry 的 ConversationUsageSummary/ConversationDetail 类型契约与 @/lib/cacheTtl 单步 TTL 分析器。
 * Output: 导出 MainConversationGroup、groupByMainConversation、attachConversationGroupMembers、resolveGroupMemberLabel 与 buildCombinedConversationView（前后端共享主会话+子代理归并逻辑）。
 * Pos: 主会话列表与会话详情弹窗共享的分组聚合层，保障列表轮数/成本与详情弹窗 100% 口径一致。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import type { ConversationDetail, ConversationUsageSummary, StepUsageRecord } from "../types/telemetry";
import { analyzeStepCacheTtl, type StepCacheTtlAnnotation } from "./cacheTtl";

/** 合并了同线程多次运行与全部下属 Subagent 消耗后的顶层主会话聚合节点 */
export interface MainConversationGroup {
  root: ConversationUsageSummary; // 主会话代表记录（多轮同线程时取最近活跃的一次）
  children: ConversationUsageSummary[]; // 挂载在该主会话下的历史同线程运行与全部子代理（按时间倒序）
  siblingRunCount: number; // 合并进本组的同 T3 线程主运行次数（普通单会话为 1，定时/续跑合并为 >=2）
  subagentChildCount: number; // 本组内真正的子代理会话数
  rolledCallCount: number; // 主会话 + 全部折叠子项总调用轮数
  rolledInputTokens: number; // 合并未缓存新增输入 Token
  rolledCacheReadTokens: number; // 合并缓存读取 Token
  rolledOutputTokens: number; // 合并输出 Token
  rolledTotalTokens: number; // 合并总消耗 Token
  rolledCacheHitRate: number; // 合并缓存命中率
  rolledCostUsd: number; // 合并等效 API 成本
  rolledLastModifiedAt: string; // 本组内最新活跃时间
  allModels: string[]; // 本组涉及的全部模型
}

/**
 * 职责：将子代理（Subagent）递归归并到顶层主会话，并将共享同一 T3 线程 ID（如 fresh_session 定时任务轮转）的多次运行合并为单条可展开主会话。
 * 思路：1) 沿 parentConversationId 追溯每个会话的直接顶层会话；2) 按 t3ThreadId（若存在）二次归并同线程顶层会话，取最近活跃项为 root；3) 累加全组 Token、成本与模型集合。
 * 参数：conversations — 原始扁平会话列表。
 * 返回值：聚合后的主会话分组数组。
 */
export function groupByMainConversation(
  conversations: ConversationUsageSummary[]
): MainConversationGroup[] {
  const byId = new Map<string, ConversationUsageSummary>();
  for (const c of conversations) {
    byId.set(c.conversationId, c);
  }

  // 1.1. 沿 parentConversationId 向上追溯顶层会话 ID（带环路保护）
  const resolveTopConv = (conv: ConversationUsageSummary): ConversationUsageSummary => {
    let cur = conv;
    const seen = new Set<string>([cur.conversationId]);
    while (cur.parentConversationId && byId.has(cur.parentConversationId)) {
      if (seen.has(cur.parentConversationId)) break;
      seen.add(cur.parentConversationId);
      cur = byId.get(cur.parentConversationId)!;
    }
    return cur;
  };

  // 1.2. 以顶层会话的 t3ThreadId（存在时）或 conversationId 为分组键，归并同线程多次运行与全部子代理
  const bucketMap = new Map<
    string,
    { topRuns: ConversationUsageSummary[]; subagents: ConversationUsageSummary[] }
  >();

  for (const c of conversations) {
    const topConv = resolveTopConv(c);
    const groupKey = topConv.t3ThreadId ? `t3:${topConv.t3ThreadId}` : `conv:${topConv.conversationId}`;
    let bucket = bucketMap.get(groupKey);
    if (!bucket) {
      bucket = { topRuns: [], subagents: [] };
      bucketMap.set(groupKey, bucket);
    }
    if (c.conversationId === topConv.conversationId && !c.parentConversationId) {
      if (!bucket.topRuns.some((x) => x.conversationId === c.conversationId)) {
        bucket.topRuns.push(c);
      }
    } else {
      bucket.subagents.push(c);
    }
  }

  // 2. 选出每组代表 root（同线程多次运行取最新活跃项），汇总全组 Token、调用数与成本
  const groups: MainConversationGroup[] = [];
  for (const { topRuns, subagents } of bucketMap.values()) {
    topRuns.sort((a, b) => Date.parse(b.lastModifiedAt) - Date.parse(a.lastModifiedAt));
    subagents.sort((a, b) => Date.parse(b.lastModifiedAt) - Date.parse(a.lastModifiedAt));
    const hasTopRun = topRuns.length > 0;
    const root = hasTopRun ? topRuns[0] : subagents[0];
    if (!root) continue;

    const siblingRuns = hasTopRun ? topRuns.slice(1) : [];
    const childSubagents = hasTopRun ? subagents : subagents.slice(1);
    const children = [...siblingRuns, ...childSubagents].sort(
      (a, b) => Date.parse(b.lastModifiedAt) - Date.parse(a.lastModifiedAt)
    );
    const members = [root, ...children];
    let rolledCallCount = 0;
    let rolledInputTokens = 0;
    let rolledCacheReadTokens = 0;
    let rolledOutputTokens = 0;
    let rolledTotalTokens = 0;
    let rolledCostUsd = 0;
    let rolledLastModifiedAt = root.lastModifiedAt;
    const modelSet = new Set<string>(root.models);
    if (root.primaryModel) modelSet.add(root.primaryModel);

    for (const m of members) {
      rolledCallCount += m.callCount;
      rolledInputTokens += m.inputTokens;
      rolledCacheReadTokens += m.cacheReadTokens;
      rolledOutputTokens += m.outputTokens;
      rolledTotalTokens += m.totalTokens;
      rolledCostUsd += m.estimatedCostUsd;
      if (m.lastModifiedAt > rolledLastModifiedAt) {
        rolledLastModifiedAt = m.lastModifiedAt;
      }
      for (const mod of m.models) if (mod) modelSet.add(mod);
      if (m.primaryModel) modelSet.add(m.primaryModel);
    }

    const promptSum = rolledInputTokens + rolledCacheReadTokens;
    groups.push({
      root,
      children,
      siblingRunCount: hasTopRun ? topRuns.length : 1,
      subagentChildCount: childSubagents.length,
      rolledCallCount,
      rolledInputTokens,
      rolledCacheReadTokens,
      rolledOutputTokens,
      rolledTotalTokens,
      rolledCacheHitRate: promptSum > 0 ? rolledCacheReadTokens / promptSum : 0,
      rolledCostUsd,
      rolledLastModifiedAt,
      allModels: [...modelSet],
    });
  }

  return groups;
}

/** 构造同组内成员的紧凑展示短标签（主会话 / /btw / 子代理角色名 / 历史运行） */
export function resolveGroupMemberLabel(
  member: ConversationUsageSummary,
  root: ConversationUsageSummary
): string {
  if (member.conversationId === root.conversationId) return "主会话";
  if (member.agentName === "btw") return "/btw";
  if (member.agentName) return member.agentName;
  if (!member.parentConversationId && member.t3ThreadId) {
    return member.runTitle || `运行 ${member.conversationId.slice(0, 6)}`;
  }
  const suffixMatch = member.title.match(/子代理\s*\(([^)]+)\)/);
  if (suffixMatch?.[1]) return suffixMatch[1];
  return member.conversationId.slice(0, 8);
}

/**
 * 职责：从全量会话快照中为目标主会话收集同组全部成员（主会话 + 全部子代理 + 同 T3 线程历史运行），与 groupByMainConversation 口径 100% 一致。
 * 思路：叶子子代理（有父级且无下属）保持单成员直返；顶层主会话或含子代理的节点附带去重排序后的 groupMembers。
 */
export function attachConversationGroupMembers(
  conversations: ConversationDetail[],
  conversationId: string
): ConversationDetail | null {
  const byId = new Map<string, ConversationDetail>();
  for (const c of conversations) byId.set(c.conversationId, c);
  const target = byId.get(conversationId);
  if (!target) return null;

  const resolveTop = (conv: ConversationDetail): ConversationDetail => {
    let cur = conv;
    const seen = new Set<string>([cur.conversationId]);
    while (cur.parentConversationId && byId.has(cur.parentConversationId)) {
      if (seen.has(cur.parentConversationId)) break;
      seen.add(cur.parentConversationId);
      cur = byId.get(cur.parentConversationId)!;
    }
    return cur;
  };

  const hasDirectChild = conversations.some((c) => c.parentConversationId === target.conversationId);
  // 明确点开无下属的叶子子代理时仅展示该子代理本身，不强行切回父组
  if (target.parentConversationId && !hasDirectChild) return target;

  let members: ConversationDetail[];
  if (!target.parentConversationId) {
    const targetKey = target.t3ThreadId ? `t3:${target.t3ThreadId}` : `conv:${target.conversationId}`;
    members = conversations.filter((c) => {
      const top = resolveTop(c);
      const key = top.t3ThreadId ? `t3:${top.t3ThreadId}` : `conv:${top.conversationId}`;
      return key === targetKey;
    });
  } else {
    // 中间层代理：收集自身与全部递归子孙
    const isDescendant = (conv: ConversationDetail): boolean => {
      let cur = conv;
      const seen = new Set<string>([cur.conversationId]);
      while (cur.parentConversationId && byId.has(cur.parentConversationId)) {
        if (cur.parentConversationId === target.conversationId) return true;
        if (seen.has(cur.parentConversationId)) break;
        seen.add(cur.parentConversationId);
        cur = byId.get(cur.parentConversationId)!;
      }
      return false;
    };
    members = conversations.filter((c) => c.conversationId === target.conversationId || isDescendant(c));
  }

  if (members.length <= 1) return target;

  const others = members
    .filter((m) => m.conversationId !== target.conversationId)
    .sort((a, b) => Date.parse(b.lastModifiedAt) - Date.parse(a.lastModifiedAt));
  return { ...target, groupMembers: [target, ...others] };
}

/**
 * 职责：将同组多个成员会话合并为统一「全部」视图（逐成员独立计算缓存 TTL 标注，再按时间轴稳定归并重编号，避免并发子代理交错产生误判掉缓存红点）。
 */
export function buildCombinedConversationView(
  root: ConversationDetail,
  members: ConversationDetail[]
): {
  detail: ConversationDetail;
  annotations: StepCacheTtlAnnotation[];
  ttlSummary: ReturnType<typeof analyzeStepCacheTtl>["summary"];
  memberLabels: string[];
} {
  type TaggedStep = {
    step: StepUsageRecord;
    ann: StepCacheTtlAnnotation;
    memberLabel: string;
    memberOrder: number;
    tsMs: number;
    origIdx: number;
  };
  const tagged: TaggedStep[] = [];
  const toolUsageCounts: Record<string, number> = {};
  const modelTotals = new Map<string, number>();

  let inputTokens = 0, cacheReadTokens = 0, outputTokens = 0, thinkingTokens = 0, responseTokens = 0;
  let totalTokens = 0, totalLatencyMs = 0, estimatedCostUsd = 0, cacheSavedUsd = 0;
  let peakContextUsed = 0, contextLimit = root.contextLimit;
  let sampleCount = 0, expiredCount = 0;
  let maxKeptGapMs: number | null = null, minExpiredGapMs: number | null = null;
  let lastEventKind: "kept" | "expired" | null = null, lastEventGapMs: number | null = null, lastEventAt = "";
  const expiredGaps: number[] = [];

  members.forEach((member, memberOrder) => {
    const label = resolveGroupMemberLabel(member, root);
    const analysis = analyzeStepCacheTtl(member.steps, false);
    const s = analysis.summary;
    sampleCount += s.sampleCount;
    expiredCount += s.expiredCount;
    if (s.maxKeptGapMs !== null && (maxKeptGapMs === null || s.maxKeptGapMs > maxKeptGapMs)) {
      maxKeptGapMs = s.maxKeptGapMs;
    }
    if (s.minExpiredGapMs !== null && (minExpiredGapMs === null || s.minExpiredGapMs < minExpiredGapMs)) {
      minExpiredGapMs = s.minExpiredGapMs;
    }
    if (s.lastEventKind && (!lastEventAt || s.lastEventAt > lastEventAt)) {
      lastEventKind = s.lastEventKind;
      lastEventGapMs = s.lastEventGapMs;
      lastEventAt = s.lastEventAt;
    }
    member.steps.forEach((step, origIdx) => {
      const ann = analysis.annotations[origIdx] ?? { gapMs: null, modelSwitched: false, status: "normal" as const };
      if (ann.status === "expired" && ann.gapMs !== null) expiredGaps.push(ann.gapMs);
      const ts = Date.parse(step.timestamp);
      tagged.push({
        step,
        ann,
        memberLabel: label,
        memberOrder,
        tsMs: Number.isFinite(ts) ? ts : 0,
        origIdx,
      });
    });

    inputTokens += member.inputTokens;
    cacheReadTokens += member.cacheReadTokens;
    outputTokens += member.outputTokens;
    thinkingTokens += member.thinkingTokens;
    responseTokens += member.responseTokens;
    totalTokens += member.totalTokens;
    totalLatencyMs += member.totalLatencyMs;
    estimatedCostUsd += member.estimatedCostUsd;
    cacheSavedUsd += member.cacheSavedUsd;
    if (member.peakContextUsed > peakContextUsed) peakContextUsed = member.peakContextUsed;
    if (member.contextLimit > contextLimit) contextLimit = member.contextLimit;
    for (const [tool, cnt] of Object.entries(member.toolUsageCounts)) {
      toolUsageCounts[tool] = (toolUsageCounts[tool] ?? 0) + cnt;
    }
    for (const step of member.steps) {
      if (step.modelName) modelTotals.set(step.modelName, (modelTotals.get(step.modelName) ?? 0) + step.totalTokens);
    }
  });

  tagged.sort((a, b) => a.tsMs - b.tsMs || a.memberOrder - b.memberOrder || a.origIdx - b.origIdx);
  const steps: StepUsageRecord[] = [];
  const annotations: StepCacheTtlAnnotation[] = [];
  const memberLabels: string[] = [];
  tagged.forEach((item, idx) => {
    steps.push({ ...item.step, callIndex: idx });
    annotations.push(item.ann);
    memberLabels.push(item.memberLabel);
  });

  const models = [...modelTotals.entries()].sort((a, b) => b[1] - a[1]).map(([m]) => m);
  const promptSum = inputTokens + cacheReadTokens;
  expiredGaps.sort((a, b) => a - b);
  const medianExpiredGapMs =
    expiredGaps.length > 0 ? expiredGaps[Math.floor((expiredGaps.length - 1) / 2)] : null;

  return {
    detail: {
      ...root,
      models: models.length > 0 ? models : root.models,
      primaryModel: models[0] || root.primaryModel,
      callCount: steps.length,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens,
      responseTokens,
      totalTokens,
      cacheHitRate: promptSum > 0 ? cacheReadTokens / promptSum : 0,
      peakContextUsed,
      latestContextUsed: root.latestContextUsed ?? peakContextUsed,
      contextLimit,
      totalLatencyMs,
      estimatedCostUsd,
      cacheSavedUsd,
      steps,
      toolUsageCounts,
    },
    annotations,
    ttlSummary: {
      sampleCount,
      expiredCount,
      maxKeptGapMs,
      minExpiredGapMs,
      medianExpiredGapMs,
      lastEventKind,
      lastEventGapMs,
      lastEventAt,
    },
    memberLabels,
  };
}
