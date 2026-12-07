/**
 * Input: 本地 ~/.config/mitok/family-budget.json（由 peer-push 或本地单人预算控制器原子写入）与 ~/.hamiji-sta/family-hook-state.json 提醒冷却记录。
 * Output: 导出 writeFamilyBudgetSnapshot、readFamilyBudgetSnapshot 与 evaluateFamilyBudgetReminder，供 PreInvocation Hook 零侵入追加家庭拼车/个人预算软提醒。
 * Pos: 本地 Antigravity 家庭拼车与个人预算分级软提醒护栏模块（scripts/family-budget-hook.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_FAMILY_BUDGET_PATH = path.join(os.homedir(), ".config", "mitok", "family-budget.json");
export const DEFAULT_FAMILY_HOOK_STATE_PATH = path.join(os.homedir(), ".hamiji-sta", "family-hook-state.json");
export const FAMILY_BUDGET_MARKER = "[MITOK_FAMILY_BUDGET]";

const BUDGET_STALE_MS = 12 * 3600_000; // 超过 12 小时未同步视为陈旧，静默放行避免误报
const OVER_COOLDOWN_MS = 30 * 60_000; // 超红线每 30 分钟温和提醒一次，避免每轮刷屏
const PAUSE_COOLDOWN_MS = 10 * 60_000; // 车主手动标记暂停每 10 分钟强提醒一次

function writeJsonAtomic(filePath, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode });
  fs.renameSync(tmp, filePath);
}

/** 原子落盘成员/个人最新预算状态，供 PreInvocation Hook 与本地看板只读消费 */
export function writeFamilyBudgetSnapshot(snapshot, budgetPath = DEFAULT_FAMILY_BUDGET_PATH) {
  if (!snapshot || typeof snapshot !== "object") return false;
  writeJsonAtomic(budgetPath, snapshot, 0o600);
  return true;
}

