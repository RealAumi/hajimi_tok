/**
 * Input: Antigravity language_server.log 与 T3 Code 隔离实例 antigravity-acp/log/*.log / cli.log 路径及当前时间戳。
 * Output: 导出 resolveT3LogPaths、scanAntigravityHookLog 与 scanAntigravityHookLogs，支持多活跃日志聚合、兼容带/不带引号的 panic 与 failed 日志格式并精确提取报错进程启动时刻。
 * Pos: 压缩提醒 Hook 的多端运行日志采集与聚合模块（scripts/compact-hook-logs.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */

import fs from "node:fs";
import path from "node:path";

export const LOG_HEAD_BYTES = 2048; // 仅读日志首 2KB 获取当前进程启动时间戳
export const LOG_TAIL_BYTES = 128 * 1024; // 仅读日志尾 128KB 扫描近期 Hook 报错，避免全量读大日志
export const LOG_ACTIVE_WINDOW_MS = 30 * 60_000; // 日志 30 分钟内有写入视为当前活跃运行
export const TRANSIENT_TIMEOUT_WINDOW_MS = 10 * 60_000; // 偶发休眠唤醒/瞬时拥塞超时的告警静默回绿窗口（10 分钟）

const MAX_T3_LOG_FILES = 8; // 单个 T3 实例最多并发检查最新 8 份活跃 ACP 日志，覆盖多会话并发且控制 I/O
const MAX_T3_LOG_CANDIDATES = 32; // 先按文件名取最近 32 份做 stat 再按 mtime 择优，防长生命周期会话被短会话挤出
const TRANSIENT_TIMEOUT_RE = /command timed out|context deadline exceeded/i;
const LOG_NAME_TS_RE = /(\d{8}_\d{6})/;
// 兼容宿主有引号（%q）与无引号（%s）两类报错/panic 日志格式
const FAILED_RE = /(?:pre-invocation|stop)\s+hook\s+"?jsonhook__context-compact-reminder[^"\s]*"?\s+failed:\s*(.+)$/i;
const PANIC_RE = /hook\s+"?jsonhook__context-compact-reminder[^"\s]*"?\s+panicked:\s*(.+)$/i;

function isDirSafe(dirPath) {
  try { return Boolean(dirPath && fs.statSync(dirPath).isDirectory()); } catch { return false; }
}

/** 解析 Google glog 行首时间戳（如 E1201 18:55:53.747944），自动处理跨年边界 */
export function parseGlogTimestamp(line, refMs) {
  const m = /\b[IWEF](\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{6})\b/.exec(line);
  if (!m) return null;
  const year = new Date(refMs).getFullYear();
  const build = (y) =>
    new Date(y, Number(m[1]) - 1, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Math.floor(Number(m[6]) / 1000)).getTime();
  let ms = build(year);
  if (ms - refMs > 2 * 86_400_000) ms = build(year - 1);
  else if (refMs - ms > 360 * 86_400_000) ms = build(year + 1);
  return { ms, label: `${m[1]}-${m[2]} ${m[3]}:${m[4]}:${m[5]}` };
}

/**
 * 职责：定位 T3 Code 隔离实例最近写入的一批 ACP/CLI 运行日志（按 mtime 倒序，覆盖多会话并发）。
 * 参数：acpDir - T3 实例 antigravity-acp 目录；maxFiles - 最多采集的 log/*.log 数量（默认 8）。
 * 返回值：按修改时间从新到旧排序的日志路径数组。
 */
export function resolveT3LogPaths(acpDir, maxFiles = MAX_T3_LOG_FILES) {
  if (!acpDir) return [];
  const candidates = [];
  const directCliLog = path.join(acpDir, "cli.log");
  if (fs.existsSync(directCliLog)) candidates.push(directCliLog);
  const logDir = path.join(acpDir, "log");
  if (isDirSafe(logDir)) {
    try {
      const files = fs
        .readdirSync(logDir)
        .filter((name) => name.endsWith(".log"))
        .sort((a, b) => (LOG_NAME_TS_RE.exec(b)?.[1] || "").localeCompare(LOG_NAME_TS_RE.exec(a)?.[1] || "") || b.localeCompare(a))
        .slice(0, Math.max(maxFiles, MAX_T3_LOG_CANDIDATES));
      for (const f of files) candidates.push(path.join(logDir, f));
    } catch { /* 忽略无权限日志目录 */ }
  }
  const withStat = [];
  for (const p of candidates) {
    try {
      const st = fs.statSync(p);
      if (st.isFile()) withStat.push({ path: p, mtimeMs: st.mtimeMs });
    } catch { /* ignore */ }
  }
  withStat.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return withStat.slice(0, maxFiles + 1).map((x) => x.path);
}

