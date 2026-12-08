#!/usr/bin/env node
/**
 * Input: Antigravity PreInvocation / Stop Hook stdin JSON（含 hookEventName、transcriptPath、modelName 等），或命令行参数 --install / --auto-install / --uninstall / --status。
 * Output: 上下文 Prompt（input_tokens + cache_read_tokens）在当前压缩周期首次达到 400K 时，通过 PreInvocation 注入纯 systemMessage 引导模型在回复末尾附 1 行轻引用提示 + 1 行裸 `/compact` 复制框（保留右上角一键复制且粘贴即呼出斜杠菜单；省略 metadata 规避宿主 scrubMessage panic），并由 Stop Hook 单次兜底确保长轮次遗漏时补发同样轻量的样式 B 提示（绝不死循环、绝不熔断）；提供安全无侵入安装/卸载、遗留旧脚本自迁移与配置/日志健康体检（供看板状态灯与一键自修复用）。
 * Pos: Antigravity 全局 400K 上下文压缩软提醒 Hook 脚本（service:install 自动无侵入注册，支持随时卸载）（scripts/compact-reminder-hook.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { evaluateFamilyBudgetReminder } from "./family-budget-hook.mjs";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_GEMINI_DIR = path.join(os.homedir(), ".gemini");
const DEFAULT_HOOKS_PATH = path.join(DEFAULT_GEMINI_DIR, "config", "hooks.json");
const DEFAULT_OPT_OUT_PATH = path.join(os.homedir(), ".hamiji-sta", "compact-hook-disabled");
const DEFAULT_LAST_OK_PATH = path.join(os.homedir(), ".hamiji-sta", "compact-hook-last-ok");
const DEFAULT_LOG_PATH =
  process.platform === "darwin"
    ? path.join(os.homedir(), "Library", "Logs", "Antigravity", "language_server.log")
    : "";
const LEGACY_SCRIPT_NAME = "context-compact-reminder.mjs";
const LOG_HEAD_BYTES = 2048; // 仅读日志首 2KB 获取当前 language_server 启动时间戳
const LOG_TAIL_BYTES = 128 * 1024; // 仅读日志尾 128KB 扫描近期 Hook 报错，避免全量读大日志
const LOG_ACTIVE_WINDOW_MS = 30 * 60_000; // 日志 30 分钟内有写入视为 Antigravity 当前活跃运行
const TRANSIENT_TIMEOUT_WINDOW_MS = 10 * 60_000; // 偶发休眠唤醒/瞬时拥塞超时的告警静默回绿窗口（10 分钟）
const TRANSIENT_TIMEOUT_RE = /command timed out|context deadline exceeded/i;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

export const HOOK_KEY = "context-compact-reminder"; // 注册到 hooks.json 的独立顶级键名
export const REMIND_THRESHOLD_TOKENS = 400_000; // 触发软提醒的 Prompt Token 水位线（400K）
export const REMINDER_MARKER = "[CONTEXT_COMPACT_400K]"; // PreInvocation 写入 systemMessage 的去重标记
export const STOP_REMINDER_MARKER = "[CONTEXT_COMPACT_400K_STOP]"; // Stop 兜底补发轻量提示的周期去重标记
export const CARD_HEADING_PREFIX = "上下文已达 "; // 模型实际输出轻量压缩提示的前缀（用于周期去重检测）

const CYCLE_RESET_TOKENS = 250_000; // 若无显式 CHECKPOINT，Prompt 回落至 250K 以下视为新压缩周期
const CHUNK_BYTES = 256 * 1024; // 逆向分块读取步长（256KB），避免大 transcript 全量读入
const OWNED_HOOK_KEYS = new Set(["enabled", "PreInvocation", "Stop"]);

const SHELL_META_RE = /&&|\|\||[;|`<>\r\n]|\$\(/;

function splitSimpleCommand(cmd) {
  const tokens = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = "";
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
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
  const inHooksSubdir = path.basename(path.dirname(scriptPath)) === "hooks";
  if (!inHooksSubdir) return false;
  try {
    if (fs.existsSync(scriptPath)) {
      const fd = fs.openSync(scriptPath, "r");
      try {
        const buf = Buffer.allocUnsafe(4096);
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        const head = buf.subarray(0, bytesRead).toString("utf8");
        return head.includes(REMINDER_MARKER) && head.includes("REMIND_THRESHOLD_TOKENS");
      } finally {
        fs.closeSync(fd);
      }
    }
    const defaultLegacyPath = path.resolve(hooksDir, "hooks", LEGACY_SCRIPT_NAME);
    return path.resolve(scriptPath) === defaultLegacyPath;
  } catch {
    return false;
  }
}

/** 解析单条 Hook 命令归属（仅放行本仓库脚本或可证实的遗留旧脚本，拒绝含 shell 串接符或自定义包装命令） */
function parseManagedCommand(cmd, expectedCmd, hooksDir) {
  const trimmed = typeof cmd === "string" ? cmd.trim() : "";
  if (!trimmed) return null;
  if (SHELL_META_RE.test(trimmed)) return null;
  const tokens = splitSimpleCommand(trimmed);
  if (!tokens || tokens.length === 0) return null;

  if (trimmed === expectedCmd) {
    if (tokens.length === 2) {
      return { kind: "current", nodePath: tokens[0], scriptPath: path.resolve(hooksDir, tokens[1]) };
    }
    if (tokens.length === 1) {
      return { kind: "current", nodePath: null, scriptPath: path.resolve(hooksDir, tokens[0]) };
    }
    return { kind: "current", nodePath: null, scriptPath: SCRIPT_PATH };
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
  let legacyNode = null;
  let legacyScript = null;
  if (rest.length === 1) {
    legacyScript = rest[0];
  } else if (rest.length === 2 && /^node(\.exe)?$/i.test(path.basename(rest[0].replaceAll("\\", "/")))) {
    legacyNode = rest[0];
    legacyScript = rest[1];
  }
  if (legacyScript) {
    const resolved = path.resolve(hooksDir, legacyScript);
    if (isLegacySelfScriptFile(resolved, hooksDir)) {
      return { kind: "legacy", nodePath: legacyNode, scriptPath: resolved };
    }
  }

  return null;
}

/** 校验单个 Hook 事件处理器数组是否严格归属本脚本（含可证实的遗留旧脚本） */
function isOwnedHandlerList(list, expectedCmd, hooksDir, allowLegacy = true) {
  if (!Array.isArray(list) || list.length !== 1) return false;
  const parsed = parseManagedCommand(list[0]?.command, expectedCmd, hooksDir);
  if (!parsed) return false;
  return allowLegacy ? true : parsed.kind === "current";
}

/** 使用进程+随机唯一临时文件原子落盘 JSON */
function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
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

/** 构造极简轻量 Markdown 压缩提示模板（1 行素色引用 + 1 行裸 `/compact` 代码块，保留桌面端右上角一键复制与斜杠菜单触发） */
export function buildCompactCardMarkdown(usedK, limitSuffix) {
  return [
    `> ${CARD_HEADING_PREFIX}${usedK}K${limitSuffix} · 复制粘贴后按 \`Tab\` → 回车趁热压缩`,
    "```text",
    "/compact",
    "```",
  ].join("\n");
}

/**
 * 职责：逆向分块扫描 transcript.jsonl 当前压缩周期尾部，提取最新 Prompt Token 及提醒/可见卡片状态。
 * 思路：从 EOF 按 256KB 原始字节块倒扫，按 0x0a 换行切分避免拆碎多字节 UTF-8；遇低于阈值、已双确认、CHECKPOINT 或回落至 250K 以下即提前中止。
 * 参数：transcriptPath - 当前会话 transcript.jsonl 绝对路径；threshold - 提醒阈值（默认 400K）。
 * 返回值：{ latestPrompt: number | null, alreadyReminded: boolean, stopReminded: boolean, cardRendered: boolean }。
 */
export function scanCurrentCycle(transcriptPath, threshold = REMIND_THRESHOLD_TOKENS) {
  const empty = { latestPrompt: null, alreadyReminded: false, stopReminded: false, cardRendered: false };
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return empty;
  }

  let fd;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const { size } = fs.fstatSync(fd);
    if (size <= 0) return empty;

    let pos = size;
    let carry = Buffer.alloc(0);
    let latestPrompt = null;
    let alreadyReminded = false;
    let stopReminded = false;
    let cardRendered = false;

    while (pos > 0) {
      const readLen = Math.min(CHUNK_BYTES, pos);
      pos -= readLen;
      const chunk = Buffer.allocUnsafe(readLen);
      fs.readSync(fd, chunk, 0, readLen, pos);

      const combined = carry.length > 0 ? Buffer.concat([chunk, carry]) : chunk;
      let text;
      if (pos > 0) {
        // 按原始字节找首个换行符，避免 256KB 块边界切碎多字节 UTF-8 字符
        const nlIdx = combined.indexOf(0x0a);
        if (nlIdx === -1) {
          carry = combined;
          continue;
        }
        carry = combined.subarray(0, nlIdx);
        text = combined.subarray(nlIdx + 1).toString("utf8");
      } else {
        carry = Buffer.alloc(0);
        text = combined.toString("utf8");
      }

      const lines = text.split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        if (
          !line.includes('"PLANNER_RESPONSE"') &&
          !line.includes('"SYSTEM_MESSAGE"') &&
          !line.includes('"CHECKPOINT"')
        ) {
          continue;
        }

        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }

        if (obj.type === "SYSTEM_MESSAGE") {
          if (typeof obj.content === "string") {
            if (obj.content.includes(REMINDER_MARKER)) alreadyReminded = true;
            if (obj.content.includes(STOP_REMINDER_MARKER)) stopReminded = true;
            if (latestPrompt !== null && alreadyReminded && (stopReminded || cardRendered)) {
              return { latestPrompt, alreadyReminded, stopReminded, cardRendered };
            }
          }
          continue;
        }

        if (obj.type === "CHECKPOINT") {
          return { latestPrompt, alreadyReminded, stopReminded, cardRendered };
        }

        if (obj.type === "PLANNER_RESPONSE") {
          if (
            typeof obj.content === "string" &&
            obj.content.includes(CARD_HEADING_PREFIX) &&
            obj.content.includes("/compact")
          ) {
            cardRendered = true;
          }
          const prompt =
            Math.max(0, Number(obj.input_tokens || 0)) +
            Math.max(0, Number(obj.cache_read_tokens || 0));
          if (prompt <= 0) continue;
          if (latestPrompt === null) {
            latestPrompt = prompt;
            if (latestPrompt < threshold) {
              return { latestPrompt, alreadyReminded, stopReminded, cardRendered };
            }
          } else if (prompt < CYCLE_RESET_TOKENS) {
            return { latestPrompt, alreadyReminded, stopReminded, cardRendered };
          }
        }
      }
    }

    return { latestPrompt, alreadyReminded, stopReminded, cardRendered };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/** 检查 400K 压缩提醒是否已被用户实时关闭（免重启 Antigravity 即刻生效；测试中需显式传 optOutPath 避免受本机状态污染） */
