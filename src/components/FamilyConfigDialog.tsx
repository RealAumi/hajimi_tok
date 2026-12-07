/**
 * Input: FamilyDashboardPayload、FamilyMemberConfig 类型、FamilyCloudPanel、buildMemberJoinCommand 与现有 Radix Dialog/Button/Input/Switch 原语。
 * Output: 导出 FamilyConfigDialog 极简家庭拼车设置弹窗，统一承载通用 Supabase/BaaS 云端同步与传统 2~6 人本地/远程看板配置。
 * Pos: 极简家庭拼车设置弹窗（src/components/FamilyConfigDialog.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Cloud, Copy, KeyRound, Lock, Plus, RefreshCw, Scale, Trash2, Unlock, Users } from "lucide-react";
import type { FamilyDashboardPayload, FamilyMemberConfig } from "@/types/telemetry";
import { FamilyCloudPanel, FamilyCloudSetupForm } from "@/components/FamilyCloudPanel";
import { buildMemberJoinCommand } from "@/components/FamilyPoolCard";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";

export interface FamilyConfigDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: FamilyDashboardPayload | null;
  onUpdated: (next: FamilyDashboardPayload) => void;
  onRefresh?: () => Promise<void>;
}

function makePresetMembers(count: number): FamilyMemberConfig[] {
  const n = Math.max(2, Math.min(12, count));
  const list: FamilyMemberConfig[] = [{ id: "owner", label: "车主", weight: 1, bonusPct: 0, action: "normal", isOwner: true }];
  for (let i = 2; i <= n; i += 1) list.push({ id: `m-${i}`, label: `成员 ${i}`, weight: 1, bonusPct: 0, action: "normal" });
  return list;
}

function isFullDashboard(x: unknown): x is FamilyDashboardPayload {
  return Boolean(x && typeof x === "object" && "pool" in x && "members" in x && "config" in x);
}

export function FamilyConfigDialog({ open, onOpenChange, data, onUpdated, onRefresh }: FamilyConfigDialogProps) {
  const [enabled, setEnabled] = useState(false);
  const [members, setMembers] = useState<FamilyMemberConfig[]>(() => makePresetMembers(4));
  const [customWeights, setCustomWeights] = useState(false);
  const [unlockPwd, setUnlockPwd] = useState("");
  const [saving, setSaving] = useState(false);
  const [unlocking, setUnlocking] = useState(false);
  const [rotatingId, setRotatingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [cloudBusy, setCloudBusy] = useState(false);
  const [showCloudSetup, setShowCloudSetup] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const hydratedOpenRef = useRef(false);
  const prevCanManageRef = useRef(false);

  const hydrateFromPayload = (payload: FamilyDashboardPayload) => {
    setEnabled(Boolean(payload.config.enabled));
    const list = payload.config.members.length >= 2 ? payload.config.members.map((m) => ({ ...m })) : makePresetMembers(4);
    setMembers(list);
    setCustomWeights(list.some((m) => Number(m.weight) !== Number(list[0]?.weight ?? 1)));
  };

  // 仅在弹窗打开或管理员解锁时初始化草稿，避免后台 10s 轮询冲掉未保存修改
  useEffect(() => {
    if (!open) {
      hydratedOpenRef.current = false;
      prevCanManageRef.current = false;
      setShowCloudSetup(false);
      return;
    }
    if (!data) return;
    const unlockedNow = Boolean(data.canManage) && !prevCanManageRef.current;
    if (!hydratedOpenRef.current || unlockedNow) {
      hydrateFromPayload(data);
      if (!hydratedOpenRef.current) setFeedback(null);
      hydratedOpenRef.current = true;
    }
    prevCanManageRef.current = Boolean(data.canManage);
  }, [open, data]);

  const canManage = Boolean(data?.canManage);
  const isRemote = data?.mode === "remote";
  const cloud = !isRemote ? data?.cloud : undefined;
  const shareUrl = isRemote && typeof window !== "undefined" ? window.location.origin : data?.remoteUrl || "";

  const totalWeight = useMemo(
    () => members.reduce((sum, m) => sum + (Number(m.weight) > 0 ? Number(m.weight) : 1), 0) || 1,
    [members]
  );

  const callCloudApi = async (url: string, body: Record<string, unknown>, okMsg?: string, method = "POST") => {
    setCloudBusy(true);
    setFeedback(null);
    try {
      const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const json = (await res.json()) as { error?: string; needsConfirm?: boolean; message?: string; dashboard?: FamilyDashboardPayload | null };
      if (!res.ok) throw new Error(json.error || "操作失败");
      if (json.needsConfirm && json.message) { setFeedback({ kind: "ok", text: json.message }); return; }
      const candidate = json.dashboard || json;
      if (isFullDashboard(candidate)) { hydrateFromPayload(candidate); onUpdated(candidate); }
      else if (onRefresh) await onRefresh();
      else onUpdated((await fetch("/api/family").then((r) => r.json())) as FamilyDashboardPayload);
      if (okMsg) setFeedback({ kind: "ok", text: okMsg });
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "请求失败" });
    } finally {
      setCloudBusy(false);
    }
  };

  const applyPreset = (count: number) => {
    setEnabled(true);
    setCustomWeights(false);
    setMembers((prev) => makePresetMembers(count).map((item, idx) => (prev[idx] ? { ...item, id: prev[idx].id, label: prev[idx].label, token: prev[idx].token, isOwner: idx === 0 } : item)));
    setFeedback(null);
  };

  const handleUnlock = async () => {
    if (!unlockPwd.trim()) return;
    setUnlocking(true);
    setFeedback(null);
    try {
      const res = await fetch("/api/family/unlock", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: unlockPwd.trim() }) });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "解锁失败");
      setUnlockPwd("");
      onUpdated((await fetch("/api/family").then((r) => r.json())) as FamilyDashboardPayload);
      setFeedback({ kind: "ok", text: "已解锁车主管理权限。" });
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "解锁失败" });
    } finally {
      setUnlocking(false);
    }
  };

  const handleSaveLocal = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      const normalizedMembers = members.map((m, i) => ({ ...m, isOwner: i === 0, weight: customWeights ? (Number(m.weight) > 0 ? Number(m.weight) : 1) : 1 }));
      const res = await fetch("/api/family/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: enabled && normalizedMembers.length > 0, rules: { poolName: "家庭拼车" }, members: normalizedMembers }) });
      const json = (await res.json()) as FamilyDashboardPayload;
      if (!res.ok) throw new Error((json as unknown as { error?: string }).error || "保存失败");
      hydrateFromPayload(json);
      onUpdated(json);
      setFeedback({ kind: "ok", text: enabled ? "已保存，点击成员右侧「上车码」即可发给对方接入。" : "已关闭家庭拼车。" });
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "保存失败" });
    } finally {
      setSaving(false);
    }
  };

  const handleRotateToken = async (memberId: string) => {
    setRotatingId(memberId);
    setFeedback(null);
    try {
      const res = await fetch(`/api/family/members/${encodeURIComponent(memberId)}/rotate-token`, { method: "POST" });
      const json = (await res.json()) as FamilyDashboardPayload;
      if (!res.ok) throw new Error((json as unknown as { error?: string }).error || "重置失败");
      hydrateFromPayload(json);
      onUpdated(json);
      setFeedback({ kind: "ok", text: "已重置该成员令牌，旧码立即失效。" });
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "重置失败" });
    } finally {
      setRotatingId(null);
    }
  };

  const handleCopyJoin = async (member: FamilyMemberConfig) => {
    if (!member.token) return;
    try {
      await navigator.clipboard.writeText(buildMemberJoinCommand(shareUrl, member.token, member.label));
      setCopiedId(member.id);
      setTimeout(() => setCopiedId((prev) => (prev === member.id ? null : prev)), 2000);
    } catch { /* ignore */ }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[86vh] sm:max-w-xl overflow-y-auto p-5">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 pr-9 text-base">
            <Users className="size-4 text-[var(--theme-accent)]" />
            家庭拼车
          </DialogTitle>
          <DialogDescription className="text-xs">
            {cloud?.configured
              ? "成员用各自账号登录凭邀请码上车，仅同组可见 7d 匿名统计，达 80% / 100% 本机温和提醒。"
              : "选好人数自动平分 7d 总池百分比；成员仅匿名上报统计，达 80% / 100% 时本机温和提醒。"}
          </DialogDescription>
        </DialogHeader>

        {cloud?.error && !feedback && (
          <div role="status" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
            云端同步异常：{cloud.error}
          </div>
        )}

        {cloud?.configured && data ? (
          <>
            <FamilyCloudPanel cloud={cloud} data={data} busy={cloudBusy} onCall={callCloudApi} onClose={() => onOpenChange(false)} />
            {feedback && (
              <div role="status" className={`rounded-lg px-3 py-2 text-xs ${feedback.kind === "ok" ? "border border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "border border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300"}`}>
                {feedback.text}
              </div>
            )}
            {(!cloud.loggedIn || !cloud.activeGroupId) && (
              <div className="flex justify-end pt-1">
                <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>关闭</Button>
              </div>
            )}
          </>
        ) : (
          <>
            {isRemote && !canManage && (
              <div className="flex gap-2 rounded-xl border border-amber-500/35 bg-amber-500/8 p-2.5">
                <Input type="password" value={unlockPwd} onChange={(e) => setUnlockPwd(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void handleUnlock(); }} placeholder="输入车主口令解锁管理（默认填 PUSH_TOKEN）" className="h-8 text-xs" />
                <Button size="sm" onClick={() => void handleUnlock()} disabled={unlocking || !unlockPwd.trim()} className="h-8 shrink-0 gap-1 text-xs">
                  <Unlock className="size-3.5" />解锁
                </Button>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {[2, 3, 4, 5, 6].map((n) => (
                  <Button key={n} type="button" disabled={!canManage} variant={enabled && members.length === n && !customWeights ? "default" : "outline"} size="xs" onClick={() => applyPreset(n)} className="h-7 px-2.5 text-xs tabular-nums">{n} 人</Button>
                ))}
                {canManage && (
                  <Button type="button" variant="ghost" size="xs" onClick={() => { setEnabled(true); setMembers((prev) => [...prev, { id: `m-${Date.now().toString(36).slice(-5)}`, label: `成员 ${prev.length + 1}`, weight: 1, bonusPct: 0, action: "normal" }]); }} className="h-7 gap-1 px-2 text-xs text-[var(--theme-text-secondary)]">
                    <Plus className="size-3.5" />加人
                  </Button>
                )}
              </div>

              <div className="flex items-center gap-2 text-xs">
                <span className="text-[var(--theme-text-muted)]">{enabled ? "已开启" : "已关闭"}</span>
                <Switch disabled={!canManage} checked={enabled} onCheckedChange={setEnabled} aria-label="开启家庭拼车" />
                {isRemote && canManage && (
                  <Button variant="ghost" size="xs" onClick={async () => { await fetch("/api/family/lock", { method: "POST" }); onUpdated((await fetch("/api/family").then((r) => r.json())) as FamilyDashboardPayload); setFeedback({ kind: "ok", text: "已退出车主管理态。" }); }} className="h-6 w-6 p-0 text-[var(--theme-text-muted)]" title="退出车主管理态">
                    <Lock className="size-3.5" />
                  </Button>
                )}
              </div>
            </div>

            <div className="space-y-2 rounded-xl border border-[var(--theme-border)] p-3">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-[var(--theme-text)]">
                  成员名单（{members.length} 人{!customWeights ? ` · 每人 ${(100 / members.length).toFixed(1).replace(/\.0$/, "")}%` : ""}）
                </span>
                {canManage && (
                  <button type="button" onClick={() => (customWeights ? (setMembers((prev) => prev.map((m) => ({ ...m, weight: 1 }))), setCustomWeights(false)) : setCustomWeights(true))} className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-[var(--theme-text-muted)] hover:text-[var(--theme-text)]">
                    <Scale className="size-3" />{customWeights ? "恢复均分" : "调比例"}
                  </button>
                )}
              </div>

              <div className="space-y-1.5">
                {members.map((m, idx) => {
                  const sharePct = Math.round(((Number(m.weight) > 0 ? Number(m.weight) : 1) / totalWeight) * 1000) / 10;
                  return (
                    <div key={m.id} className="flex items-center gap-2 rounded-lg bg-[var(--theme-surface-elevated)]/55 px-2 py-1.5">
                      <Input disabled={!canManage} value={m.label} onChange={(e) => setMembers((prev) => prev.map((x, i) => (i === idx ? { ...x, label: e.target.value } : x)))} className="h-7 min-w-0 flex-1 text-xs" placeholder={idx === 0 ? "车主" : `成员 ${idx + 1}`} />
                      {customWeights && (
                        <Input disabled={!canManage} type="number" min="0.1" max="100" step="0.5" value={m.weight} onChange={(e) => setMembers((prev) => prev.map((x, i) => (i === idx ? { ...x, weight: Number(e.target.value) || 1 } : x)))} className="h-7 w-14 shrink-0 font-mono text-xs" aria-label="份数权重" />
                      )}
                      <span className="w-11 shrink-0 text-right font-mono text-xs text-[var(--theme-text-secondary)] tabular-nums">{sharePct}%</span>
                      {idx === 0 ? (
                        <span className="w-[74px] shrink-0 text-center text-[11px] text-[var(--theme-text-muted)]">车主本机</span>
                      ) : canManage && m.token ? (
                        <Button type="button" variant="outline" size="xs" onClick={() => void handleCopyJoin(m)} className="h-7 w-[74px] shrink-0 gap-1 px-2 text-[11px]" title="复制成员一键匿名上报命令">
                          {copiedId === m.id ? <Check className="size-3 text-emerald-500" /> : <Copy className="size-3" />}{copiedId === m.id ? "已复制" : "上车码"}
                        </Button>
                      ) : (
                        <span className="inline-flex w-[74px] shrink-0 items-center justify-center gap-0.5 text-[10.5px] text-[var(--theme-text-muted)]"><KeyRound className="size-3" />保存发码</span>
                      )}
                      {canManage && idx > 0 && m.token && (
                        <Button type="button" variant="ghost" size="xs" disabled={rotatingId === m.id} onClick={() => void handleRotateToken(m.id)} className="h-7 w-7 shrink-0 p-0 text-[var(--theme-text-muted)]" title="重置该成员上车码（旧码立刻失效）">
                          <RefreshCw className={`size-3 ${rotatingId === m.id ? "animate-spin" : ""}`} />
                        </Button>
                      )}
                      {canManage && idx > 0 && members.length > 2 && (
                        <Button type="button" variant="ghost" size="xs" onClick={() => setMembers((prev) => prev.filter((_, i) => i !== idx))} className="h-7 w-7 shrink-0 p-0 text-rose-500 hover:text-rose-600" aria-label={`删除 ${m.label}`}>
                          <Trash2 className="size-3.5" />
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {!isRemote && showCloudSetup && (
              <FamilyCloudSetupForm cloud={cloud} busy={cloudBusy} onSave={(body, msg) => callCloudApi("/api/family/cloud/config", body, msg, "PUT")} onCancel={() => setShowCloudSetup(false)} />
            )}

            {feedback && (
              <div role="status" className={`rounded-lg px-3 py-2 text-xs ${feedback.kind === "ok" ? "border border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "border border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300"}`}>
                {feedback.text}
              </div>
            )}

            <div className="flex items-center justify-between gap-2 pt-1">
              {!isRemote ? (
                <button type="button" onClick={() => setShowCloudSetup((v) => !v)} className="inline-flex cursor-pointer items-center gap-1 text-xs text-[var(--theme-text-muted)] hover:text-[var(--theme-text)]">
                  <Cloud className="size-3.5" />{showCloudSetup ? "收起云同步" : "连接 Supabase 云同步"}
                </button>
              ) : <span />}
              <div className="flex gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>关闭</Button>
                {canManage && <Button type="button" size="sm" disabled={saving} onClick={() => void handleSaveLocal()}>{saving ? "保存中..." : "保存"}</Button>}
              </div>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
