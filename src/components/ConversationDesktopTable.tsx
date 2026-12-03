/**
 * Input: MainConversationGroup 分组数据、ConversationUsageSummary 类型、@/lib/format 与 @/lib/cacheTtl 工具、@/lib/models 与 @/lib/modelStyle、ConversationMobileList 共享视觉原语及 @/components/ui 表格组件。
 * Output: 导出 ConversationDesktopTable 桌面端（>=768px）精简 6 列主会话聚合表格组件（含消耗占比细条、悬停三元组明细与前 5 条截断子行展开）。
 * Pos: 主会话列表的桌面端响应式表格视图，与 ConversationMobileList 并列由 ConversationExplorer 统一调度（src/components/ConversationDesktopTable.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { Fragment, memo } from "react";
import { Archive, ArrowDown, ArrowUp, Bot, CornerDownRight, History } from "lucide-react";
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
import { formatCompactGap, resolveLiveCacheWarmth } from "@/lib/cacheTtl";
import { stripModelBrandPrefix } from "@/lib/models";
import { resolveModelStyle } from "@/lib/modelStyle";
import {
  cacheRateTone,
  computeSharePercent,
  GroupExpandChip,
  INITIAL_VISIBLE_CHILDREN,
  OrchestratorBadge,
  resolveChildLabel,
  SwarmBadge,
  UsageShareBar,
  type ConversationSortKey,
} from "@/components/ConversationMobileList";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

const DESKTOP_SORT_COLUMNS: ReadonlyArray<{ key: ConversationSortKey; label: string }> = [
  { key: "calls", label: "轮数" },
  { key: "cacheRate", label: "缓存" },
  { key: "tokens", label: "总 Token" },
  { key: "cost", label: "成本" },
  { key: "recent", label: "活跃" },
];

/** ConversationDesktopTable 入参 */
export interface ConversationDesktopTableProps {
  groups: MainConversationGroup[];
  sortBy: ConversationSortKey;
  sortDir: "desc" | "asc";
  maxTokens: number;
  maxCostUsd: number;
  selectedWorkspace: string;
  expandedRootIds: Set<string>;
  expandedAllChildrenIds: Set<string>;
  onToggleSort: (key: ConversationSortKey) => void;
  onWorkspaceChange: (ws: string) => void;
  onToggleExpand: (rootId: string) => void;
  onExpandAllChildren: (rootId: string) => void;
  onInspectConversation: (conv: ConversationUsageSummary) => void;
}

/**
 * 职责：渲染桌面端（>=768px）精简 6 列主会话消耗表（主会话+次行项目/模型、轮数、缓存率+TTL、总Token+占比条、成本、活跃）。
 * 思路：移除独立“明细”图标列改为整行直点钻取；新增/缓存/输出三元组收进缓存列 Tooltip；子行超 5 条默认截断按需展开。
 * 参数：props — 分组数据、排序态、最大值基准及交互回调。
 * 返回值：桌面端高扫读主会话表格 DOM。
 */
