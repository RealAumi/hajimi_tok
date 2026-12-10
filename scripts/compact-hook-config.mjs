/**
 * Input: 本地 ~/.hamiji-sta/compact-hook-config.json、环境变量 MITOK_COMPACT_THRESHOLD_K 与 Hook 运行时/体检目标路径。
 * Output: 导出上下文压缩提醒阈值解析/保存（支持 150K~480K 可配置、读写共用环境变量有效性校验与动态周期回落重置线）及按原生/T3 实例隔离的防符号链接覆盖 last-ok 心跳工具。
 * Pos: 上下文压缩提醒 Hook 的阈值配置与分端心跳辅助模块（scripts/compact-hook-config.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_THRESHOLD_K = 400; // 默认提醒水位（K）
export const DEFAULT_THRESHOLD_TOKENS = DEFAULT_THRESHOLD_K * 1000; // 默认提醒水位（400K）
export const MIN_THRESHOLD_K = 150; // 允许设置的最低阈值（150K）
export const MAX_THRESHOLD_K = 480; // 允许设置的最高阈值（480K，低于 512K 硬上限）
export const THRESHOLD_PRESETS_K = [250, 300, 350, 400]; // 推荐预设阈值档位（K）
export const DEFAULT_CONFIG_PATH = path.join(os.homedir(), ".hamiji-sta", "compact-hook-config.json");
export const DEFAULT_LAST_OK_PATH = path.join(os.homedir(), ".hamiji-sta", "compact-hook-last-ok");

/** 将任意路径中的 T3 Code 实例目录名提取为稳定短标识（如 providers/antigravity/<hash>/... -> <hash16>） */
export function extractT3ProfileSlug(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return null;
  const normalized = filePath.replaceAll("\\", "/");
  const m = /(?:^|\/)providers\/antigravity\/([^/]+)(?:\/|$)/i.exec(normalized);
  if (!m || !m[1]) return null;
  const slug = m[1].replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 16);
  return slug || null;
}

/**
 * 职责：解析用户或配置传入的阈值（unit="auto" 支持 K 单位如 300/"300K" 或 token 数如 300000；unit="k"/"tokens" 严格按对应单位校验）。
 * 参数：raw - 原始数值或字符串；options - strict（超范围拒收或钳制）、unit（"auto" | "k" | "tokens"）。
 * 返回值：{ thresholdK: number, thresholdTokens: number } | null。
 */
export function parseCompactThresholdInput(raw, { strict = false, unit = "auto" } = {}) {
  if (raw === undefined || raw === null || raw === "") return null;
  let k;
  const fromNumeric = (n) => {
    if (!Number.isFinite(n) || n <= 0) return null;
    if (unit === "k") return Math.round(n);
    if (unit === "tokens") return Math.round(n / 1000);
    return n >= 10_000 ? Math.round(n / 1000) : Math.round(n);
  };
  if (typeof raw === "number") {
    k = fromNumeric(raw);
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const kMatch = /^(\d+(?:\.\d+)?)\s*k$/i.exec(trimmed);
    if (kMatch) {
      if (unit === "tokens") return null;
      k = Math.round(Number(kMatch[1]));
    } else if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      k = fromNumeric(Number(trimmed));
    } else {
      return null;
    }
  } else {
    return null;
  }

  if (k === null || !Number.isFinite(k) || k <= 0) return null;
  if (strict) {
    if (k < MIN_THRESHOLD_K || k > MAX_THRESHOLD_K) return null;
  } else {
    k = Math.max(MIN_THRESHOLD_K, Math.min(MAX_THRESHOLD_K, k));
  }
  return { thresholdK: k, thresholdTokens: k * 1000 };
}

/** 根据触发阈值动态计算无 CHECKPOINT 时的压缩周期回落重置线（400K->250K、300K->188K、250K->156K） */
export function computeCycleResetTokens(thresholdTokens = DEFAULT_THRESHOLD_TOKENS) {
  const safe = Number.isFinite(thresholdTokens) && thresholdTokens > 0 ? thresholdTokens : DEFAULT_THRESHOLD_TOKENS;
  const scaled = Math.round((safe * 0.625) / 1000) * 1000;
  return Math.max(50_000, Math.min(scaled, safe - 50_000));
}

