/**
 * Input: node:child_process、../src/types/telemetry 领域类型与环境变量（MITOK_QUOTA_ALERT_PCT、MITOK_ALERT_WEBHOOK、MITOK_ALERT_DESKTOP）。
 * Output: 导出 parseQuotaAlertConfig、evaluateQuotaAlerts、dispatchQuotaAlert 与 startQuotaAlertLoop，提供完全可选、默认静默且带 6 小时冷却防骚扰的低配额告警能力。
 * Pos: 服务端可选周配额阈值预警模块（server/quotaAlert.ts），仅在显式配置环境变量时触发本地桌面通知或 Webhook。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { execFile } from "node:child_process";
import type { DataSourceInfo, TelemetryProvider } from "../src/types/telemetry";

/** 配额预警配置项 */
export interface QuotaAlertConfig {
  enabled: boolean; // 显式配置阈值或 Webhook 时才启用
  thresholdPct: number; // 周剩余低于等于该百分比时告警（默认 20）
  webhookUrl: string; // 可选 HTTP/HTTPS Webhook URL
  desktopNotify: boolean; // macOS 是否弹出原生系统通知（默认 true，可用 MITOK_ALERT_DESKTOP=0 关闭）
  cooldownMs: number; // 同账号同池同重置周期内的告警冷却时长（默认 6 小时）
}

/** 单条命中阈值的告警事件 */
export interface QuotaAlertEvent {
  dedupKey: string; // 去重键（sourceId|pool|resetTime）
  sourceId: string;
  sourceLabel: string;
  pool: "gemini" | "claude";
  remainingPct: number;
  resetTime: string;
  thresholdPct: number;
  message: string;
}

const DEFAULT_COOLDOWN_MS = 6 * 3_600_000;
const CHECK_INTERVAL_MS = 10 * 60_000;

/** 从环境变量解析配额阈值告警配置（未配置任何告警开关时默认关闭） */
export function parseQuotaAlertConfig(env: NodeJS.ProcessEnv = process.env): QuotaAlertConfig {
  const rawPct = String(env.MITOK_QUOTA_ALERT_PCT || "").trim();
  const webhookUrl = String(env.MITOK_ALERT_WEBHOOK || "").trim();
  const parsedPct = rawPct ? Number(rawPct) : NaN;
  const hasValidPct = Number.isFinite(parsedPct) && parsedPct > 0 && parsedPct <= 95;
  const hasValidWebhook = /^https?:\/\//i.test(webhookUrl);
  const enabled = hasValidPct || hasValidWebhook;
  const thresholdPct = hasValidPct ? parsedPct : 20;
  const desktopNotify = env.MITOK_ALERT_DESKTOP !== "0";
  const rawCool = Number(env.MITOK_ALERT_COOLDOWN_MIN);
  const cooldownMs =
    Number.isFinite(rawCool) && rawCool >= 5 && rawCool <= 1440 ? rawCool * 60_000 : DEFAULT_COOLDOWN_MS;
  return { enabled, thresholdPct, webhookUrl: hasValidWebhook ? webhookUrl : "", desktopNotify, cooldownMs };
}

/** 扫描当前全部数据源周剩余配额，筛选命中阈值且不在冷却期的告警事件 */
export function evaluateQuotaAlerts(
  sources: DataSourceInfo[],
  config: QuotaAlertConfig,
  lastSentByKey: Map<string, number>,
  nowMs = Date.now()
): QuotaAlertEvent[] {
  if (!config.enabled) return [];
  const events: QuotaAlertEvent[] = [];
  for (const src of sources) {
    const wq = src.weeklyQuota;
    if (!wq) continue;
    for (const pool of ["gemini", "claude"] as const) {
      const badge = wq[pool];
      if (!badge || !Number.isFinite(badge.remainingPct)) continue;
      if (badge.remainingPct > config.thresholdPct) continue;
      const resetTime = badge.resetTime || "active";
      const dedupKey = `${src.id}|${pool}|${resetTime}`;
      const prevSent = lastSentByKey.get(dedupKey) ?? 0;
      if (prevSent > 0 && nowMs - prevSent < config.cooldownMs) continue;
      const poolLabel = pool === "gemini" ? "Gemini" : "Claude";
      const pctText = `${Math.max(0, Math.min(100, badge.remainingPct)).toFixed(1).replace(/\.0$/, "")}%`;
      events.push({
        dedupKey,
        sourceId: src.id,
        sourceLabel: src.label,
        pool,
        remainingPct: badge.remainingPct,
        resetTime: badge.resetTime || "",
        thresholdPct: config.thresholdPct,
        message: `${src.label} · ${poolLabel} 周配额剩余 ${pctText}（阈值 ${config.thresholdPct}%）`,
      });
    }
  }
  return events;
}

/** 派发单条配额告警至可选 macOS 系统通知与 Webhook（永不抛异常中断主服务） */
export async function dispatchQuotaAlert(
  event: QuotaAlertEvent,
  config: QuotaAlertConfig,
  deps?: {
    platform?: NodeJS.Platform;
    sendDesktop?: (title: string, body: string) => void;
    fetchImpl?: typeof fetch;
  }
): Promise<void> {
  const platform = deps?.platform ?? process.platform;
  if (config.desktopNotify && platform === "darwin") {
    const notify =
      deps?.sendDesktop ??
      ((title: string, body: string) => {
        const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        execFile("osascript", ["-e", `display notification "${esc(body)}" with title "${esc(title)}"`], { timeout: 5000 }, () => undefined);
      });
    try {
      notify("MiTok 配额预警", event.message);
    } catch { /* ignore */ }
  }
  if (config.webhookUrl) {
    const doFetch = deps?.fetchImpl ?? fetch;
    try {
      await doFetch(config.webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ event: "mitok.quota.low", timestamp: new Date().toISOString(), ...event }),
        signal: AbortSignal.timeout(8_000),
      });
    } catch { /* 告警回调失败不影响主进程 */ }
  }
}

/** 启动可选后台低配额预警轮询（未显式配置环境变量时返回空清理函数，零后台开销） */
export function startQuotaAlertLoop(provider: TelemetryProvider, env: NodeJS.ProcessEnv = process.env): () => void {
  const config = parseQuotaAlertConfig(env);
  if (!config.enabled) return () => undefined;
  const lastSentByKey = new Map<string, number>();
  let disposed = false;
  const runOnce = () => {
    if (disposed) return;
    try {
      const sources = provider.getSources?.() ?? [];
      const nowMs = Date.now();
      const events = evaluateQuotaAlerts(sources, config, lastSentByKey, nowMs);
      for (const ev of events) {
        lastSentByKey.set(ev.dedupKey, nowMs);
        void dispatchQuotaAlert(ev, config);
      }
    } catch { /* ignore */ }
  };
  const initTimer = setTimeout(runOnce, 30_000);
  const pollTimer = setInterval(runOnce, CHECK_INTERVAL_MS);
  initTimer.unref();
  pollTimer.unref();
  return () => {
    disposed = true;
    clearTimeout(initTimer);
    clearInterval(pollTimer);
  };
}
