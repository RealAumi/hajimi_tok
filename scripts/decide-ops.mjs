/**
 * Input: Node 22 内置 child_process/fs/os/path/url、可选本机 decide/decide-watchdog/decide-diff/decide-ui 工具与本地 127.0.0.1:4318 只读看板接口。
 * Output: 导出 resolveOptionalBin、buildMetricAnomalyEvidence、runFailOpenCommand 及 CLI 子命令 watchdog / diff / ui / anomaly（全部失败自动降级，零硬编码个人路径）。
 * Pos: MiTok 可选 Decisions 运维巡检、改码风险分诊、UI 截图视觉验收与指标异常归因轻量包装层（scripts/decide-ops.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_LOCAL_BASE = "http://127.0.0.1:4318";
const DEFAULT_TIMEOUT_MS = 25_000;

/** 按环境变量 -> PATH -> ~/.local/bin 顺序查找可选外部 CLI，未安装返回 null */
export function resolveOptionalBin(
  binName,
  {
    binDir = process.env.MITOK_DECIDE_BIN_DIR || "",
    pathEnv = process.env.PATH || "",
    homeDir = os.homedir(),
  } = {}
) {
  const candidates = [];
  if (binDir) candidates.push(path.join(binDir, binName));
  for (const dir of String(pathEnv || "").split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, binName));
  }
  if (homeDir) candidates.push(path.join(homeDir, ".local", "bin", binName));

  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      /* 继续探测下一路径 */
    }
  }
  return null;
}

/** 从 /api/health 与 /api/summary 提取严格脱敏的聚合指标与确定性异常标记（绝不携带对话标题、提示词或本机路径） */
export function buildMetricAnomalyEvidence({ health = null, summary = null, customInput = "" } = {}) {
  const flags = [];
  const totals = summary?.totals || {};
  const prev = summary?.prevCycleComparison || null;
  const qw = summary?.quotaWindow || {};
  const peers = Array.isArray(summary?.peerStatuses) ? summary.peerStatuses : [];
  const warnings = Array.isArray(health?.warnings) ? health.warnings : [];

  if (health && health.exists === false) flags.push("data_dir_missing");
  if (health && health.summaryDbAvailable === false) flags.push("summary_db_unavailable");
  if (warnings.length > 0) flags.push(`health_warnings:${warnings.length}`);

  const promptTokens = (Number(totals.inputTokens) || 0) + (Number(totals.cacheReadTokens) || 0);
  const cacheHitRate = Number(totals.cacheHitRate);
  if (promptTokens >= 50_000 && Number.isFinite(cacheHitRate) && cacheHitRate < 0.6) {
    flags.push(`low_cache_hit:${(cacheHitRate * 100).toFixed(1)}%`);
  }
  if (prev && Number.isFinite(Number(prev.tokenDeltaPct)) && Math.abs(Number(prev.tokenDeltaPct)) >= 200) {
    flags.push(`wow_token_swing:${Math.round(Number(prev.tokenDeltaPct))}%`);
  }
  for (const p of peers) {
    if (p?.status === "offline") flags.push(`peer_offline:${String(p.peerId || "peer").slice(0, 24)}`);
  }

  const lines = [
    "MiTok Telemetry Snapshot (sanitized aggregates only):",
    `- cycle: ${qw.mode || "7d"} (${qw.windowStart || "n/a"} ~ ${qw.windowEnd || "n/a"})`,
    `- totals: calls=${Number(totals.callCount) || 0}, convs=${Number(totals.conversationCount) || 0}, totalTokens=${Number(totals.totalTokens) || 0}, costUsd=${(Number(totals.estimatedCostUsd) || 0).toFixed(2)}, cacheHitRate=${Number.isFinite(cacheHitRate) ? (cacheHitRate * 100).toFixed(1) + "%" : "n/a"}`,
  ];
  if (prev) {
    lines.push(
      `- prevCycleComparison: tokenDeltaPct=${prev.tokenDeltaPct ?? "n/a"}, costDeltaPct=${prev.costDeltaPct ?? "n/a"}, cacheHitRateDeltaPp=${prev.cacheHitRateDeltaPp ?? "n/a"}`
    );
  }
  if (summary?.liveQuota && typeof summary.liveQuota === "object") {
    const qParts = Object.entries(summary.liveQuota).map(
      ([pool, v]) => `${pool}=${v?.remainingPct ?? "?"}% (reset=${v?.resetTime || "?"})`
    );
    if (qParts.length > 0) lines.push(`- liveQuota: ${qParts.join(", ")}`);
  }
  if (peers.length > 0) {
    lines.push(`- peers: ${peers.map((p) => `${p.peerId}:${p.status}`).join(", ")}`);
  }
  if (health) {
    lines.push(
      `- health: exists=${Boolean(health.exists)}, summaryDb=${Boolean(health.summaryDbAvailable)}, sqliteMode=${health.sqliteReadMode || "unknown"}, warnings=${warnings.length}`
    );
  }
  lines.push(`- localFlags: ${flags.length > 0 ? flags.join(", ") : "none"}`);
  if (customInput) lines.push(`- note: ${String(customInput).trim()}`);

  return { flags, evidenceText: lines.join("\n") };
}

