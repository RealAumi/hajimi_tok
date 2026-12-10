/**
 * Input: node:fs、node:http、node:path、node:url 与 ../src/types/telemetry 的 CompactHookHealth 类型，动态加载仓库 scripts/compact-reminder-hook.mjs。
 * Output: 导出 createCompactHookController（体检 10s 缓存、一键修复、静默关闭与阈值保存）及 handleCompactHookHttpRoute（/api/hook/compact/{status,repair,disable,config} 路由处理）。
 * Pos: 服务端上下文压缩提醒 Hook 控制器与 HTTP 子路由层（server/compactHook.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */

import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { pathToFileURL, type URL } from "node:url";
import type { CompactHookHealth } from "../src/types/telemetry";

/** 一键修复/关闭压缩提醒 Hook 返回载荷 */
export interface CompactHookRepairOutcome extends CompactHookHealth {
  repaired: boolean;
  message: string;
}

/** 更新压缩提醒阈值返回载荷 */
export interface CompactHookConfigOutcome extends CompactHookHealth {
  saved: boolean;
  lockedByEnv?: boolean;
  message: string;
}

/** HTTP 路由所需的压缩提醒 Hook 回调集合 */
export interface CompactHookRouteHandlers {
  getCompactHookHealth?: (force?: boolean) => Promise<CompactHookHealth> | CompactHookHealth;
  repairCompactHook?: () => Promise<CompactHookRepairOutcome> | CompactHookRepairOutcome;
  disableCompactHook?: () => Promise<CompactHookRepairOutcome> | CompactHookRepairOutcome;
  setCompactHookThreshold?: (
    threshold: number | string,
    unit?: "auto" | "k" | "tokens",
  ) => Promise<CompactHookConfigOutcome> | CompactHookConfigOutcome;
}

/** 创建基于仓库 scripts/compact-reminder-hook.mjs 的压缩提醒 Hook 体检（10s 缓存）、修复与阈值配置控制器。 */
export function createCompactHookController(
  repoRoot: string,
  hookOptions?: { configPath?: string; homeDir?: string },
): Required<CompactHookRouteHandlers> {
  type HookMod = {
    inspectCompactReminderHookHealth: (opts?: Record<string, unknown>) => CompactHookHealth;
    installCompactReminderHook: (opts?: Record<string, unknown>) => { installed: boolean; reason: string };
    disableCompactReminderHook: (opts?: Record<string, unknown>) => { disabled: boolean; reason: string };
    setCompactReminderThreshold?: (raw: number | string, opts?: Record<string, unknown>) => { saved: boolean; lockedByEnv?: boolean; reason: string };
  };
  const hookScript = path.join(repoRoot, "scripts", "compact-reminder-hook.mjs");
  const unavailable = (): CompactHookHealth => ({
    status: "unavailable",
    summary: "未检测到压缩提醒 Hook 脚本",
    detail: "未找到仓库内 scripts/compact-reminder-hook.mjs。",
    canRepair: false,
    needsRestart: false,
    checkedAt: new Date().toISOString(),
    recentErrorCount: 0,
  });
  let modPromise: Promise<HookMod> | null = null;
  let cached: { at: number; value: CompactHookHealth } | null = null;
  const load = () => (modPromise ??= import(pathToFileURL(hookScript).href) as Promise<HookMod>);
  const runMutation = async (mutate: (mod: HookMod) => { ok: boolean; reason: string }) => {
    if (!fs.existsSync(hookScript)) return { ...unavailable(), repaired: false, message: "仓库脚本缺失" };
    const mod = await load();
    const res = mutate(mod);
    const value = mod.inspectCompactReminderHookHealth(hookOptions);
    cached = { at: Date.now(), value };
    return { ...value, repaired: res.ok, message: res.reason };
  };
  return {
    getCompactHookHealth: async (force = false) => {
      if (!fs.existsSync(hookScript)) return unavailable();
      if (!force && cached && Date.now() - cached.at < 10_000) return cached.value;
      const value = (await load()).inspectCompactReminderHookHealth(hookOptions);
      cached = { at: Date.now(), value };
      return value;
    },
    repairCompactHook: () => runMutation((mod) => {
      const r = mod.installCompactReminderHook({ ...hookOptions, auto: false });
      return { ok: r.installed, reason: r.reason };
    }),
    disableCompactHook: () => runMutation((mod) => {
      const r = mod.disableCompactReminderHook(hookOptions);
      return { ok: r.disabled, reason: r.reason };
    }),
    setCompactHookThreshold: async (threshold: number | string, unit: "auto" | "k" | "tokens" = "auto") => {
      if (!fs.existsSync(hookScript)) return { ...unavailable(), saved: false, message: "仓库脚本缺失" };
      const mod = await load();
      if (typeof mod.setCompactReminderThreshold !== "function") {
        const value = mod.inspectCompactReminderHookHealth(hookOptions);
        return { ...value, saved: false, message: "当前版本 Hook 脚本不支持阈值配置" };
      }
      const res = mod.setCompactReminderThreshold(threshold, { ...hookOptions, unit });
      const value = mod.inspectCompactReminderHookHealth(hookOptions);
      cached = { at: Date.now(), value };
      return { ...value, saved: res.saved, ...(res.lockedByEnv ? { lockedByEnv: true } : {}), message: res.reason };
    },
  };
}

