/**
 * Input: MainConversationGroup 分组数据、ConversationUsageSummary 类型、@/lib/format 与 @/lib/cacheTtl 格式化工具、@/lib/modelStyle 配色解析器与 @/components/ui/tooltip。
 * Output: 导出 ConversationMobileList 移动端零横滑双行主会话列表组件，以及桌面/移动端复用的 OrchestratorBadge、SwarmBadge、GroupExpandChip、UsageShareBar、cacheRateTone、computeSharePercent、resolveChildLabel 与常量。
 * Pos: 主会话列表的移动端（<768px）响应式视图与共享视觉原语模块，配合 ConversationExplorer.tsx 保持单文件简洁（src/components/ConversationMobileList.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { memo } from "react";
import { Archive, Bot, ChevronDown, ChevronRight, CornerDownRight, History, Network, Workflow } from "lucide-react";
import type { ConversationUsageSummary } from "@/types/telemetry";
import type { MainConversationGroup } from "@/lib/conversationGroups";
import {
  formatDateTime,
  formatExactNumber,
  formatPercent,
  formatRelativeTime,
  formatTokens,
  formatUsd,
  resolveContextHealth,
} from "@/lib/format";
import { resolveLiveCacheWarmth } from "@/lib/cacheTtl";
import { formatCompactModelName, stripModelBrandPrefix } from "@/lib/models";
import { resolveModelStyle } from "@/lib/modelStyle";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** 会话列表排序维度枚举 */
export type ConversationSortKey = "recent" | "tokens" | "cost" | "calls" | "cacheRate";

/** 单个主会话展开后默认展示的子运行/子代理条数，防长定时线程撑爆页面 */
export const INITIAL_VISIBLE_CHILDREN = 5;

/** 按缓存命中率解析语义文本色 */
export function cacheRateTone(rate: number): string {
  if (rate >= 0.7) return "text-emerald-600 dark:text-emerald-400";
  if (rate >= 0.4) return "text-amber-600 dark:text-amber-400";
  return "text-[var(--theme-text-muted)]";
}

/** 计算单条主会话的消耗占比百分比（限制在 3%..100%，保证小会话仍有可见基准） */
export function computeSharePercent(value: number, maxValue: number): number {
  if (maxValue <= 0 || value <= 0) return 0;
  return Math.max(3, Math.min(100, (value / maxValue) * 100));
}

/** 解析子行可读标签（区分 /btw 旁路、子代理与同线程历史运行，去除无意义短 UUID 后缀） */
export function resolveChildLabel(
  sub: ConversationUsageSummary
): { isSubagent: boolean; isBtw: boolean; label: string } {
  const isSubagent = Boolean(sub.parentConversationId);
  const isBtw = isSubagent && sub.agentName === "btw";
  const hasTopicTitle = Boolean(
    sub.title && !sub.title.startsWith("会话 ") && !sub.title.includes(" · 子代理 (")
  );
  const label = isBtw
    ? hasTopicTitle
      ? `/btw · ${sub.title}`
      : "/btw 旁路"
    : isSubagent
      ? sub.agentName === "subagent" && hasTopicTitle
        ? sub.title
        : sub.agentName || "子代理"
      : sub.runTitle || `历史运行 ${formatDateTime(sub.lastModifiedAt).slice(5, 16)}`;
  return { isSubagent, isBtw, label };
}

/** Orchestrator 编排模式统一紧凑徽章（主会话列表与详情弹窗共享） */
export function OrchestratorBadge({ models = [] }: { models?: string[] }) {
  const uniqueModels = [...new Set(models.filter(Boolean).map(stripModelBrandPrefix))];
  const tip =
    uniqueModels.length > 0
      ? `Orchestrator 编排模式（${uniqueModels.join(" + ")}）`
      : "Orchestrator 编排模式";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          onClick={(e) => e.stopPropagation()}
          className="inline-flex h-4.5 shrink-0 cursor-default items-center gap-1 rounded border border-indigo-500/35 bg-indigo-500/10 px-1.5 font-mono text-[10px] font-medium text-indigo-700 dark:border-indigo-400/35 dark:bg-indigo-400/15 dark:text-indigo-300"
        >
          <Workflow className="size-2.5 shrink-0" strokeWidth={2.2} />
          <span>Orchestrator</span>
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">{tip}</TooltipContent>
    </Tooltip>
  );
}