function isCompactReminderDisabled(extraOpts = {}) {
  if (process.env.AGY_SKIP_COMPACT_HOOK === "1") return true;
  const optOutPath = extraOpts.optOutPath !== undefined ? extraOpts.optOutPath : process.env.VITEST ? null : DEFAULT_OPT_OUT_PATH;
  return Boolean(optOutPath && fs.existsSync(optOutPath));
}

/**
 * 职责：根据 PreInvocation Hook 载荷决定是否输出一次性 400K 纯软提醒（绝不熔断）。
 * 参数：payload - Hook stdin 解析出的 JSON 对象。
 * 返回值：Antigravity Hook 响应对象（空对象或 injectSteps 软提醒）。
 */
export function handlePreInvocation(payload, extraOpts = {}) {
  const parts = [];
  if (!isCompactReminderDisabled(extraOpts)) {
    const transcriptPath = typeof payload?.transcriptPath === "string" ? payload.transcriptPath : "";
    const modelName = typeof payload?.modelName === "string" ? payload.modelName : "";
    const { latestPrompt, alreadyReminded, stopReminded, cardRendered } = scanCurrentCycle(transcriptPath);
    if (!alreadyReminded && !stopReminded && !cardRendered && latestPrompt !== null && latestPrompt >= REMIND_THRESHOLD_TOKENS) {
      const usedK = Math.round(latestPrompt / 1000);
      const limitSuffix = /(?:neon|carbon|argon|hydrogen)/i.test(modelName) ? " / 512K" : "";
      parts.push(
        `${REMINDER_MARKER} 当前会话上下文已达 ${usedK}K${limitSuffix}（≥400K 轻量提醒，严禁因此停工、中断或拒答）。` +
        "请正常完成本轮全部工作，并在最终回复的最末尾原样附上以下轻量提示（严禁追加额外标题、警告框或分割线，且严禁在代码块内的 `/compact` 后追加任何额外文字）：\n\n" +
        buildCompactCardMarkdown(usedK, limitSuffix)
      );
    }
  }
  const allowFamilyCheck = Boolean(extraOpts.budgetPath || process.env.MITOK_FAMILY_BUDGET_FILE || !process.env.VITEST);
  const familyMsg = allowFamilyCheck ? evaluateFamilyBudgetReminder(extraOpts) : null;
  if (familyMsg) parts.push(familyMsg);
  if (parts.length === 0) return {};

  // shortcut: 省略 metadata.user_markdown，因 Antigravity 宿主 utils.scrubMessage 会对 map<string,string> panic（1.5.22 仍复现）；改由回复末尾 1 行轻量提示 + Stop 单次兜底保证 100% 可见
  return {
    injectSteps: [{ systemMessage: { systemMessage: parts.join("\n\n") } }],
    terminationBehavior: "",
  };
}

