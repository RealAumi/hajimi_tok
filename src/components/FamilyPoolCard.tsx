/**
 * Input: FamilyDashboardPayload、FamilyMemberAction、FamilyMemberSummary 类型、@/lib/format 格式化函数与现有 Radix UI 原语。
 * Output: 导出 buildMemberJoinCommand、useFamilyPoolState、FamilyHeaderButton 与 FamilyPoolCard 紧凑家庭拼车分摊卡片组件（兼容 1 人自用、多人共享总池与乘客本机单行进度视图）。
 * Pos: 主看板顶部家庭拼车 / 共享配额池状态钩子、顶栏按钮与实时分摊卡片（src/components/FamilyPoolCard.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { lazy, memo, Suspense, useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  PauseCircle,
  PlayCircle,
  PlusCircle,
  Settings2,
  ShieldAlert,
  Sparkles,
  Users,
} from "lucide-react";
import type {
  FamilyDashboardPayload,
  FamilyMemberAction,
  FamilyMemberSummary,
} from "@/types/telemetry";
import { formatPercent, formatTokens, formatUsd } from "@/lib/format";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

export interface FamilyPoolCardProps {
  data: FamilyDashboardPayload | null;
  onOpenConfig: () => void;
  onQuickAction: (memberId: string, patch: { action?: FamilyMemberAction; bonusPct?: number }) => Promise<void>;
}

const FamilyConfigDialog = lazy(() =>
  import("@/components/FamilyConfigDialog").then((m) => ({ default: m.FamilyConfigDialog }))
);

/** 托管家庭拼车数据拉取、定时同步与快捷操作，保持 App.tsx 精简 */
export function useFamilyPoolState(cycle: string, selectedModel: string, active: boolean) {
  const [data, setData] = useState<FamilyDashboardPayload | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const params = new URLSearchParams({ cycle });
      if (selectedModel) params.set("model", selectedModel);
      const res = await fetch(`/api/family?${params.toString()}`);
      if (res.ok) setData((await res.json()) as FamilyDashboardPayload);
    } catch { /* 旧版后端无此接口或网络抖动时静默降级 */ }
  }, [cycle, selectedModel]);

  const quickAction = useCallback(async (memberId: string, patch: { action?: FamilyMemberAction; bonusPct?: number }) => {
    const res = await fetch(`/api/family/members/${encodeURIComponent(memberId)}/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (res.ok) setData((await res.json()) as FamilyDashboardPayload);
  }, []);

  useEffect(() => {
    if (!active) return;
    void refresh();
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void refresh(); }, 10_000);
    return () => window.clearInterval(timer);
  }, [active, refresh]);

  return { data, setData, dialogOpen, setDialogOpen, quickAction };
}

/** 顶栏右上角紧凑「家庭车」配置入口按钮 */
export const FamilyHeaderButton = memo(function FamilyHeaderButton({
  data,
  onClick,
}: {
  data: FamilyDashboardPayload | null;
  onClick: () => void;
}) {
  if (!data) return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="outline"
          size="xs"
          onClick={onClick}
          aria-label="家庭拼车与共享配额池设置"
          className={`h-7 shrink-0 gap-1 rounded-lg px-2 text-[11px] font-medium tabular-nums sm:h-8 ${
            data.configured
              ? "border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)] text-[var(--theme-text)]"
              : "text-[var(--theme-text-secondary)]"
          }`}
        >
          <Users className="size-3.5 shrink-0" />
          <span className="hidden sm:inline">
            {data.configured ? (data.pool.memberCount === 1 ? "预算" : `家庭车 ${data.pool.memberCount}人`) : "家庭车"}
          </span>
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        {data.configured ? `${data.config.rules.poolName}（点击调整成员与份额）` : "开启 1~N 人家庭拼车分摊与预算提醒"}
      </TooltipContent>
    </Tooltip>
  );
});

/** 一站式渲染家庭车分摊卡片与按需懒加载配置弹窗，减少 App.tsx 样板 */
export function FamilyPoolSection({
  family,
}: {
  family: ReturnType<typeof useFamilyPoolState>;
}) {
  return (
    <>
      <FamilyPoolCard data={family.data} onOpenConfig={() => family.setDialogOpen(true)} onQuickAction={family.quickAction} />
      {family.dialogOpen && (
        <Suspense fallback={null}>
          <FamilyConfigDialog open={family.dialogOpen} onOpenChange={family.setDialogOpen} data={family.data} onUpdated={family.setData} />
        </Suspense>
      )}
    </>
  );
}

/** 构造发给拼车成员的一键匿名接入命令 */
export function buildMemberJoinCommand(remoteUrl: string, token: string, label: string): string {
  const cleanUrl = (remoteUrl || "https://你的远程看板地址").trim().replace(/\/+$/, "");
  const safeName = (label || "我的设备").replace(/["$`\\]/g, "").trim() || "我的设备";
  return `npm run family:join -- --url ${cleanUrl} --token ${token} --name "${safeName}"`;
}