/** Swarm 多 Agent 协同模式统一紧凑徽章（主会话列表与详情弹窗共享） */
export function SwarmBadge({ memberCount = 0 }: { memberCount?: number }) {
  const tip =
    memberCount > 0
      ? `Swarm 多 Agent 协同模式（含 ${memberCount} 个成员会话）`
      : "Swarm 多 Agent 协同模式";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          onClick={(e) => e.stopPropagation()}
          className="inline-flex h-4.5 shrink-0 cursor-default items-center gap-1 rounded border border-teal-500/35 bg-teal-500/10 px-1.5 font-mono text-[10px] font-medium text-teal-700 dark:border-teal-400/35 dark:bg-teal-400/15 dark:text-teal-300"
        >
          <Network className="size-2.5 shrink-0" strokeWidth={2.2} />
          <span>Swarm</span>
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">{tip}</TooltipContent>
    </Tooltip>
  );
}

/** 紧凑图标化展开徽章（以 History / Bot / CornerDownRight 线性图标加计数区分历史运行、子代理与 /btw 旁路） */
export function GroupExpandChip({
  group,
  isExpanded,
  onToggle,
}: {
  group: MainConversationGroup;
  isExpanded: boolean;
  onToggle: () => void;
}) {
  const btwCount = group.children.filter(
    (c) => Boolean(c.parentConversationId) && c.agentName === "btw"
  ).length;
  const pureSubCount = Math.max(0, group.subagentChildCount - btwCount);
  const hasRuns = group.siblingRunCount > 1;
  const hasSubs = pureSubCount > 0;
  const hasBtw = btwCount > 0;
  const tooltipText = [
    hasRuns ? `${group.siblingRunCount} 次同线程运行` : "",
    hasSubs ? `${pureSubCount} 个子代理` : "",
    hasBtw ? `${btwCount} 个 /btw` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onToggle();
          }}
          aria-expanded={isExpanded}
          aria-label={isExpanded ? `收起 ${tooltipText}` : `展开 ${tooltipText}`}
          className={`inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded-md border px-1.5 font-mono text-[10px] font-medium tabular-nums transition-colors ${
            isExpanded
              ? "theme-accent-pill"
              : "border-[var(--theme-border)] bg-[var(--theme-surface-elevated)] text-[var(--theme-text-secondary)] hover:border-[var(--theme-border-strong)] hover:text-[var(--theme-text)]"
          }`}
        >
          {isExpanded ? (
            <ChevronDown className="size-3" strokeWidth={2.2} />
          ) : (
            <ChevronRight className="size-3" strokeWidth={2} />
          )}
          {hasRuns && (
            <span className="inline-flex items-center gap-0.5 text-sky-600 dark:text-sky-400">
              <History className="size-2.5" strokeWidth={isExpanded ? 2.3 : 1.9} />
              <span>{group.siblingRunCount}</span>
            </span>
          )}
          {hasSubs && (
            <span className="inline-flex items-center gap-0.5 text-violet-600 dark:text-violet-400">
              <Bot className="size-2.5" strokeWidth={isExpanded ? 2.3 : 1.9} />
              <span>{pureSubCount}</span>
            </span>
          )}
          {hasBtw && (
            <span className="inline-flex items-center gap-0.5 text-amber-600 dark:text-amber-400">
              <CornerDownRight className="size-2.5" strokeWidth={isExpanded ? 2.3 : 1.9} />
              <span>{btwCount}</span>
            </span>
          )}
        </button>
      </TooltipTrigger>
      <TooltipContent>{tooltipText || `含 ${group.children.length} 条子记录`}</TooltipContent>
    </Tooltip>
  );
}

/** 极细消耗相对占比条（直观区分列表中的消耗大户） */
export function UsageShareBar({ percent, color }: { percent: number; color: string }) {
  return (
    <div className="h-[3px] w-full overflow-hidden rounded-full bg-[var(--theme-surface-muted)]">
      <div
        className="h-full rounded-full transition-all duration-300"
        style={{ width: `${percent}%`, backgroundColor: color, opacity: 0.8 }}
      />
    </div>
  );
}

/** ConversationMobileList 入参 */
export interface ConversationMobileListProps {
  groups: MainConversationGroup[];
  sortBy: ConversationSortKey;
  maxTokens: number;
  maxCostUsd: number;
  selectedWorkspace: string;
  expandedRootIds: Set<string>;
  expandedAllChildrenIds: Set<string>;
  onWorkspaceChange: (ws: string) => void;
  onToggleExpand: (rootId: string) => void;
  onExpandAllChildren: (rootId: string) => void;
  onInspectConversation: (conv: ConversationUsageSummary) => void;
}

/**
 * 职责：渲染移动端（<768px）零横滑紧凑双行主会话列表及限流展开子项面板。
 * 思路：第 1 行放完整主标题与右侧主/副消耗数值；第 2 行放项目标签、模型色点短名、轮数/缓存率与极简状态图标；底部叠 3px 相对占比细条。
 * 参数：props — 已筛选排序的分组数组、最大值基准及交互回调。
 * 返回值：移动端专用分组列表 DOM。
 */
