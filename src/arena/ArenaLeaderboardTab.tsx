/**
 * Input: ArenaBoardModel、ArenaPeriod、ArenaSortKey、formatTokens/formatPercent/formatUsd 及 Radix Button/Input/Badge 原语。
 * Output: 导出 ArenaLeaderboardTab，渲染「Token 榜单竞技台」（周期切换、全员平均缓存率与平均 TPS 基准栏、个人排名高亮与在线改花名/匿名/下榜、响应式排行榜）。
 * Pos: 线上「Token 竞技台 & 家庭车」的榜单竞技台主视图（src/arena/ArenaLeaderboardTab.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { useState } from "react";
import { Award, Check, Flame, Gauge, Pencil, ShieldCheck, Trophy, Users, Zap } from "lucide-react";
import type { ArenaBoardModel, ArenaPeriod, ArenaSortKey } from "@/arena/arenaApi";
import { formatPercent, formatTokens, formatUsd } from "@/lib/format";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export interface ArenaLeaderboardTabProps {
  board: ArenaBoardModel;
  period: ArenaPeriod;
  sortKey: ArenaSortKey;
  userLabel: string;
  isLoggedIn: boolean;
  providerLabel: string;
  busy: boolean;
  onPeriodChange: (p: ArenaPeriod) => void;
  onSortChange: (k: ArenaSortKey) => void;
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

function rankBadge(rank: number) {
  if (rank === 1) return <span className="inline-flex size-6 items-center justify-center rounded-full bg-amber-400/20 font-mono text-xs font-bold text-amber-600 dark:text-amber-300">1</span>;
  if (rank === 2) return <span className="inline-flex size-6 items-center justify-center rounded-full bg-zinc-400/20 font-mono text-xs font-bold text-zinc-600 dark:text-zinc-300">2</span>;
  if (rank === 3) return <span className="inline-flex size-6 items-center justify-center rounded-full bg-orange-500/20 font-mono text-xs font-bold text-orange-600 dark:text-orange-300">3</span>;
  return <span className="inline-flex size-6 items-center justify-center font-mono text-xs text-[var(--theme-text-muted)]">#{rank}</span>;
}

export function ArenaLeaderboardTab({
  board,
  period,
  sortKey,
  userLabel,
  isLoggedIn,
  providerLabel,
  busy,
  onPeriodChange,
  onSortChange,
  onOpenJoinGuide,
  onLoginClick,
  onUpdateProfile,
  onLeaveArena,
}: ArenaLeaderboardTabProps) {
  const { rows, selfRow, benchmarks } = board;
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
          <div className="mt-1 font-mono text-xl font-bold text-emerald-600 dark:text-emerald-400 tabular-nums">
            {formatPercent(benchmarks.avgCacheHitRate)}
          </div>
          <div className="mt-0.5 text-[11px] text-[var(--theme-text-muted)]">
            在榜用户算术均值
          </div>
        </div>

        <div className="theme-card rounded-2xl border p-3.5">
          <div className="flex items-center gap-1.5 text-[11px] text-[var(--theme-text-muted)]">
            <Gauge className="size-3.5 text-sky-500" />
            全员平均输出速度
          </div>
          <div className="mt-1 font-mono text-xl font-bold text-sky-600 dark:text-sky-400 tabular-nums">
            {benchmarks.avgTps > 0 ? `${benchmarks.avgTps}` : "--"} <span className="text-xs font-normal text-[var(--theme-text-muted)]">tok/s</span>
          </div>
          <div className="mt-0.5 text-[11px] text-[var(--theme-text-muted)]">
            实时生成 TPS 基准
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

      {/* 排行榜主表 */}
      <section aria-label="Token 排行榜" className="theme-card overflow-hidden rounded-2xl border">
        {rows.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-12 text-center text-xs text-[var(--theme-text-muted)]">
            <Trophy className="size-7 opacity-40" />
            <p>暂无选手开启榜单同步，快去本机 MiTok 开启「同步到榜单竞技台」抢占 #1 吧！</p>
          </div>
        ) : (
          <div className="divide-y divide-[var(--theme-border)]/70">
            <div className="hidden grid-cols-[52px_1.4fr_1.4fr_100px_110px_84px] items-center gap-3 bg-[var(--theme-surface-elevated)]/55 px-4 py-2 text-[11px] font-medium text-[var(--theme-text-muted)] sm:grid">
              <span>排名</span>
              <span>选手</span>
              <span>周期消耗 Token</span>
              <span className="text-right">缓存命中率</span>
              <span className="text-right">输出速度</span>
              <span className="text-right">同步</span>
            </div>

            {rows.map((r) => (
              <div
                key={r.userUid}
                className={`grid grid-cols-1 gap-2 px-4 py-3 transition-colors sm:grid-cols-[52px_1.4fr_1.4fr_100px_110px_84px] sm:items-center sm:gap-3 ${
                  r.isSelf ? "bg-[var(--theme-accent-soft)]/35" : "hover:bg-[var(--theme-surface-elevated)]/40"
                }`}
              >
                <div className="flex items-center justify-between sm:block">
                  <div className="flex items-center gap-2">
                    {rankBadge(r.rank)}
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
        )}
      </section>
    </div>
  );
}
