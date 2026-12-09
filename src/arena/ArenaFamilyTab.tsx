/**
 * Input: OnlineFamilyGroup、OnlineFamilyDetail 类型、formatPercent/formatTokens/formatUsd 与 Radix UI 原语。
 * Output: 导出 ArenaFamilyTab，在线上统一网页内按 RLS 严格隔离展示登录用户所属家庭车的 7d 百分比进度、邀请码建组/入组与车主停手/换码/调席位。
 * Pos: 线上「Token 竞技台 & 家庭车」的私密家庭车管理标签页（src/arena/ArenaFamilyTab.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { useState } from "react";
import { Check, Copy, PauseCircle, PlayCircle, RefreshCw, SlidersHorizontal, Sparkles, Users } from "lucide-react";
import type { OnlineFamilyDetail, OnlineFamilyGroup } from "@/arena/arenaApi";
import { formatPercent, formatTokens, formatUsd } from "@/lib/format";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export interface ArenaFamilyTabProps {
  groups: OnlineFamilyGroup[];
  detail: OnlineFamilyDetail | null;
  busy: boolean;
  onSelectGroup: (groupId: string) => void;
  onCreateGroup: (seatCount: number) => Promise<void>;
  onJoinGroup: (inviteCode: string) => Promise<void>;
  onRotateInvite: (groupId: string) => Promise<void>;
  onUpdateSeats: (groupId: string, seatCount: number) => Promise<void>;
  onMemberAction: (groupId: string, memberUid: string, action: "normal" | "pause") => Promise<void>;
  onCalibrateRemaining: (groupId: string, remainingPct: number) => Promise<void>;
  onLeaveGroup: (groupId: string, deleteGroup: boolean) => Promise<void>;
}

function toneForStatus(status: string, pct: number | null) {
  if (status === "paused" || status === "over" || (pct !== null && pct >= 100)) {
    return { bar: "bg-rose-500", text: "text-rose-600 dark:text-rose-400" };
  }
  if (status === "grace") return { bar: "bg-sky-500", text: "text-sky-600 dark:text-sky-400" };
  if (status === "warn" || (pct !== null && pct >= 80)) {
    return { bar: "bg-amber-500", text: "text-amber-600 dark:text-amber-400" };
  }
  return { bar: "bg-emerald-500", text: "text-emerald-600 dark:text-emerald-400" };
}

function formatReset(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours) || hours <= 0) return "";
  return hours >= 24 ? `${(hours / 24).toFixed(1).replace(/\.0$/, "")} 天后重置` : `${Math.max(1, Math.round(hours))} 小时后重置`;
}

export function ArenaFamilyTab({
  groups,
  detail,
  busy,
  onSelectGroup,
  onCreateGroup,
  onJoinGroup,
  onRotateInvite,
  onUpdateSeats,
  onMemberAction,
  onCalibrateRemaining,
  onLeaveGroup,
}: ArenaFamilyTabProps) {
  const [seats, setSeats] = useState(5);
  const [code, setCode] = useState("");
  const [copied, setCopied] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [calOpen, setCalOpen] = useState(false);
  const [calInput, setCalInput] = useState("");

  const handleCopy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* ignore */ }
  };

  if (!detail) {
    return (
      <div className="mx-auto max-w-xl space-y-4">
        <div className="theme-card space-y-3 rounded-2xl border p-4">
          <div className="text-sm font-semibold text-[var(--theme-text)]">我是车主 · 创建私密家庭车</div>
          <p className="text-xs text-[var(--theme-text-muted)]">
            家庭车数据与榜单竞技台完全隔离，仅本组成员可见各自 7d 总池百分比分摊进度。
          </p>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-1.5">
              {[2, 3, 4, 5, 6].map((n) => (
                <Button key={n} type="button" size="xs" variant={seats === n ? "default" : "outline"} onClick={() => setSeats(n)} className="h-7 px-2.5 text-xs tabular-nums">
                  {n} 人
                </Button>
              ))}
            </div>
            <Button type="button" size="sm" disabled={busy} onClick={() => void onCreateGroup(seats)} className="h-8 text-xs">
              创建（每人 {Math.round((100 / seats) * 10) / 10}%）
            </Button>
          </div>
        </div>

        <div className="theme-card space-y-3 rounded-2xl border p-4">
          <div className="text-sm font-semibold text-[var(--theme-text)]">我是成员 · 输入邀请码加入</div>
          <div className="flex gap-2">
            <Input
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              onKeyDown={(e) => { if (e.key === "Enter" && code.trim().length >= 6) void onJoinGroup(code.trim()); }}
              placeholder="输入车主发来的 8 位邀请码"
              className="h-8 font-mono text-xs uppercase tracking-wider"
            />
            <Button type="button" size="sm" disabled={busy || code.trim().length < 6} onClick={() => void onJoinGroup(code.trim())} className="h-8 shrink-0 px-4 text-xs">
              加入
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const { group, isOwner, officialRemainingPct, officialResetInHours, estimatedPoolCapUsd, graceActive, members } = detail;
  const resetHint = formatReset(officialResetInHours);
  const emptySeats = Math.max(0, group.seat_count - members.length);

  return (
    <div className="space-y-4">
      <section className="theme-card space-y-3 rounded-2xl border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Users className="size-4 text-[var(--theme-accent)]" />
            <h2 className="text-sm font-semibold text-[var(--theme-text)]">{group.name}</h2>
            <Badge variant="secondary" className="h-5 font-mono text-[10.5px] tabular-nums">
              {members.length < group.seat_count ? `${members.length}/${group.seat_count} 人` : `${group.seat_count} 人共享`}
            </Badge>
            {officialRemainingPct !== null && (
              <Badge variant="outline" className="h-5 font-mono text-[10.5px] tabular-nums">
                7d 总池剩 {officialRemainingPct}%{estimatedPoolCapUsd ? ` · 推演满额 ≈ ${formatUsd(estimatedPoolCapUsd)}` : ""}{resetHint ? ` · ${resetHint}` : ""}
              </Badge>
            )}
            {graceActive && (
              <Badge variant="outline" className="h-5 gap-1 border-sky-500/40 bg-sky-500/10 text-[10.5px] text-sky-700 dark:text-sky-300">
                <Sparkles className="size-3" />
                重置前余量放开
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {groups.length > 1 && (
              <select
                value={group.id}
                onChange={(e) => onSelectGroup(e.target.value)}
                className="h-7 rounded-lg border border-[var(--theme-border)] bg-transparent px-2 text-xs"
                aria-label="切换家庭组"
              >
                {groups.map((g) => (<option key={g.id} value={g.id}>{g.name}（{g.seat_count}人）</option>))}
              </select>
            )}
            <Button
              type="button"
              variant={officialRemainingPct === null ? "default" : "outline"}
              size="xs"
              disabled={busy}
              onClick={() => {
                setCalInput(officialRemainingPct !== null ? String(officialRemainingPct) : "");
                setCalOpen((v) => !v);
              }}
              className="h-7 gap-1 px-2 text-xs"
            >
              <SlidersHorizontal className="size-3" />
              {officialRemainingPct === null ? "填余量推演额度" : "校准余量"}
            </Button>
            <Button type="button" variant="outline" size="xs" onClick={() => void handleCopy(group.invite_code)} className="h-7 gap-1 font-mono text-xs">
              {copied ? <Check className="size-3 text-emerald-500" /> : <Copy className="size-3" />}
              {copied ? "已复制" : `邀请码 ${group.invite_code}`}
            </Button>
            {calOpen && (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)]/35 px-3 py-2 text-xs">
            <span className="text-[var(--theme-text-secondary)]">主动上报当前总池剩余 %（全车共享，按等效美元动态推演满额）：</span>
            <div className="flex items-center gap-1.5">
              <Input
                type="number"
                min={0}
                max={100}
                step={0.1}
                value={calInput}
                onChange={(e) => setCalInput(e.target.value)}
                placeholder="如 45"
                className="h-7 w-24 font-mono text-xs"
              />
              <Button
                type="button"
                size="xs"
                disabled={busy || calInput.trim() === "" || !Number.isFinite(Number(calInput)) || Number(calInput) < 0 || Number(calInput) > 100}
                onClick={() => {
                  const pct = Number(calInput);
                  void onCalibrateRemaining(group.id, pct).then(() => setCalOpen(false));
                }}
                className="h-7 px-2.5 text-xs"
              >
                保存
              </Button>
              <Button type="button" variant="ghost" size="xs" onClick={() => setCalOpen(false)} className="h-7 text-xs">
                取消
              </Button>
            </div>
          </div>
        )}

        {isOwner && (
              <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={() => void onRotateInvite(group.id)} className="h-7 w-7 p-0 text-[var(--theme-text-muted)]" title="重置邀请码（旧码失效）">
                <RefreshCw className={`size-3.5 ${busy ? "animate-spin" : ""}`} />
              </Button>
            )}
          </div>
        </div>

        {calOpen && (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--theme-accent-border)] bg-[var(--theme-accent-soft)]/35 px-3 py-2 text-xs">
            <span className="text-[var(--theme-text-secondary)]">主动上报当前总池剩余 %（全车共享，按等效美元动态推演满额）：</span>
            <div className="flex items-center gap-1.5">
              <Input
                type="number"
                min={0}
                max={100}
                step={0.1}
                value={calInput}
                onChange={(e) => setCalInput(e.target.value)}
                placeholder="如 45"
                className="h-7 w-24 font-mono text-xs"
              />
              <Button
                type="button"
                size="xs"
                disabled={busy || calInput.trim() === "" || !Number.isFinite(Number(calInput)) || Number(calInput) < 0 || Number(calInput) > 100}
                onClick={() => {
                  const pct = Number(calInput);
                  void onCalibrateRemaining(group.id, pct).then(() => setCalOpen(false));
                }}
                className="h-7 px-2.5 text-xs"
              >
                保存
              </Button>
              <Button type="button" variant="ghost" size="xs" onClick={() => setCalOpen(false)} className="h-7 text-xs">
                取消
              </Button>
            </div>
          </div>
        )}

        {isOwner && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--theme-border)]/70 pt-2.5 text-xs">
            <span className="text-[var(--theme-text-muted)]">调整席位数（当前每人 {Math.round((100 / group.seat_count) * 10) / 10}%）：</span>
            <div className="flex items-center gap-1">
              {[2, 3, 4, 5, 6].map((n) => (
                <Button key={n} type="button" size="xs" disabled={busy} variant={group.seat_count === n ? "default" : "outline"} onClick={() => void onUpdateSeats(group.id, n)} className="h-6 px-2 text-[11px] tabular-nums">
                  {n} 人
                </Button>
              ))}
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
          {members.map((m) => {
            const tone = toneForStatus(m.status, m.usedPctOfFairShare);
            const width = Math.min(100, Math.max(0, m.usedPctOfFairShare ?? m.shareOfReportedPct));
            return (
              <div key={m.id} className="flex flex-col justify-between gap-2 rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)]/45 p-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-xs font-semibold text-[var(--theme-text)]">{m.label}</span>
                    {m.isOwner && <Badge variant="secondary" className="h-4 px-1 text-[10px]">车主</Badge>}
                    {m.isSelf && <Badge variant="outline" className="h-4 px-1 text-[10px]">我</Badge>}
                    {m.status === "paused" && <Badge variant="outline" className="h-4 border-rose-500/40 px-1 text-[10px] text-rose-600">已暂停</Badge>}
                    {m.status === "over" && <Badge variant="outline" className="h-4 border-rose-500/40 px-1 text-[10px] text-rose-600">已超份额</Badge>}
                  </div>
                  <span className="font-mono text-[11px] text-[var(--theme-text-muted)] tabular-nums">{formatUsd(m.costUsd)}</span>
                </div>

                <div>
                  <div className="mb-1 flex items-baseline justify-between font-mono text-xs tabular-nums">
                    <span className={`font-semibold ${tone.text}`}>
                      {m.usedPoolPct !== null ? `已用 ${m.usedPoolPct}% / ${m.effectiveSharePct}%` : `占全车 ${m.shareOfReportedPct}% · 应得 ${m.effectiveSharePct}%`}
                    </span>
                    {m.usedPctOfFairShare !== null && <span className={`text-[11px] ${tone.text}`}>{m.usedPctOfFairShare}%</span>}
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--theme-border)]/70">
                    <div className={`h-full rounded-full transition-all ${tone.bar}`} style={{ width: `${width}%` }} />
                  </div>
                </div>

                <div className="flex items-center justify-between text-[11px] text-[var(--theme-text-muted)]">
                  <span className="font-mono tabular-nums">{formatTokens(m.totalTokens)} · 缓存 {formatPercent(m.cacheHitRate)}</span>
                  {isOwner && !m.isOwner && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void onMemberAction(group.id, m.id, m.action === "pause" ? "normal" : "pause")}
                      className={`inline-flex h-5 cursor-pointer items-center gap-0.5 rounded border px-1.5 text-[10px] ${
                        m.action === "pause" ? "border-emerald-500/40 text-emerald-600" : "border-rose-500/40 text-rose-600"
                      }`}
                    >
                      {m.action === "pause" ? <PlayCircle className="size-2.5" /> : <PauseCircle className="size-2.5" />}
                      {m.action === "pause" ? "恢复" : "停手"}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs">
          <span className="text-[11px] text-[var(--theme-text-muted)]">
            {emptySeats > 0 ? `尚有 ${emptySeats} 个空席位，成员在本机 MiTok 或本页输入邀请码即可加入。` : "全车成员已齐备，各人本机 MiTok 后台自动同步统计。"}
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (!confirmLeave) { setConfirmLeave(true); return; }
              setConfirmLeave(false);
              void onLeaveGroup(group.id, isOwner);
            }}
            className="cursor-pointer text-[11px] text-rose-600 hover:underline dark:text-rose-400"
          >
            {confirmLeave ? `再点一次确认${isOwner ? "解散" : "退出"}` : isOwner ? "解散家庭组" : "退出家庭组"}
          </button>
        </div>
      </section>
    </div>
  );
}
