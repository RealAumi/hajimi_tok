/**
 * Input: FamilyDashboardPayload、FamilyMemberConfig、FamilyRulesConfig 类型、buildMemberJoinCommand 辅助函数与现有 Radix Dialog/Button/Input/Switch 原语。
 * Output: 导出 FamilyConfigDialog 极简向导式家庭拼车 / 个人预算配置弹窗（支持 1 人自用与 2~N 人快捷预设、均分/自定义权重、一键发码、重置 Token、车主口令解锁与 Webhook 连通测试）。
 * Pos: 家庭拼车与个人预算护栏交互配置弹窗（src/components/FamilyConfigDialog.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Bell,
  Check,
  Copy,
  ExternalLink,
  KeyRound,
  Lock,
  Plus,
  RefreshCw,
  Scale,
  Send,
  Trash2,
  Unlock,
  User,
  Users,
} from "lucide-react";
import type {
  FamilyDashboardPayload,
  FamilyMemberConfig,
  FamilyRulesConfig,
} from "@/types/telemetry";
import { buildMemberJoinCommand } from "@/components/FamilyPoolCard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";

export interface FamilyConfigDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: FamilyDashboardPayload | null;
  onUpdated: (next: FamilyDashboardPayload) => void;
}

function makePresetMembers(count: number): FamilyMemberConfig[] {
  const n = Math.max(1, Math.min(12, count));
  const list: FamilyMemberConfig[] = [
    { id: "owner", label: n === 1 ? "我自己" : "车主", weight: 1, bonusPct: 0, action: "normal", isOwner: true },
  ];
  for (let i = 2; i <= n; i += 1) {
    list.push({ id: `m-${i}`, label: `成员 ${i}`, weight: 1, bonusPct: 0, action: "normal" });
  }
  return list;
}

export function FamilyConfigDialog({
  open,
  onOpenChange,
  data,
  onUpdated,
}: FamilyConfigDialogProps) {
  const [enabled, setEnabled] = useState(false);
  const [rules, setRules] = useState<FamilyRulesConfig>({
    poolName: "家庭拼车共享池",
    poolWeeklyCapUsd: null,
    warnPct: 80,
    limitPct: 100,
    poolTightPct: 30,
    graceHoursBeforeReset: 24,
    graceMinPoolRemainingPct: 40,
    webhookUrl: "",
    dailyReportEnabled: false,
  });
  const [capInput, setCapInput] = useState("");
  const [members, setMembers] = useState<FamilyMemberConfig[]>([]);
  const [unlockPwd, setUnlockPwd] = useState("");
  const [saving, setSaving] = useState(false);
  const [unlocking, setUnlocking] = useState(false);
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [rotatingId, setRotatingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const hydratedOpenRef = useRef(false);
  const prevCanManageRef = useRef(false);

  const hydrateFromPayload = (payload: FamilyDashboardPayload) => {
    setEnabled(Boolean(payload.config.enabled));
    setRules({
      ...payload.config.rules,
      webhookUrl: payload.config.rules.webhookUrl ?? (payload.config.rules.webhookConfigured ? "__KEEP__" : ""),
    });
    setCapInput(payload.config.rules.poolWeeklyCapUsd ? String(payload.config.rules.poolWeeklyCapUsd) : "");
    setMembers(payload.config.members.length > 0 ? payload.config.members.map((m) => ({ ...m })) : makePresetMembers(1));
  };

  // 仅在弹窗首次打开或管理权限由只读切为解锁时同步服务端快照，避免后台 10 秒轮询覆盖编辑草稿或抹除保存提示
  useEffect(() => {
    if (!open) {
      hydratedOpenRef.current = false;
      prevCanManageRef.current = false;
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
  const shareUrl = isRemote && typeof window !== "undefined" ? window.location.origin : data?.remoteUrl || "";

  const totalWeight = useMemo(
    () => members.reduce((sum, m) => sum + (Number(m.weight) > 0 ? Number(m.weight) : 1), 0) || 1,
    [members]
  );

  const applyPreset = (count: number) => {
    setEnabled(true);
    setRules((prev) => ({
      ...prev,
      poolName: count === 1 ? "个人周配额护栏" : `Google ${count} 人家庭车`,
    }));
    setMembers(makePresetMembers(count));
    setFeedback(null);
  };

  const handleEqualizeWeights = () => {
    setMembers((prev) => prev.map((m) => ({ ...m, weight: 1 })));
  };

  const handleAddMember = () => {
    setEnabled(true);
    setMembers((prev) => [
      ...prev,
      {
        id: `m-${Date.now().toString(36).slice(-5)}`,
        label: `成员 ${prev.length + 1}`,
        weight: 1,
        bonusPct: 0,
        action: "normal",
      },
    ]);
  };

  const handleSetOwner = (targetId: string, checked: boolean) => {
    setMembers((prev) => prev.map((m) => ({ ...m, isOwner: m.id === targetId ? checked : false })));
  };

  const handleUnlock = async () => {
    if (!unlockPwd.trim()) return;
    setUnlocking(true);
    setFeedback(null);
    try {
      const res = await fetch("/api/family/unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: unlockPwd.trim() }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "解锁失败");
      setUnlockPwd("");
      const latest = await fetch("/api/family").then((r) => r.json());
      onUpdated(latest);
      setFeedback({ kind: "ok", text: "已解锁车主管理权限，现在可以配置成员与复制上车命令。" });
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "解锁失败" });
    } finally {
      setUnlocking(false);
    }
  };

  const handleLock = async () => {
    await fetch("/api/family/lock", { method: "POST" });
    const latest = await fetch("/api/family").then((r) => r.json());
    onUpdated(latest);
    setFeedback({ kind: "ok", text: "已退出车主管理态。" });
  };

  const handleSave = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      const parsedCap = capInput.trim() === "" ? null : Number(capInput.trim());
      if (parsedCap !== null && (!Number.isFinite(parsedCap) || parsedCap <= 0)) {
        throw new Error("周参考上限请填大于 0 的数字，或留空自动反算");
      }
      const res = await fetch("/api/family/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: enabled && members.length > 0,
          rules: { ...rules, poolWeeklyCapUsd: parsedCap },
          members,
        }),
      });
      const json = (await res.json()) as FamilyDashboardPayload;
      if (!res.ok) throw new Error((json as unknown as { error?: string }).error || "保存失败");
      hydrateFromPayload(json);
      onUpdated(json);
      setFeedback({ kind: "ok", text: enabled ? "已保存配置并立即生效，成员可复制右侧上车命令接入。" : "已关闭家庭车视图。" });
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
      setFeedback({ kind: "ok", text: "已重置该成员专属 Token，旧令牌立即失效。" });
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "重置失败" });
    } finally {
      setRotatingId(null);
    }
  };

  const handleTestWebhook = async () => {
    setTestingWebhook(true);
    setFeedback(null);
    try {
      const res = await fetch("/api/family/webhook/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ webhookUrl: rules.webhookUrl || "" }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) throw new Error(json.error || "推送测试失败");
      setFeedback({ kind: "ok", text: "测试消息已发出，请到群聊查收。" });
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "测试失败" });
    } finally {
      setTestingWebhook(false);
    }
  };

  const handleCopyJoin = async (member: FamilyMemberConfig) => {
    if (!member.token) return;
    try {
      await navigator.clipboard.writeText(buildMemberJoinCommand(shareUrl, member.token, member.label));
      setCopiedId(member.id);
      setTimeout(() => setCopiedId((prev) => (prev === member.id ? null : prev)), 2000);
    } catch {
      /* ignore */
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[88vh] sm:max-w-2xl overflow-y-auto p-5">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <Users className="size-4 text-[var(--theme-accent)]" />
            家庭拼车 / 共享配额池设置
            {isRemote ? (
              <Badge variant="secondary" className="text-[10.5px]">远程中心模式</Badge>
            ) : (
              <Badge variant="outline" className="text-[10.5px]">本机模式</Badge>
            )}
          </DialogTitle>
          <DialogDescription className="text-xs">
            支持 1 人自用预算护栏或 2~N 人家庭组共享总池。成员上报默认完全匿名（零代码、零对话内容、零路径出网），超额时由本机 Hook 温和提醒。
          </DialogDescription>
        </DialogHeader>

        {!isRemote && (
          <div className="rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)]/60 p-3 text-xs text-[var(--theme-text-secondary)]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                {data?.remoteUrl
                  ? "多人跨机上报请直接在你的远程看板管理发码；本机也可先选「1 人自用」开启本地预算提醒。"
                  : "1 人自用可直接在下方开启并生效；如需多人跨电脑拼车上报，先运行 npm run remote:setup 部署远程看板，再在远程看板添加成员发码。"}
              </span>
              {data?.remoteUrl && (
                <Button variant="outline" size="xs" asChild className="h-6 gap-1 rounded-md px-2 text-[11px]">
                  <a href={data.remoteUrl} target="_blank" rel="noreferrer">
                    打开远程看板
                    <ExternalLink className="size-3" />
                  </a>
                </Button>
              )}
            </div>
          </div>
        )}

        {isRemote && !canManage && (
          <div className="rounded-xl border border-amber-500/35 bg-amber-500/8 p-3">
            <div className="flex items-center gap-1.5 text-xs font-medium text-amber-800 dark:text-amber-200">
              <Lock className="size-3.5" />
              当前为全车只读视图，输入车主管理口令即可增删成员、调份额与复制上车码
            </div>
            <div className="mt-2 flex gap-2">
              <Input
                type="password"
                value={unlockPwd}
                onChange={(e) => setUnlockPwd(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") void handleUnlock(); }}
                placeholder="输入 ADMIN_PASSWORD（未单独设置时填 PUSH_TOKEN）"
                className="h-8 text-xs"
              />
              <Button size="sm" onClick={() => void handleUnlock()} disabled={unlocking || !unlockPwd.trim()} className="h-8 shrink-0 gap-1 text-xs">
                <Unlock className="size-3.5" />
                {unlocking ? "验证中..." : "解锁"}
              </Button>
            </div>
          </div>
        )}

        {/* 快速一键预设：1 人自用 / 2~6 人家庭拼车 */}
        {canManage && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-[var(--theme-text)]">快速选人数（选完可直接改名保存）</span>
              <div className="flex items-center gap-2 text-xs">
                <span className="text-[var(--theme-text-muted)]">启用分摊卡片</span>
                <Switch checked={enabled} onCheckedChange={setEnabled} aria-label="启用家庭拼车分摊卡片" />
                {isRemote && (
                  <Button variant="ghost" size="xs" onClick={() => void handleLock()} className="h-6 gap-1 px-1.5 text-[11px] text-[var(--theme-text-muted)]">
                    <Lock className="size-3" />
                    锁定
                  </Button>
                )}
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5">
              <Button type="button" variant={enabled && members.length === 1 ? "default" : "outline"} size="xs" onClick={() => applyPreset(1)} className="h-7 gap-1 text-xs">
                <User className="size-3" />
                1 人自用
              </Button>
              {[2, 4, 5, 6].map((n) => (
                <Button
                  key={n}
                  type="button"
                  variant={enabled && members.length === n ? "default" : "outline"}
                  size="xs"
                  onClick={() => applyPreset(n)}
                  className="h-7 text-xs"
                >
                  {n} 人均分
                </Button>
              ))}
              <Button type="button" variant="outline" size="xs" onClick={handleAddMember} className="h-7 gap-1 text-xs">
                <Plus className="size-3" />
                自定义加人
              </Button>
            </div>
          </div>
        )}

        {/* 规则区 */}
        <div className="grid grid-cols-1 gap-3 rounded-xl border border-[var(--theme-border)] p-3 sm:grid-cols-2">
          <div className="space-y-1">
            <label className="text-[11px] font-medium text-[var(--theme-text-secondary)]">车队 / 池名称</label>
            <Input
              disabled={!canManage}
              value={rules.poolName}
              onChange={(e) => setRules((r) => ({ ...r, poolName: e.target.value }))}
              className="h-8 text-xs"
              placeholder="例如 Google 20X 家庭车"
            />
          </div>
          <div className="space-y-1">
            <label className="text-[11px] font-medium text-[var(--theme-text-secondary)]">
              7d 总池基准上限 (USD，留空自动反算)
            </label>
            <Input
              disabled={!canManage}
              type="number"
              min="1"
              step="1"
              value={capInput}
              onChange={(e) => setCapInput(e.target.value)}
              className="h-8 font-mono text-xs"
              placeholder="留空自动反算，填数查黑洞"
            />
          </div>
          <div className="grid grid-cols-3 gap-2 sm:col-span-2">
            <div className="space-y-1">
              <label className="text-[11px] text-[var(--theme-text-muted)]">预警线 (%)</label>
              <Input
                disabled={!canManage}
                type="number"
                min="10"
                max="150"
                value={rules.warnPct}
                onChange={(e) => setRules((r) => ({ ...r, warnPct: Number(e.target.value) || 80 }))}
                className="h-8 font-mono text-xs"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] text-[var(--theme-text-muted)]">红线 (%)</label>
              <Input
                disabled={!canManage}
                type="number"
                min="20"
                max="200"
                value={rules.limitPct}
                onChange={(e) => setRules((r) => ({ ...r, limitPct: Number(e.target.value) || 100 }))}
                className="h-8 font-mono text-xs"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] text-[var(--theme-text-muted)]">总池吃紧线 (%)</label>
              <Input
                disabled={!canManage}
                type="number"
                min="0"
                max="100"
                value={rules.poolTightPct}
                onChange={(e) => setRules((r) => ({ ...r, poolTightPct: Number(e.target.value) || 0 }))}
                className="h-8 font-mono text-xs"
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:col-span-2">
            <div className="space-y-1">
              <label className="text-[11px] text-[var(--theme-text-muted)]">重置前宽限窗口 (小时，0=关闭)</label>
              <Input
                disabled={!canManage}
                type="number"
                min="0"
                max="72"
                value={rules.graceHoursBeforeReset}
                onChange={(e) => setRules((r) => ({ ...r, graceHoursBeforeReset: Number(e.target.value) || 0 }))}
                className="h-8 font-mono text-xs"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] text-[var(--theme-text-muted)]">宽限放开最低总池剩余 (%)</label>
              <Input
                disabled={!canManage}
                type="number"
                min="0"
                max="100"
                value={rules.graceMinPoolRemainingPct}
                onChange={(e) => setRules((r) => ({ ...r, graceMinPoolRemainingPct: Number(e.target.value) || 0 }))}
                className="h-8 font-mono text-xs"
              />
            </div>
          </div>
        </div>

        {/* 成员列表区 */}
        <div className="space-y-2 rounded-xl border border-[var(--theme-border)] p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[var(--theme-text)]">成员与份额权重（共 {members.length} 人）</span>
            {canManage && (
              <div className="flex items-center gap-1.5">
                <Button type="button" variant="outline" size="xs" onClick={handleEqualizeWeights} className="h-6 gap-1 text-[11px]">
                  <Scale className="size-3" />
                  一键均分
                </Button>
                <Button type="button" variant="outline" size="xs" onClick={handleAddMember} className="h-6 gap-1 text-[11px]">
                  <Plus className="size-3" />
                  加人
                </Button>
              </div>
            )}
          </div>

          <div className="space-y-2">
            {members.map((m, idx) => {
              const sharePct = Math.round(((Number(m.weight) > 0 ? Number(m.weight) : 1) / totalWeight) * 1000) / 10;
              return (
                <div key={m.id} className="flex flex-wrap items-center gap-1.5 rounded-lg bg-[var(--theme-surface-elevated)]/55 p-2">
                  <Input
                    disabled={!canManage}
                    value={m.label}
                    onChange={(e) => setMembers((prev) => prev.map((x, i) => (i === idx ? { ...x, label: e.target.value } : x)))}
                    className="h-7 min-w-[110px] flex-1 text-xs"
                    placeholder="成员昵称"
                  />
                  <div className="flex items-center gap-1">
                    <span className="text-[11px] text-[var(--theme-text-muted)]">份数</span>
                    <Input
                      disabled={!canManage}
                      type="number"
                      min="0.1"
                      max="100"
                      step="0.5"
                      value={m.weight}
                      onChange={(e) => setMembers((prev) => prev.map((x, i) => (i === idx ? { ...x, weight: Number(e.target.value) || 1 } : x)))}
                      className="h-7 w-16 font-mono text-xs"
                    />
                    <span className="w-11 text-right font-mono text-[11px] text-[var(--theme-text-secondary)] tabular-nums">
                      {sharePct}%
                    </span>
                  </div>
                  <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-[var(--theme-text-secondary)]">
                    <input
                      type="checkbox"
                      disabled={!canManage}
                      checked={Boolean(m.isOwner)}
                      onChange={(e) => handleSetOwner(m.id, e.target.checked)}
                      className="accent-[var(--theme-accent)]"
                    />
                    车主本机
                  </label>
                  {canManage && m.token && (
                    <>
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => void handleCopyJoin(m)}
                        className="h-7 gap-1 px-2 text-[11px]"
                        title="复制该成员专属的一键上车命令"
                      >
                        {copiedId === m.id ? <Check className="size-3 text-emerald-500" /> : <Copy className="size-3" />}
                        {copiedId === m.id ? "已复制" : "上车命令"}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={rotatingId === m.id}
                        onClick={() => void handleRotateToken(m.id)}
                        className="h-7 w-7 p-0 text-[var(--theme-text-muted)]"
                        title="重置此成员 Token（旧码立即作废）"
                      >
                        <RefreshCw className={`size-3 ${rotatingId === m.id ? "animate-spin" : ""}`} />
                      </Button>
                    </>
                  )}
                  {canManage && !m.token && (
                    <span className="inline-flex items-center gap-0.5 text-[10.5px] text-[var(--theme-text-muted)]">
                      <KeyRound className="size-3" />
                      保存后生成码
                    </span>
                  )}
                  {canManage && members.length > 1 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => setMembers((prev) => prev.filter((_, i) => i !== idx))}
                      className="h-7 w-7 p-0 text-rose-500 hover:text-rose-600"
                      aria-label={`删除 ${m.label}`}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* 群通知 Webhook（可选） */}
        {canManage && (
          <div className="space-y-2 rounded-xl border border-[var(--theme-border)] p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--theme-text)]">
                <Bell className="size-3.5 text-[var(--theme-accent)]" />
                群播报 Webhook（可选：飞书 / 企微 / 钉钉 / Discord）
              </span>
              <label className="inline-flex items-center gap-1.5 text-[11px] text-[var(--theme-text-secondary)]">
                每日简报
                <Switch
                  checked={Boolean(rules.dailyReportEnabled)}
                  onCheckedChange={(v) => setRules((r) => ({ ...r, dailyReportEnabled: v }))}
                />
              </label>
            </div>
            <div className="flex gap-2">
              <Input
                value={rules.webhookUrl === "__KEEP__" ? "" : rules.webhookUrl || ""}
                onChange={(e) => setRules((r) => ({ ...r, webhookUrl: e.target.value }))}
                placeholder={rules.webhookConfigured ? "已配置（留空不改，填新 HTTPS 地址可覆盖）" : "粘贴群机器人 HTTPS Webhook 地址（留空即关闭）"}
                className="h-8 text-xs"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={testingWebhook || (!rules.webhookConfigured && !rules.webhookUrl)}
                onClick={() => void handleTestWebhook()}
                className="h-8 shrink-0 gap-1 text-xs"
              >
                <Send className="size-3" />
                {testingWebhook ? "发送中..." : "测试"}
              </Button>
            </div>
          </div>
        )}

        {feedback && (
          <div
            role="status"
            className={`rounded-lg px-3 py-2 text-xs ${
              feedback.kind === "ok"
                ? "border border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                : "border border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300"
            }`}
          >
            {feedback.text}
          </div>
        )}

        <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            关闭
          </Button>
          {canManage && (
            <Button type="button" size="sm" disabled={saving} onClick={() => void handleSave()}>
              {saving ? "保存中..." : "保存设置"}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
