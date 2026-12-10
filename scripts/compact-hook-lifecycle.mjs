/**
 * Input: 本地 ~/.gemini 与 T3 Code（~/.t3/userdata/providers/antigravity/*）配置目录、hooks.json，./compact-hook-config.mjs 阈值与分端心跳解析，./compact-hook-logs.mjs 多日志扫描器。
 * Output: 导出多端目标发现（discoverCompactHookTargets）、安全无侵入安装/卸载/静默开关（installCompactReminderHook / uninstallCompactReminderHook / disableCompactReminderHook）、阈值持久化（setCompactReminderThreshold）与跨端配置/多日志健康体检（inspectCompactReminderHookHealth）。
 * Pos: 上下文压缩与家庭预算软提醒 Hook 的多端生命周期管理与健康体检模块（scripts/compact-hook-lifecycle.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CONFIG_PATH,
  DEFAULT_LAST_OK_PATH,
  resolveCompactThreshold,
  resolveTargetLastOkPath,
  saveCompactThreshold,
} from "./compact-hook-config.mjs";
import {
  TRANSIENT_TIMEOUT_WINDOW_MS,
  resolveT3LogPaths,
  scanAntigravityHookLogs,
} from "./compact-hook-logs.mjs";

export { DEFAULT_LAST_OK_PATH };
export const HOOK_SCRIPT_PATH = fileURLToPath(new URL("./compact-reminder-hook.mjs", import.meta.url));
export const HOOK_KEY = "context-compact-reminder"; // 注册到 hooks.json 的独立顶级键名
export const REMINDER_MARKER = "[CONTEXT_COMPACT_400K]"; // PreInvocation 写入 systemMessage 的默认去重标记
export const DEFAULT_OPT_OUT_PATH = path.join(os.homedir(), ".hamiji-sta", "compact-hook-disabled");

const DEFAULT_LOG_PATH =
  process.platform === "darwin" ? path.join(os.homedir(), "Library", "Logs", "Antigravity", "language_server.log") : "";
const LEGACY_SCRIPT_NAME = "context-compact-reminder.mjs";
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_META_RE = /&&|\|\||[;|`<>\r\n]|\$\(/;
const OWNED_HOOK_KEYS = new Set(["enabled", "PreInvocation", "Stop"]);

function isDirSafe(dirPath) {
  try { return Boolean(dirPath && fs.statSync(dirPath).isDirectory()); } catch { return false; }
}

function isSymlinkSafe(filePath) {
  try { return fs.lstatSync(filePath).isSymbolicLink(); } catch { return false; }
}

function isDanglingSymlink(filePath) {
  return isSymlinkSafe(filePath) && !fs.existsSync(filePath);
}

/** 归一化文件真实路径（优先 realpath，文件尚未创建时解析父目录 realpath 以识别目录级软链去重） */
function resolveCanonicalPath(filePath) {
  try { return fs.realpathSync(filePath); } catch {
    try { return path.join(fs.realpathSync(path.dirname(filePath)), path.basename(filePath)); } catch { return path.resolve(filePath); }
  }
}

function resolveStatePath(explicit, hooksPath, homeDir, filename, fallback) {
  if (explicit !== undefined) return explicit;
  if (hooksPath) return null;
  return homeDir ? path.join(homeDir, ".hamiji-sta", filename) : fallback;
}

function resolveT3Root(options, homeDir) {
  if (options.t3UserdataDir !== undefined) return options.t3UserdataDir;
  if (options.homeDir) return path.join(homeDir, ".t3", "userdata");
  return process.env.T3_USERDATA_DIR?.trim() || path.join(homeDir, ".t3", "userdata");
}

function splitSimpleCommand(cmd) {
  const tokens = [];
  let cur = "", quote = "";
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = "";
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ""; }
    } else {
      cur += ch;
    }
  }
  if (quote) return null;
  if (cur) tokens.push(cur);
  return tokens;
}

/** 校验目标文件是否为本工具早期 11-27 遗留旧版脚本（存在时校验双标记，悬空仅限 hooks/ 同名文件） */
function isLegacySelfScriptFile(scriptPath, hooksDir) {
  if (path.basename(scriptPath) !== LEGACY_SCRIPT_NAME) return false;
  if (path.basename(path.dirname(scriptPath)) !== "hooks") return false;
  try {
    if (fs.existsSync(scriptPath)) {
      const fd = fs.openSync(scriptPath, "r");
      try {
        const buf = Buffer.allocUnsafe(4096);
        const head = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString("utf8");
        return head.includes(REMINDER_MARKER) && head.includes("REMIND_THRESHOLD_TOKENS");
      } finally {
        fs.closeSync(fd);
      }
    }
    return path.resolve(scriptPath) === path.resolve(hooksDir, "hooks", LEGACY_SCRIPT_NAME);
  } catch {
    return false;
  }
}

