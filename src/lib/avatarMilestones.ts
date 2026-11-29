/**
 * Input: 无外部运行时依赖，纯数据与状态计算工具，关联 public/mitok-logo*.png 日夜双态里程碑头像资源。
 * Output: 导出 6 档周期用量头像里程碑清单（基础 / 500M / 1B / 1.5B / 2B / 3B）、解锁判定、当前生效头像解析与本地偏好读写原语。
 * Pos: 前端周期用量成就头像系统核心引擎，为 BrandLogo、ThemeSwitcher 与标签页 Favicon 提供统一头像与解锁口径（src/lib/avatarMilestones.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ResolvedThemeMode } from "@/lib/theme";
import type { DashboardSummaryPayload, QuotaCycleMode } from "@/types/telemetry";

/** 头像里程碑档位 ID */
export type AvatarMilestoneId = "base" | "500m" | "1b" | "1_5b" | "2b" | "3b";

/** 用户头像偏好：自动跟随当前周期最高解锁档位，或手动指定某一已解锁档位 */
export type AvatarPreference = "auto" | AvatarMilestoneId;

/** 单个里程碑头像元数据 */
export interface AvatarMilestoneMeta {
  id: AvatarMilestoneId; // 档位唯一键
  threshold: number; // 本周期 Token 解锁阈值
  badge: string; // 极简短标（如 500M / 1B / 1.5B / 2B / 3B）
  name: string; // 中文主题短名
  lightSrc: string; // 白天亮色版透明像素头像路径
  darkSrc: string; // 黑夜暗色版透明像素头像路径
  lightFavicon: string; // 白天标签页图标路径
  darkFavicon: string; // 黑夜标签页图标路径
}

export const AVATAR_PREF_STORAGE_KEY = "mitok_avatar_pref_v1";
export const AVATAR_LAST_TOKENS_STORAGE_KEY = "mitok_cycle_tokens_v1";

/** 6 档周期 Token 里程碑头像配置（按阈值升序排列） */
export const AVATAR_MILESTONES: readonly AvatarMilestoneMeta[] = [
  {
    id: "base",
    threshold: 0,
    badge: "默认",
    name: "初心",
    lightSrc: "/mitok-logo.png",
    darkSrc: "/mitok-logo-dark.png",
    lightFavicon: "/favicon.png",
    darkFavicon: "/favicon-dark.png",
  },
  {
    id: "500m",
    threshold: 500_000_000,
    badge: "500M",
    name: "新芽",
    lightSrc: "/mitok-logo-500m.png",
    darkSrc: "/mitok-logo-500m-dark.png",
    lightFavicon: "/mitok-logo-500m.png",
    darkFavicon: "/mitok-logo-500m-dark.png",
  },
  {
    id: "1b",
    threshold: 1_000_000_000,
    badge: "1B",
    name: "墨镜",
    lightSrc: "/mitok-logo-1b.png",
    darkSrc: "/mitok-logo-1b-dark.png",
    lightFavicon: "/mitok-logo-1b.png",
    darkFavicon: "/mitok-logo-1b-dark.png",
  },
  {
    id: "1_5b",
    threshold: 1_500_000_000,
    badge: "1.5B",
    name: "花冠",
    lightSrc: "/mitok-logo-1_5b.png",
    darkSrc: "/mitok-logo-1_5b-dark.png",
    lightFavicon: "/mitok-logo-1_5b.png",
    darkFavicon: "/mitok-logo-1_5b-dark.png",
  },
  {
    id: "2b",
    threshold: 2_000_000_000,
    badge: "2B",
    name: "羽翼",
    lightSrc: "/mitok-logo-2b.png",
    darkSrc: "/mitok-logo-2b-dark.png",
    lightFavicon: "/mitok-logo-2b.png",
    darkFavicon: "/mitok-logo-2b-dark.png",
  },
  {
    id: "3b",
    threshold: 3_000_000_000,
    badge: "3B",
    name: "星冠",
    lightSrc: "/mitok-logo-3b.png",
    darkSrc: "/mitok-logo-3b-dark.png",
    lightFavicon: "/mitok-logo-3b.png",
    darkFavicon: "/mitok-logo-3b-dark.png",
  },
];

