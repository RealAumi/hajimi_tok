/**
 * Input: node:fs、node:os、node:path、./quotaCycle、../src/lib/cacheTtl 与 ../src/types/telemetry 类型契约。
 * Output: 导出 CachedRawTtl、RAW_TTL_CACHE、getLiveQuotaFileSig、toLocalBucketKeys、stripSteps 与 projectConversationSteps。
 * Pos: 服务端聚合计算辅助层，提供 TTL 缓存引用表、15 分钟日桶键缓存、轻量列表剥离与跨周期单步精确投影（server/aggregatorHelpers.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ConversationDetail,
  ConversationUsageSummary,
  StepUsageRecord,
} from "../src/types/telemetry";
import {
  analyzeStepCacheTtl,
  type StepCacheTtlAnnotation,
} from "../src/lib/cacheTtl";
import { getStepsTimestampMs, matchesModelQuery } from "./quotaCycle";

export type CachedRawTtl = ReturnType<typeof analyzeStepCacheTtl> & {
  byStep: Map<StepUsageRecord, StepCacheTtlAnnotation>;
};

export const RAW_TTL_CACHE = new WeakMap<StepUsageRecord[], CachedRawTtl>();
const BUCKET_KEY_CACHE = new Map<number, { dayKey: string; dayLabel: string }>();

/** 读取 live-quota.json 的轻量文件指纹（mtimeMs:size:ino），缺失返回 "0" */
export function getLiveQuotaFileSig(customPath?: string): string {
  const p = customPath || process.env.AGY_LIVE_QUOTA_FILE?.trim() || path.join(os.homedir(), ".hamiji-sta", "live-quota.json");
  try { const st = fs.statSync(p); return `${st.mtimeMs}:${st.size}:${st.ino}`; } catch { return "0"; }
}

/** 将毫秒时间戳转换为本地时区的 YYYY-MM-DD 日期键（15 分钟槽缓存，无效时间戳返回 null） */
export function toLocalBucketKeys(tsMs: number): { dayKey: string; dayLabel: string } | null {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return null;
  const slot = Math.floor(tsMs / 900_000);
  const hit = BUCKET_KEY_CACHE.get(slot);
  if (hit) return hit;

  const valid = new Date(tsMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const mm = pad(valid.getMonth() + 1);
  const dd = pad(valid.getDate());
  const out = { dayKey: `${valid.getFullYear()}-${mm}-${dd}`, dayLabel: `${mm}-${dd}` };
  if (BUCKET_KEY_CACHE.size >= 512) BUCKET_KEY_CACHE.clear();
  BUCKET_KEY_CACHE.set(slot, out);
  return out;
}

/** 剥离 steps 大数组生成轻量会话列表项 */
export function stripSteps(detail: ConversationDetail): ConversationUsageSummary {
  const { steps: _steps, toolUsageCounts: _tools, ...summary } = detail;
  return summary;
}

/** 将会话按单步配额池窗口判定器精确裁剪，杜绝跨周期长会话把旧周期 Token 混入当前周期 */
export function projectConversationSteps(
  conv: ConversationDetail,
  modelQuery: string,
  stepTimeFilter: ((modelName: string, modelId: string, tsMs: number) => boolean) | null,
  keepAsZeroShell = false
): ConversationDetail | null {
  const stepTsList = stepTimeFilter ? getStepsTimestampMs(conv.steps) : null;
  const matchedSteps = conv.steps.filter((s, idx) => {
    if (!matchesModelQuery(s.modelName, s.modelId, modelQuery)) return false;
    if (stepTimeFilter) {
      const ts = stepTsList![idx];
      if (ts <= 0 || !stepTimeFilter(s.modelName, s.modelId, ts)) return false;
    }
    return true;
  });

  if (matchedSteps.length === 0) {
    if (conv.steps.length === 0 && matchesModelQuery(conv.primaryModel, "", modelQuery)) {
      const modTs = Date.parse(conv.lastModifiedAt);
      const inWindow =
        !stepTimeFilter || (!Number.isNaN(modTs) && stepTimeFilter(conv.primaryModel, "", modTs));
      if (inWindow) return conv;
    }
    if (!keepAsZeroShell) return null;
  }

  const modelMap = new Map<string, number>();
  const toolUsageCounts: Record<string, number> = {};
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let responseTokens = 0;
  let peakContextUsed = 0;
  let contextLimit = 0;
  let totalLatencyMs = 0;
  let estimatedCostUsd = 0;
  let cacheSavedUsd = 0;

  for (const s of matchedSteps) {
    inputTokens += s.inputTokens;
    cacheReadTokens += s.cacheReadTokens;
    outputTokens += s.outputTokens;
    thinkingTokens += s.thinkingTokens;
    responseTokens += s.responseTokens;
    if (s.contextUsed > peakContextUsed) peakContextUsed = s.contextUsed;
    if (s.contextLimit > contextLimit) contextLimit = s.contextLimit;
    totalLatencyMs += s.latencyMs;
    estimatedCostUsd += s.estimatedCostUsd;
    cacheSavedUsd += s.cacheSavedUsd;
    modelMap.set(s.modelName, (modelMap.get(s.modelName) ?? 0) + s.totalTokens);
    for (const t of s.toolNames) {
      toolUsageCounts[t] = (toolUsageCounts[t] ?? 0) + 1;
    }
  }

  const models = [...modelMap.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([m]) => m);
  const totalTokens = inputTokens + cacheReadTokens + outputTokens;
  const promptSum = inputTokens + cacheReadTokens;
  const lastStep = matchedSteps[matchedSteps.length - 1];
  const lastStepTs = lastStep ? lastStep.timestamp : conv.lastModifiedAt;
  const latestContextUsed = lastStep
    ? lastStep.contextUsed > 0
      ? lastStep.contextUsed
      : lastStep.inputTokens + lastStep.cacheReadTokens
    : 0;

  return {
    ...conv,
    lastModifiedAt: lastStepTs || conv.lastModifiedAt,
    sourceUpdatedAt: conv.lastModifiedAt,
    models: models.length > 0 ? models : conv.models,
    primaryModel: models[0] || conv.primaryModel,
    callCount: matchedSteps.length,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    thinkingTokens,
    responseTokens,
    totalTokens,
    cacheHitRate: promptSum > 0 ? cacheReadTokens / promptSum : 0,
    peakContextUsed,
    latestContextUsed,
    contextLimit,
    totalLatencyMs,
    estimatedCostUsd,
    cacheSavedUsd,
    steps: matchedSteps,
    toolUsageCounts,
  };
}