/** 解析单条 Hook 命令归属（仅放行本仓库脚本或可证实的遗留旧脚本，拒绝含 shell 串接符或自定义包装命令） */
function parseManagedCommand(cmd, expectedCmd, hooksDir) {
  const trimmed = typeof cmd === "string" ? cmd.trim() : "";
  if (!trimmed || SHELL_META_RE.test(trimmed)) return null;
  const tokens = splitSimpleCommand(trimmed);
  if (!tokens || tokens.length === 0) return null;

  if (trimmed === expectedCmd) {
    if (tokens.length === 2) return { kind: "current", nodePath: tokens[0], scriptPath: path.resolve(hooksDir, tokens[1]) };
    if (tokens.length === 1) return { kind: "current", nodePath: null, scriptPath: path.resolve(hooksDir, tokens[0]) };
    return { kind: "current", nodePath: null, scriptPath: HOOK_SCRIPT_PATH };
  }

  // 1. 当前托管脚本：仅允许 1 或 2 个 token（禁止包裹其他命令）
  if (tokens.length === 1 && path.basename(tokens[0].replaceAll("\\", "/")) === "compact-reminder-hook.mjs") {
    return { kind: "current", nodePath: null, scriptPath: path.resolve(hooksDir, tokens[0]) };
  }
  if (tokens.length === 2) {
    const binName = path.basename(tokens[0].replaceAll("\\", "/"));
    const scriptName = path.basename(tokens[1].replaceAll("\\", "/"));
    if (/^node(\.exe)?$/i.test(binName) && scriptName === "compact-reminder-hook.mjs") {
      return { kind: "current", nodePath: tokens[0], scriptPath: path.resolve(hooksDir, tokens[1]) };
    }
  }

  // 2. 早期遗留手工脚本（允许前置 KEY=VAL 环境变量如 PATH=... + node ./hooks/context-compact-reminder.mjs）
  let idx = 0;
  while (idx < tokens.length && ENV_ASSIGN_RE.test(tokens[idx])) idx += 1;
  const rest = tokens.slice(idx);
  let legacyNode = null, legacyScript = null;
  if (rest.length === 1) {
    legacyScript = rest[0];
  } else if (rest.length === 2 && /^node(\.exe)?$/i.test(path.basename(rest[0].replaceAll("\\", "/")))) {
    legacyNode = rest[0];
    legacyScript = rest[1];
  }
  if (legacyScript) {
    const resolved = path.resolve(hooksDir, legacyScript);
    if (isLegacySelfScriptFile(resolved, hooksDir)) return { kind: "legacy", nodePath: legacyNode, scriptPath: resolved };
  }
  return null;
}

/** 校验单个 Hook 事件处理器数组是否严格归属本脚本（含可证实的遗留旧脚本） */
function isOwnedHandlerList(list, expectedCmd, hooksDir, allowLegacy = true) {
  if (!Array.isArray(list) || list.length !== 1) return false;
  const parsed = parseManagedCommand(list[0]?.command, expectedCmd, hooksDir);
  return Boolean(parsed && (allowLegacy || parsed.kind === "current"));
}

/** 使用进程+随机唯一临时文件原子落盘 JSON（目标为有效软链时写入其真实目标，绝不破坏用户软链） */
function writeJsonAtomic(filePath, data) {
  const targetPath = isSymlinkSafe(filePath) ? fs.realpathSync(filePath) : filePath;
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, targetPath);
}

/** 校验 hooks.json 中同名条目是否严格归属本脚本，防止覆盖用户自定义同名 Hook（兼容旧版仅 PreInvocation 与 11-27 遗留脚本） */
function isOwnedHookConfig(existing, expectedCmd, hooksDir, allowLegacy = true) {
  if (existing === undefined) return true;
  if (!existing || typeof existing !== "object" || Array.isArray(existing)) return false;
  if (Object.keys(existing).some((k) => !OWNED_HOOK_KEYS.has(k))) return false;
  if (!isOwnedHandlerList(existing.PreInvocation, expectedCmd, hooksDir, allowLegacy)) return false;
  if (existing.Stop !== undefined && !isOwnedHandlerList(existing.Stop, expectedCmd, hooksDir, allowLegacy)) return false;
  return true;
}

