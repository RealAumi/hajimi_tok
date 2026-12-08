/**
 * Input: vitest、node:fs/os/path 与 server/resetStore、server/sharedResetSync 导出函数。
 * Output: 覆盖两层精准重置日历逻辑——1) 本机 agy 官方锚点优先覆盖 18h 内公共表偏移时间；2) 仅经证实的老周期提前打断（3h~6d18h）记录 prevTimestamp，隔离新增用户与自然 7 天到期；3) 远端公共表与共建共识表按 12h 择早归并；4) Supabase 匿名拉取与已登录脱敏上报/退订隔离。
 * Pos: 重置日历本机优先校准与 Supabase 共建同步单元测试（tests/resetCrowdSync.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createResetStore, fetchAndCacheRemoteSharedResets } from "../server/resetStore";
import {
  extractVerifiedEarlyResetReports,
  fetchCrowdSharedResets,
  reportOfficialResetsToSupabase,
} from "../server/sharedResetSync";

const tmpDirs: string[] = [];
function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-crowd-reset-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Layer 1: local official anchor overrides nearby shared reset", () => {
  it("replaces earlier or later shared reset within 18h with exact local agy anchor without duplicates", () => {
    const dir = mkTmp();
    const localPath = path.join(dir, "resets.json");
    const sharedPath = path.join(dir, "shared.json");
    fs.writeFileSync(sharedPath, JSON.stringify([
      { id: "shared-1", timestamp: "2026-12-06T00:46:14.000Z", pool: "gemini", note: "周日提前重置" },
    ]));

    const store = createResetStore(localPath, sharedPath);
    const nowMs = Date.parse("2026-12-06T08:00:00.000Z");

    const resetTimeIso = new Date(Date.parse("2026-12-06T00:10:00.000Z") + 7 * 86_400_000).toISOString();
    const list1 = store.syncFromLiveQuota(
      { "pool:gemini": { remainingPct: 88, resetTime: resetTimeIso, updatedAt: new Date(nowMs).toISOString() } },
      nowMs
    );

    expect(list1).toHaveLength(1);
    expect(list1[0].timestamp).toBe("2026-12-06T00:10:00.000Z");
    expect(list1[0].source).toBe("local");

    // 采样微抖动 5 分钟不应重复写入
    const jitterResetIso = new Date(Date.parse("2026-12-06T00:15:00.000Z") + 7 * 86_400_000).toISOString();
    const list2 = store.syncFromLiveQuota(
      { "pool:gemini": { remainingPct: 85, resetTime: jitterResetIso, updatedAt: new Date(nowMs + 60_000).toISOString() } },
      nowMs + 60_000
    );
    expect(list2).toHaveLength(1);
    expect(list2[0].timestamp).toBe("2026-12-06T00:10:00.000Z");
  });

  it("tags prevTimestamp only for verified mid-cycle early resets, excluding brand-new users and natural 7d resets", () => {
    const dir = mkTmp();
    const nowMs = Date.parse("2026-12-08T10:00:00.000Z");

    // 1. 新增用户（无 activePoolWindowStarts）：本机落盘后不带 prevTimestamp，不会被上报污染全网
    const newUserLocal = path.join(dir, "new-user-resets.json");
    const newUserStore = createResetStore(newUserLocal);
    const resetNew = new Date(Date.parse("2026-12-08T08:00:00.000Z") + 7 * 86_400_000).toISOString();
    newUserStore.syncFromLiveQuota(
      { "pool:gemini": { remainingPct: 90, resetTime: resetNew, updatedAt: new Date(nowMs).toISOString() } },
      nowMs
    );
    const newUserRaw = JSON.parse(fs.readFileSync(newUserLocal, "utf8"));
    expect(extractVerifiedEarlyResetReports(newUserRaw, nowMs)).toEqual([]);

    // 2. 老用户中途被官方提前重置（旧活跃周期 12-06 00:00，才过 2 天 8 小时就被提前清零）：带 prevTimestamp，允许参与全网共建
    const veteranLocal = path.join(dir, "veteran-resets.json");
    const veteranStore = createResetStore(veteranLocal);
    const prevStartMs = Date.parse("2026-12-06T00:00:00.000Z");
    veteranStore.syncFromLiveQuota(
      { "pool:gemini": { remainingPct: 90, resetTime: resetNew, updatedAt: new Date(nowMs).toISOString() } },
      nowMs,
      { gemini: prevStartMs }
    );
    const veteranRaw = JSON.parse(fs.readFileSync(veteranLocal, "utf8"));
    expect(extractVerifiedEarlyResetReports(veteranRaw, nowMs)).toEqual([
      {
        pool: "gemini",
        cycleStartIso: "2026-12-08T08:00:00.000Z",
        prevCycleStartIso: "2026-12-06T00:00:00.000Z",
      },
    ]);
  });

  it("merges crowd consensus entries into remote cache keeping the earlier timestamp within 12h", async () => {
    const dir = mkTmp();
    const cachePath = path.join(dir, "remote-shared-resets.json");
    fs.writeFileSync(cachePath, JSON.stringify([
      { id: "shared-1", timestamp: "2026-12-06T02:00:00.000Z", pool: "gemini", note: "手动记录" },
    ]));

    const res = await fetchAndCacheRemoteSharedResets({
      url: "",
      cachePath,
      extraEntries: [
        { id: "crowd:gemini:2026-12-06T00:15:00Z", timestamp: "2026-12-06T00:15:00.000Z", pool: "gemini", note: "全网共识重置（4 人同步）" },
      ],
    });
    expect(res.updated).toBe(true);
    expect(res.count).toBe(1);
    const saved = JSON.parse(fs.readFileSync(cachePath, "utf8")) as Array<{ timestamp: string; note: string }>;
    expect(saved[0].timestamp).toBe("2026-12-06T00:15:00.000Z");
    expect(saved[0].note).toContain("全网共识");
  });
});

describe("Layer 2: Supabase crowd-sourced reset sync", () => {
  it("filters out natural 7d resets, jitter (<3h), manual entries, and dismissed entries", () => {
    const nowMs = Date.parse("2026-12-08T10:00:00.000Z");
    const reports = extractVerifiedEarlyResetReports([
      // 合法提前重置（间隔 2.3 天）
      { id: "auto-live:gemini:a", pool: "gemini", timestamp: "2026-12-08T08:00:00.000Z", prevTimestamp: "2026-12-06T00:00:00.000Z" },
      // 自然 7 天到期（间隔 7 天）-> 拦截
      { id: "auto-live:claude:b", pool: "claude", timestamp: "2026-12-08T08:00:00.000Z", prevTimestamp: "2026-12-01T08:00:00.000Z" },
      // 采样抖动（间隔 1 小时）-> 拦截
      { id: "auto-live:claude:c", pool: "claude", timestamp: "2026-12-08T08:00:00.000Z", prevTimestamp: "2026-12-08T07:00:00.000Z" },
      // 手工条目 -> 不上报
      { id: "manual-1", pool: "gemini", timestamp: "2026-12-08T08:00:00.000Z", prevTimestamp: "2026-12-06T00:00:00.000Z" },
      // 墓碑 -> 不上报
      { id: "auto-live:gemini:d", pool: "gemini", timestamp: "2026-12-08T08:00:00.000Z", prevTimestamp: "2026-12-06T00:00:00.000Z", dismissed: true },
    ], nowMs);
    expect(reports).toEqual([
      { pool: "gemini", cycleStartIso: "2026-12-08T08:00:00.000Z", prevCycleStartIso: "2026-12-06T00:00:00.000Z" },
    ]);
  });

  it("fetches public consensus anonymously (min 3) and reports verified early resets only when logged in", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, body: JSON.parse(String(init?.body || "{}")) as Record<string, unknown> });
      if (url.includes("mitok_public_shared_resets")) {
        return new Response(JSON.stringify([
          { id: "crowd:gemini:2026-12-06T00:12:00Z", timestamp: "2026-12-06T00:12:00.000Z", pool: "gemini", note: "全网共识重置（3 人同步）" },
        ]), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const anonCfg = { url: "https://example.supabase.co", anonKey: "anon-key-12345678901234567890", shareResetSignals: true };
    const rows = await fetchCrowdSharedResets({ config: anonCfg, fetchImpl: mockFetch });
    expect(rows).toHaveLength(1);
    expect(calls[0].body).toEqual({ p_min_reporters: 3 });

    const nowMs = Date.parse("2026-12-08T10:00:00.000Z");
    const rawEntries = [
      { id: "auto-live:gemini:1", pool: "gemini", timestamp: "2026-12-08T08:00:00.000Z", prevTimestamp: "2026-12-06T00:00:00.000Z" },
    ];

    // 未登录或关闭贡献 -> 零上报
    expect(await reportOfficialResetsToSupabase({ rawEntries, config: anonCfg, fetchImpl: mockFetch, nowMs, dedupeSet: new Set() })).toBe(0);
    expect(await reportOfficialResetsToSupabase({
      rawEntries,
      config: { ...anonCfg, accessToken: "tok", userUid: "u1", shareResetSignals: false },
      fetchImpl: mockFetch, nowMs, dedupeSet: new Set(),
    })).toBe(0);

    // 已登录且允许 -> 上报 1 次（携带 prev_cycle_start_at），重复调用命中去重不再发请求
    const dedupe = new Set<string>();
    const loggedCfg = { ...anonCfg, accessToken: "user-jwt", userUid: "u1", shareResetSignals: true };
    expect(await reportOfficialResetsToSupabase({ rawEntries, config: loggedCfg, fetchImpl: mockFetch, nowMs, dedupeSet: dedupe })).toBe(1);
    expect(await reportOfficialResetsToSupabase({ rawEntries, config: loggedCfg, fetchImpl: mockFetch, nowMs, dedupeSet: dedupe })).toBe(0);
    const reportCalls = calls.filter((c) => c.url.includes("mitok_report_quota_reset"));
    expect(reportCalls).toHaveLength(1);
    expect(reportCalls[0].body).toEqual({
      p_pool: "gemini",
      p_cycle_start_at: "2026-12-08T08:00:00.000Z",
      p_prev_cycle_start_at: "2026-12-06T00:00:00.000Z",
    });
  });
});