/** 运行可选 CLI 并在缺失/超时/启动失败（及 failOpenOnNonZero=true 时的非零退出）自动降级为 exit 0 */
export function runFailOpenCommand(
  binPath,
  args,
  { binLabel = "decide", timeoutMs = DEFAULT_TIMEOUT_MS, failOpenOnNonZero = false, spawnImpl = spawnSync } = {}
) {
  if (!binPath) {
    console.log(`[mitok-decide] skipped: ${binLabel} not installed (fail-open)`);
    return { ok: true, degraded: true, reason: "not_installed", exitCode: 0 };
  }
  const res = spawnImpl(binPath, args, { stdio: "inherit", timeout: timeoutMs });
  if (res?.error) {
    const code = res.error.code || res.error.message || "spawn_error";
    console.log(`[mitok-decide] degraded (${binLabel}: ${code}), continuing without blocking`);
    return { ok: true, degraded: true, reason: String(code), exitCode: 0 };
  }
  const status = typeof res?.status === "number" ? res.status : 0;
  if (status !== 0 && failOpenOnNonZero) {
    console.log(`[mitok-decide] degraded (${binLabel} exited ${status}), local result preserved`);
    return { ok: true, degraded: true, reason: `exit_${status}`, exitCode: 0 };
  }
  return { ok: status === 0, degraded: false, reason: status === 0 ? "ok" : `exit_${status}`, exitCode: status };
}

function parseFlagValue(args, flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : "";
}

async function fetchJsonSafe(url, timeoutMs = 4000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function runAnomalyCheck(restArgs) {
  const baseUrl = (parseFlagValue(restArgs, "--base-url") || process.env.MITOK_LOCAL_URL || DEFAULT_LOCAL_BASE).replace(/\/+$/, "");
  const cycle = parseFlagValue(restArgs, "--cycle") || "7d";
  const model = parseFlagValue(restArgs, "--model") || "";
  const source = parseFlagValue(restArgs, "--source") || "all";
  const customInput = parseFlagValue(restArgs, "--input") || "";
  const noAi = restArgs.includes("--no-ai");

  const params = new URLSearchParams({ source, cycle, nodeLimit: "60" });
  if (model) params.set("model", model);
  const [health, summary] = await Promise.all([
    fetchJsonSafe(`${baseUrl}/api/health`),
    fetchJsonSafe(`${baseUrl}/api/summary?${params.toString()}`),
  ]);

  if (!health && !summary && !customInput) {
    console.log(`[mitok-decide] local MiTok API (${baseUrl}) unreachable; skipped anomaly check (fail-open)`);
    return 0;
  }

  const { flags, evidenceText } = buildMetricAnomalyEvidence({ health, summary, customInput });
  console.log(`[mitok-anomaly] flags=${flags.length > 0 ? flags.join(",") : "none"}`);
  if (noAi) {
    console.log(evidenceText);
    return 0;
  }
  const decideBin = resolveOptionalBin("decide");
  const outcome = runFailOpenCommand(
    decideBin,
    ["--preset", "metric_anomaly", "--input", evidenceText],
    { binLabel: "decide", timeoutMs: 25_000, failOpenOnNonZero: true }
  );
  return outcome.exitCode;
}

function buildDiffArgs(restArgs) {
  const filtered = [];
  let hasFastFlag = false;
  let disableFast = false;
  let hasPositionalRepo = false;
  for (let i = 0; i < restArgs.length; i += 1) {
    const tok = restArgs[i];
    if (tok === "--no-fast") {
      disableFast = true;
      continue;
    }
    if (tok === "--fast") hasFastFlag = true;
    if ((tok === "--base" || tok === "--timeout") && i + 1 < restArgs.length) {
      filtered.push(tok, restArgs[i + 1]);
      i += 1;
      continue;
    }
    if (!tok.startsWith("-")) hasPositionalRepo = true;
    filtered.push(tok);
  }
  const args = [];
  if (!hasPositionalRepo) args.push(".");
  if (!hasFastFlag && !disableFast) args.push("--fast");
  return [...args, ...filtered];
}

export async function main(argv = process.argv.slice(2)) {
  const [cmd = "watchdog", ...rest] = argv;
  if (cmd === "watchdog") {
    const bin = resolveOptionalBin("decide-watchdog");
    return runFailOpenCommand(bin, rest, { binLabel: "decide-watchdog" }).exitCode;
  }
  if (cmd === "diff") {
    const bin = resolveOptionalBin("decide-diff");
    return runFailOpenCommand(bin, buildDiffArgs(rest), { binLabel: "decide-diff" }).exitCode;
  }
  if (cmd === "ui") {
    if (rest.length === 0) {
      console.log("Usage: npm run qa:ui -- <screenshot1.png> [screenshot2.png ...]");
      return 0;
    }
    const bin = resolveOptionalBin("decide-ui");
    return runFailOpenCommand(bin, rest, { binLabel: "decide-ui", timeoutMs: 35_000 }).exitCode;
  }
  if (cmd === "anomaly") {
    return runAnomalyCheck(rest);
  }
  console.log("Usage: node scripts/decide-ops.mjs <watchdog|diff|ui|anomaly> [args...]");
  return 0;
}

function isDirectRun(metaUrl, argv1 = process.argv[1]) {
  if (typeof argv1 !== "string" || !argv1) return false;
  try {
    return pathToFileURL(fs.realpathSync(fileURLToPath(metaUrl))).href === pathToFileURL(fs.realpathSync(path.resolve(argv1))).href;
  } catch {
    return pathToFileURL(path.resolve(argv1)).href === metaUrl;
  }
}

if (isDirectRun(import.meta.url, process.argv[1])) {
  const code = await main(process.argv.slice(2));
  process.exitCode = code;
}