/**
 * 职责：处理 /api/hook/compact/{status,repair,disable,config} HTTP 子路由。
 * 参数：req/url、handlers 回调集、readJsonBody 与 replyJson 响应函数。
 * 返回值：命中并完成响应返回 true，否则返回 false 交由后续路由继续匹配。
 */
export async function handleCompactHookHttpRoute(
  req: http.IncomingMessage,
  url: URL,
  handlers: CompactHookRouteHandlers | undefined,
  readJsonBody: (req: http.IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown>>,
  replyJson: (statusCode: number, payload: unknown) => void,
): Promise<boolean> {
  const { pathname } = url;
  if (pathname === "/api/hook/compact/status" && req.method === "GET") {
    if (!handlers?.getCompactHookHealth) { replyJson(404, { error: "Compact hook status unavailable" }); return true; }
    const force = url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true";
    replyJson(200, await handlers.getCompactHookHealth(force));
    return true;
  }
  if ((pathname === "/api/hook/compact/repair" || pathname === "/api/hook/compact/disable") && req.method === "POST") {
    const isDisable = pathname.endsWith("/disable");
    const fn = isDisable ? handlers?.disableCompactHook : handlers?.repairCompactHook;
    if (!fn) { replyJson(501, { error: `当前环境不支持一键${isDisable ? "关闭" : "修复"}压缩提醒 Hook` }); return true; }
    const outcome = await fn();
    replyJson(outcome.repaired ? 200 : 409, outcome);
    return true;
  }
  if (pathname === "/api/hook/compact/config" && req.method === "POST") {
    if (!handlers?.setCompactHookThreshold) { replyJson(501, { error: "当前环境不支持修改压缩提醒阈值" }); return true; }
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req, 4096);
    } catch {
      replyJson(400, { error: "Invalid JSON body" });
      return true;
    }
    const hasK = body.thresholdK !== undefined;
    const hasTokens = body.thresholdTokens !== undefined;
    const raw = hasK ? body.thresholdK : hasTokens ? body.thresholdTokens : body.threshold;
    const unit = hasK ? "k" : hasTokens ? "tokens" : "auto";
    if (typeof raw !== "number" && typeof raw !== "string") {
      replyJson(400, { error: "请提供合法的 thresholdK 或 thresholdTokens 数值（150K~480K）" });
      return true;
    }
    const outcome = await handlers.setCompactHookThreshold(raw, unit);
    replyJson(outcome.saved ? 200 : outcome.lockedByEnv ? 409 : 400, outcome);
    return true;
  }
  return false;
}