/** 安全解析 hooks.json 为对象并带 mtime，统一识别根节点非对象与语法错误 */
function readHooksJsonObject(hooksPath) {
  try {
    const mtimeMs = fs.statSync(hooksPath).mtimeMs;
    const parsed = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, kind: "non-object", mtimeMs };
    return { ok: true, hooks: parsed, mtimeMs };
  } catch {
    return { ok: false, kind: "parse-error", mtimeMs: 0 };
  }
}

/** 读取 T3 Code settings.json 中 antigravity 实例显示名与启用状态映射（sha256(key) -> meta） */
function readT3AntigravityMeta(t3Root) {
  const map = new Map();
  if (!t3Root) return map;
  const settingsPath = path.join(t3Root, "settings.json");
  if (!fs.existsSync(settingsPath)) return map;
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    for (const [key, cfg] of Object.entries(parsed?.providerInstances || {})) {
      if (!cfg || cfg.driver !== "antigravity") continue;
      const hash = crypto.createHash("sha256").update(key).digest("hex");
      const label = typeof cfg.displayName === "string" && cfg.displayName.trim() ? cfg.displayName.trim() : key;
      map.set(hash, { instanceKey: key, label, enabled: cfg.enabled !== false });
    }
  } catch { /* 忽略 T3 settings.json 缺失或格式异常 */ }
  return map;
}