function resolveConfigFilePath(options = {}) {
  if (options.configPath !== undefined) return options.configPath;
  if (options.homeDir) return path.join(options.homeDir, ".hamiji-sta", "compact-hook-config.json");
  if (process.env.VITEST) return null;
  return DEFAULT_CONFIG_PATH;
}

/** 统一解析环境变量 MITOK_COMPACT_THRESHOLD_K 中的合法阈值覆盖（读写共用，无效或越界文本返回 null） */
function parseEnvThresholdOverride(envObj) {
  const envRaw = envObj?.MITOK_COMPACT_THRESHOLD_K;
  if (typeof envRaw !== "string" || !envRaw.trim()) return null;
  return parseCompactThresholdInput(envRaw, { strict: true });
}

/**
 * 职责：按优先级解析当前生效的上下文提醒阈值（显式入参 > 环境变量 MITOK_COMPACT_THRESHOLD_K > 本地配置文件 > 默认 400K）。
 * 参数：options - 可选 thresholdTokens、thresholdK、configPath、homeDir、env。
 * 返回值：{ thresholdTokens, thresholdK, cycleResetTokens, source, lockedByEnv }。
 */
export function resolveCompactThreshold(options = {}) {
  const explicitRaw = options.thresholdTokens !== undefined ? options.thresholdTokens : options.thresholdK;
  if (explicitRaw !== undefined) {
    const parsed = parseCompactThresholdInput(explicitRaw, { strict: false });
    if (parsed) {
      return {
        ...parsed,
        cycleResetTokens: computeCycleResetTokens(parsed.thresholdTokens),
        source: "explicit",
        lockedByEnv: false,
      };
    }
  }

  const envObj = options.env || process.env;
  const envParsed = parseEnvThresholdOverride(envObj);
  if (envParsed) {
    return {
      ...envParsed,
      cycleResetTokens: computeCycleResetTokens(envParsed.thresholdTokens),
      source: "env",
      lockedByEnv: true,
    };
  }

  const configPath = resolveConfigFilePath(options);
  if (configPath && fs.existsSync(configPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(configPath, "utf8"));
      const fileRaw = data?.thresholdTokens !== undefined ? data.thresholdTokens : data?.thresholdK;
      const parsed = parseCompactThresholdInput(fileRaw, { strict: false });
      if (parsed) {
        return {
          ...parsed,
          cycleResetTokens: computeCycleResetTokens(parsed.thresholdTokens),
          source: "file",
          lockedByEnv: false,
        };
      }
    } catch {
      /* 配置文件损坏时静默回退默认值 */
    }
  }

  return {
    thresholdK: DEFAULT_THRESHOLD_K,
    thresholdTokens: DEFAULT_THRESHOLD_TOKENS,
    cycleResetTokens: computeCycleResetTokens(DEFAULT_THRESHOLD_TOKENS),
    source: "default",
    lockedByEnv: false,
  };
}

/**
 * 职责：原子保存自定义提醒阈值到 ~/.hamiji-sta/compact-hook-config.json（免改 hooks.json、免重启客户端实时生效）。
 * 参数：rawValue - 阈值（如 300、"300K" 或 300000）；options - 可选 configPath、homeDir、env。
 * 返回值：{ saved: boolean, lockedByEnv?: boolean, thresholdK?: number, thresholdTokens?: number, reason: string }。
 */