export const ConversationDesktopTable = memo(function ConversationDesktopTable({
  groups,
  sortBy,
  sortDir,
  maxTokens,
  maxCostUsd,
  selectedWorkspace,
  expandedRootIds,
  expandedAllChildrenIds,
  onToggleSort,
  onWorkspaceChange,
  onToggleExpand,
  onExpandAllChildren,
  onInspectConversation,
}: ConversationDesktopTableProps) {
  return (
    <div className="hidden overflow-hidden rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface-solid)] md:block">
      <Table className="text-xs">
        <TableHeader>
          <TableRow className="border-b border-[var(--theme-border)] bg-[var(--theme-surface-muted)]/55 hover:bg-[var(--theme-surface-muted)]/55">
            <TableHead className="h-9 w-full py-1 pl-3.5 text-[11px] font-medium text-[var(--theme-text-muted)]">
              主会话
            </TableHead>
            {DESKTOP_SORT_COLUMNS.map((col) => {
              const active = sortBy === col.key;
              const SortIcon = sortDir === "desc" ? ArrowDown : ArrowUp;
              return (
                <TableHead
                  key={col.key}
                  className="h-9 py-1 pr-3 text-right text-[11px] font-medium text-[var(--theme-text-muted)]"
                >
                  <button
                    type="button"
                    onClick={() => onToggleSort(col.key)}
                    className={`inline-flex cursor-pointer items-center gap-0.5 transition-colors hover:text-[var(--theme-text)] ${
                      active ? "theme-accent-text font-semibold" : ""
                    }`}
                  >
                    <span>{col.label}</span>
                    {active && <SortIcon className="size-3" strokeWidth={2.3} />}
                  </button>
                </TableHead>
              );
            })}
          </TableRow>
        </TableHeader>
        <TableBody>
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
            const rootTtl = root.cacheTtl;
            const liveWarmth = !root.archived
              ? resolveLiveCacheWarmth(group.rolledLastModifiedAt, root.primaryModel, rootTtl)
              : null;
            const sharePct =
              sortBy === "tokens"
                ? computeSharePercent(group.rolledTotalTokens, maxTokens)
                : computeSharePercent(group.rolledCostUsd, maxCostUsd);

            return (
              <Fragment key={root.conversationId}>
                <TableRow
                  onClick={() => onInspectConversation(root)}
                  className="group cursor-pointer border-[var(--theme-border)] transition-colors hover:bg-[var(--theme-row-hover)]"
                >
                  {/* 列 1：宽松标题 + 极简图标徽章 + 次行项目/模型 */}
                  <TableCell className="max-w-0 py-2.5 pl-3.5 whitespace-normal">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onInspectConversation(root);
                            }}
                            className="min-w-0 cursor-pointer truncate text-left text-[12.5px] font-medium text-[var(--theme-text)] transition-colors group-hover:text-[var(--theme-accent-ink)]"
                          >
                            {root.title || `会话 ${root.conversationId.slice(0, 8)}`}
                          </button>
                        </TooltipTrigger>
                        <TooltipContent className="max-w-sm">
                          {root.firstPromptPreview || "点击查看单步明细"}
                        </TooltipContent>
                      </Tooltip>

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
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <span
                              onClick={(e) => e.stopPropagation()}
                              className={`inline-flex shrink-0 cursor-default items-center rounded px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums ${
                                ctxHealth.level === "high"
                                  ? "bg-rose-500/12 text-rose-600 dark:text-rose-300"
                                  : "bg-amber-500/12 text-amber-700 dark:text-amber-300"
                              }`}
                            >
                              ctx {formatTokens(ctxHealth.used)}
                            </span>
                          </TooltipTrigger>
                          <TooltipContent className="max-w-xs">
                            当前上下文 {formatTokens(ctxHealth.used)}
                            {ctxHealth.limit > 0
                              ? ` / ${formatTokens(ctxHealth.limit)} (${formatPercent(ctxHealth.ratio)})`
                              : ""}
                            {ctxHealth.level === "high"
                              ? "，建议立即 /compact 或开新会话"
                              : "，建议本阶段收尾后 /compact"}
                          </TooltipContent>
                        </Tooltip>
                      )}

                      {root.archived && (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <span className="inline-flex shrink-0 text-[var(--theme-text-muted)]">
                              <Archive className="size-3" />
                            </span>
                          </TooltipTrigger>
                          <TooltipContent>已归档</TooltipContent>
                        </Tooltip>
                      )}
                    </div>

                    <div className="mt-1 flex min-w-0 items-center gap-2 text-[11px] text-[var(--theme-text-muted)]">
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
                        title={root.workspaceName ? "点击按该项目筛选" : undefined}
                        className={`inline-flex h-4.5 max-w-36 cursor-pointer items-center truncate rounded border px-1.5 text-[10.5px] transition-colors ${
                          selectedWorkspace && selectedWorkspace === root.workspaceName
                            ? "theme-accent-pill"
                            : "border-[var(--theme-border)] bg-[var(--theme-surface-elevated)]/65 text-[var(--theme-text-secondary)] hover:border-[var(--theme-border-strong)] hover:text-[var(--theme-text)]"
                        }`}
                      >
                        {root.workspaceName || "临时对话"}
                      </button>

                      <span
                        title={root.primaryModel || "Unknown"}
                        className="inline-flex min-w-0 items-center gap-1.5"
                      >
                        <span
                          style={{ backgroundColor: modelStyle.color }}
                          className="inline-block size-1.5 shrink-0 rounded-full"
                        />
                        <span className="truncate">{stripModelBrandPrefix(root.primaryModel)}</span>
                        {group.allModels.length > 1 && (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span
                                onClick={(e) => e.stopPropagation()}
                                className="cursor-default rounded bg-[var(--theme-surface-elevated)] px-1 font-mono text-[10px] text-[var(--theme-text-muted)]"
                              >
                                +{group.allModels.length - 1}
                              </span>
                            </TooltipTrigger>
                            <TooltipContent>涉及模型：{group.allModels.join("、")}</TooltipContent>
                          </Tooltip>
                        )}
                      </span>
                    </div>
                  </TableCell>

                  {/* 列 2：轮数 */}
                  <TableCell className="py-2.5 pr-3 text-right font-mono text-[var(--theme-text-secondary)] tabular-nums">
                    {formatExactNumber(group.rolledCallCount)}
                  </TableCell>

                  {/* 列 3：缓存命中率 + 极简 TTL 短标（新增/缓存/输出三元组收进 Hover 浮层） */}
                  <TableCell className="py-2.5 pr-3 text-right font-mono tabular-nums">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <div className="inline-flex cursor-default flex-col items-end">
                          <span
                            className={`text-xs font-medium ${cacheRateTone(
                              group.rolledCacheHitRate
                            )}`}
                          >
                            {formatPercent(group.rolledCacheHitRate)}
                          </span>
                          {rootTtl &&
                            (rootTtl.lastEventGapMs !== null || rootTtl.maxKeptGapMs !== null) && (
                              <span
                                className={`mt-0.5 inline-flex items-center gap-1 text-[10px] ${
                                  rootTtl.lastEventKind === "expired"
                                    ? "text-rose-600 dark:text-rose-300"
                                    : "text-emerald-700/85 dark:text-emerald-300/85"
                                }`}
                              >
                                <span
                                  className={`inline-block size-1.5 rounded-full ${
                                    rootTtl.lastEventKind === "expired"
                                      ? "bg-rose-500"
                                      : "bg-emerald-500"
                                  }`}
                                />
                                {rootTtl.lastEventKind === "expired" &&
                                rootTtl.lastEventGapMs !== null
                                  ? `失 ${formatCompactGap(rootTtl.lastEventGapMs)}`
                                  : `活 ${formatCompactGap(rootTtl.lastEventGapMs ?? rootTtl.maxKeptGapMs)}`}
                              </span>
                            )}
                        </div>
                      </TooltipTrigger>
                      <TooltipContent className="max-w-xs space-y-1 text-[11px]">
                        <div className="font-mono">
                          新增 {formatTokens(group.rolledInputTokens)} · 缓存{" "}
                          {formatTokens(group.rolledCacheReadTokens)} · 输出{" "}
                          {formatTokens(group.rolledOutputTokens)}
                        </div>
                        {rootTtl &&
                          (rootTtl.lastEventGapMs !== null || rootTtl.maxKeptGapMs !== null) && (
                            <div className="opacity-85">
                              实测 {rootTtl.sampleCount} 笔 · 保活≤
                              {formatCompactGap(rootTtl.maxKeptGapMs)} · 失效中位{" "}
                              {formatCompactGap(
                                rootTtl.medianExpiredGapMs ?? rootTtl.minExpiredGapMs
                              )}
                            </div>
                          )}
                        {rootTtl?.lastEventKind && rootTtl.lastEventGapMs !== null && (
                          <div className="opacity-80">
                            上次：
                            {rootTtl.lastEventKind === "expired"
                              ? `空闲 ${formatCompactGap(rootTtl.lastEventGapMs)} 后失效`
                              : `空闲 ${formatCompactGap(rootTtl.lastEventGapMs)} 仍保活`}
                            {rootTtl.lastEventAt ? `（${formatDateTime(rootTtl.lastEventAt)}）` : ""}
                          </div>
                        )}
                      </TooltipContent>
                    </Tooltip>
                  </TableCell>

                  {/* 列 4：总 Token（浅色辅值） */}
                  <TableCell className="py-2.5 pr-3 text-right font-mono text-[11.5px] text-[var(--theme-text-muted)] tabular-nums">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="cursor-default">
                          {formatTokens(group.rolledTotalTokens)}
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>
                        精确总计: {formatExactNumber(group.rolledTotalTokens)} tokens
                      </TooltipContent>
                    </Tooltip>
                  </TableCell>

                  {/* 列 5：成本（深色加粗主值 + 相对消耗占比细条） */}
                  <TableCell className="w-28 py-2.5 pr-3 text-right font-mono tabular-nums">
                    <div className="ml-auto flex w-24 flex-col items-end gap-1">
                      <span className="text-[13px] font-semibold text-[var(--theme-text)]">
                        {formatUsd(group.rolledCostUsd)}
                      </span>
                      <UsageShareBar percent={sharePct} color={modelStyle.color} />
                    </div>
                  </TableCell>

                  {/* 列 6：活跃时间 + 缓存热态指示点 */}
                  <TableCell className="py-2.5 pr-3.5 text-right text-[11px] text-[var(--theme-text-muted)] tabular-nums">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span
                          className={`inline-flex cursor-default items-center gap-1.5 ${
                            liveWarmth?.state === "warm"
                              ? "font-medium text-emerald-700 dark:text-emerald-300"
                              : ""
                          }`}
                        >
                          {liveWarmth && liveWarmth.state !== "cold" && (
                            <span
                              className={`inline-block size-1.5 rounded-full ${
                                liveWarmth.state === "warm" ? "bg-emerald-500" : "bg-amber-500"
                              }`}
                            />
                          )}
                          <span>{formatRelativeTime(group.rolledLastModifiedAt)}</span>
                        </span>
                      </TooltipTrigger>
                      <TooltipContent className="space-y-0.5 text-[11px]">
                        <div>最近活跃：{formatDateTime(group.rolledLastModifiedAt)}</div>
                        {liveWarmth && (
                          <div>
                            已空闲 {formatCompactGap(liveWarmth.idleMs)} · 参考 TTL ~
                            {formatCompactGap(liveWarmth.refTtlMs)}（
                            {liveWarmth.state === "warm"
                              ? "预计缓存仍热"
                              : liveWarmth.state === "borderline"
                                ? "临近过期边界"
                                : "大概率已冷"}
                            ）
                          </div>
                        )}
                      </TooltipContent>
                    </Tooltip>
                  </TableCell>
                </TableRow>

                {/* 桌面端展开子行（默认最多 5 条 + 展开其余） */}
                {hasSub && isExpanded && (
                  <>
                    <TableRow
                      onClick={() => onInspectConversation(root)}
                      className="cursor-pointer border-[var(--theme-border)]/70 bg-[var(--theme-surface-muted)]/35 text-[11px] hover:bg-[var(--theme-row-hover)]"
                    >
                      <TableCell className="max-w-0 truncate py-1.5 pl-7 text-[var(--theme-text-secondary)]">
                        <span className="font-mono text-[var(--theme-text-muted)]">├─ </span>
                        {group.siblingRunCount > 1
                          ? `最近运行${root.runTitle ? ` · ${root.runTitle}` : ""}`
                          : "主会话自身消耗"}
                      </TableCell>
                      <TableCell className="py-1.5 pr-3 text-right font-mono text-[var(--theme-text-muted)] tabular-nums">
                        {root.callCount}
                      </TableCell>
                      <TableCell
                        className={`py-1.5 pr-3 text-right font-mono tabular-nums ${cacheRateTone(
                          root.cacheHitRate
                        )}`}
                      >
                        {formatPercent(root.cacheHitRate)}
                      </TableCell>
                      <TableCell className="py-1.5 pr-3 text-right font-mono text-[var(--theme-text-muted)] tabular-nums">
                        {formatTokens(root.totalTokens)}
                      </TableCell>
                      <TableCell className="py-1.5 pr-3 text-right font-mono font-semibold text-[var(--theme-text)] tabular-nums">
                        {formatUsd(root.estimatedCostUsd)}
                      </TableCell>
                      <TableCell className="py-1.5 pr-3.5 text-right text-[var(--theme-text-muted)] tabular-nums">
                        {formatRelativeTime(root.lastModifiedAt)}
                      </TableCell>
                    </TableRow>

                    {visibleChildren.map((sub, idx) => {
                      const isLast = idx === visibleChildren.length - 1 && hiddenChildCount === 0;
                      const branchChar = isLast ? "└─" : "├─";
                      const { isSubagent, isBtw, label } = resolveChildLabel(sub);
                      return (
                        <TableRow
                          key={sub.conversationId}
                          onClick={() => onInspectConversation(sub)}
                          className="cursor-pointer border-[var(--theme-border)]/70 bg-[var(--theme-surface-muted)]/35 text-[11px] hover:bg-[var(--theme-row-hover)]"
                        >
                          <TableCell className="max-w-0 py-1.5 pl-7 text-[var(--theme-text-secondary)]">
                            <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
                              <span className="shrink-0 font-mono text-[var(--theme-text-muted)]">
                                {branchChar}
                              </span>
                              {isBtw ? (
                                <CornerDownRight className="size-3 shrink-0 text-amber-500" />
                              ) : isSubagent ? (
                                <Bot className="size-3 shrink-0 text-violet-500" />
                              ) : (
                                <History className="size-3 shrink-0 text-sky-500" />
                              )}
                              <span className="truncate">{label}</span>
                              <span className="shrink-0 text-[10px] text-[var(--theme-text-muted)]">
                                {stripModelBrandPrefix(sub.primaryModel)}
                              </span>
                            </span>
                          </TableCell>
                          <TableCell className="py-1.5 pr-3 text-right font-mono text-[var(--theme-text-muted)] tabular-nums">
                            {sub.callCount}
                          </TableCell>
                          <TableCell
                            className={`py-1.5 pr-3 text-right font-mono tabular-nums ${cacheRateTone(
                              sub.cacheHitRate
                            )}`}
                          >
                            {formatPercent(sub.cacheHitRate)}
                          </TableCell>
                          <TableCell className="py-1.5 pr-3 text-right font-mono text-[var(--theme-text-muted)] tabular-nums">
                            {formatTokens(sub.totalTokens)}
                          </TableCell>
                          <TableCell className="py-1.5 pr-3 text-right font-mono font-semibold text-[var(--theme-text)] tabular-nums">
                            {formatUsd(sub.estimatedCostUsd)}
                          </TableCell>
                          <TableCell className="py-1.5 pr-3.5 text-right text-[var(--theme-text-muted)] tabular-nums">
                            {formatRelativeTime(sub.lastModifiedAt)}
                          </TableCell>
                        </TableRow>
                      );
                    })}

                    {hiddenChildCount > 0 && (
                      <TableRow className="border-[var(--theme-border)]/70 bg-[var(--theme-surface-muted)]/35 hover:bg-[var(--theme-surface-muted)]/55">
                        <TableCell colSpan={6} className="py-1.5 pl-7">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onExpandAllChildren(root.conversationId);
                            }}
                            className="theme-accent-text inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium hover:underline"
                          >
                            <span>└─ 展开其余 {hiddenChildCount} 条</span>
                          </button>
                        </TableCell>
                      </TableRow>
                    )}
                  </>
                )}
              </Fragment>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
});
