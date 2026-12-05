/**
 * Input: @/lib/conversationGroups 的 MainConversationGroup 聚合分组类型。
 * Output: 导出 buildExportFilename、serializeGroupsToCsv、serializeGroupsToJson 与 triggerTextDownload，支持前端当前筛选结果的零后端 CSV / JSON 一键导出。
 * Pos: 前端纯计算与浏览器下载导出工具层（src/lib/exportTelemetry.ts），本地与远程只读看板均可直接离线导出。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import type { MainConversationGroup } from "@/lib/conversationGroups";

/** 导出筛选上下文元信息 */
export interface ExportFilterMeta {
  workspace?: string;
  model?: string;
  search?: string;
  onlyWarm?: boolean;
  onlyLowCache?: boolean;
  onlyOver400k?: boolean;
  modeFilter?: string;
}

const FORMULA_LEAD_RE = /^[=+\-@\t\r]/;

function csvCell(raw: string | number | boolean | null | undefined, sanitizeFormula = false): string {
  let str = raw === null || raw === undefined ? "" : String(raw);
  if (sanitizeFormula && FORMULA_LEAD_RE.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/** 计算单个主会话分组（含其子代理/同线程运行）的最大上下文峰值 */
export function resolveGroupPeakContext(group: MainConversationGroup): number {
  let peak = group.root.peakContextUsed || 0;
  for (const ch of group.children) {
    if ((ch.peakContextUsed || 0) > peak) peak = ch.peakContextUsed;
  }
  return peak;
}

function resolveGroupCacheSavedUsd(group: MainConversationGroup): number {
  let sum = group.root.cacheSavedUsd || 0;
  for (const ch of group.children) sum += ch.cacheSavedUsd || 0;
  return sum;
}

/** 生成带时间戳的导出文件名（如 mitok-sessions-20261206-0042.csv） */
export function buildExportFilename(ext: "csv" | "json", now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
  return `mitok-sessions-${stamp}.${ext}`;
}

/** 将当前筛选后的主会话分组序列化为带 UTF-8 BOM 的 Excel 兼容 CSV 字符串 */
export function serializeGroupsToCsv(groups: MainConversationGroup[]): string {
  const header = [
    "conversationId",
    "title",
    "workspace",
    "primaryModel",
    "mode",
    "peerId",
    "calls",
    "totalTokens",
    "inputTokens",
    "cacheReadTokens",
    "outputTokens",
    "cacheHitRatePct",
    "peakContextUsed",
    "estimatedCostUsd",
    "cacheSavedUsd",
    "lastModifiedAt",
  ].join(",");

  const rows = groups.map((g) => {
    const r = g.root;
    const mode = r.swarm ? "swarm" : r.orchestrator ? "orchestrator" : "normal";
    return [
      csvCell(r.conversationId),
      csvCell(r.title, true),
      csvCell(r.workspaceName, true),
      csvCell(r.primaryModel, true),
      csvCell(mode),
      csvCell(r.peerId || ""),
      csvCell(g.rolledCallCount),
      csvCell(g.rolledTotalTokens),
      csvCell(g.rolledInputTokens),
      csvCell(g.rolledCacheReadTokens),
      csvCell(g.rolledOutputTokens),
      csvCell((g.rolledCacheHitRate * 100).toFixed(1)),
      csvCell(resolveGroupPeakContext(g)),
      csvCell(g.rolledCostUsd.toFixed(6)),
      csvCell(resolveGroupCacheSavedUsd(g).toFixed(6)),
      csvCell(g.rolledLastModifiedAt),
    ].join(",");
  });

  return `\uFEFF${[header, ...rows].join("\n")}`;
}

/** 将当前筛选后的主会话分组序列化为结构化 JSON 字符串 */
export function serializeGroupsToJson(
  groups: MainConversationGroup[],
  filters?: ExportFilterMeta,
  exportedAt = new Date().toISOString()
): string {
  const items = groups.map((g) => {
    const r = g.root;
    return {
      conversationId: r.conversationId,
      title: r.title,
      workspaceName: r.workspaceName,
      primaryModel: r.primaryModel,
      mode: r.swarm ? "swarm" : r.orchestrator ? "orchestrator" : "normal",
      ...(r.peerId ? { peerId: r.peerId } : {}),
      childCount: g.children.length,
      callCount: g.rolledCallCount,
      totalTokens: g.rolledTotalTokens,
      inputTokens: g.rolledInputTokens,
      cacheReadTokens: g.rolledCacheReadTokens,
      outputTokens: g.rolledOutputTokens,
      cacheHitRate: Number(g.rolledCacheHitRate.toFixed(4)),
      peakContextUsed: resolveGroupPeakContext(g),
      estimatedCostUsd: Number(g.rolledCostUsd.toFixed(6)),
      cacheSavedUsd: Number(resolveGroupCacheSavedUsd(g).toFixed(6)),
      lastModifiedAt: g.rolledLastModifiedAt,
    };
  });
  return JSON.stringify({ exportedAt, count: items.length, filters: filters ?? {}, items }, null, 2);
}

/** 在浏览器端触发纯前端文件下载并及时释放 Blob URL */
export function triggerTextDownload(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