/** 只读加载最新且未过期的家庭车预算快照（文件缺失、损坏或超 12h 均返回 null） */
export function readFamilyBudgetSnapshot(budgetPath = DEFAULT_FAMILY_BUDGET_PATH, nowMs = Date.now()) {
  try {
    if (!budgetPath || !fs.existsSync(budgetPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(budgetPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || !parsed.updatedAt) return null;
    const updMs = Date.parse(parsed.updatedAt);
    if (!Number.isFinite(updMs) || nowMs - updMs > BUDGET_STALE_MS || updMs - nowMs > 3600_000) return null;
    return parsed;
  } catch {
    return null;
  }
}

function readHookState(statePath) {
  try {
    if (!statePath || !fs.existsSync(statePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function formatResetHint(resetInHours) {
  if (!Number.isFinite(Number(resetInHours)) || Number(resetInHours) <= 0) return "";
  const h = Number(resetInHours);
  if (h >= 24) return `，距重置约 ${(h / 24).toFixed(1).replace(/\.0$/, "")} 天`;
  return `，距重置约 ${Math.max(1, Math.round(h))} 小时`;
}

/**
 * 职责：根据本地缓存的家庭车预算状态决定是否返回一条非阻断软提醒 systemMessage。
 * 规则：1) 重置前余量宽限期或正常态静默放行；2) 80% 预警每周期仅提醒 1 次；3) 100% 超额每 30 分钟提醒 1 次；4) 车主暂停每 10 分钟提醒 1 次。
 */
export function evaluateFamilyBudgetReminder(options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const budgetPath = options.budgetPath || process.env.MITOK_FAMILY_BUDGET_FILE || DEFAULT_FAMILY_BUDGET_PATH;
  const statePath = options.statePath || process.env.MITOK_FAMILY_HOOK_STATE_FILE || DEFAULT_FAMILY_HOOK_STATE_PATH;

  const snap = readFamilyBudgetSnapshot(budgetPath, nowMs);
  if (!snap || snap.graceActive || snap.status === "ok" || snap.status === "grace") return null;

  const level = snap.ownerAction === "pause" || snap.status === "paused"
    ? "paused"
    : snap.status === "over"
      ? "over"
      : snap.status === "warn"
        ? "warn"
        : "";
  if (!level) return null;

  const cycleKey = String(snap.resetTime || snap.updatedAt.slice(0, 10));
  const dedupeKey = `${snap.memberId || "self"}|${cycleKey}|${level}`;
  const state = readHookState(statePath);
  const lastAt = Number(state[dedupeKey] || 0);

  if (level === "warn" && lastAt > 0) return null;
  if (level === "over" && nowMs - lastAt < OVER_COOLDOWN_MS) return null;
  if (level === "paused" && nowMs - lastAt < PAUSE_COOLDOWN_MS) return null;

  const nextState = { ...state, [dedupeKey]: nowMs };
  // 清理超过 14 天的陈旧去重键，保持文件极小
  for (const [k, ts] of Object.entries(nextState)) {
    if (nowMs - Number(ts) > 14 * 86_400_000) delete nextState[k];
  }
  try {
    writeJsonAtomic(statePath, nextState, 0o600);
  } catch {
    /* 写去重状态失败不阻断对话 */
  }

  const poolName = String(snap.poolName || "家庭拼车").trim();
  const memberLabel = String(snap.memberLabel || "当前成员").trim();
  const usedPool = Number.isFinite(Number(snap.usedPoolPct)) ? `${snap.usedPoolPct}%` : `占已报 ${snap.shareOfReportedPct ?? 0}%`;
  const sharePart = Number.isFinite(Number(snap.fairSharePct)) ? ` / 个人份额 ${snap.fairSharePct}%` : "";
  const pctPart = Number.isFinite(Number(snap.usedPctOfShare)) ? `（已用 ${snap.usedPctOfShare}%）` : "";
  const poolPart = Number.isFinite(Number(snap.poolRemainingPct)) ? `，总池剩 ${snap.poolRemainingPct}%` : "";
  const resetPart = formatResetHint(snap.resetInHours);

  if (level === "paused") {
    return (
      `${FAMILY_BUDGET_MARKER} 车主已对「${memberLabel}」标记暂停使用（${poolName}：总池已用 ${usedPool}${sharePart}${pctPart}${poolPart}${resetPart}）。` +
      `请正常简短回复当前消息，并在回复末尾原样附上一行醒目提示：\n\n` +
      `> ⛔ **${poolName} · 暂停提醒**：车主已临时标记暂停使用（已用 ${usedPool}${sharePart}${pctPart}${poolPart}${resetPart}），请先与车主确认或等待放行。`
    );
  }
  if (level === "over") {
    return (
      `${FAMILY_BUDGET_MARKER} 「${memberLabel}」已达本周共享份额红线（${poolName}：已用 ${usedPool}${sharePart}${pctPart}${poolPart}${resetPart}，非阻断提醒，勿停工）。` +
      `请正常完成本轮回复，并在最终回复末尾附上一行精简提示：\n\n` +
      `> 🔴 **${poolName} · 已达个人份额**：本周已用 ${usedPool}${sharePart}${pctPart}${poolPart}${resetPart}，建议切轻模型或联系车主临时放宽。`
    );
  }
  return (
    `${FAMILY_BUDGET_MARKER} 「${memberLabel}」本周共享份额已达预警线（${poolName}：已用 ${usedPool}${sharePart}${pctPart}${poolPart}${resetPart}，非阻断提醒，勿停工）。` +
    `请正常完成本轮回复，并在最终回复末尾附上一行精简提示：\n\n` +
    `> 🟡 **${poolName} · 份额预警**：本周已用 ${usedPool}${sharePart}${pctPart}${poolPart}${resetPart}，注意合理分配节奏或使用 \`/compact\` 省额度。`
  );
}
