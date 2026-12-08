/**
 * Input: ArenaBoardModel、ArenaPeriod、ArenaSortKey、MiTok 领奖台像素 IP 资产、formatTokens/formatPercent/formatUsd 及 Radix Button/Input/Badge 原语。
 * Output: 导出 ArenaLeaderboardTab，渲染「Token 榜单竞技台」（周期与排序切换、全员平均缓存率与平均 TPS 基准栏、个人战绩条、前三名阶梯式 MiTok IP 领奖台与第 4 名起顺序排行榜）。
 * Pos: 线上「Token 竞技台 & 家庭车」的榜单竞技台主视图（src/arena/ArenaLeaderboardTab.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { useState } from "react";
import { Award, Check, Flame, Gauge, Pencil, Plus, ShieldCheck, Trophy, Users, Zap } from "lucide-react";
import type { ArenaBoardModel, ArenaModelStat, ArenaPeriod, ArenaSortKey } from "@/arena/arenaApi";
import { formatPercent, formatTokens, formatUsd } from "@/lib/format";
import { formatCompactModelName } from "@/lib/models";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export interface PodiumAvatarSet {
  readonly light: string;
  readonly dark: string;
}

const DEFAULT_PODIUM_AVATARS: Readonly<Record<1 | 2 | 3, PodiumAvatarSet>> = {
  1: { light: "./mitok-logo-3b.png", dark: "./mitok-logo-3b-dark.png" },
  2: { light: "./mitok-logo-2b.png", dark: "./mitok-logo-2b-dark.png" },
  3: { light: "./mitok-logo-1_5b.png", dark: "./mitok-logo-1_5b-dark.png" },
};

const PODIUM_SLOTS = [
  {
    rank: 2 as const,
    title: "亚军",
    orderClass: "order-2 sm:order-1",
    avatarSizeClass: "size-16 sm:size-[72px]",
    pedestalHeightClass: "sm:min-h-[154px]",
    barClass: "bg-gradient-to-r from-slate-300 via-sky-300 to-slate-400 dark:from-slate-500 dark:via-sky-400 dark:to-slate-500",
    cardClass: "border-slate-300/80 bg-gradient-to-b from-slate-200/45 via-[var(--theme-surface)] to-[var(--theme-surface)] dark:border-slate-600/60 dark:from-slate-700/35",
    numBadgeClass: "bg-slate-200/90 text-slate-700 ring-1 ring-slate-300/80 dark:bg-slate-700/80 dark:text-slate-100 dark:ring-slate-500/60",
    glowClass: "drop-shadow-[0_4px_10px_rgba(148,163,184,0.35)]",
  },
  {
    rank: 1 as const,
    title: "冠军",
    orderClass: "order-1 sm:order-2",
    avatarSizeClass: "size-20 sm:size-24",
    pedestalHeightClass: "sm:min-h-[192px]",
    barClass: "bg-gradient-to-r from-amber-300 via-yellow-400 to-amber-500",
    cardClass: "border-amber-400/75 bg-gradient-to-b from-amber-400/20 via-amber-200/10 to-[var(--theme-surface)] shadow-sm dark:border-amber-400/45 dark:from-amber-400/15 dark:via-amber-500/5",
    numBadgeClass: "bg-amber-400/25 text-amber-700 ring-1 ring-amber-400/60 dark:bg-amber-400/20 dark:text-amber-300 dark:ring-amber-400/45",
    glowClass: "drop-shadow-[0_6px_14px_rgba(251,191,36,0.4)]",
  },
  {
    rank: 3 as const,
    title: "季军",
    orderClass: "order-3 sm:order-3",
    avatarSizeClass: "size-14 sm:size-16",
    pedestalHeightClass: "sm:min-h-[132px]",
    barClass: "bg-gradient-to-r from-orange-300 via-amber-600/80 to-orange-400 dark:from-orange-500/80 dark:via-amber-600/80 dark:to-orange-400/80",
    cardClass: "border-orange-300/75 bg-gradient-to-b from-orange-400/15 via-orange-200/5 to-[var(--theme-surface)] dark:border-orange-500/40 dark:from-orange-500/15",
    numBadgeClass: "bg-orange-400/20 text-orange-700 ring-1 ring-orange-400/50 dark:bg-orange-500/20 dark:text-orange-300 dark:ring-orange-400/40",
    glowClass: "drop-shadow-[0_4px_10px_rgba(251,146,60,0.3)]",
  },
] as const;

export interface ArenaLeaderboardTabProps {
  board: ArenaBoardModel;
  period: ArenaPeriod;
  sortKey: ArenaSortKey;
  modelFilter?: string;
  userLabel: string;
  isLoggedIn: boolean;
  providerLabel: string;
  podiumAvatars?: Readonly<Record<1 | 2 | 3, PodiumAvatarSet>>;
  isDark?: boolean;
  busy: boolean;
  onPeriodChange: (p: ArenaPeriod) => void;
  onSortChange: (k: ArenaSortKey) => void;
  onModelFilterChange?: (modelName: string) => void;
  onOpenJoinGuide: () => void;
  onLoginClick: () => void;
  onUpdateProfile: (displayName: string, isAnonymous: boolean) => Promise<void>;
  onLeaveArena: () => Promise<void>;
}

function formatAgo(iso: string): string {
  const ms = Date.now() - Date.parse(iso || "");
  if (!Number.isFinite(ms) || ms < 0) return "刚刚";
  const mins = Math.round(ms / 60_000);
  if (mins < 2) return "刚刚";
  if (mins < 60) return `${mins} 分钟前`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs} 小时前`;
  return `${Math.round(hrs / 24)} 天前`;
}

function formatModelMixTitle(stats: ArenaModelStat[], totalTokens: number): string {
  if (!stats.length) return "";
  const denom = Math.max(totalTokens, stats.reduce((s, x) => s + x.t, 0)) || 1;
  return stats
    .slice(0, 5)
    .map((x) => `${x.m} · ${Math.round((x.t / denom) * 100)}% (${formatTokens(x.t)}, 缓存 ${formatPercent(x.h)}${x.tps > 0 ? `, ${x.tps.toFixed(1)} tok/s` : ""})`)
    .join("\n");
}

export function ArenaLeaderboardTab({
  board,
  period,
  sortKey,
  modelFilter = "",
  userLabel,
  isLoggedIn,
  providerLabel,
  podiumAvatars = DEFAULT_PODIUM_AVATARS,
  isDark,
  busy,
  onPeriodChange,
  onSortChange,
  onModelFilterChange,
  onOpenJoinGuide,
  onLoginClick,
  onUpdateProfile,
  onLeaveArena,
}: ArenaLeaderboardTabProps) {
  const { rows, selfRow, benchmarks, availableModels = [] } = board;
  const activeModelShort = modelFilter ? formatCompactModelName(modelFilter) : "";
  const podiumByRank: Record<1 | 2 | 3, ArenaBoardModel["rows"][number] | null> = {
    1: rows[0] ?? null,
    2: rows[1] ?? null,
    3: rows[2] ?? null,
  };
  const restRows = rows.slice(3);
  const [editing, setEditing] = useState(false);
  const [aliasInput, setAliasInput] = useState("");
  const [isAnon, setIsAnon] = useState(false);
  const [confirmExit, setConfirmExit] = useState(false);

  const openEditor = () => {
    setAliasInput(selfRow?.displayName || userLabel);
    setIsAnon(Boolean(selfRow?.isAnonymous));
    setConfirmExit(false);
    setEditing(true);
  };

  const cacheDiffPp = selfRow ? Math.round((selfRow.cacheHitRate - benchmarks.avgCacheHitRate) * 1000) / 10 : null;
  const tpsDiff = selfRow && benchmarks.avgTps > 0 && selfRow.avgTps > 0 ? Math.round((selfRow.avgTps - benchmarks.avgTps) * 10) / 10 : null;

  return (
    <div className="space-y-4">
      {/* 周期切换 + 排序切换 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface)] p-0.5">
          {([["7d", "本周 7d"], ["today", "今日"], ["all", "历史累计"]] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => onPeriodChange(key)}
              className={`cursor-pointer rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                period === key
                  ? "bg-[var(--theme-accent)] text-white"
                  : "text-[var(--theme-text-secondary)] hover:text-[var(--theme-text)]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1.5 text-xs">
          <span className="text-[var(--theme-text-muted)]">排序：</span>
          {([["tokens", "消耗 Token"], ["cache", "缓存命中率"], ["tps", "输出 TPS"]] as const).map(([key, label]) => (
            <Button
              key={key}
              type="button"
              size="xs"
              variant={sortKey === key ? "default" : "outline"}
              onClick={() => onSortChange(key)}
              className="h-7 px-2.5 text-xs"
            >
              {label}
            </Button>
          ))}
        </div>
      </div>

      {/* 模型筛选条（上报分模型明细后自动出现，切换即按该模型重算榜单、按量加权均值与中位数） */}
      {availableModels.length > 0 && onModelFilterChange && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs" aria-label="按模型筛选榜单">
          <span className="text-[11px] text-[var(--theme-text-muted)]">模型：</span>
          <button
            type="button"
            onClick={() => onModelFilterChange("")}
            className={`cursor-pointer rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors ${
              !modelFilter
                ? "border-[var(--theme-accent)] bg-[var(--theme-accent-soft)] text-[var(--theme-accent)]"
                : "border-[var(--theme-border)] bg-[var(--theme-surface)] text-[var(--theme-text-secondary)] hover:text-[var(--theme-text)]"
            }`}
          >
            全部模型
          </button>
          {availableModels.slice(0, 6).map((opt) => {
            const selected = modelFilter === opt.modelName;
            return (
              <button
                key={opt.modelName}
                type="button"
                title={`${opt.modelName} · 全员 ${formatTokens(opt.totalTokens)}（${opt.userCount} 人使用）`}
                onClick={() => onModelFilterChange(selected ? "" : opt.modelName)}
                className={`cursor-pointer rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  selected
                    ? "border-[var(--theme-accent)] bg-[var(--theme-accent-soft)] text-[var(--theme-accent)]"
                    : "border-[var(--theme-border)] bg-[var(--theme-surface)] text-[var(--theme-text-secondary)] hover:text-[var(--theme-text)]"
                }`}
              >
                {formatCompactModelName(opt.modelName)}
              </button>
            );
          })}
        </div>
      )}

      {/* 全员基准均值 4 列 KPI */}
      <section aria-label="全员竞技台基准均值" className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <div className="theme-card rounded-2xl border p-3.5">
          <div className="flex items-center gap-1.5 text-[11px] text-[var(--theme-text-muted)]">
            <Users className="size-3.5 text-[var(--theme-accent)]" />
            在榜选手
          </div>
          <div className="mt-1 font-mono text-xl font-bold text-[var(--theme-text)] tabular-nums">
            {benchmarks.totalParticipants} <span className="text-xs font-normal text-[var(--theme-text-muted)]">人</span>
          </div>
          <div className="mt-0.5 text-[11px] text-[var(--theme-text-muted)]">
            本周期活跃 {benchmarks.activeParticipants} 人
          </div>
        </div>

        <div className="theme-card rounded-2xl border p-3.5">
          <div className="flex items-center gap-1.5 text-[11px] text-[var(--theme-text-muted)]">
            <Flame className="size-3.5 text-orange-500" />
            全员周期总 Token
          </div>
          <div className="mt-1 font-mono text-xl font-bold text-[var(--theme-text)] tabular-nums">
            {formatTokens(benchmarks.totalTokens)}
          </div>
          <div className="mt-0.5 font-mono text-[11px] text-[var(--theme-text-muted)] tabular-nums">
            {period !== "all" ? `等效 ${formatUsd(benchmarks.totalCostUsd)}` : "全历史累计汇总"}
          </div>
        </div>

        <div className="theme-card rounded-2xl border p-3.5">
          <div className="flex items-center gap-1.5 text-[11px] text-[var(--theme-text-muted)]">
            <Zap className="size-3.5 text-emerald-500" />
            全员平均缓存率
          </div>
          <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 font-mono tabular-nums">
            <span className="text-xl font-bold text-emerald-600 dark:text-emerald-400">
              {formatPercent(benchmarks.avgCacheHitRate)}
            </span>
            {benchmarks.totalParticipants > 0 && (
              <span className="text-[11px] font-medium text-[var(--theme-text-muted)]">
                中位 {formatPercent(benchmarks.medianCacheHitRate)}
              </span>
            )}
          </div>
          <div className="mt-0.5 text-[11px] text-[var(--theme-text-muted)]">
            {activeModelShort ? `${activeModelShort} · ` : ""}按量加权均值 · 按人头中位数
          </div>
        </div>

        <div className="theme-card rounded-2xl border p-3.5">
          <div className="flex items-center gap-1.5 text-[11px] text-[var(--theme-text-muted)]">
            <Gauge className="size-3.5 text-sky-500" />
            全员平均输出速度
          </div>
          <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 font-mono tabular-nums">
            <span className="text-xl font-bold text-sky-600 dark:text-sky-400">
              {benchmarks.avgTps > 0 ? `${benchmarks.avgTps}` : "--"}{" "}
              <span className="text-xs font-normal text-[var(--theme-text-muted)]">tok/s</span>
            </span>
            {benchmarks.medianTps > 0 && (
              <span className="text-[11px] font-medium text-[var(--theme-text-muted)]">
                中位 {benchmarks.medianTps}
              </span>
            )}
          </div>
          <div className="mt-0.5 text-[11px] text-[var(--theme-text-muted)]">
            {activeModelShort ? `${activeModelShort} · ` : ""}端到端 TPS 量加权 · 中位数
          </div>
        </div>
      </section>

      {/* 我的战绩与隐私设置条 */}
      {selfRow ? (
        <section aria-label="我的竞技台战绩" className="rounded-2xl border border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)]/55 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <Award className="size-4 text-[var(--theme-accent)]" />
              <span className="font-semibold text-[var(--theme-text)]">
                我的排名 <span className="font-mono text-sm text-[var(--theme-accent)]">#{selfRow.rank}</span> / {benchmarks.totalParticipants}
              </span>
              <span className="text-[var(--theme-text-muted)]">· {selfRow.displayName}</span>
              {selfRow.isAnonymous && <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">匿名显示</Badge>}
            </div>

            <div className="flex flex-wrap items-center gap-3 font-mono text-xs tabular-nums">
              <span className="font-semibold text-[var(--theme-text)]">{formatTokens(selfRow.tokens)}</span>
              <span className="text-emerald-700 dark:text-emerald-300">
                缓存 {formatPercent(selfRow.cacheHitRate)}
                {cacheDiffPp !== null && cacheDiffPp !== 0 && (
                  <span className="ml-1 text-[10.5px] opacity-80">({cacheDiffPp > 0 ? `+${cacheDiffPp}` : cacheDiffPp}pp)</span>
                )}
              </span>
              <span className="text-sky-700 dark:text-sky-300">
                {selfRow.avgTps > 0 ? `${selfRow.avgTps.toFixed(1)} tok/s` : "--"}
                {tpsDiff !== null && tpsDiff !== 0 && (
                  <span className="ml-1 text-[10.5px] opacity-80">({tpsDiff > 0 ? `+${tpsDiff}` : tpsDiff})</span>
                )}
              </span>
              <Button type="button" variant="outline" size="xs" onClick={openEditor} className="h-6 gap-1 px-2 text-[11px]">
                <Pencil className="size-3" />
                改花名/隐私
              </Button>
            </div>
          </div>

          {editing && (
            <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-[var(--theme-border)]/70 pt-3">
              <div className="inline-flex rounded-lg border border-[var(--theme-border)] bg-[var(--theme-surface)] p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => { setIsAnon(false); setAliasInput(userLabel); }}
                  className={`cursor-pointer rounded-md px-2 py-1 ${!isAnon ? "bg-[var(--theme-accent)] text-white" : "text-[var(--theme-text-secondary)]"}`}
                >
                  SSO 实名
                </button>
                <button
                  type="button"
                  onClick={() => { setIsAnon(true); if (aliasInput === userLabel) setAliasInput(`匿名极客 #${selfRow.userUid.replace(/-/g, "").slice(0, 4).toUpperCase()}`); }}
                  className={`cursor-pointer rounded-md px-2 py-1 ${isAnon ? "bg-[var(--theme-accent)] text-white" : "text-[var(--theme-text-secondary)]"}`}
                >
                  匿名花名
                </button>
              </div>
              <Input
                value={aliasInput}
                onChange={(e) => setAliasInput(e.target.value)}
                placeholder="输入榜单显示昵称"
                className="h-7 w-44 text-xs"
              />
              <Button
                type="button"
                size="xs"
                disabled={busy || !aliasInput.trim()}
                onClick={() => void onUpdateProfile(aliasInput.trim(), isAnon).then(() => setEditing(false))}
                className="h-7 gap-1 px-2.5 text-xs"
              >
                <Check className="size-3" />
                保存
              </Button>
              <Button type="button" variant="ghost" size="xs" onClick={() => setEditing(false)} className="h-7 text-xs">
                取消
              </Button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (!confirmExit) { setConfirmExit(true); return; }
                  void onLeaveArena().then(() => setEditing(false));
                }}
                className="ml-auto cursor-pointer text-[11px] text-rose-600 hover:underline dark:text-rose-400"
              >
                {confirmExit ? "再点一次确认撤下我的数据" : "退出榜单（删除记录）"}
              </button>
            </div>
          )}
        </section>
      ) : !isLoggedIn ? (
        <section className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-dashed border-[var(--theme-border)] bg-[var(--theme-surface-elevated)]/40 px-4 py-3 text-xs">
          <div className="flex items-center gap-2 text-[var(--theme-text-secondary)]">
            <ShieldCheck className="size-4 shrink-0 text-[var(--theme-accent)]" />
            <span>想加入榜单展示你的周期 Token、缓存率与 TPS？一键复制指令发给你的 Agent 即可自动接入（支持匿名花名）。</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button type="button" size="xs" onClick={onOpenJoinGuide} className="h-7 px-3 text-xs">
              + 加入榜单
            </Button>
            <Button type="button" variant="outline" size="xs" onClick={onLoginClick} className="h-7 px-2.5 text-xs">
              {providerLabel}登录
            </Button>
          </div>
        </section>
      ) : (
        <section className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-dashed border-[var(--theme-border)] bg-[var(--theme-surface-elevated)]/40 px-4 py-3 text-xs">
          <div className="flex items-center gap-2 text-[var(--theme-text-secondary)]">
            <ShieldCheck className="size-4 shrink-0 text-[var(--theme-accent)]" />
            <span>
              你当前处于<strong className="text-[var(--theme-text)]">默认隐身态</strong>。在本机 MiTok 打开「家庭车」→ 开启<strong className="text-[var(--theme-text)]">「同步到榜单竞技台」</strong>即可自动上榜（可选匿名花名，只传脱敏总值）。
            </span>
          </div>
          <Button type="button" variant="outline" size="xs" onClick={onOpenJoinGuide} className="h-7 shrink-0 px-2.5 text-xs">
            查看接入指南
          </Button>
        </section>
      )}

      {/* 排行榜主视图：前三名领奖台 + 第 4 名起顺序榜单 */}
      {rows.length === 0 ? (
        <section aria-label="Token 排行榜" className="theme-card overflow-hidden rounded-2xl border">
          <div className="flex flex-col items-center justify-center gap-2 py-12 text-center text-xs text-[var(--theme-text-muted)]">
            <Trophy className="size-7 opacity-40" />
            <p>暂无选手开启榜单同步，快去本机 MiTok 开启「同步到榜单竞技台」抢占 #1 吧！</p>
          </div>
        </section>
      ) : (
        <>
          <section aria-label="前三名领奖台" className="theme-card rounded-2xl border px-4 pt-5 pb-4 sm:px-6 sm:pt-6 sm:pb-5">
            <div className="grid grid-cols-1 items-end gap-3.5 sm:grid-cols-3 sm:gap-4">
              {PODIUM_SLOTS.map((slot) => {
                const row = podiumByRank[slot.rank];
                const avatar = podiumAvatars[slot.rank];
                const heroText = row
                  ? sortKey === "cache"
                    ? formatPercent(row.cacheHitRate)
                    : sortKey === "tps"
                      ? (row.avgTps > 0 ? `${row.avgTps.toFixed(1)} tok/s` : "--")
                      : formatTokens(row.tokens)
                  : "";
                return (
                  <div
                    key={slot.rank}
                    data-podium-rank={slot.rank}
                    className={`flex flex-col items-center ${slot.orderClass}`}
                  >
                    {/* 领奖台顶部 MiTok 像素 IP 形象 */}
                    <div className="relative z-10 -mb-3 flex flex-col items-center">
                      {typeof isDark === "boolean" ? (
                        <img
                          src={isDark ? avatar.dark : avatar.light}
                          alt={`MiTok 第 ${slot.rank} 名形象`}
                          draggable={false}
                          className={`block shrink-0 select-none object-contain ${slot.avatarSizeClass} ${row ? slot.glowClass : "opacity-40 grayscale-[45%]"}`}
                        />
                      ) : (
                        <>
                          <img
                            src={avatar.light}
                            alt={`MiTok 第 ${slot.rank} 名形象`}
                            draggable={false}
                            className={`block shrink-0 select-none object-contain dark:hidden ${slot.avatarSizeClass} ${row ? slot.glowClass : "opacity-40 grayscale-[45%]"}`}
                          />
                          <img
                            src={avatar.dark}
                            alt={`MiTok 第 ${slot.rank} 名形象`}
                            draggable={false}
                            className={`hidden shrink-0 select-none object-contain dark:block ${slot.avatarSizeClass} ${row ? slot.glowClass : "opacity-40 grayscale-[45%]"}`}
                          />
                        </>
                      )}
                    </div>

                    {/* 阶梯领奖台底座：1 最高居中，2 居左次高，3 居右 */}
                    <div
                      className={`relative flex w-full flex-col items-center justify-between overflow-hidden rounded-t-2xl rounded-b-xl border text-center transition-colors ${slot.pedestalHeightClass} ${
                        row
                          ? `${slot.cardClass} ${row.isSelf ? "ring-2 ring-[var(--theme-accent)]/60" : ""}`
                          : "border-dashed border-[var(--theme-border)] bg-[var(--theme-surface-elevated)]/35"
                      }`}
                    >
                      <div className={`h-1.5 w-full ${row ? slot.barClass : "bg-[var(--theme-border)]/60"}`} />

                      <div className="flex w-full flex-1 flex-col items-center justify-between gap-2 px-3 pt-4 pb-3.5">
                        <div className="flex flex-col items-center gap-1.5">
                          <span className={`inline-flex h-7 min-w-7 items-center justify-center rounded-full px-2 font-mono text-sm font-black tracking-tight tabular-nums ${slot.numBadgeClass}`}>
                            {slot.rank}
                          </span>
                          {row ? (
                            <div className="flex max-w-full flex-col items-center gap-1">
                              <div className="flex max-w-full flex-wrap items-center justify-center gap-1">
                                <span className="max-w-[160px] truncate text-sm font-bold text-[var(--theme-text)]">
                                  {row.displayName}
                                </span>
                                {row.isSelf && <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">我</Badge>}
                                {row.isAnonymous && <Badge variant="outline" className="h-4 px-1.5 text-[10px]">匿名</Badge>}
                              </div>
                              {row.primaryModel && (
                                <span
                                  title={formatModelMixTitle(row.modelStats, row.tokens) || row.primaryModel}
                                  className="inline-flex max-w-full items-center gap-1 truncate rounded-full border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)]/80 px-2 py-0.5 font-mono text-[10px] text-[var(--theme-text-secondary)] tabular-nums"
                                >
                                  <span className="truncate">{formatCompactModelName(row.primaryModel)}</span>
                                  {row.primaryModelShare > 0 && (
                                    <span className="text-[var(--theme-text-muted)]">
                                      {modelFilter ? `占${Math.round(row.primaryModelShare * 100)}%` : `${Math.round(row.primaryModelShare * 100)}%`}
                                    </span>
                                  )}
                                </span>
                              )}
                            </div>
                          ) : (
                            <span className="text-xs font-medium text-[var(--theme-text-muted)]">
                              {slot.title}席位虚位以待
                            </span>
                          )}
                        </div>

                        {row ? (
                          <div className="w-full space-y-1.5">
                            <div>
                              <div className="font-mono text-lg font-extrabold tracking-tight text-[var(--theme-text)] tabular-nums">
                                {heroText}
                              </div>
                              {sortKey === "tokens" && period !== "all" && row.costUsd > 0 && (
                                <div className="font-mono text-[11px] text-[var(--theme-text-muted)] tabular-nums">
                                  等效 {formatUsd(row.costUsd)}
                                </div>
                              )}
                              {sortKey !== "tokens" && (
                                <div className="font-mono text-[11px] text-[var(--theme-text-muted)] tabular-nums">
                                  {formatTokens(row.tokens)}
                                </div>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center justify-center gap-x-2.5 gap-y-0.5 border-t border-[var(--theme-border)]/60 pt-2 font-mono text-[11px] tabular-nums">
                              <span className={row.cacheHitRate >= benchmarks.avgCacheHitRate ? "font-semibold text-emerald-600 dark:text-emerald-400" : "text-[var(--theme-text-secondary)]"}>
                                缓存 {formatPercent(row.cacheHitRate)}
                              </span>
                              <span className="text-sky-600 dark:text-sky-400">
                                {row.avgTps > 0 ? `${row.avgTps.toFixed(1)} tok/s` : "--"}
                              </span>
                            </div>
                            <div className="text-[10px] text-[var(--theme-text-muted)]">
                              更新于 {formatAgo(row.syncedAt)}
                            </div>
                          </div>
                        ) : (
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            onClick={onOpenJoinGuide}
                            className="h-7 gap-1 px-2.5 text-[11px]"
                          >
                            <Plus className="size-3" />
                            抢占 #{slot.rank}
                          </Button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {restRows.length > 0 && (
            <section aria-label="Token 排行榜" className="theme-card overflow-hidden rounded-2xl border">
              <div className="divide-y divide-[var(--theme-border)]/70">
                <div className="hidden grid-cols-[52px_1.4fr_1.4fr_100px_110px_84px] items-center gap-3 bg-[var(--theme-surface-elevated)]/55 px-4 py-2 text-[11px] font-medium text-[var(--theme-text-muted)] sm:grid">
                  <span>排名</span>
                  <span>选手</span>
                  <span>周期消耗 Token</span>
                  <span className="text-right">缓存命中率</span>
                  <span className="text-right">输出速度</span>
                  <span className="text-right">同步</span>
                </div>

                {restRows.map((r) => (
                  <div
                    key={r.userUid}
                    className={`grid grid-cols-1 gap-2 px-4 py-3 transition-colors sm:grid-cols-[52px_1.4fr_1.4fr_100px_110px_84px] sm:items-center sm:gap-3 ${
                      r.isSelf ? "bg-[var(--theme-accent-soft)]/35" : "hover:bg-[var(--theme-surface-elevated)]/40"
                    }`}
                  >
                    <div className="flex items-center justify-between sm:block">
                      <div className="flex items-center gap-2">
                        <span className="inline-flex size-6 items-center justify-center font-mono text-xs text-[var(--theme-text-muted)]">#{r.rank}</span>
                        <div className="flex items-center gap-1.5 sm:hidden">
                          <span className="text-xs font-semibold text-[var(--theme-text)]">{r.displayName}</span>
                          {r.isSelf && <Badge variant="secondary" className="h-4 px-1 text-[10px]">我</Badge>}
                          {r.isAnonymous && <Badge variant="outline" className="h-4 px-1 text-[10px]">匿名</Badge>}
                        </div>
                      </div>
                      <span className="font-mono text-xs font-semibold text-[var(--theme-text)] sm:hidden">
                        {formatTokens(r.tokens)}
                      </span>
                    </div>

                    <div className="hidden min-w-0 items-center gap-1.5 sm:flex">
                      <span className="truncate text-xs font-semibold text-[var(--theme-text)]">{r.displayName}</span>
                      {r.isSelf && <Badge variant="secondary" className="h-4 shrink-0 px-1.5 text-[10px]">我</Badge>}
                      {r.isAnonymous && <Badge variant="outline" className="h-4 shrink-0 px-1.5 text-[10px]">匿名</Badge>}
                      {r.primaryModel && (
                        <span
                          title={formatModelMixTitle(r.modelStats, r.tokens) || r.primaryModel}
                          className="shrink-0 rounded-full border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)]/70 px-1.5 py-0.5 font-mono text-[10px] text-[var(--theme-text-muted)] tabular-nums"
                        >
                          {formatCompactModelName(r.primaryModel)} {Math.round(r.primaryModelShare * 100)}%
                        </span>
                      )}
                    </div>

                    <div className="space-y-1">
                      <div className="flex items-baseline justify-between font-mono text-xs tabular-nums">
                        <span className="font-semibold text-[var(--theme-text)]">{formatTokens(r.tokens)}</span>
                        {period !== "all" && r.costUsd > 0 && (
                          <span className="text-[11px] text-[var(--theme-text-muted)]">{formatUsd(r.costUsd)}</span>
                        )}
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--theme-border)]/65">
                        <div className="h-full rounded-full bg-[var(--theme-accent)] transition-all" style={{ width: `${Math.min(100, Math.max(2, r.sharePct))}%` }} />
                      </div>
                    </div>

                    <div className="flex items-center justify-between text-xs sm:block sm:text-right">
                      <span className="text-[11px] text-[var(--theme-text-muted)] sm:hidden">缓存 / TPS</span>
                      <div className="flex items-center gap-3 font-mono tabular-nums sm:block">
                        <span className={r.cacheHitRate >= benchmarks.avgCacheHitRate ? "font-semibold text-emerald-600 dark:text-emerald-400" : "text-[var(--theme-text-secondary)]"}>
                          {formatPercent(r.cacheHitRate)}
                        </span>
                        <span className="text-sky-600 dark:text-sky-400 sm:hidden">
                          {r.avgTps > 0 ? `${r.avgTps.toFixed(1)} tok/s` : "--"}
                        </span>
                      </div>
                    </div>

                    <div className="hidden text-right font-mono text-xs text-sky-600 dark:text-sky-400 tabular-nums sm:block">
                      {r.avgTps > 0 ? `${r.avgTps.toFixed(1)} tok/s` : "--"}
                    </div>

                    <div className="hidden text-right text-[11px] text-[var(--theme-text-muted)] sm:block">
                      {formatAgo(r.syncedAt)}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