const VALID_IDS = new Set<string>(AVATAR_MILESTONES.map((m) => m.id));

/** 规范化头像偏好值，非法值回退至 auto */
export function normalizeAvatarPreference(raw: string | null | undefined): AvatarPreference {
  if (!raw || raw === "auto") return "auto";
  return VALID_IDS.has(raw) ? (raw as AvatarMilestoneId) : "auto";
}

/** 按档位 ID 查找头像元数据，缺失时回退至默认初心版 */
export function getAvatarMilestoneMeta(id: AvatarMilestoneId): AvatarMilestoneMeta {
  return AVATAR_MILESTONES.find((m) => m.id === id) ?? AVATAR_MILESTONES[0];
}

/** 判断指定档位在当前周期用量下是否已解锁 */
export function isAvatarMilestoneUnlocked(id: AvatarMilestoneId, cycleTokens: number): boolean {
  const safeTokens = Number.isFinite(cycleTokens) && cycleTokens > 0 ? cycleTokens : 0;
  return safeTokens >= getAvatarMilestoneMeta(id).threshold;
}

/** 计算当前周期用量对应的最高已解锁里程碑档位 */
export function resolveHighestUnlockedAvatar(cycleTokens: number): AvatarMilestoneMeta {
  const safeTokens = Number.isFinite(cycleTokens) && cycleTokens > 0 ? cycleTokens : 0;
  let best = AVATAR_MILESTONES[0];
  for (const item of AVATAR_MILESTONES) {
    if (safeTokens >= item.threshold) best = item;
  }
  return best;
}

/** 结合当前周期用量与用户手动偏好解析最终生效的头像档位（未解锁时自动回落至当前最高已解锁） */
export function resolveActiveAvatarMilestone(
  cycleTokens: number,
  preference: AvatarPreference
): AvatarMilestoneMeta {
  const highest = resolveHighestUnlockedAvatar(cycleTokens);
  if (preference === "auto") return highest;
  if (isAvatarMilestoneUnlocked(preference, cycleTokens)) {
    return getAvatarMilestoneMeta(preference);
  }
  return highest;
}

/** 获取指定档位在目标明暗模式下的 Favicon 路径 */
export function getAvatarFaviconHref(
  meta: AvatarMilestoneMeta,
  resolvedMode: ResolvedThemeMode
): string {
  return resolvedMode === "dark" ? meta.darkFavicon : meta.lightFavicon;
}

/** 从 localStorage 读取用户头像偏好 */
export function readStoredAvatarPreference(): AvatarPreference {
  try {
    return normalizeAvatarPreference(window.localStorage.getItem(AVATAR_PREF_STORAGE_KEY));
  } catch {
    return "auto";
  }
}

/** 将用户头像偏好写入 localStorage */
export function writeStoredAvatarPreference(pref: AvatarPreference): void {
  try {
    window.localStorage.setItem(AVATAR_PREF_STORAGE_KEY, pref);
  } catch {
    /* 忽略受限存储异常 */
  }
}

