#!/usr/bin/env node
/**
 * Input: Antigravity / T3 Code PreInvocation / Stop Hook stdin JSON（含 hookEventName、transcriptPath、modelName 等），或命令行参数 --install / --auto-install / --uninstall / --status。
 * Output: 上下文 Prompt（input_tokens + cache_read_tokens）在当前压缩周期首次达到 400K 时，通过 PreInvocation 注入纯 systemMessage 引导模型在回复末尾附 1 行轻引用提示 + 1 行裸 `/compact` 复制框（保留右上角一键复制且粘贴即呼出斜杠菜单；省略 metadata 规避宿主 scrubMessage panic），并由 Stop Hook 单次兜底确保长轮次遗漏时补发同样轻量的样式 B 提示（绝不死循环、绝不熔断）；并重导出 compact-hook-lifecycle.mjs 的原生与 T3 Code 多端安装/卸载/健康体检能力。
 * Pos: Antigravity 与 T3 Code 全局 400K 上下文压缩软提醒 Hook 脚本（service:install 自动无侵入注册，支持随时卸载）（scripts/compact-reminder-hook.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { evaluateFamilyBudgetReminder } from "./family-budget-hook.mjs";
import {
  DEFAULT_LAST_OK_PATH,
  DEFAULT_OPT_OUT_PATH,
  HOOK_KEY,
  REMINDER_MARKER,
  disableCompactReminderHook,
  discoverCompactHookTargets,
  inspectCompactReminderHookHealth,
  installCompactReminderHook,
  uninstallCompactReminderHook,
} from "./compact-hook-lifecycle.mjs";

export {
  HOOK_KEY,
  REMINDER_MARKER,
  disableCompactReminderHook,
  discoverCompactHookTargets,
  inspectCompactReminderHookHealth,
  installCompactReminderHook,
  uninstallCompactReminderHook,
};

export const REMIND_THRESHOLD_TOKENS = 400_000; // 触发软提醒的 Prompt Token 水位线（400K）
export const STOP_REMINDER_MARKER = "[CONTEXT_COMPACT_400K_STOP]"; // Stop 兜底补发轻量提示的周期去重标记
export const CARD_HEADING_PREFIX = "上下文已达 "; // 模型实际输出轻量压缩提示的前缀（用于周期去重检测）

const CYCLE_RESET_TOKENS = 250_000; // 若无显式 CHECKPOINT，Prompt 回落至 250K 以下视为新压缩周期
const CHUNK_BYTES = 256 * 1024; // 逆向分块读取步长（256KB），避免大 transcript 全量读入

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

/** 检查 400K 压缩提醒是否已被用户实时关闭（免重启 Antigravity / T3 Code 即刻生效；测试中需显式传 optOutPath 避免受本机状态污染） */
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