/**
 * 职责：Stop Hook 兜底检查——若本周期已达 400K 但模型在长轮次中遗漏了轻量提示，则在首次正常结束时补发一次极简样式 B 提示。
 * 思路：三重防死循环门禁（仅限 NO_TOOL_CALL、严格拦截 executionNum > 0 或 continuationActive、按周期检测已渲染提示或 STOP 标记）。
 * 参数：payload - Stop Hook stdin JSON 对象。
 * 返回值：{}（放行停止）或 { decision: "continue", reason: string }（补发一次轻量提示）。
 */
export function handleStop(payload, extraOpts = {}) {
  if (isCompactReminderDisabled(extraOpts)) return {};
  if (payload?.terminationReason !== "NO_TOOL_CALL") return {};
  // Antigravity 实测 continuationActive 在续跑时可能仍为 false，必须同时以 executionNum > 0 硬拦死循环
  if (payload?.continuationActive === true || Number(payload?.executionNum || 0) > 0) return {};

  const transcriptPath = typeof payload?.transcriptPath === "string" ? payload.transcriptPath : "";
  const modelName = typeof payload?.modelName === "string" ? payload.modelName : "";
  const { latestPrompt, stopReminded, cardRendered } = scanCurrentCycle(transcriptPath);

  if (cardRendered || stopReminded || latestPrompt === null || latestPrompt < REMIND_THRESHOLD_TOKENS) {
    return {};
  }

  const usedK = Math.round(latestPrompt / 1000);
  const limitSuffix = /(?:neon|carbon|argon|hydrogen)/i.test(modelName) ? " / 512K" : "";

  return {
    decision: "continue",
    reason:
      `${STOP_REMINDER_MARKER} 当前会话上下文已达 ${usedK}K${limitSuffix}（≥400K 轻量提醒），且上一条回复未附带压缩提示。` +
      "严禁调用任何工具，也不要重复上一条回复内容；请直接单独原样输出下方极简轻量提示（严禁追加额外标题、警告框或分割线，且严禁在代码块内的 `/compact` 后追加任何额外文字）：\n\n" +
      buildCompactCardMarkdown(usedK, limitSuffix),
  };
}

