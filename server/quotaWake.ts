/**
 * Input: node:fs 与 ./app 的 LiveQuotaRefreshOutcome 类型。
 * Output: 导出 getLatestQuotaFileMtimeMs 与 createWakeQuotaRefresher，实现「新消耗触发（5m 冷却）+ 浏览器长空闲唤醒（30m 陈旧阈值）」的非阻塞官方配额自动刷新，快速感知官方提前重置且夜间空闲零请求。
 * Pos: 服务端按需唤醒配额刷新控制器（server/quotaWake.ts），衔接 HTTP /api/summary 与 agy 官方周剩刷新器。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import type { LiveQuotaRefreshOutcome } from "./app";

/** 读取一组 live-quota.json 文件中的最新修改时间戳（毫秒，无有效文件返回 0） */
export function getLatestQuotaFileMtimeMs(paths: string[]): number {
  let latest = 0;
  for (const p of paths) {
    if (!p) continue;
    try {
      const m = fs.statSync(p).mtimeMs;
      if (Number.isFinite(m) && m > latest) latest = m;
    } catch { /* 忽略不存在或瞬态不可读文件 */ }
  }
  return latest;
}

/** 唤醒式配额刷新器依赖注入项 */
export interface WakeQuotaRefresherOptions {
  getLatestQuotaMtimeMs: () => number; // 获取当前 live-quota.json 最新更新时间
  getUsageSig: () => string; // 获取当前消费总量轻量指纹（来自已计算的 summary）
  triggerRefresh: () => Promise<LiveQuotaRefreshOutcome>; // 异步触发官方 agy models 刷新
  usageStaleMs?: number; // 产生新消耗后，距上次刷新超过该时长即立刻补刷（默认 5 分钟）
  browserStaleMs?: number; // 浏览器打开看板时，距上次刷新超过该时长即立刻补刷（默认 30 分钟）
  cooldownMs?: number; // 两次唤醒刷新之间的最小冷却间隔（默认 5 分钟）
  now?: () => number;
}

/** 创建带单飞与冷却保护的非阻塞唤醒配额刷新器（夜间无新消耗且无浏览器访问时零请求） */
export function createWakeQuotaRefresher(opts: WakeQuotaRefresherOptions) {
  const usageStaleMs = opts.usageStaleMs ?? 5 * 60_000;
  const browserStaleMs = opts.browserStaleMs ?? 30 * 60_000;
  const cooldownMs = opts.cooldownMs ?? 5 * 60_000;
  const now = opts.now ?? Date.now;

  let initialized = false;
  let lastUsageSig = "";
  let lastWakeAttemptAt = 0;
  let inFlight = false;

  return {
    /** 在 /api/summary 返回响应后非阻塞检查是否需要后台补刷官方配额，返回是否已触发 */
    maybeWake(ctx: { isBrowser: boolean; usageSig?: string; onRefreshed?: () => void }): boolean {
      const curNow = now();
      const curSig = ctx.usageSig ?? opts.getUsageSig();
      const usageChanged = initialized && Boolean(curSig) && curSig !== lastUsageSig;
      if (!initialized && curSig) {
        initialized = true;
        lastUsageSig = curSig;
      }
      if (inFlight) return false;
      if (lastWakeAttemptAt > 0 && curNow - lastWakeAttemptAt < cooldownMs) return false;

      const latestMtime = opts.getLatestQuotaMtimeMs();
      const quotaAgeMs = latestMtime > 0 ? Math.max(0, curNow - latestMtime) : Number.POSITIVE_INFINITY;
      const shouldWakeByUsage = usageChanged && quotaAgeMs >= usageStaleMs;
      const shouldWakeByBrowser = ctx.isBrowser && quotaAgeMs >= browserStaleMs;
      if (!shouldWakeByUsage && !shouldWakeByBrowser) return false;

      if (curSig) lastUsageSig = curSig;
      lastWakeAttemptAt = curNow;
      inFlight = true;
      void Promise.resolve()
        .then(() => opts.triggerRefresh())
        .then((outcome) => {
          if (outcome?.ok) ctx.onRefreshed?.();
        })
        .catch(() => { /* 静默吞掉后台刷新异常 */ })
        .finally(() => {
          inFlight = false;
        });
      return true;
    },
  };
}