/** 扫描 T3 Code providers/antigravity 下的隔离实例配置目录 */
function discoverT3Targets(t3Root, { includeDisabled = false } = {}) {
  if (!t3Root) return [];
  const providersDir = path.join(t3Root, "providers", "antigravity");
  if (!isDirSafe(providersDir)) return [];
  const metaMap = readT3AntigravityMeta(t3Root);
  let entries;
  try {
    entries = fs.readdirSync(providersDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
  const raw = [];
  for (const ent of entries) {
    const profileDir = path.join(providersDir, ent.name);
    if (!isDirSafe(profileDir)) continue;
    const acpDir = path.join(profileDir, "antigravity-acp");
    const configDir = path.join(profileDir, "config");
    const hooksPath = path.join(configDir, "hooks.json");
    const meta = metaMap.get(ent.name);
    if (meta && !meta.enabled) {
      if (!includeDisabled || (!fs.existsSync(hooksPath) && !isSymlinkSafe(hooksPath))) continue;
    } else if (!isDirSafe(acpDir) && !isDirSafe(configDir)) {
      continue;
    }
    raw.push({ entName: ent.name, profileDir, acpDir, hooksPath, meta });
  }
  return raw.map((item) => {
    const rawLabel = item.meta?.label || item.entName.slice(0, 8);
    const isDefaultSingle = raw.length === 1 && /^antigravity$/i.test(rawLabel);
    const logPaths = resolveT3LogPaths(item.acpDir);
    return {
      kind: "t3",
      label: isDefaultSingle ? "T3 Code" : `T3 (${rawLabel})`,
      rootDir: item.profileDir,
      hooksPath: item.hooksPath,
      acpDir: item.acpDir,
      logPath: logPaths[0] || "",
      logPaths,
    };
  });
}

/**
 * 职责：发现本机全部需要挂载/巡检 400K Hook 的目标环境（原生 ~/.gemini 与 T3 Code 隔离 Antigravity 实例）。
 * 参数：options - 可选 hooksPath（显式单文件隔离）、homeDir、geminiDir、t3UserdataDir、logPath、includeDisabled。
 * 返回值：目标描述符数组 [{ kind, label, rootDir, hooksPath, logPath, explicit? }]。
 */
export function discoverCompactHookTargets(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  if (options.hooksPath) {
    const geminiDir = options.geminiDir !== undefined ? options.geminiDir : path.dirname(options.hooksPath);
    const logPath = options.logPath !== undefined ? options.logPath : "";
    return [{ kind: "native", label: "原生 Antigravity", rootDir: geminiDir, hooksPath: options.hooksPath, logPath, explicit: true }];
  }

  const targets = [];
  const geminiDir = options.geminiDir !== undefined ? options.geminiDir : path.join(homeDir, ".gemini");
  const nativeLogPath = options.logPath !== undefined ? options.logPath : options.homeDir ? "" : DEFAULT_LOG_PATH;
  if (geminiDir && fs.existsSync(geminiDir)) {
    targets.push({
      kind: "native",
      label: "原生 Antigravity",
      rootDir: geminiDir,
      hooksPath: path.join(geminiDir, "config", "hooks.json"),
      logPath: nativeLogPath,
    });
  }

  const t3Root = resolveT3Root(options, homeDir);
  for (const t3 of discoverT3Targets(t3Root, { includeDisabled: Boolean(options.includeDisabled) })) targets.push(t3);
  return targets;
}

function installSingleHooksFile(hooksPath, expectedCmd) {
  if (isDanglingSymlink(hooksPath)) {
    return { installed: false, changed: false, reason: "hooks.json 为失效软链，已跳过防覆盖" };
  }
  let hooks = {};
  if (fs.existsSync(hooksPath)) {
    const read = readHooksJsonObject(hooksPath);
    if (!read.ok) {
      return { installed: false, changed: false, reason: read.kind === "non-object" ? "hooks.json 根节点非对象，已跳过防覆盖" : "hooks.json 解析失败，已跳过防覆盖" };
    }
    hooks = read.hooks;
  }

  if (!isOwnedHookConfig(hooks[HOOK_KEY], expectedCmd, path.dirname(hooksPath))) {
    return { installed: false, changed: false, reason: `检测到已有自定义 ${HOOK_KEY} 配置，未覆盖` };
  }

  const handler = { type: "command", command: expectedCmd, timeout: 15 };
  const nextEntry = { enabled: true, PreInvocation: [handler], Stop: [{ ...handler }] };
  let changed = false;
  if (JSON.stringify(hooks[HOOK_KEY]) !== JSON.stringify(nextEntry)) {
    hooks[HOOK_KEY] = nextEntry;
    writeJsonAtomic(hooksPath, hooks);
    changed = true;
  }
  return { installed: true, changed, reason: `已注册 400K 上下文软提醒 Hook (${hooksPath})` };
}

/**
 * 职责：安全无侵入将本脚本注册到原生 Antigravity 及全部活跃 T3 Code 隔离实例的 hooks.json（保留所有已有 Hook 与软链）。
 * 参数：options - 可选 hooksPath、homeDir、geminiDir、t3UserdataDir、expectedCmd、auto、optOutPath。
 * 返回值：{ installed: boolean, reason: string }。
 */
export function installCompactReminderHook(options = {}) {
  const expectedCmd = options.expectedCmd || `"${process.execPath}" "${HOOK_SCRIPT_PATH}"`;
  const optOutPath = resolveStatePath(options.optOutPath, options.hooksPath, options.homeDir, "compact-hook-disabled", DEFAULT_OPT_OUT_PATH);
  if (options.auto && (process.env.AGY_SKIP_COMPACT_HOOK === "1" || (optOutPath && fs.existsSync(optOutPath)))) {
    return { installed: false, reason: "用户已主动关闭 400K 压缩提醒 Hook，跳过自动安装" };
  }

  let targets = discoverCompactHookTargets(options);
  if (targets.length === 0) {
    if (options.auto) return { installed: false, reason: "未检测到 Antigravity 或 T3 Code 配置目录，跳过自动安装" };
    const homeDir = options.homeDir || os.homedir();
    const fallbackDir = options.geminiDir || path.join(homeDir, ".gemini");
    targets = [{ kind: "native", label: "原生 Antigravity", hooksPath: path.join(fallbackDir, "config", "hooks.json"), explicit: true }];
  }

  const clearOptOut = () => {
    if (!options.auto && optOutPath && fs.existsSync(optOutPath)) {
      try { fs.rmSync(optOutPath, { force: true }); return true; } catch { return false; }
    }
    return false;
  };

  if (targets.length === 1 && targets[0].explicit) {
    const res = installSingleHooksFile(targets[0].hooksPath, expectedCmd);
    if (res.installed) clearOptOut();
    return { installed: res.installed, reason: res.reason };
  }

  // 按目标依次落盘并按真实路径去重：原生优先，从而让指向原生 hooks.json 的 T3 软链自动生效且不被破坏
  const seenRealPaths = new Map();
  const succeeded = [];
  const failed = [];
  let changedCount = 0;

  for (const target of targets) {
    const canonical = fs.existsSync(target.hooksPath) ? resolveCanonicalPath(target.hooksPath) : null;
    if (canonical && seenRealPaths.has(canonical)) {
      const prev = seenRealPaths.get(canonical);
      if (prev.installed) succeeded.push(target);
      else failed.push({ target, reason: prev.reason });
      continue;
    }
    const res = installSingleHooksFile(target.hooksPath, expectedCmd);
    if (res.changed) changedCount += 1;
    const afterCanonical = fs.existsSync(target.hooksPath) ? resolveCanonicalPath(target.hooksPath) : null;
    if (afterCanonical) seenRealPaths.set(afterCanonical, res);
    if (res.installed) succeeded.push(target);
    else failed.push({ target, reason: res.reason });
  }

  const optOutCleared = succeeded.length > 0 ? clearOptOut() : false;
  const installed = failed.length === 0 ? succeeded.length > 0 : changedCount > 0 || optOutCleared;

  if (targets.length === 1) {
    return { installed, reason: succeeded.length === 1 ? `已注册 400K 上下文软提醒 Hook (${targets[0].hooksPath})` : failed[0].reason };
  }
  if (succeeded.length === 0) {
    return { installed: false, reason: failed.map((f) => `${f.target.label}：${f.reason}`).join("；") };
  }
  const okLabels = succeeded.map((t) => t.label).join("、");
  if (failed.length === 0) return { installed: true, reason: `已为 ${okLabels} 注册 400K 上下文软提醒 Hook` };
  const failLabels = failed.map((f) => `${f.target.label}（${f.reason}）`).join("；");
  return { installed, reason: `已为 ${okLabels} 注册 400K 提醒 Hook，跳过：${failLabels}` };
}

/** 写入退订标记即刻静默 400K 压缩提醒（保留 hooks.json，开关均免重启 Antigravity / T3 Code 实时生效，且不影响家庭预算护栏）。 */
export function disableCompactReminderHook(options = {}) {
  const optOutPath = resolveStatePath(options.optOutPath, options.hooksPath, options.homeDir, "compact-hook-disabled", DEFAULT_OPT_OUT_PATH) || DEFAULT_OPT_OUT_PATH;
  fs.mkdirSync(path.dirname(optOutPath), { recursive: true });
  fs.writeFileSync(optOutPath, `${new Date().toISOString()}\n`, "utf8");
  return { disabled: true, reason: "已关闭 400K 压缩提醒（免重启 Antigravity 立即生效）" };
}

function uninstallSingleHooksFile(hooksPath, expectedCmd) {
  if (isDanglingSymlink(hooksPath)) return { removed: false, reason: "hooks.json 为失效软链，已跳过" };
  if (!fs.existsSync(hooksPath)) return { removed: false, reason: `未找到配置文件 (${hooksPath})` };

  const read = readHooksJsonObject(hooksPath);
  if (!read.ok) {
    return { removed: false, reason: read.kind === "non-object" ? "hooks.json 根节点非对象，已跳过" : "hooks.json 解析失败，已跳过" };
  }
  const { hooks } = read;
  if (!(HOOK_KEY in hooks)) return { removed: false, reason: `未安装 ${HOOK_KEY}，无需卸载` };
  if (!isOwnedHookConfig(hooks[HOOK_KEY], expectedCmd, path.dirname(hooksPath))) {
    return { removed: false, reason: `检测到自定义 ${HOOK_KEY} 配置，未移除` };
  }

  delete hooks[HOOK_KEY];
  writeJsonAtomic(hooksPath, hooks);
  return { removed: true, reason: `已卸载 ${HOOK_KEY} (${hooksPath})` };
}

/**
 * 职责：安全卸载原生 Antigravity 与所有 T3 Code 隔离实例 hooks.json 中的托管条目，完整保留其他 Hook 与软链（并写入退订标记防止重启自动回装）。
 * 参数：options - 可选 hooksPath、homeDir、geminiDir、t3UserdataDir、expectedCmd 与 optOutPath。
 * 返回值：{ removed: boolean, reason: string }。
 */
export function uninstallCompactReminderHook(options = {}) {
  const expectedCmd = options.expectedCmd || `"${process.execPath}" "${HOOK_SCRIPT_PATH}"`;
  const optOutPath = resolveStatePath(options.optOutPath, options.hooksPath, options.homeDir, "compact-hook-disabled", DEFAULT_OPT_OUT_PATH);
  const targets = discoverCompactHookTargets({ ...options, includeDisabled: true });

  const writeOptOut = () => {
    if (!optOutPath) return;
    try { fs.mkdirSync(path.dirname(optOutPath), { recursive: true }); fs.writeFileSync(optOutPath, `${new Date().toISOString()}\n`, "utf8"); } catch { /* ignore */ }
  };

  if (targets.length === 0) return { removed: false, reason: "未找到任何 Antigravity 或 T3 Code hooks.json 配置文件" };
  if (targets.length === 1 && targets[0].explicit) {
    const res = uninstallSingleHooksFile(targets[0].hooksPath, expectedCmd);
    if (res.removed) writeOptOut();
    return res;
  }

  const seenRealPaths = new Set();
  const removedTargets = [];
  const skipped = [];
  for (const target of targets) {
    if (!fs.existsSync(target.hooksPath)) continue;
    const canonical = resolveCanonicalPath(target.hooksPath);
    if (seenRealPaths.has(canonical)) continue;
    seenRealPaths.add(canonical);
    const res = uninstallSingleHooksFile(target.hooksPath, expectedCmd);
    if (res.removed) removedTargets.push(target);
    else skipped.push({ target, reason: res.reason });
  }

  if (removedTargets.length > 0) {
    writeOptOut();
    const labels = removedTargets.map((t) => t.label).join("、");
    return { removed: true, reason: targets.length === 1 ? `已卸载 ${HOOK_KEY} (${removedTargets[0].hooksPath})` : `已从 ${labels} 卸载 ${HOOK_KEY}` };
  }
  if (skipped.length === 1) return { removed: false, reason: skipped[0].reason };
  if (skipped.length > 1) return { removed: false, reason: skipped.map((s) => `${s.target.label}：${s.reason}`).join("；") };
  return { removed: false, reason: `未安装 ${HOOK_KEY}，无需卸载` };
}

/** 写入自定义提醒阈值（支持 150K~480K，免重启 Antigravity / T3 Code 即刻生效） */
export function setCompactReminderThreshold(thresholdInput, options = {}) {
  return saveCompactThreshold(thresholdInput, options);
}

/** 检查绝对/相对路径型可执行文件或脚本在磁盘上是否存在（裸命令名如 node 交由 PATH 解析） */
function isRunnableTargetPresent(target, hooksDir) {
  if (!target || !fs.existsSync(target.scriptPath)) return false;
  if (target.nodePath && (path.isAbsolute(target.nodePath) || target.nodePath.includes("/") || target.nodePath.includes("\\"))) {
    return fs.existsSync(path.resolve(hooksDir, target.nodePath));
  }
  return true;
}

/** 校验单个目标环境（原生或单个 T3 实例）的 hooks.json 配置、可执行路径与多份活跃运行日志 */
function inspectSingleHooksTarget(target, allTargets, { expectedCmd, explicitLastOkPath, homeDir, nowMs, tLabel }) {
  const { hooksPath, logPath, logPaths, kind, label } = target;
  const hooksDir = path.dirname(hooksPath);
  const logInfo = scanAntigravityHookLogs(logPaths && logPaths.length > 0 ? logPaths : logPath, nowMs);
  const logExtra = logInfo.errorCount > 0
    ? { recentErrorCount: logInfo.errorCount, lastErrorAt: logInfo.lastErrorAt || undefined, lastErrorAtMs: logInfo.lastErrorAtMs, lastErrorSnippet: logInfo.lastErrorSnippet || undefined }
    : {};
  const make = (status, summary, detail, extra = {}) => ({
    target, status, summary, detail, canRepair: false, needsRestart: false, recentErrorCount: 0, lastErrorAtMs: null, ...extra,
  });

  if (isDanglingSymlink(hooksPath)) {
    let linkTarget = "";
    try { linkTarget = resolveCanonicalPath(path.resolve(hooksDir, fs.readlinkSync(hooksPath))); } catch { /* ignore */ }
    const pointsToSibling = linkTarget && allTargets.some((t) => t !== target && resolveCanonicalPath(t.hooksPath) === linkTarget);
    if (pointsToSibling) {
      return make("error", `未注册 ${tLabel} 提醒`, "hooks.json 软链指向尚未创建的共享配置，点击一键修复即可自动安装。", { canRepair: true });
    }
    return make("error", "hooks.json 软链失效", "hooks.json 软链指向不存在的目标文件，请手工修复后复检。", logExtra);
  }
  if (!fs.existsSync(hooksPath)) {
    return make("error", `未注册 ${tLabel} 提醒`, `尚未在 hooks.json 中注册 ${tLabel} 上下文提醒，点击一键修复即可安装。`, { canRepair: true });
  }

  const read = readHooksJsonObject(hooksPath);
  if (!read.ok) {
    return read.kind === "non-object"
      ? make("error", "hooks.json 格式异常", "hooks.json 根节点不是 JSON 对象，请检查文件格式。", logExtra)
      : make("error", "hooks.json 无法解析", "hooks.json 存在语法错误，请手工修复 JSON 格式后复检。", logExtra);
  }

  const { hooks, mtimeMs: hooksMtimeMs } = read;
  const entry = hooks[HOOK_KEY];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return make("error", `未注册 ${tLabel} 提醒`, "hooks.json 中缺少 context-compact-reminder 条目，点击一键修复即可自动补装。", { canRepair: true });
  }

  const extraKeys = Object.keys(entry).some((k) => !OWNED_HOOK_KEYS.has(k));
  const preList = Array.isArray(entry.PreInvocation) ? entry.PreInvocation : [];
  const stopList = Array.isArray(entry.Stop) ? entry.Stop : [];
  const preTarget = preList.length === 1 ? parseManagedCommand(preList[0]?.command, expectedCmd, hooksDir) : null;
  const stopTarget = stopList.length === 1 ? parseManagedCommand(stopList[0]?.command, expectedCmd, hooksDir) : null;
  const isOwned = !extraKeys && preTarget !== null && (entry.Stop === undefined || stopTarget !== null);

  if (entry.enabled === false) {
    return make("error", `${tLabel} 提醒已被禁用`, "hooks.json 中 context-compact-reminder 的 enabled 为 false。", { canRepair: isOwned, ...logExtra });
  }
  if (!isOwned) {
    if (logInfo.active && logInfo.errorCount > 0) {
      return make("error", `自定义 ${tLabel} Hook 报错`, `检测到非本仓库托管的同名 Hook 在当前 ${label} 进程中报错 ${logInfo.errorCount} 次，为防误覆盖未自动改动。`, logExtra);
    }
    return make("warn", `使用自定义 ${tLabel} Hook`, "hooks.json 中的 context-compact-reminder 非本仓库托管，为防误覆盖已保留你的自定义配置。");
  }
  if (preTarget.kind === "legacy" || stopTarget?.kind === "legacy") {
    return make("error", "仍指向旧版崩溃脚本", "当前配置指向旧版 context-compact-reminder.mjs（会触发 Antigravity 宿主崩溃），点击一键修复可自动升级为新版。", { canRepair: true, ...logExtra });
  }
  if (!isRunnableTargetPresent(preTarget, hooksDir) || (stopTarget && !isRunnableTargetPresent(stopTarget, hooksDir))) {
    return make("error", "Hook 执行路径已失效", "hooks.json 指向的 Node 或脚本文件不存在（常见于切换 Node 版本或移动目录），点击一键修复可刷新为当前路径。", { canRepair: true, ...logExtra });
  }
  if (stopList.length === 0) {
    return make("warn", "缺少 Stop 兜底钩子", "当前仅注册了 PreInvocation，建议一键修复补齐 Stop 兜底，防止长轮次遗漏压缩提醒。", { canRepair: true, ...logExtra });
  }

  if (logInfo.exists && logInfo.active && logInfo.errorCount > 0) {
    const targetLastOkPath = resolveTargetLastOkPath(target, { explicitLastOkPath, homeDir });
    let lastOkAtMs = null;
    if (targetLastOkPath) {
      try {
        const st = fs.lstatSync(targetLastOkPath);
        if (st.isFile()) lastOkAtMs = st.mtimeMs;
      } catch { /* ignore */ }
    }
    const recoveredAfterError = logInfo.lastErrorAtMs !== null && lastOkAtMs !== null && lastOkAtMs > logInfo.lastErrorAtMs + 1000;
    const staleTransientTimeout = logInfo.allErrorsTransientTimeout && logInfo.lastErrorAtMs !== null && nowMs - logInfo.lastErrorAtMs > TRANSIENT_TIMEOUT_WINDOW_MS;
    if (!recoveredAfterError && !staleTransientTimeout) {
      const configNewerThanServer = logInfo.serverStartedAtMs !== null && hooksMtimeMs > logInfo.serverStartedAtMs + 2000;
      if (configNewerThanServer) {
        const restartTarget = kind === "t3" ? "T3 Code" : "Antigravity";
        return make(
          "warn",
          `配置已修复，需重启 ${restartTarget}`,
          `磁盘上的新版配置已就绪，但当前 ${restartTarget} 仍按启动时的内存缓存报错；完全退出并重开 ${restartTarget} 即可生效。`,
          { needsRestart: true, ...logExtra }
        );
      }
      return make("error", `${tLabel} 提醒运行报错`, `当前 ${label} 进程执行 ${tLabel} Hook 已失败 ${logInfo.errorCount} 次，提醒可能未正常生效。`, logExtra);
    }
  }

  return make("ok", `${tLabel} 提醒运行正常`, "PreInvocation 与 Stop 兜底配置完整，当前 Antigravity 日志无报错。");
}

function stripInternalHealth(item, checkedAt, thresholdMeta) {
  const { target: _t, lastErrorAtMs: _m, ...rest } = item;
  return { ...rest, ...thresholdMeta, checkedAt };
}

/**
 * 职责：综合校验原生 Antigravity 与全部活跃 T3 Code 隔离实例的压缩提醒 Hook 配置、可执行路径与运行日志，供看板红绿灯与 CLI `--status` 消费。
 * 参数：options - 可选 geminiDir、hooksPath、homeDir、t3UserdataDir、optOutPath、lastOkPath、configPath、logPath、expectedCmd、nowMs。
 * 返回值：CompactHookHealth 结构对象（status: ok | warn | error | disabled | unavailable）。
 */
export function inspectCompactReminderHookHealth(options = {}) {
  const nowMs = typeof options.nowMs === "number" ? options.nowMs : Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  const expectedCmd = options.expectedCmd || `"${process.execPath}" "${HOOK_SCRIPT_PATH}"`;
  const optOutPath = resolveStatePath(options.optOutPath, options.hooksPath, options.homeDir, "compact-hook-disabled", DEFAULT_OPT_OUT_PATH);
  const configPath = resolveStatePath(options.configPath, options.hooksPath, options.homeDir, "compact-hook-config.json", DEFAULT_CONFIG_PATH);
  const explicitLastOkPath = options.lastOkPath !== undefined ? options.lastOkPath : options.hooksPath ? null : undefined;
  const threshold = resolveCompactThreshold({ ...options, configPath });
  const tLabel = `${threshold.thresholdK}K`;
  const thresholdMeta = {
    thresholdTokens: threshold.thresholdTokens,
    thresholdK: threshold.thresholdK,
    thresholdSource: threshold.source === "explicit" ? "file" : threshold.source,
    ...(threshold.lockedByEnv ? { thresholdLockedByEnv: true } : {}),
  };

  const base = (status, summary, detail, extra = {}) => ({
    status, summary, detail, canRepair: false, needsRestart: false, checkedAt, recentErrorCount: 0, ...thresholdMeta, ...extra,
  });

  const targets = discoverCompactHookTargets(options);
  if (options.hooksPath) {
    if (!targets[0]?.rootDir || !fs.existsSync(targets[0].rootDir)) {
      return base("unavailable", "未检测到 Antigravity", "本机未找到 ~/.gemini 配置目录。");
    }
  } else if (targets.length === 0) {
    return base("unavailable", "未检测到 Antigravity", "本机未找到 ~/.gemini 或 T3 Code Antigravity 配置目录。");
  }

  const skipEnv = process.env.AGY_SKIP_COMPACT_HOOK === "1";
  if (skipEnv || (optOutPath && fs.existsSync(optOutPath))) {
    return base(
      "disabled",
      `${tLabel} 提醒已关闭`,
      skipEnv ? "已通过环境变量 AGY_SKIP_COMPACT_HOOK=1 禁用自动启用。" : "已关闭（免重启 Antigravity 立即生效），需要时点击可随时重新启用。",
      { canRepair: !skipEnv }
    );
  }

  const results = targets.map((t) => inspectSingleHooksTarget(t, targets, { expectedCmd, explicitLastOkPath, homeDir: options.homeDir, nowMs, tLabel }));
  if (results.length === 1) {
    const single = stripInternalHealth(results[0], checkedAt, thresholdMeta);
    if (targets[0].kind === "t3") {
      if (single.status === "ok") single.detail = `已覆盖 ${targets[0].label}，PreInvocation 与 Stop 兜底配置完整，当前运行日志无报错。`;
      else if (!single.summary.includes(targets[0].label)) single.summary = `${targets[0].label} ${single.summary}`;
    }
    return single;
  }

  const errors = results.filter((r) => r.status === "error");
  const warns = results.filter((r) => r.status === "warn");
  const issues = [...errors, ...warns];
  const recentErrorCount = results.reduce((sum, r) => sum + (r.recentErrorCount || 0), 0);
  const latestErr = results.filter((r) => r.recentErrorCount > 0).sort((a, b) => (b.lastErrorAtMs ?? 0) - (a.lastErrorAtMs ?? 0))[0];
  const errExtra = latestErr ? { recentErrorCount, lastErrorAt: latestErr.lastErrorAt, lastErrorSnippet: latestErr.lastErrorSnippet } : {};

  if (issues.length === 0) {
    const covered = results.map((r) => r.target.label).join("、");
    return base("ok", `${tLabel} 提醒运行正常`, `已覆盖 ${covered}，PreInvocation 与 Stop 兜底配置完整，当前运行日志无报错。`);
  }

  const primary = issues[0];
  const sameSummary = issues.every((r) => r.summary === primary.summary);
  let summary;
  if (issues.length === 1) {
    summary = `${primary.target.label} ${primary.summary}`;
  } else if (sameSummary) {
    summary = issues.length === results.length ? primary.summary : `${issues.map((r) => r.target.label).join("、")} ${primary.summary}`;
  } else {
    summary = `${primary.target.label} ${primary.summary}（共 ${issues.length} 处异常）`;
  }
  return base(errors.length > 0 ? "error" : "warn", summary, issues.map((r) => `${r.target.label}：${r.detail}`).join("；"), {
    canRepair: issues.some((r) => r.canRepair),
    needsRestart: issues.some((r) => r.needsRestart),
    ...errExtra,
  });
}