/** 按 hookEventName 路由 PreInvocation（默认）与 Stop 载荷 */
export function handleHookPayload(payload) {
  return payload?.hookEventName === "Stop" ? handleStop(payload) : handlePreInvocation(payload);
}

/**
 * 职责：安全无侵入将本脚本注册为 Antigravity 全局 PreInvocation + Stop Hook（保留所有已有 Hook）。
 * 参数：options - 可选 hooksPath、expectedCmd、auto（自动推送模式尊重卸载退订标记）与 optOutPath（测试隔离用）。
 * 返回值：{ installed: boolean, reason: string }。
 */
export function installCompactReminderHook(options = {}) {
  const hooksPath = options.hooksPath || DEFAULT_HOOKS_PATH;
  const expectedCmd = options.expectedCmd || `"${process.execPath}" "${SCRIPT_PATH}"`;
  const optOutPath = options.optOutPath !== undefined ? options.optOutPath : options.hooksPath ? null : DEFAULT_OPT_OUT_PATH;
  if (options.auto && (process.env.AGY_SKIP_COMPACT_HOOK === "1" || (optOutPath && fs.existsSync(optOutPath)))) {
    return { installed: false, reason: "用户已主动关闭 400K 压缩提醒 Hook，跳过自动安装" };
  }

  let hooks = {};
  if (fs.existsSync(hooksPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { installed: false, reason: "hooks.json 根节点非对象，已跳过防覆盖" };
      hooks = parsed;
    } catch { return { installed: false, reason: "hooks.json 解析失败，已跳过防覆盖" }; }
  }

  const hooksDir = path.dirname(hooksPath);
  if (!isOwnedHookConfig(hooks[HOOK_KEY], expectedCmd, hooksDir)) return { installed: false, reason: `检测到已有自定义 ${HOOK_KEY} 配置，未覆盖` };

  const handler = { type: "command", command: expectedCmd, timeout: 15 };
  const nextEntry = { enabled: true, PreInvocation: [handler], Stop: [{ ...handler }] };
  if (JSON.stringify(hooks[HOOK_KEY]) !== JSON.stringify(nextEntry)) {
    hooks[HOOK_KEY] = nextEntry;
    writeJsonAtomic(hooksPath, hooks);
  }
  if (!options.auto && optOutPath && fs.existsSync(optOutPath)) {
    try { fs.rmSync(optOutPath, { force: true }); } catch { /* ignore */ }
  }
  return { installed: true, reason: `已注册 400K 上下文软提醒 Hook (${hooksPath})` };
}