/** 仅读单份 Antigravity / T3 ACP 日志首 2KB 与尾 128KB，提取当前进程启动时刻及 Hook 近期报错 */
export function scanAntigravityHookLog(logPath, nowMs) {
  const empty = {
    exists: false, active: false, mtimeMs: 0, serverStartedAtMs: null, errorCount: 0,
    lastErrorAt: "", lastErrorAtMs: null, lastErrorSnippet: "", allErrorsTransientTimeout: false,
  };
  if (!logPath || !fs.existsSync(logPath)) return empty;

  let fd;
  try {
    fd = fs.openSync(logPath, "r");
    const { size, mtimeMs } = fs.fstatSync(fd);
    if (size <= 0) return { ...empty, exists: true, mtimeMs };
    const active = nowMs - mtimeMs <= LOG_ACTIVE_WINDOW_MS;

    const headBuf = Buffer.allocUnsafe(Math.min(size, LOG_HEAD_BYTES));
    fs.readSync(fd, headBuf, 0, headBuf.length, 0);
    let serverStartedAtMs = null, firstHeadTs = null;
    for (const line of headBuf.toString("utf8").split(/\r?\n/)) {
      const ts = parseGlogTimestamp(line, nowMs);
      if (!ts) continue;
      if (firstHeadTs === null) firstHeadTs = ts.ms;
      if (line.includes("Starting language server process") || line.includes("Starting ACP server")) {
        serverStartedAtMs = ts.ms;
        break;
      }
    }
    if (serverStartedAtMs === null) serverStartedAtMs = firstHeadTs;

    const tailStart = Math.max(0, size - LOG_TAIL_BYTES);
    const tailBuf = Buffer.allocUnsafe(size - tailStart);
    fs.readSync(fd, tailBuf, 0, tailBuf.length, tailStart);
    const tailLines = tailBuf.toString("utf8").split(/\r?\n/);

    let failedCount = 0, nonTimeoutFailedCount = 0, panicCount = 0;
    let lastFailedAt = "", lastFailedAtMs = null, lastFailedSnippet = "";
    let lastPanicAt = "", lastPanicAtMs = null, lastPanicSnippet = "";

    for (let i = tailStart > 0 ? 1 : 0; i < tailLines.length; i += 1) {
      const line = tailLines[i];
      if (!line.includes("jsonhook__context-compact-reminder")) continue;
      const failedMatch = FAILED_RE.exec(line);
      if (failedMatch) {
        failedCount += 1;
        const ts = parseGlogTimestamp(line, nowMs);
        if (ts) { lastFailedAt = ts.label; lastFailedAtMs = ts.ms; }
        let snippet = failedMatch[1].trim();
        const nextLine = (tailLines[i + 1] || "").trim();
        if (nextLine.startsWith("Error:")) snippet = nextLine;
        if (!TRANSIENT_TIMEOUT_RE.test(snippet)) nonTimeoutFailedCount += 1;
        lastFailedSnippet = snippet.slice(0, 140);
        continue;
      }
      const panicMatch = PANIC_RE.exec(line);
      if (panicMatch) {
        panicCount += 1;
        const ts = parseGlogTimestamp(line, nowMs);
        if (ts) { lastPanicAt = ts.label; lastPanicAtMs = ts.ms; }
        lastPanicSnippet = panicMatch[1].trim().slice(0, 140);
      }
    }

    // 宿主同一秒内 panic+failed 成对打印时不重复计数；若存在晚于最后一次 failed 的独立 panic，优先报告该 panic
    const standaloneLaterPanic =
      panicCount > 0 && lastPanicAtMs !== null && (lastFailedAtMs === null || lastPanicAtMs > lastFailedAtMs + 1000);
    const useFailed = failedCount > 0 && !standaloneLaterPanic;
    return {
      exists: true, active, mtimeMs, serverStartedAtMs,
      errorCount: standaloneLaterPanic ? failedCount + 1 : useFailed ? failedCount : panicCount,
      lastErrorAt: useFailed ? lastFailedAt : lastPanicAt,
      lastErrorAtMs: useFailed ? lastFailedAtMs : lastPanicAtMs,
      lastErrorSnippet: useFailed ? lastFailedSnippet : lastPanicSnippet,
      allErrorsTransientTimeout: panicCount === 0 && failedCount > 0 && nonTimeoutFailedCount === 0,
    };
  } catch {
    return empty;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

/**
 * 职责：聚合同一目标下多份活跃日志文件（如 T3 Code 多会话并发产生的多份 acp-server-*.log）的报错与启动时间。
 * 思路：仅统计 30 分钟活跃窗口内的日志；若任一活跃日志报错，汇总错误次数、取最新报错摘要，并以报错日志中最晚的进程启动时刻作为 needsRestart 判定基准。
 * 参数：logPathsInput - 单个日志路径或日志路径数组；nowMs - 当前毫秒时间戳。
 * 返回值：与 scanAntigravityHookLog 同构的聚合结果。
 */
export function scanAntigravityHookLogs(logPathsInput, nowMs) {
  const empty = {
    exists: false, active: false, mtimeMs: 0, serverStartedAtMs: null, errorCount: 0,
    lastErrorAt: "", lastErrorAtMs: null, lastErrorSnippet: "", allErrorsTransientTimeout: false,
  };
  const paths = [...new Set((Array.isArray(logPathsInput) ? logPathsInput : [logPathsInput]).filter((p) => typeof p === "string" && p))];
  if (paths.length === 0) return empty;
  if (paths.length === 1) return scanAntigravityHookLog(paths[0], nowMs);

  const scanned = paths.map((p) => scanAntigravityHookLog(p, nowMs)).filter((s) => s.exists);
  if (scanned.length === 0) return empty;

  const activeLogs = scanned.filter((s) => s.active);
  if (activeLogs.length === 0) {
    scanned.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return scanned[0];
  }

  const errorLogs = activeLogs.filter((s) => s.errorCount > 0);
  if (errorLogs.length === 0) {
    activeLogs.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return activeLogs[0];
  }

  // 过滤已超过 10 分钟静默回绿窗口的纯偶发超时日志，避免过期超时污染其他会话的真实报错或 needsRestart 判定
  const isExpiredTransient = (s) =>
    s.allErrorsTransientTimeout && s.lastErrorAtMs !== null && nowMs - s.lastErrorAtMs > TRANSIENT_TIMEOUT_WINDOW_MS;
  const liveErrorLogs = errorLogs.filter((s) => !isExpiredTransient(s));
  const targetLogs = liveErrorLogs.length > 0 ? liveErrorLogs : errorLogs;

  const totalErrorCount = targetLogs.reduce((sum, s) => sum + s.errorCount, 0);
  const latestErrLog = [...targetLogs].sort((a, b) => (b.lastErrorAtMs ?? -1) - (a.lastErrorAtMs ?? -1) || b.mtimeMs - a.mtimeMs)[0];
  const errStarts = targetLogs.map((s) => s.serverStartedAtMs).filter((ms) => typeof ms === "number");
  const maxErrServerStartedAtMs = errStarts.length > 0 ? Math.max(...errStarts) : latestErrLog.serverStartedAtMs;

  return {
    exists: true,
    active: true,
    mtimeMs: Math.max(...activeLogs.map((s) => s.mtimeMs)),
    serverStartedAtMs: maxErrServerStartedAtMs,
    errorCount: totalErrorCount,
    lastErrorAt: latestErrLog.lastErrorAt,
    lastErrorAtMs: latestErrLog.lastErrorAtMs,
    lastErrorSnippet: latestErrLog.lastErrorSnippet,
    allErrorsTransientTimeout: targetLogs.every((s) => s.allErrorsTransientTimeout),
  };
}