export function saveCompactThreshold(rawValue, options = {}) {
  const envObj = options.env || process.env;
  const envParsed = parseEnvThresholdOverride(envObj);
  if (envParsed) {
    return {
      saved: false,
      lockedByEnv: true,
      thresholdK: envParsed.thresholdK,
      thresholdTokens: envParsed.thresholdTokens,
      reason: "当前由环境变量 MITOK_COMPACT_THRESHOLD_K 锁定，请先移除该环境变量",
    };
  }

  const parsed = parseCompactThresholdInput(rawValue, { strict: true, unit: options.unit || "auto" });
  if (!parsed) {
    return {
      saved: false,
      reason: `阈值需在 ${MIN_THRESHOLD_K}K ~ ${MAX_THRESHOLD_K}K 之间（如 250 / 300 / 400）`,
    };
  }

  const configPath = resolveConfigFilePath(options) || DEFAULT_CONFIG_PATH;
  try {
    const existing = fs.lstatSync(configPath);
    if (existing.isDirectory()) {
      return { saved: false, reason: "阈值配置路径为目录，无法写入" };
    }
  } catch { /* 文件尚未创建 */ }
  const configDir = path.dirname(configPath);
  const payload = {
    thresholdK: parsed.thresholdK,
    thresholdTokens: parsed.thresholdTokens,
    updatedAt: new Date().toISOString(),
  };
  const tmp = path.join(configDir, `.${path.basename(configPath)}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  try {
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, configPath);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    return { saved: false, reason: "保存阈值配置失败，请检查状态目录写入权限" };
  }
  return {
    saved: true,
    thresholdK: parsed.thresholdK,
    thresholdTokens: parsed.thresholdTokens,
    reason: `已将上下文提醒阈值设为 ${parsed.thresholdK}K（免重启客户端实时生效）`,
  };
}

/**
 * 职责：在状态目录内独占创建临时文件并原子替换心跳目录项，绝不跟随符号链接覆盖外部目标文件。
 * 参数：lastOkPath - 分端心跳文件路径；options - 可选 nowMs、throttleMs（默认 30s）。
 * 返回值：实际执行原子写入返回 true，节流跳过或目录冲突返回 false。
 */
export function touchScopedLastOkFile(lastOkPath, { nowMs = Date.now(), throttleMs = 30_000 } = {}) {
  if (!lastOkPath) return false;
  let existing = null;
  try {
    existing = fs.lstatSync(lastOkPath);
  } catch { /* 文件尚未创建 */ }
  if (existing) {
    if (existing.isDirectory()) return false;
    if (existing.isFile() && nowMs - existing.mtimeMs < throttleMs) return false;
  }
  const stateDir = path.dirname(lastOkPath);
  fs.mkdirSync(stateDir, { recursive: true });
  const tmp = path.join(stateDir, `.${path.basename(lastOkPath)}.${process.pid}.${nowMs}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, `${new Date(nowMs).toISOString()}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, lastOkPath);
    return true;
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    return false;
  }
}

/** 为体检目标解析独立的 last-ok 心跳路径（原生与各 T3 实例互不串扰，防原生成功掩盖 T3 报错） */
export function resolveTargetLastOkPath(target, { explicitLastOkPath, homeDir } = {}) {
  if (explicitLastOkPath !== undefined) return explicitLastOkPath;
  const stateDir = homeDir ? path.join(homeDir, ".hamiji-sta") : path.dirname(DEFAULT_LAST_OK_PATH);
  if (target?.kind === "t3") {
    const slug =
      extractT3ProfileSlug(target.rootDir || target.hooksPath || "") ||
      path.basename(target.rootDir || "").replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 16) ||
      "default";
    return path.join(stateDir, `compact-hook-last-ok-t3-${slug}`);
  }
  return path.join(stateDir, "compact-hook-last-ok");
}

/** 为运行时 stdin 载荷中的 transcriptPath 解析对应的分端 last-ok 心跳路径（缺省时可回退至 Hook 工作目录） */
export function resolveTranscriptLastOkPath(transcriptPath, { homeDir, fallbackPath } = {}) {
  const stateDir = homeDir ? path.join(homeDir, ".hamiji-sta") : path.dirname(DEFAULT_LAST_OK_PATH);
  const slug = extractT3ProfileSlug(transcriptPath) || extractT3ProfileSlug(fallbackPath);
  return slug ? path.join(stateDir, `compact-hook-last-ok-t3-${slug}`) : path.join(stateDir, "compact-hook-last-ok");
}