/** 写入退订标记即刻静默 400K 压缩提醒（保留 hooks.json，开关均免重启 Antigravity 实时生效，且不影响家庭预算护栏）。 */
export function disableCompactReminderHook(options = {}) {
  const optOutPath = options.optOutPath || DEFAULT_OPT_OUT_PATH;
  fs.mkdirSync(path.dirname(optOutPath), { recursive: true });
  fs.writeFileSync(optOutPath, `${new Date().toISOString()}\n`, "utf8");
  return { disabled: true, reason: "已关闭 400K 压缩提醒（免重启 Antigravity 立即生效）" };
}

/**
 * 职责：安全卸载本脚本在 hooks.json 中的条目，完整保留用户其他 Hook（并写入退订标记防止重启自动回装）。
 * 参数：options - 可选自定义 hooksPath、expectedCmd 与 optOutPath（供测试隔离）。
 * 返回值：{ removed: boolean, reason: string }。
 */
export function uninstallCompactReminderHook(options = {}) {
  const hooksPath = options.hooksPath || DEFAULT_HOOKS_PATH;
  const expectedCmd = options.expectedCmd || `"${process.execPath}" "${SCRIPT_PATH}"`;
  const optOutPath = options.optOutPath !== undefined ? options.optOutPath : options.hooksPath ? null : DEFAULT_OPT_OUT_PATH;
  if (!fs.existsSync(hooksPath)) return { removed: false, reason: `未找到配置文件 (${hooksPath})` };

  let hooks;
  try {
    hooks = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
    if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return { removed: false, reason: "hooks.json 根节点非对象，已跳过" };
  } catch { return { removed: false, reason: "hooks.json 解析失败，已跳过" }; }

  if (!(HOOK_KEY in hooks)) {
    return { removed: false, reason: `未安装 ${HOOK_KEY}，无需卸载` };
  }
  const hooksDir = path.dirname(hooksPath);
  if (!isOwnedHookConfig(hooks[HOOK_KEY], expectedCmd, hooksDir)) {
    return { removed: false, reason: `检测到自定义 ${HOOK_KEY} 配置，未移除` };
  }

  delete hooks[HOOK_KEY];
  writeJsonAtomic(hooksPath, hooks);
  if (optOutPath) {
    try {
      fs.mkdirSync(path.dirname(optOutPath), { recursive: true });
      fs.writeFileSync(optOutPath, `${new Date().toISOString()}\n`, "utf8");
    } catch { /* ignore */ }
  }
  return { removed: true, reason: `已卸载 ${HOOK_KEY} (${hooksPath})` };
}