export const ConversationMobileList = memo(function ConversationMobileList({
  groups,
  sortBy,
  maxTokens,
  maxCostUsd,
  selectedWorkspace,
  expandedRootIds,
  expandedAllChildrenIds,
  onWorkspaceChange,
  onToggleExpand,
  onExpandAllChildren,
  onInspectConversation,
}: ConversationMobileListProps) {
  return (
    <div className="divide-y divide-[var(--theme-border)] overflow-hidden rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface-solid)] md:hidden">
      {groups.map((group) => {
        const { root, children } = group;
        const hasSub = children.length > 0;
        const isExpanded = expandedRootIds.has(root.conversationId);
        const showAllChildren = expandedAllChildrenIds.has(root.conversationId);
        const visibleChildren = showAllChildren
          ? children
          : children.slice(0, INITIAL_VISIBLE_CHILDREN);
        const hiddenChildCount = Math.max(0, children.length - visibleChildren.length);
        const modelStyle = resolveModelStyle(root.primaryModel || "Unknown", 0);
        const ctxHealth = !root.archived
          ? resolveContextHealth(
              root.latestContextUsed ?? root.peakContextUsed,
              root.contextLimit
            )
          : null;
        const liveWarmth = !root.archived
          ? resolveLiveCacheWarmth(group.rolledLastModifiedAt, root.primaryModel, root.cacheTtl)
          : null;
        const sharePct =
          sortBy === "tokens"
            ? computeSharePercent(group.rolledTotalTokens, maxTokens)
            : computeSharePercent(group.rolledCostUsd, maxCostUsd);

        return (
          <div key={root.conversationId}>
            <div
              onClick={() => onInspectConversation(root)}
              className="cursor-pointer px-3 py-2.5 transition-colors active:bg-[var(--theme-row-hover)]"
            >
              {/* 第 1 行：宽松主标题 + 右上金额加粗深色为主、Token 浅色小字为辅 */}
              <div className="flex items-start justify-between gap-2.5">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onInspectConversation(root);
                  }}
                  className="line-clamp-2 min-w-0 flex-1 cursor-pointer text-left text-[12.5px] leading-snug font-medium text-[var(--theme-text)]"
                >
                  {root.title || `会话 ${root.conversationId.slice(0, 8)}`}
                </button>
                <div className="shrink-0 text-right font-mono tabular-nums">
                  <div className="text-[13.5px] leading-tight font-semibold text-[var(--theme-text)]">
                    {formatUsd(group.rolledCostUsd)}
                  </div>
                  <div className="mt-0.5 text-[10.5px] leading-tight text-[var(--theme-text-muted)]">
                    {formatTokens(group.rolledTotalTokens)}
                  </div>
                </div>
              </div>

              {/* 第 2 行：固定单行核心元数据（项目 · 模型短名 · 轮数 · 缓存率 | 活跃时间），永不挤压重叠 */}
              <div className="mt-1.5 flex items-center justify-between gap-2 text-[10.5px] text-[var(--theme-text-muted)]">
                <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (root.workspaceName) {
                        onWorkspaceChange(
                          selectedWorkspace === root.workspaceName ? "" : root.workspaceName
                        );
                      }
                    }}
                    className={`inline-flex h-4.5 max-w-22 shrink-0 cursor-pointer items-center truncate rounded border px-1.5 text-[10px] transition-colors ${
                      selectedWorkspace && selectedWorkspace === root.workspaceName
                        ? "theme-accent-pill"
                        : "border-[var(--theme-border)] bg-[var(--theme-surface-elevated)]/70 text-[var(--theme-text-secondary)]"
                    }`}
                  >
                    {root.workspaceName || "临时"}
                  </button>

                  <span className="inline-flex min-w-0 items-center gap-1">
                    <span
                      style={{ backgroundColor: modelStyle.color }}
                      className="inline-block size-1.5 shrink-0 rounded-full"
                    />
                    <span className="truncate">{formatCompactModelName(root.primaryModel)}</span>
                    {group.allModels.length > 1 && (
                      <span className="shrink-0 font-mono text-[9.5px] opacity-75">
                        +{group.allModels.length - 1}
                      </span>
                    )}
                  </span>

                  <span className="shrink-0 font-mono tabular-nums">
                    {formatExactNumber(group.rolledCallCount)}轮
                  </span>
                  <span
                    className={`shrink-0 font-mono font-medium tabular-nums ${cacheRateTone(
                      group.rolledCacheHitRate
                    )}`}
                  >
                    {formatPercent(group.rolledCacheHitRate)}
                  </span>
                </div>

                <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[10px] tabular-nums">
                  {liveWarmth && liveWarmth.state !== "cold" && (
                    <span
                      className={`inline-block size-1.5 rounded-full ${
                        liveWarmth.state === "warm" ? "bg-emerald-500" : "bg-amber-500"
                      }`}
                    />
                  )}
                  <span>{formatRelativeTime(group.rolledLastModifiedAt)}</span>
                </span>
              </div>

              {/* 仅在 Swarm、Orchestrator、含子项、高上下文告警或归档时渲染紧凑状态与展开条，避免 390px 横向挤压 */}
              {(root.swarm || root.orchestrator || hasSub || (ctxHealth && ctxHealth.level !== "ok") || root.archived) && (
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  {root.swarm && <SwarmBadge memberCount={group.subagentChildCount} />}
                  {root.orchestrator && <OrchestratorBadge models={group.allModels} />}
                  {hasSub && (
                    <GroupExpandChip
                      group={group}
                      isExpanded={isExpanded}
                      onToggle={() => onToggleExpand(root.conversationId)}
                    />
                  )}
                  {ctxHealth && ctxHealth.level !== "ok" && (
                    <span
                      className={`inline-flex h-5 items-center rounded-md px-1.5 font-mono text-[10px] font-medium tabular-nums ${
                        ctxHealth.level === "high"
                          ? "bg-rose-500/12 text-rose-600 dark:text-rose-300"
                          : "bg-amber-500/12 text-amber-700 dark:text-amber-300"
                      }`}
                    >
                      ctx {formatTokens(ctxHealth.used)}
                    </span>
                  )}
                  {root.archived && (
                    <span
                      className="inline-flex h-5 items-center gap-1 rounded-md border border-[var(--theme-border)] px-1.5 text-[10px] text-[var(--theme-text-muted)]"
                      aria-label="已归档"
                    >
                      <Archive className="size-2.5" />
                    </span>
                  )}
                </div>
              )}

              {/* 底部消耗占比细条 */}
              <div className="mt-2">
                <UsageShareBar percent={sharePct} color={modelStyle.color} />
              </div>
            </div>

            {/* 移动端展开子项面板（默认截断前 5 条） */}
            {hasSub && isExpanded && (
              <div className="divide-y divide-[var(--theme-border)]/60 border-t border-[var(--theme-border)]/70 bg-[var(--theme-surface-muted)]/40 pl-3">
                <button
                  type="button"
                  onClick={() => onInspectConversation(root)}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-[11px] transition-colors active:bg-[var(--theme-row-hover)]"
                >
                  <div className="min-w-0 flex-1 truncate text-[var(--theme-text-secondary)]">
                    {group.siblingRunCount > 1
                      ? `最近运行${root.runTitle ? ` · ${root.runTitle}` : ""}`
                      : "主会话自身"}
                  </div>
                  <div className="flex shrink-0 items-center gap-2 font-mono text-[10.5px] tabular-nums">
                    <span className="font-semibold text-[var(--theme-text)]">
                      {formatUsd(root.estimatedCostUsd)}
                    </span>
                    <span className="text-[var(--theme-text-muted)]">
                      {formatTokens(root.totalTokens)}
                    </span>
                  </div>
                </button>

                {visibleChildren.map((sub) => {
                  const { isSubagent, isBtw, label } = resolveChildLabel(sub);
                  return (
                    <button
                      key={sub.conversationId}
                      type="button"
                      onClick={() => onInspectConversation(sub)}
                      className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-[11px] transition-colors active:bg-[var(--theme-row-hover)]"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-1.5 text-[var(--theme-text-secondary)]">
                        {isBtw ? (
                          <CornerDownRight className="size-3 shrink-0 text-amber-500" />
                        ) : isSubagent ? (
                          <Bot className="size-3 shrink-0 text-violet-500" />
                        ) : (
                          <History className="size-3 shrink-0 text-sky-500" />
                        )}
                        <span className="truncate">{label}</span>
                      </div>
                      <div className="flex shrink-0 items-center gap-2 font-mono text-[10.5px] tabular-nums">
                        <span className="font-semibold text-[var(--theme-text)]">
                          {formatUsd(sub.estimatedCostUsd)}
                        </span>
                        <span className="text-[var(--theme-text-muted)]">
                          {formatTokens(sub.totalTokens)}
                        </span>
                      </div>
                    </button>
                  );
                })}

                {hiddenChildCount > 0 && (
                  <button
                    type="button"
                    onClick={() => onExpandAllChildren(root.conversationId)}
                    className="theme-accent-text w-full cursor-pointer py-2 text-center text-[11px] font-medium"
                  >
                    展开其余 {hiddenChildCount} 条
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
});
