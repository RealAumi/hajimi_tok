/**
 * Input: arenaApi、ArenaLeaderboardTab、ArenaFamilyTab 与 Radix Button/Input 原语。
 * Output: 导出 ArenaApp，提供统一的线上「Token 竞技台 & 我的家庭车」双标签单页应用（支持 OAuth/SSO/邮箱登录、全员均值榜单与 RLS 隔离家庭车）。
 * Pos: 独立线上静态站点主应用组件（src/arena/ArenaApp.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { LogIn, LogOut, Moon, RefreshCw, Sun, Trophy, Users } from "lucide-react";
import {
  clearStoredSession,
  computeArenaBoard,
  consumeOAuthHashIfPresent,
  emailPasswordAuth,
  ensureFreshSession,
  fetchOnlineFamilyDetail,
  loadArenaConfig,
  loadStoredSession,
  pgCall,
  saveCustomArenaConfig,
  type ArenaClientConfig,
  type ArenaPeriod,
  type ArenaRawEntry,
  type ArenaSession,
  type ArenaSortKey,
  type OnlineFamilyDetail,
  type OnlineFamilyGroup,
} from "@/arena/arenaApi";
import { ArenaFamilyTab } from "@/arena/ArenaFamilyTab";
import { ArenaLeaderboardTab } from "@/arena/ArenaLeaderboardTab";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export function ArenaApp() {
  const [cfg, setCfg] = useState<ArenaClientConfig>(() => loadArenaConfig());
  const [session, setSession] = useState<ArenaSession | null>(() => loadStoredSession());
  const [tab, setTab] = useState<"arena" | "family">("arena");
  const [period, setPeriod] = useState<ArenaPeriod>("7d");
  const [sortKey, setSortKey] = useState<ArenaSortKey>("tokens");
  const [entries, setEntries] = useState<ArenaRawEntry[]>([]);
  const [groups, setGroups] = useState<OnlineFamilyGroup[]>([]);
  const [selectedGroupId, setSelectedGroupId] = useState("");
  const [familyDetail, setFamilyDetail] = useState<OnlineFamilyDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [dark, setDark] = useState(() => typeof document !== "undefined" && document.documentElement.classList.contains("dark"));

  // 无环境变量时允许开源用户在线填入自己的 Supabase 地址与 Anon Key
  const [cfgUrl, setCfgUrl] = useState(cfg.url);
  const [cfgKey, setCfgKey] = useState(cfg.anonKey);
  const [cfgProvider, setCfgProvider] = useState(cfg.authProvider);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
  }, [dark]);

  // 接管 OAuth / SSO 回调的 #access_token=...
  useEffect(() => {
    if (!cfg.url || !cfg.anonKey) return;
    let cancelled = false;
    void (async () => {
      const fromHash = await consumeOAuthHashIfPresent(cfg);
      if (cancelled) return;
      if (fromHash) { setSession(fromHash); return; }
      const fresh = await ensureFreshSession(cfg, loadStoredSession());
      if (!cancelled) setSession(fresh);
    })();
    return () => { cancelled = true; };
  }, [cfg]);

  const refreshAll = useCallback(async (activeSession?: ArenaSession | null, targetGroupId?: string) => {
    const s = activeSession ?? session;
    if (!cfg.url || !cfg.anonKey || !s) return;
    setLoading(true);
    try {
      const fresh = await ensureFreshSession(cfg, s);
      if (!fresh) { setSession(null); return; }
      const [arenaRows, groupRows] = await Promise.all([
        pgCall<ArenaRawEntry[]>(cfg, fresh, "mitok_arena_entries?select=*&opted_in=eq.true&order=week_tokens.desc").catch(() => []),
        pgCall<OnlineFamilyGroup[]>(cfg, fresh, "mitok_family_groups?select=id,name,invite_code,seat_count,owner_uid,owner_label&order=created_at.desc").catch(() => []),
      ]);
      setEntries(Array.isArray(arenaRows) ? arenaRows : []);
      const gList = Array.isArray(groupRows) ? groupRows : [];
      setGroups(gList);
      const picked = gList.find((g) => g.id === (targetGroupId ?? selectedGroupId)) || gList[0] || null;
      if (picked) {
        setSelectedGroupId(picked.id);
        setFamilyDetail(await fetchOnlineFamilyDetail(cfg, fresh, picked));
      } else {
        setSelectedGroupId("");
        setFamilyDetail(null);
      }
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : "加载失败" });
    } finally {
      setLoading(false);
    }
  }, [cfg, session, selectedGroupId]);

  useEffect(() => {
    if (session) void refreshAll(session);
  }, [session, refreshAll]);

  const board = useMemo(
    () => computeArenaBoard(entries, period, sortKey, session?.userUid || ""),
    [entries, period, sortKey, session?.userUid]
  );

  const handleOAuthLogin = () => {
    if (!cfg.url || !cfg.authProvider) return;
    const redirectTo = `${window.location.origin}${window.location.pathname}`;
    window.location.href = `${cfg.url}/auth/v1/authorize?provider=${encodeURIComponent(cfg.authProvider)}&redirect_to=${encodeURIComponent(redirectTo)}`;
  };

  const runAction = async (fn: (s: ArenaSession) => Promise<void>, okText?: string) => {
    if (!session) return;
    setBusy(true);
    setNotice(null);
    try {
      const fresh = await ensureFreshSession(cfg, session);
      if (!fresh) { setSession(null); return; }
      await fn(fresh);
      await refreshAll(fresh);
      if (okText) setNotice({ kind: "ok", text: okText });
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : "操作失败" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-[var(--theme-bg)] text-[var(--theme-text)]">
      <header className="sticky top-0 z-20 border-b border-[var(--theme-border)] bg-[var(--theme-surface)]/90 backdrop-blur">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-2 px-4 py-2.5">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex size-7 items-center justify-center rounded-lg bg-[var(--theme-accent)] text-white">
              <Trophy className="size-4" />
            </span>
            <span className="text-sm font-bold tracking-tight">MiTok 竞技台</span>
            {session && (
              <nav className="ml-2 inline-flex rounded-xl border border-[var(--theme-border)] bg-[var(--theme-bg)] p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setTab("arena")}
                  className={`inline-flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1 font-medium ${tab === "arena" ? "bg-[var(--theme-accent)] text-white" : "text-[var(--theme-text-secondary)]"}`}
                >
                  <Trophy className="size-3.5" />
                  榜单竞技台
                </button>
                <button
                  type="button"
                  onClick={() => setTab("family")}
                  className={`inline-flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1 font-medium ${tab === "family" ? "bg-[var(--theme-accent)] text-white" : "text-[var(--theme-text-secondary)]"}`}
                >
                  <Users className="size-3.5" />
                  我的家庭车
                </button>
              </nav>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {session && (
              <>
                <span className="hidden text-xs text-[var(--theme-text-secondary)] sm:inline">{session.userLabel}</span>
                <Button type="button" variant="ghost" size="xs" disabled={loading} onClick={() => void refreshAll()} className="h-7 w-7 p-0" title="刷新">
                  <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
                </Button>
                <Button type="button" variant="ghost" size="xs" onClick={() => { clearStoredSession(); setSession(null); }} className="h-7 gap-1 px-2 text-xs text-[var(--theme-text-muted)]">
                  <LogOut className="size-3.5" />
                  <span className="hidden sm:inline">退出</span>
                </Button>
              </>
            )}
            <Button type="button" variant="ghost" size="xs" onClick={() => setDark((d) => !d)} className="h-7 w-7 p-0" aria-label="切换明暗主题">
              {dark ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />}
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 py-6">
        {notice && (
          <div role="status" className={`mb-4 rounded-xl px-3.5 py-2 text-xs ${notice.kind === "ok" ? "border border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "border border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300"}`}>
            {notice.text}
          </div>
        )}

        {!cfg.url || !cfg.anonKey ? (
          <div className="theme-card mx-auto max-w-md space-y-3 rounded-2xl border p-5">
            <h1 className="text-base font-semibold">连接 Supabase / 兼容云端服务</h1>
            <p className="text-xs text-[var(--theme-text-muted)]">填入项目地址与公开 Anon Key（非 service_role）即可启用线上竞技台与家庭车。</p>
            <Input value={cfgUrl} onChange={(e) => setCfgUrl(e.target.value)} placeholder="https://xxx.supabase.co" className="h-8 font-mono text-xs" />
            <Input type="password" value={cfgKey} onChange={(e) => setCfgKey(e.target.value)} placeholder="公开 Anon Key" className="h-8 font-mono text-xs" />
            <Input value={cfgProvider} onChange={(e) => setCfgProvider(e.target.value)} placeholder="OAuth Provider（可选，留空用邮箱密码）" className="h-8 text-xs" />
            <Button
              type="button"
              size="sm"
              className="w-full"
              disabled={!cfgUrl.trim() || cfgKey.trim().length < 20}
              onClick={() => {
                const next = { url: cfgUrl.trim().replace(/\/+$/, ""), anonKey: cfgKey.trim(), authProvider: cfgProvider.trim(), providerLabel: cfgProvider.trim() || "云端账号" };
                saveCustomArenaConfig(next);
                setCfg(next);
              }}
            >
              保存并进入
            </Button>
          </div>
        ) : !session ? (
          <div className="theme-card mx-auto mt-8 max-w-md space-y-4 rounded-2xl border p-6 text-center">
            <div className="mx-auto inline-flex size-12 items-center justify-center rounded-2xl bg-[var(--theme-accent-soft)] text-[var(--theme-accent)]">
              <Trophy className="size-6" />
            </div>
            <div>
              <h1 className="text-lg font-bold">MiTok Token 竞技台 & 家庭车</h1>
              <p className="mt-1 text-xs leading-relaxed text-[var(--theme-text-muted)]">
                登录后可查看全员自愿上榜的周期 Token / 缓存率 / TPS 排行与全员均值，并管理仅你所在组可见的私密家庭车。
              </p>
            </div>
            {cfg.authProvider ? (
              <Button type="button" size="sm" onClick={handleOAuthLogin} className="h-9 w-full gap-1.5 text-sm">
                <LogIn className="size-4" />
                使用 {cfg.providerLabel} 登录
              </Button>
            ) : (
              <div className="space-y-2 text-left">
                <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="邮箱" className="h-8 text-xs" />
                <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="密码（至少 6 位）" className="h-8 text-xs" />
                <div className="flex gap-2">
                  <Button type="button" variant="outline" size="sm" className="flex-1" disabled={!email || password.length < 6} onClick={async () => {
                    try { const r = await emailPasswordAuth(cfg, email.trim(), password, true); if (r.session) setSession(r.session); else if (r.message) setNotice({ kind: "ok", text: r.message }); } catch (e) { setNotice({ kind: "err", text: e instanceof Error ? e.message : "注册失败" }); }
                  }}>注册</Button>
                  <Button type="button" size="sm" className="flex-1" disabled={!email || password.length < 6} onClick={async () => {
                    try { const r = await emailPasswordAuth(cfg, email.trim(), password, false); if (r.session) setSession(r.session); } catch (e) { setNotice({ kind: "err", text: e instanceof Error ? e.message : "登录失败" }); }
                  }}>登录</Button>
                </div>
              </div>
            )}
          </div>
        ) : tab === "arena" ? (
          <ArenaLeaderboardTab
            board={board}
            period={period}
            sortKey={sortKey}
            userLabel={session.userLabel}
            busy={busy}
            onPeriodChange={setPeriod}
            onSortChange={setSortKey}
            onUpdateProfile={(displayName, isAnonymous) =>
              runAction(async (s) => {
                await pgCall(cfg, s, `mitok_arena_entries?user_uid=eq.${encodeURIComponent(s.userUid)}`, {
                  method: "PATCH", prefer: "return=minimal",
                  body: { display_name: displayName.slice(0, 32), is_anonymous: isAnonymous, updated_at: new Date().toISOString() },
                });
              }, "已更新榜单显示名称。")
            }
            onLeaveArena={() =>
              runAction(async (s) => {
                await pgCall(cfg, s, `mitok_arena_entries?user_uid=eq.${encodeURIComponent(s.userUid)}`, { method: "DELETE" });
              }, "已从榜单竞技台撤下你的记录。")
            }
          />
        ) : (
          <ArenaFamilyTab
            groups={groups}
            detail={familyDetail}
            busy={busy}
            onSelectGroup={(gid) => { setSelectedGroupId(gid); void refreshAll(session, gid); }}
            onCreateGroup={(seatCount) =>
              runAction(async (s) => {
                await pgCall(cfg, s, "rpc/mitok_create_family_group", { method: "POST", body: { p_name: `${seatCount} 人家庭车`, p_seat_count: seatCount, p_owner_name: s.userLabel } });
              }, "已创建家庭车，复制邀请码发给成员即可。")
            }
            onJoinGroup={(inviteCode) =>
              runAction(async (s) => {
                await pgCall(cfg, s, "rpc/mitok_join_family_group", { method: "POST", body: { p_invite_code: inviteCode, p_display_name: s.userLabel } });
              }, "已加入家庭车。")
            }
            onRotateInvite={(gid) =>
              runAction(async (s) => {
                await pgCall(cfg, s, "rpc/mitok_rotate_invite_code", { method: "POST", body: { p_group_id: gid } });
              }, "已更换邀请码，旧码立即失效。")
            }
            onUpdateSeats={(gid, seatCount) =>
              runAction(async (s) => {
                await pgCall(cfg, s, `mitok_family_groups?id=eq.${encodeURIComponent(gid)}`, { method: "PATCH", prefer: "return=minimal", body: { seat_count: seatCount, updated_at: new Date().toISOString() } });
              }, `已调整为 ${seatCount} 人平分。`)
            }
            onMemberAction={(gid, uid, action) =>
              runAction(async (s) => {
                await pgCall(cfg, s, `mitok_family_members?group_id=eq.${encodeURIComponent(gid)}&user_uid=eq.${encodeURIComponent(uid)}`, { method: "PATCH", prefer: "return=minimal", body: { action } });
              }, action === "pause" ? "已下发暂停提醒。" : "已恢复该成员配额。")
            }
            onLeaveGroup={(gid, deleteGroup) =>
              runAction(async (s) => {
                if (deleteGroup) await pgCall(cfg, s, `mitok_family_groups?id=eq.${encodeURIComponent(gid)}`, { method: "DELETE" });
                else await pgCall(cfg, s, `mitok_family_members?group_id=eq.${encodeURIComponent(gid)}&user_uid=eq.${encodeURIComponent(s.userUid)}`, { method: "DELETE" });
              }, deleteGroup ? "已解散家庭组。" : "已退出家庭组。")
            }
          />
        )}
      </main>
    </div>
  );
}