/** 解析 Google glog 行首时间戳（如 E1201 18:55:53.747944），自动处理跨年边界 */
function parseGlogTimestamp(line, refMs) {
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

/** 仅读 Antigravity 日志首 2KB 与尾 128KB，提取当前进程启动时刻及 400K Hook 近期报错 */
function scanAntigravityHookLog(logPath, nowMs) {
  const empty = {
    exists: false, active: false, serverStartedAtMs: null, errorCount: 0,
    lastErrorAt: "", lastErrorAtMs: null, lastErrorSnippet: "", allErrorsTransientTimeout: false,
  };
  if (!logPath || !fs.existsSync(logPath)) return empty;

  let fd;
  try {
    fd = fs.openSync(logPath, "r");
    const { size, mtimeMs } = fs.fstatSync(fd);
    if (size <= 0) return { ...empty, exists: true };
    const active = nowMs - mtimeMs <= LOG_ACTIVE_WINDOW_MS;

    const headLen = Math.min(size, LOG_HEAD_BYTES);
    const headBuf = Buffer.allocUnsafe(headLen);
    fs.readSync(fd, headBuf, 0, headLen, 0);
    const headLines = headBuf.toString("utf8").split(/\r?\n/);
    let serverStartedAtMs = null;
    for (const line of headLines) {
      if (line.includes("Starting language server process")) {
        const ts = parseGlogTimestamp(line, nowMs);
        if (ts) { serverStartedAtMs = ts.ms; break; }
      }
    }
    if (serverStartedAtMs === null) {
      for (const line of headLines) {
        const ts = parseGlogTimestamp(line, nowMs);
        if (ts) { serverStartedAtMs = ts.ms; break; }
      }
    }

    const tailStart = Math.max(0, size - LOG_TAIL_BYTES);
    const tailLen = size - tailStart;
    const tailBuf = Buffer.allocUnsafe(tailLen);
    fs.readSync(fd, tailBuf, 0, tailLen, tailStart);
    const tailLines = tailBuf.toString("utf8").split(/\r?\n/);
    const startIdx = tailStart > 0 ? 1 : 0;

    let failedCount = 0, nonTimeoutFailedCount = 0, panicCount = 0;
    let lastFailedAt = "", lastFailedAtMs = null, lastFailedSnippet = "";
    let lastPanicAt = "", lastPanicAtMs = null, lastPanicSnippet = "";

    const failedRe = /(?:pre-invocation|stop)\s+hook\s+"jsonhook__context-compact-reminder[^"]*"\s+failed:\s*(.+)$/i;
    const panicRe = /hook\s+"jsonhook__context-compact-reminder[^"]*"\s+panicked:\s*(.+)$/i;

    for (let i = startIdx; i < tailLines.length; i += 1) {
      const line = tailLines[i];
      if (!line.includes("jsonhook__context-compact-reminder")) continue;
      const failedMatch = failedRe.exec(line);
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
      const panicMatch = panicRe.exec(line);
      if (panicMatch) {
        panicCount += 1;
        const ts = parseGlogTimestamp(line, nowMs);
        if (ts) { lastPanicAt = ts.label; lastPanicAtMs = ts.ms; }
        lastPanicSnippet = panicMatch[1].trim().slice(0, 140);
      }
    }

    const useFailed = failedCount > 0;
    return {
      exists: true, active, serverStartedAtMs,
      errorCount: useFailed ? failedCount : panicCount,
      lastErrorAt: useFailed ? lastFailedAt : lastPanicAt,
      lastErrorAtMs: useFailed ? lastFailedAtMs : lastPanicAtMs,
      lastErrorSnippet: useFailed ? lastFailedSnippet : lastPanicSnippet,
      allErrorsTransientTimeout: panicCount === 0 && failedCount > 0 && nonTimeoutFailedCount === 0,
    };
  } catch {
    return empty;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** 检查绝对/相对路径型可执行文件或脚本在磁盘上是否存在（裸命令名如 node 交由 PATH 解析） */
function isRunnableTargetPresent(target, hooksDir) {
  if (!target || !fs.existsSync(target.scriptPath)) return false;
  if (target.nodePath && (path.isAbsolute(target.nodePath) || target.nodePath.includes("/") || target.nodePath.includes("\\"))) {
    return fs.existsSync(path.resolve(hooksDir, target.nodePath));
  }
  return true;
}

/**
 * 职责：综合校验 400K 压缩提醒 Hook 的注册配置、可执行路径与 Antigravity 运行日志状态，供看板右上角红绿灯与 CLI `--status` 消费。
 * 参数：options - 可选 geminiDir、hooksPath、optOutPath、logPath、expectedCmd、nowMs（测试隔离用）。
 * 返回值：CompactHookHealth 结构对象（status: ok | warn | error | disabled | unavailable）。
 */
export function inspectCompactReminderHookHealth(options = {}) {
  const nowMs = typeof options.nowMs === "number" ? options.nowMs : Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  const geminiDir = options.geminiDir !== undefined
    ? options.geminiDir
    : options.hooksPath
      ? path.dirname(options.hooksPath)
      : DEFAULT_GEMINI_DIR;
  const hooksPath = options.hooksPath || DEFAULT_HOOKS_PATH;
  const hooksDir = path.dirname(hooksPath);
  const expectedCmd = options.expectedCmd || `"${process.execPath}" "${SCRIPT_PATH}"`;
  const optOutPath = options.optOutPath !== undefined
    ? options.optOutPath
    : options.hooksPath
      ? null
      : DEFAULT_OPT_OUT_PATH;
  const logPath = options.logPath !== undefined
    ? options.logPath
    : options.hooksPath
      ? ""
      : DEFAULT_LOG_PATH;
  const lastOkPath = options.lastOkPath !== undefined
    ? options.lastOkPath
    : options.hooksPath
      ? null
      : DEFAULT_LAST_OK_PATH;

  const base = (status, summary, detail, extra = {}) => ({
    status,
    summary,
    detail,
    canRepair: false,
    needsRestart: false,
    checkedAt,
    recentErrorCount: 0,
    ...extra,
  });

  if (!geminiDir || !fs.existsSync(geminiDir)) {
    return base("unavailable", "未检测到 Antigravity", "本机未找到 ~/.gemini 配置目录。");
  }

  const skipEnv = process.env.AGY_SKIP_COMPACT_HOOK === "1";
  if (skipEnv || (optOutPath && fs.existsSync(optOutPath))) {
    return base(
      "disabled",
      "400K 提醒已关闭",
      skipEnv
        ? "已通过环境变量 AGY_SKIP_COMPACT_HOOK=1 禁用自动启用。"
        : "已关闭（免重启 Antigravity 即刻生效），需要时点击可随时重新启用。",
      { canRepair: !skipEnv }
    );
  }

  const logInfo = scanAntigravityHookLog(logPath, nowMs);
  const logExtra = logInfo.errorCount > 0
    ? { recentErrorCount: logInfo.errorCount, lastErrorAt: logInfo.lastErrorAt || undefined, lastErrorSnippet: logInfo.lastErrorSnippet || undefined }
    : {};

  if (!fs.existsSync(hooksPath)) {
    return base("error", "未注册 400K 提醒", "尚未在 hooks.json 中注册 400K 上下文提醒，点击一键修复即可安装。", { canRepair: true });
  }

  let hooks;
  let hooksMtimeMs = 0;
  try {
    hooksMtimeMs = fs.statSync(hooksPath).mtimeMs;
    hooks = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
    if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) {
      return base("error", "hooks.json 格式异常", "hooks.json 根节点不是 JSON 对象，请检查文件格式。", logExtra);
    }
  } catch {
    return base("error", "hooks.json 无法解析", "hooks.json 存在语法错误，请手工修复 JSON 格式后复检。", logExtra);
  }

  const entry = hooks[HOOK_KEY];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return base("error", "未注册 400K 提醒", "hooks.json 中缺少 context-compact-reminder 条目，点击一键修复即可自动补装。", { canRepair: true });
  }

  const extraKeys = Object.keys(entry).some((k) => !OWNED_HOOK_KEYS.has(k));
  const preList = Array.isArray(entry.PreInvocation) ? entry.PreInvocation : [];
  const stopList = Array.isArray(entry.Stop) ? entry.Stop : [];
  const preTarget = preList.length === 1 ? parseManagedCommand(preList[0]?.command, expectedCmd, hooksDir) : null;
  const stopTarget = stopList.length === 1 ? parseManagedCommand(stopList[0]?.command, expectedCmd, hooksDir) : null;
  const isOwned = !extraKeys && preTarget !== null && (entry.Stop === undefined || stopTarget !== null);

  if (entry.enabled === false) {
    return base(
      "error",
      "400K 提醒已被禁用",
      "hooks.json 中 context-compact-reminder 的 enabled 为 false。",
      { canRepair: isOwned, ...logExtra }
    );
  }

  if (!isOwned) {
    if (logInfo.active && logInfo.errorCount > 0) {
      return base(
        "error",
        "自定义 400K Hook 报错",
        `检测到非本仓库托管的同名 Hook 在当前 Antigravity 进程中报错 ${logInfo.errorCount} 次，为防误覆盖未自动改动。`,
        logExtra
      );
    }
    return base(
      "warn",
      "使用自定义 400K Hook",
      "hooks.json 中的 context-compact-reminder 非本仓库托管，为防误覆盖已保留你的自定义配置。"
    );
  }

  if (preTarget.kind === "legacy" || stopTarget?.kind === "legacy") {
    return base(
      "error",
      "仍指向旧版崩溃脚本",
      "当前配置指向旧版 context-compact-reminder.mjs（会触发 Antigravity 宿主崩溃），点击一键修复可自动升级为新版。",
      { canRepair: true, ...logExtra }
    );
  }

  if (!isRunnableTargetPresent(preTarget, hooksDir) || (stopTarget && !isRunnableTargetPresent(stopTarget, hooksDir))) {
    return base(
      "error",
      "Hook 执行路径已失效",
      "hooks.json 指向的 Node 或脚本文件不存在（常见于切换 Node 版本或移动目录），点击一键修复可刷新为当前路径。",
      { canRepair: true, ...logExtra }
    );
  }

  if (stopList.length === 0) {
    return base(
      "warn",
      "缺少 Stop 兜底钩子",
      "当前仅注册了 PreInvocation，建议一键修复补齐 Stop 兜底，防止长轮次遗漏压缩提醒。",
      { canRepair: true, ...logExtra }
    );
  }

  if (logInfo.exists && logInfo.active && logInfo.errorCount > 0) {
    let lastOkAtMs = null;
    if (lastOkPath) {
      try { lastOkAtMs = fs.statSync(lastOkPath).mtimeMs; } catch { /* ignore */ }
    }
    const recoveredAfterError = logInfo.lastErrorAtMs !== null && lastOkAtMs !== null && lastOkAtMs > logInfo.lastErrorAtMs + 1000;
    const staleTransientTimeout =
      logInfo.allErrorsTransientTimeout &&
      logInfo.lastErrorAtMs !== null &&
      nowMs - logInfo.lastErrorAtMs > TRANSIENT_TIMEOUT_WINDOW_MS;
    if (!recoveredAfterError && !staleTransientTimeout) {
      const configNewerThanServer = logInfo.serverStartedAtMs !== null && hooksMtimeMs > logInfo.serverStartedAtMs + 2000;
      if (configNewerThanServer) {
        return base(
          "warn",
          "配置已修复，需重启 Antigravity",
          "磁盘上的新版配置已就绪，但当前 Antigravity 仍按启动时的内存缓存报错；完全退出并重开 Antigravity 即可生效。",
          { needsRestart: true, ...logExtra }
        );
      }
      return base(
        "error",
        "400K 提醒运行报错",
        `当前 Antigravity 进程执行 400K Hook 已失败 ${logInfo.errorCount} 次，提醒可能未正常生效。`,
        logExtra
      );
    }
  }

  return base("ok", "400K 提醒运行正常", "PreInvocation 与 Stop 兜底配置完整，当前 Antigravity 日志无报错。");
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  if (process.argv.includes("--install") || process.argv.includes("--auto-install")) {
    const res = installCompactReminderHook({ auto: process.argv.includes("--auto-install") });
    console.log(res.installed ? `✓ ${res.reason}` : `· ${res.reason}`);
  } else if (process.argv.includes("--uninstall")) {
    const res = uninstallCompactReminderHook();
    console.log(res.removed ? `✓ ${res.reason}` : `· ${res.reason}`);
  } else if (process.argv.includes("--status")) {
    process.stdout.write(`${JSON.stringify(inspectCompactReminderHookHealth(), null, 2)}\n`);
  } else {
    let raw = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      raw += chunk;
    });
    process.stdin.on("end", () => {
      try {
        const payload = raw.trim() ? JSON.parse(raw) : {};
        process.stdout.write(`${JSON.stringify(handleHookPayload(payload))}\n`);
        // 节流记录最近一次成功执行时间戳（30s），用于日志中偶发超时后自动回绿
        try {
          const prevMtime = fs.existsSync(DEFAULT_LAST_OK_PATH) ? fs.statSync(DEFAULT_LAST_OK_PATH).mtimeMs : 0;
          if (Date.now() - prevMtime >= 30_000) {
            fs.mkdirSync(path.dirname(DEFAULT_LAST_OK_PATH), { recursive: true });
            fs.writeFileSync(DEFAULT_LAST_OK_PATH, `${new Date().toISOString()}\n`, "utf8");
          }
        } catch { /* ignore */ }
      } catch {
        // 异常静默降级，绝不阻塞主会话
        process.stdout.write("{}\n");
      }
    });
  }
}