/** 读取最近一次已知当前周期 Token 总额（用于首屏与日历页无缝衔接） */
export function readStoredCycleTokens(): number {
  try {
    const n = Number(window.localStorage.getItem(AVATAR_LAST_TOKENS_STORAGE_KEY));
    return Number.isFinite(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

/** 记录最近一次已知当前周期 Token 总额 */
export function writeStoredCycleTokens(tokens: number): void {
  if (!Number.isFinite(tokens) || tokens < 0) return;
  try {
    window.localStorage.setItem(AVATAR_LAST_TOKENS_STORAGE_KEY, String(Math.round(tokens)));
  } catch {
    /* 忽略受限存储异常 */
  }
}

/** 将当前激活头像对应的 Favicon 同步写入文档头 */
export function syncDocumentFavicon(
  meta: AvatarMilestoneMeta,
  resolvedMode: ResolvedThemeMode
): void {
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return;
  const fav = document.getElementById("mitok-favicon");
  if (fav) {
    fav.setAttribute("href", getAvatarFaviconHref(meta, resolvedMode));
  }
}

/** 头像里程碑控制器（供 BrandLogo 与 ThemeSwitcher 共享） */
export interface AvatarMilestoneController {
  cycleTokens: number; // 当前用于判定解锁的周期总 Token 数
  active: AvatarMilestoneMeta; // 当前生效的头像档位
  highestUnlocked: AvatarMilestoneMeta; // 本周期最高已解锁档位
  preference: AvatarPreference; // auto 或用户手动选择的已解锁档位
  selectTier: (id: AvatarMilestoneId) => void; // 选中某一已解锁档位（选中最高档时切回 auto 跟随）
  resetAuto: () => void; // 恢复自动跟随本周期最高已解锁档位
}

/** 周期解锁峰值缓存（跨单池/项目筛选保留全部账号合并口径，不按单个账号拆散） */
export interface MilestoneCyclePeakCache {
  key: string; // 当前周期键（仅按周期区分，不按单账号区分）
  tokens: number; // 该周期全部账号合并峰值 Token
  current7dTokens: number; // 最近观测到的当前 7d 周期全部账号合并 Token
}

/** 汇总所有账号实例在当前快照中的合并 Token（不区分单个账号，单账号场景自然退化为 totals） */
export function sumAllAccountsTokens(summary: DashboardSummaryPayload | null): number {
  if (!summary) return 0;
  const fallback = Number(summary.totals?.totalTokens);
  const safeFallback = Number.isFinite(fallback) && fallback > 0 ? fallback : 0;
  const list = Array.isArray(summary.sources)
    ? summary.sources.filter((s) => s && s.id !== "all")
    : [];
  if (list.length === 0) return safeFallback;
  const summed = list.reduce((acc, s) => {
    const val = Number(s.totalTokens);
    return acc + (Number.isFinite(val) && val > 0 ? val : 0);
  }, 0);
  return Math.max(summed, safeFallback);
}

/**
 * 职责：始终按「全部账号合并」计算当前周期的解锁 Token 口径（例如账号 A 1B + 账号 B 500M 合并计为 1.5B）；
 * 切到单个账号、单配额池或单项目筛选时不会降级，切到「全部」历史视图时仍沿用当前 7d 周期的全部账号合并用量。
 */
export function resolveMilestoneCycleTokens(
  summary: DashboardSummaryPayload | null,
  cycle: QuotaCycleMode,
  cyclePeakCache?: MilestoneCyclePeakCache,
  options?: { isFiltered?: boolean; prewarmedAllPoolsTokens?: number }
): number {
  if (!summary) return readStoredCycleTokens();
  const isFiltered = Boolean(options?.isFiltered);
  const prewarmed = Number(options?.prewarmedAllPoolsTokens) || 0;

  if (cycle === "all") {
    const cur7dFromWindow =
      (summary.quotaWindow?.available7dCycles ?? []).find((c) => c.isCurrent)?.totalTokens ?? 0;
    const safeCur7d = Number.isFinite(cur7dFromWindow) && cur7dFromWindow > 0 ? cur7dFromWindow : 0;
    return Math.max(cyclePeakCache?.current7dTokens ?? 0, readStoredCycleTokens(), safeCur7d);
  }

  const combined = Math.max(sumAllAccountsTokens(summary), prewarmed);
  if (!cyclePeakCache) return combined;

  if (!isFiltered) {
    // 处于全池全工作区视图时，全部账号汇总值即为本周期真实口径（新周期重置回零时可正常回落）
    cyclePeakCache.key = cycle;
    cyclePeakCache.tokens = combined;
    if (cycle === "7d") cyclePeakCache.current7dTokens = combined;
    return combined;
  }

  if (cyclePeakCache.key !== cycle) {
    cyclePeakCache.key = cycle;
    cyclePeakCache.tokens = combined;
  } else if (combined > cyclePeakCache.tokens) {
    cyclePeakCache.tokens = combined;
  }
  if (cycle === "7d" && cyclePeakCache.tokens > cyclePeakCache.current7dTokens) {
    cyclePeakCache.current7dTokens = cyclePeakCache.tokens;
  }
  return cyclePeakCache.tokens;
}

/**
 * 职责：管理周期用量头像里程碑的本地偏好持久化、跨标签页同步与标签页 Favicon 联动。
 * 参数：cycleTokens — 当前周期用量（0 或未传入时在日历页等场景回退到上次已知周期用量）；resolvedMode — 当前生效明暗模式；useStoredFallback — 是否在无快照时回退缓存值。
 */
export function useAvatarMilestoneState(
  cycleTokens: number,
  resolvedMode: ResolvedThemeMode,
  useStoredFallback = false
): AvatarMilestoneController {
  const [preference, setPreference] = useState<AvatarPreference>(readStoredAvatarPreference);
  const fallbackRef = useRef<number>(readStoredCycleTokens());
  const effectiveTokens =
    cycleTokens > 0 ? cycleTokens : useStoredFallback ? fallbackRef.current : 0;

  useEffect(() => {
    if (cycleTokens > 0) {
      fallbackRef.current = cycleTokens;
      writeStoredCycleTokens(cycleTokens);
    }
  }, [cycleTokens]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === AVATAR_PREF_STORAGE_KEY) {
        setPreference(normalizeAvatarPreference(event.newValue));
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const highestUnlocked = useMemo(
    () => resolveHighestUnlockedAvatar(effectiveTokens),
    [effectiveTokens]
  );
  const active = useMemo(
    () => resolveActiveAvatarMilestone(effectiveTokens, preference),
    [effectiveTokens, preference]
  );

  useEffect(() => {
    syncDocumentFavicon(active, resolvedMode);
  }, [active, resolvedMode]);

  const selectTier = useCallback(
    (id: AvatarMilestoneId) => {
      if (!isAvatarMilestoneUnlocked(id, effectiveTokens)) return;
      const next: AvatarPreference = id === highestUnlocked.id ? "auto" : id;
      setPreference(next);
      writeStoredAvatarPreference(next);
    },
    [effectiveTokens, highestUnlocked.id]
  );

  const resetAuto = useCallback(() => {
    setPreference("auto");
    writeStoredAvatarPreference("auto");
  }, []);

  return {
    cycleTokens: effectiveTokens,
    active,
    highestUnlocked,
    preference,
    selectTier,
    resetAuto,
  };
}

/** 主看板专用头像里程碑控制器（自动按全部账号合并计算当前周期解锁，并支持预热回填） */
export function useDashboardAvatarMilestone(
  summary: DashboardSummaryPayload | null,
  cycle: QuotaCycleMode,
  isFiltered: boolean,
  resolvedMode: ResolvedThemeMode
): AvatarMilestoneController & {
  ingestAllPoolsSummary: (targetCycle: QuotaCycleMode, data: DashboardSummaryPayload) => void;
} {
  const cyclePeakRef = useRef<MilestoneCyclePeakCache>({ key: "", tokens: 0, current7dTokens: 0 });
  const [prewarmed, setPrewarmed] = useState<{ cycle: string; tokens: number }>({ cycle: "", tokens: 0 });
  const tokens = resolveMilestoneCycleTokens(summary, cycle, cyclePeakRef.current, {
    isFiltered,
    prewarmedAllPoolsTokens: prewarmed.cycle === cycle ? prewarmed.tokens : 0,
  });
  const controller = useAvatarMilestoneState(tokens, resolvedMode);
  const ingestAllPoolsSummary = useCallback(
    (targetCycle: QuotaCycleMode, data: DashboardSummaryPayload) => {
      if (targetCycle === "all") return;
      setPrewarmed({ cycle: targetCycle, tokens: sumAllAccountsTokens(data) });
    },
    []
  );
  return { ...controller, ingestAllPoolsSummary };
}