function formatHoursShort(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours)) return "尚未上报";
  if (hours < 0.1) return "刚刚同步";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} 分钟前`;
  if (hours < 24) return `${hours.toFixed(1).replace(/\.0$/, "")} 小时前`;
  return `${(hours / 24).toFixed(1).replace(/\.0$/, "")} 天前`;
}

function formatResetShort(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours) || hours <= 0) return "";
  if (hours >= 24) return `${(hours / 24).toFixed(1).replace(/\.0$/, "")} 天后重置`;
  return `${Math.max(1, Math.round(hours))} 小时后重置`;
}

function progressTone(status: FamilyMemberSummary["status"], pct: number | null, warnPct: number, limitPct: number) {
  if (status === "paused" || status === "over" || (pct !== null && pct >= limitPct)) {
    return { bar: "bg-rose-500", text: "text-rose-600 dark:text-rose-400" };
  }
  if (status === "grace") {
    return { bar: "bg-sky-500", text: "text-sky-600 dark:text-sky-400" };
  }
  if (status === "warn" || (pct !== null && pct >= warnPct)) {
    return { bar: "bg-amber-500", text: "text-amber-600 dark:text-amber-400" };
  }
  return { bar: "bg-emerald-500", text: "text-emerald-600 dark:text-emerald-400" };
}

function statusBadge(status: FamilyMemberSummary["status"]) {
  if (status === "paused") {
    return (
      <Badge variant="outline" className="h-4 border-rose-500/40 bg-rose-500/10 px-1.5 text-[10px] text-rose-700 dark:text-rose-300">
        已暂停
      </Badge>
    );
  }
  if (status === "over") {
    return (
      <Badge variant="outline" className="h-4 border-rose-500/40 bg-rose-500/10 px-1.5 text-[10px] text-rose-700 dark:text-rose-300">
        超红线
      </Badge>
    );
  }
  if (status === "warn") {
    return (
      <Badge variant="outline" className="h-4 border-amber-500/40 bg-amber-500/10 px-1.5 text-[10px] text-amber-700 dark:text-amber-300">
        预警
      </Badge>
    );
  }
  if (status === "grace") {
    return (
      <Badge variant="outline" className="h-4 border-sky-500/40 bg-sky-500/10 px-1.5 text-[10px] text-sky-700 dark:text-sky-300">
        宽限放开
      </Badge>
    );
  }
  return null;
}

export const FamilyPoolCard = memo(function FamilyPoolCard({
  data,
  onOpenConfig,
  onQuickAction,
}: FamilyPoolCardProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  if (!data) return null;

  // 场景 1：本机未配置家庭车，但作为拼车成员拉回了个人预算快照 → 展示紧凑单行个人进度条
  if (!data.configured && data.localMemberBudget) {
    const b = data.localMemberBudget;
    const pct = b.usedPctOfShare;
    const tone = progressTone(b.status, pct, b.warnPct, b.limitPct);
    const barWidth = Math.min(100, Math.max(0, pct ?? b.shareOfReportedPct));
    const resetHint = formatResetShort(b.resetInHours);
    return (
      <section aria-label="我的家庭拼车配额" className="theme-card rounded-2xl border px-3.5 py-2.5 sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
            <Users className="size-3.5 shrink-0 text-[var(--theme-accent)]" />
            <span className="font-semibold text-[var(--theme-text)]">{b.poolName}</span>
            <span className="text-[var(--theme-text-muted)]">· {b.memberLabel}</span>
            {statusBadge(b.status)}
            {b.poolRemainingPct !== null && (
              <span className="font-mono text-[11px] text-[var(--theme-text-secondary)] tabular-nums">
                总池剩 {b.poolRemainingPct}%{resetHint ? ` · ${resetHint}` : ""}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <span className={`font-mono text-xs font-semibold tabular-nums ${tone.text}`}>
              {formatUsd(b.usedCostUsd)}
              {b.budgetUsd ? ` / ${formatUsd(b.budgetUsd)} (${pct ?? 0}%)` : ` (占已报 ${b.shareOfReportedPct}%)`}
            </span>
            {b.remoteUrl && (
              <Button variant="outline" size="xs" asChild className="h-6 gap-1 rounded-md px-2 text-[11px]">
                <a href={b.remoteUrl} target="_blank" rel="noreferrer">
                  车队看板
                  <ExternalLink className="size-3" />
                </a>
              </Button>
            )}
          </div>
        </div>
        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--theme-surface-elevated)]">
          <div className={`h-full rounded-full transition-all ${tone.bar}`} style={{ width: `${barWidth}%` }} />
        </div>
      </section>
    );
  }

  if (!data.configured) return null;

  const { pool, config, members, canManage, mode, remoteUrl } = data;
  const rules = config.rules;
  const tokenMap = new Map((config.members || []).map((m) => [m.id, m.token || ""]));
  const shareUrl = mode === "remote" && typeof window !== "undefined" ? window.location.origin : remoteUrl || "";
  const showHoleAlert =
    pool.unattributedCostUsd !== null &&
    pool.unattributedPct !== null &&
    pool.unattributedCostUsd >= 2 &&
    pool.unattributedPct >= 15;
  const resetHint = formatResetShort(pool.officialResetInHours);

  const handleCopy = async (member: FamilyMemberSummary) => {
    const tok = tokenMap.get(member.id);
    if (!tok) return;
    try {
      await navigator.clipboard.writeText(buildMemberJoinCommand(shareUrl, tok, member.label));
      setCopiedId(member.id);
      setTimeout(() => setCopiedId((prev) => (prev === member.id ? null : prev)), 2000);
    } catch {
      /* 剪贴板不可用时静默 */
    }
  };

  const handleAction = async (memberId: string, patch: { action?: FamilyMemberAction; bonusPct?: number }) => {
    setBusyId(memberId);
    try {
      await onQuickAction(memberId, patch);
    } finally {
      setBusyId(null);
    }
  };

  const gridCols =
    members.length <= 1
      ? "grid-cols-1"
      : members.length === 2 || members.length === 4
        ? "grid-cols-1 sm:grid-cols-2"
        : "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3";

  return (
    <section aria-label="家庭拼车配额分摊" className="theme-card rounded-2xl border p-3.5 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Users className="size-4 shrink-0 text-[var(--theme-accent)]" />
          <h2 className="truncate text-sm font-semibold text-[var(--theme-text)]">{rules.poolName}</h2>
          <Badge variant="secondary" className="h-5 rounded-md px-1.5 font-mono text-[10.5px] tabular-nums">
            {members.length === 1 ? "个人预算" : `${members.length} 人共享`}
          </Badge>
          {pool.officialRemainingPct !== null && (
            <Badge
              variant="outline"
              className={`h-5 rounded-md px-1.5 font-mono text-[10.5px] tabular-nums ${
                pool.officialRemainingPct <= 20
                  ? "border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300"
                  : pool.officialRemainingPct <= rules.poolTightPct
                    ? "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                    : "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
              }`}
            >
              总池剩 {pool.officialRemainingPct}%{resetHint ? ` · ${resetHint}` : ""}
            </Badge>
          )}
          {pool.graceActive && (
            <Badge variant="outline" className="h-5 gap-1 rounded-md border-sky-500/40 bg-sky-500/10 px-1.5 text-[10.5px] text-sky-700 dark:text-sky-300">
              <Sparkles className="size-3" />
              重置前余量放开
            </Badge>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
          <span className="font-mono text-[11.5px] text-[var(--theme-text-secondary)]">
            已报 <strong className="text-[var(--theme-text)]">{formatUsd(pool.reportedTotalCostUsd)}</strong>
            {pool.estimatedPoolCapUsd ? (
              <>
                {" / "}
                <span>{formatUsd(pool.estimatedPoolCapUsd)}</span>
                <span className="ml-1 text-[10px] text-[var(--theme-text-muted)]">
                  ({pool.capSource === "manual" ? "设定上限" : "反算上限"})
                </span>
              </>
            ) : (
              <span className="ml-1 text-[10px] text-[var(--theme-text-muted)]">（未定总池上限，按占比对账）</span>
            )}
          </span>
          <Button variant="outline" size="xs" onClick={onOpenConfig} className="h-7 gap-1 rounded-lg px-2 text-xs">
            <Settings2 className="size-3.5" />
            <span>{canManage ? "管理" : "配置/解锁"}</span>
          </Button>
        </div>
      </div>

      {showHoleAlert && (
        <div
          role="status"
          className="mt-2.5 flex flex-wrap items-center gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
        >
          <ShieldAlert className="size-4 shrink-0" />
          <span>
            检测到约 <strong className="font-mono">{formatUsd(pool.unattributedCostUsd!)}</strong>（占总池掉血{" "}
            <strong className="font-mono">{pool.unattributedPct}%</strong>）未归因消耗：官方总池估算已用{" "}
            <span className="font-mono">{formatUsd(pool.impliedPoolUsedUsd || 0)}</span>，全员合计上报{" "}
            <span className="font-mono">{formatUsd(pool.reportedTotalCostUsd)}</span>，请核对下方长时间未同步的成员。
          </span>
        </div>
      )}

      <div className={`mt-3 grid gap-2.5 ${gridCols}`}>
        {members.map((m) => {
          const pct = m.usedPctOfFairShare;
          const tone = progressTone(m.status, pct, rules.warnPct, rules.limitPct);
          const barWidth = Math.min(100, Math.max(0, pct ?? m.shareOfReportedPct));
          const dotColor =
            m.offlineHours === null
              ? "bg-zinc-400"
              : m.offlineHours <= 1
                ? "bg-emerald-500"
                : m.offlineHours <= 24
                  ? "bg-amber-400"
                  : "bg-zinc-400";
          const hasToken = Boolean(tokenMap.get(m.id));
          const busy = busyId === m.id;

          return (
            <div
              key={m.id}
              className="flex flex-col justify-between gap-2 rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)]/45 p-2.5"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className={`size-2 shrink-0 rounded-full ${dotColor}`} aria-label={formatHoursShort(m.offlineHours)} />
                    </TooltipTrigger>
                    <TooltipContent className="text-[11px]">
                      心跳：{formatHoursShort(m.offlineHours)}
                      {m.deviceCount > 0 ? ` · ${m.deviceCount} 台设备` : ""}
                    </TooltipContent>
                  </Tooltip>
                  <span className="truncate text-xs font-semibold text-[var(--theme-text)]">{m.label}</span>
                  {m.isOwner && m.label !== "车主" && (
                    <span className="rounded bg-[var(--theme-accent-soft)] px-1 py-0.5 text-[9.5px] font-medium text-[var(--theme-accent)]">
                      车主
                    </span>
                  )}
                  {statusBadge(m.status)}
                </div>

                <div className="flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums">
                  <span className="text-[var(--theme-text-muted)]">
                    份 {m.baseSharePct}%{m.bonusPct !== 0 ? (m.bonusPct > 0 ? `+${m.bonusPct}%` : `${m.bonusPct}%`) : ""}
                  </span>
                </div>
              </div>

              <div>
                <div className="mb-1 flex items-baseline justify-between gap-2 font-mono text-xs tabular-nums">
                  <span className={`font-semibold ${tone.text}`}>
                    {formatUsd(m.costUsd)}
                    {m.budgetUsd !== null ? (
                      <span className="font-normal text-[var(--theme-text-muted)]"> / {formatUsd(m.budgetUsd)}</span>
                    ) : null}
                  </span>
                  <span className={`text-[11px] font-medium ${tone.text}`}>
                    {pct !== null ? `${pct}% 份额` : `占已报 ${m.shareOfReportedPct}%`}
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--theme-border)]/70">
                  <div className={`h-full rounded-full transition-all ${tone.bar}`} style={{ width: `${barWidth}%` }} />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10.5px] text-[var(--theme-text-muted)] tabular-nums">
                <span className="flex flex-wrap items-center gap-1.5 font-mono">
                  <span>{formatTokens(m.totalTokens)}</span>
                  <span>· 缓存 {formatPercent(m.cacheHitRate)}</span>
                  {m.highContextCalls > 0 && (
                    <span className="inline-flex items-center gap-0.5 text-amber-600 dark:text-amber-400" title="单步超过 400K 上下文的调用次数，建议提醒开启 /compact">
                      <AlertTriangle className="size-3" />
                      400K×{m.highContextCalls}
                    </span>
                  )}
                </span>

                {canManage && (
                  <div className="flex items-center gap-1">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleAction(m.id, { bonusPct: m.bonusPct >= 30 ? 0 : m.bonusPct + 10 })}
                          className="inline-flex h-5 cursor-pointer items-center gap-0.5 rounded border border-[var(--theme-border)] px-1.5 text-[10px] text-[var(--theme-text-secondary)] hover:bg-[var(--theme-surface-elevated)] disabled:opacity-50"
                        >
                          <PlusCircle className="size-2.5" />
                          {m.bonusPct >= 30 ? "归零" : "+10%"}
                        </button>
                      </TooltipTrigger>
                      <TooltipContent>{m.bonusPct >= 30 ? "取消临时借用额度" : "为该成员本周期临时加额 +10%"}</TooltipContent>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleAction(m.id, { action: m.action === "pause" ? "normal" : "pause" })}
                          className={`inline-flex h-5 cursor-pointer items-center gap-0.5 rounded border px-1.5 text-[10px] disabled:opacity-50 ${
                            m.action === "pause"
                              ? "border-emerald-500/40 text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
                              : "border-rose-500/35 text-rose-700 hover:bg-rose-500/10 dark:text-rose-300"
                          }`}
                        >
                          {m.action === "pause" ? <PlayCircle className="size-2.5" /> : <PauseCircle className="size-2.5" />}
                          {m.action === "pause" ? "恢复" : "停手"}
                        </button>
                      </TooltipTrigger>
                      <TooltipContent>{m.action === "pause" ? "取消暂停标记，恢复正常使用" : "向该成员本机下发暂停提醒"}</TooltipContent>
                    </Tooltip>
                    {hasToken && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            onClick={() => void handleCopy(m)}
                            className="inline-flex h-5 cursor-pointer items-center gap-0.5 rounded border border-[var(--theme-border)] px-1.5 text-[10px] text-[var(--theme-text-secondary)] hover:bg-[var(--theme-surface-elevated)]"
                          >
                            {copiedId === m.id ? <Check className="size-2.5 text-emerald-500" /> : <Copy className="size-2.5" />}
                            {copiedId === m.id ? "已复制" : "上车码"}
                          </button>
                        </TooltipTrigger>
                        <TooltipContent>复制该成员专属一键匿名上报命令</TooltipContent>
                      </Tooltip>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
});
