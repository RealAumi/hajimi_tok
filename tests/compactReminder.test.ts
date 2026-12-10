/**
 * Input: vitest 断言工具、node:crypto/fs/net/os/path/child_process，server/app HTTP 服务工厂以及 scripts/compact-reminder-hook.mjs 导出函数。
 * Output: 覆盖 400K 上下文软提醒 Hook 的触发阈值、零熔断、防宿主 metadata panic 回归、极简 1 行引用 + 裸 `/compact` 模板、Stop 单次兜底与防死循环、周期去重、CHECKPOINT/回落重置、跨块 UTF-8 边界、CLI 管道、遗留旧脚本安全迁移、原生与 T3 Code 多端隔离目录/软链保护/自定义防覆盖/ACP 日志体检及 /api/hook/compact/* HTTP 路由测试。
 * Pos: 可选 400K 压缩软提醒 Hook 单元测试套件（tests/compactReminder.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { CompactHookHealth, TelemetryProvider } from "../src/types/telemetry";
import { createTelemetryHttpServer } from "../server/app";

const SCRIPT_ABS = path.resolve(process.cwd(), "scripts/compact-reminder-hook.mjs");

interface HookModule {
  HOOK_KEY: string;
  REMINDER_MARKER: string;
  STOP_REMINDER_MARKER: string;
  CARD_HEADING_PREFIX: string;
  handlePreInvocation: (payload: Record<string, unknown>, extraOpts?: { optOutPath?: string | null }) => Record<string, unknown>;
  handleStop: (payload: Record<string, unknown>, extraOpts?: { optOutPath?: string | null }) => Record<string, unknown>;
  installCompactReminderHook: (opts?: {
    hooksPath?: string;
    homeDir?: string;
    geminiDir?: string;
    t3UserdataDir?: string;
    expectedCmd?: string;
    auto?: boolean;
    optOutPath?: string | null;
  }) => {
    installed: boolean;
    reason: string;
  };
  disableCompactReminderHook: (opts?: { optOutPath?: string; homeDir?: string }) => {
    disabled: boolean;
    reason: string;
  };
  uninstallCompactReminderHook: (opts?: {
    hooksPath?: string;
    homeDir?: string;
    geminiDir?: string;
    t3UserdataDir?: string;
    expectedCmd?: string;
    optOutPath?: string | null;
  }) => {
    removed: boolean;
    reason: string;
  };
  inspectCompactReminderHookHealth: (opts?: {
    geminiDir?: string;
    hooksPath?: string;
    homeDir?: string;
    t3UserdataDir?: string;
    optOutPath?: string | null;
    lastOkPath?: string | null;
    logPath?: string;
    expectedCmd?: string;
    nowMs?: number;
  }) => CompactHookHealth;
}

const tempDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJsonl(dir: string, name: string, rows: Array<Record<string, unknown> | string>): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(
    filePath,
    `${rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n")}\n`,
    "utf8"
  );
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("400K Context Compact Soft-Reminder Hook", () => {
  it("triggers once at >=400K without termination, suppresses repeats until CHECKPOINT/drop, and handles UTF-8 chunk boundaries", async () => {
    const mod = (await import(pathToFileURL(SCRIPT_ABS).href)) as HookModule;
    const dir = mkTmp("hamiji-compact-hook-");

    // 1. 缺失/损坏/未达阈值均静默返回空对象
    expect(mod.handlePreInvocation({ transcriptPath: path.join(dir, "missing.jsonl") })).toEqual({});
    const badPath = writeJsonl(dir, "bad.jsonl", ["{broken"]);
    expect(mod.handlePreInvocation({ transcriptPath: badPath })).toEqual({});
    const underPath = writeJsonl(dir, "under.jsonl", [
      { type: "PLANNER_RESPONSE", input_tokens: 99_999, cache_read_tokens: 300_000 },
    ]);
    expect(mod.handlePreInvocation({ transcriptPath: underPath, modelName: "gemini-4-neon-xhigh" })).toEqual({});

    // 2. 首次跨过 400K：输出纯 systemMessage 结尾指令（省略 metadata 防 Antigravity scrubMessage panic），且绝不熔断（terminationBehavior === ""）
    const crossPath = writeJsonl(dir, "cross.jsonl", [
      { type: "PLANNER_RESPONSE", input_tokens: 5_000, cache_read_tokens: 400_000 },
    ]);
    const res1 = mod.handlePreInvocation({ transcriptPath: crossPath, modelName: "gemini-4-neon-xhigh" }) as {
      terminationBehavior: string;
      injectSteps: Array<{ systemMessage: { systemMessage: string; metadata?: Record<string, string> } }>;
    };
    expect(res1.terminationBehavior).toBe("");
    expect(res1.injectSteps).toHaveLength(1);
    expect(res1.injectSteps[0].systemMessage.systemMessage.startsWith(mod.REMINDER_MARKER)).toBe(true);
    expect(res1.injectSteps[0].systemMessage.systemMessage).toContain("> 上下文已达 405K / 512K · 复制粘贴后按 `Tab` → 回车趁热压缩");
    expect(res1.injectSteps[0].systemMessage.systemMessage).toContain("```text\n/compact\n```");
    expect(res1.injectSteps[0].systemMessage.systemMessage).not.toContain("[!WARNING]");
    expect(res1.injectSteps[0].systemMessage.systemMessage).not.toContain("###");
    expect(res1.injectSteps[0].systemMessage.metadata).toBeUndefined();

    // 3. 同压缩周期涨到 470K 或立即重试均不重复提醒
    const repeatPath = writeJsonl(dir, "repeat.jsonl", [
      { type: "PLANNER_RESPONSE", input_tokens: 5_000, cache_read_tokens: 400_000 },
      { type: "SYSTEM_MESSAGE", content: `wrapper\n${mod.REMINDER_MARKER} sent` },
      { type: "PLANNER_RESPONSE", input_tokens: 20_000, cache_read_tokens: 450_000 },
    ]);
    expect(mod.handlePreInvocation({ transcriptPath: repeatPath, modelName: "gemini-4-neon-xhigh" })).toEqual({});

    const retryPath = writeJsonl(dir, "retry.jsonl", [
      { type: "PLANNER_RESPONSE", input_tokens: 5_000, cache_read_tokens: 405_000 },
      { type: "SYSTEM_MESSAGE", content: `${mod.REMINDER_MARKER} sent` },
    ]);
    expect(mod.handlePreInvocation({ transcriptPath: retryPath, modelName: "gemini-4-neon-xhigh" })).toEqual({});

    // 4. CHECKPOINT 压缩后下一周期再达 400K 时重新提醒一次；非 Gemini 4 模型不硬拼 / 512K
    const nextCyclePath = writeJsonl(dir, "next.jsonl", [
      { type: "PLANNER_RESPONSE", input_tokens: 5_000, cache_read_tokens: 400_000 },
      { type: "SYSTEM_MESSAGE", content: `${mod.REMINDER_MARKER} old` },
      { type: "CHECKPOINT", input_tokens: 5_000, cache_read_tokens: 505_000 },
      { type: "PLANNER_RESPONSE", input_tokens: 25_000, cache_read_tokens: 0 },
      { type: "PLANNER_RESPONSE", input_tokens: 10_000, cache_read_tokens: 392_000 },
    ]);
    const res2 = mod.handlePreInvocation({ transcriptPath: nextCyclePath, modelName: "claude-opus-5.5" }) as {
      injectSteps: Array<{ systemMessage: { systemMessage: string; metadata?: Record<string, string> } }>;
    };
    expect(res2.injectSteps).toHaveLength(1);
    expect(res2.injectSteps[0].systemMessage.systemMessage).toContain("402K");
    expect(res2.injectSteps[0].systemMessage.systemMessage).not.toContain("512K");
    expect(res2.injectSteps[0].systemMessage.metadata).toBeUndefined();

    // 5. 超过 256KB 分块且含多字节 UTF-8 中文时仍准确去重
    const bigRows: Array<Record<string, unknown>> = [
      { type: "PLANNER_RESPONSE", input_tokens: 5_000, cache_read_tokens: 400_000 },
      { type: "SYSTEM_MESSAGE", content: `${mod.REMINDER_MARKER} 中文多字节边界验证` },
    ];
    const pad = "中文日志输出填充内容测试边界".repeat(120);
    for (let i = 0; i < 65; i++) bigRows.push({ type: "GENERIC", content: `${i}:${pad}` });
    bigRows.push({ type: "PLANNER_RESPONSE", input_tokens: 10_000, cache_read_tokens: 455_000 });
    const bigPath = writeJsonl(dir, "big.jsonl", bigRows);
    expect(fs.statSync(bigPath).size).toBeGreaterThan(256 * 1024);
    expect(mod.handlePreInvocation({ transcriptPath: bigPath, modelName: "gemini-4-neon-xhigh" })).toEqual({});

    // 6. CLI stdin 管道端到端调用
    const stdout = execFileSync(process.execPath, [SCRIPT_ABS], {
      input: JSON.stringify({ transcriptPath: crossPath, modelName: "gemini-4-neon-xhigh" }),
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout.trim()) as {
      terminationBehavior: string;
      injectSteps: Array<{ systemMessage: { systemMessage: string; metadata?: Record<string, string> } }>;
    };
    expect(parsed.terminationBehavior).toBe("");
    expect(parsed.injectSteps).toHaveLength(1);
    expect(parsed.injectSteps[0].systemMessage.metadata).toBeUndefined();
    expect(parsed.injectSteps[0].systemMessage.systemMessage).toContain(mod.CARD_HEADING_PREFIX);
  });

  it("uses Stop hook as a single-shot slim-tip fallback without looping when model omits the tip", async () => {
    const mod = (await import(pathToFileURL(SCRIPT_ABS).href)) as HookModule;
    const dir = mkTmp("hamiji-compact-stop-");

    // 1. PreInvocation 已注入但模型长轮次遗漏提示：首次 NO_TOOL_CALL (executionNum=0) 触发一次极简样式 B 兜底
    const forgotPath = writeJsonl(dir, "forgot.jsonl", [
      { type: "PLANNER_RESPONSE", input_tokens: 5_000, cache_read_tokens: 410_000, content: "" },
      { type: "SYSTEM_MESSAGE", content: `${mod.REMINDER_MARKER} sent` },
      { type: "PLANNER_RESPONSE", input_tokens: 6_000, cache_read_tokens: 420_000, content: "任务已完成，未附带压缩提示。" },
    ]);
    const stopRes = mod.handleStop({
      hookEventName: "Stop",
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
      executionNum: 0,
      transcriptPath: forgotPath,
      modelName: "gemini-4-neon-xhigh",
    }) as { decision?: string; reason?: string };
    expect(stopRes.decision).toBe("continue");
    expect(stopRes.reason).toContain(mod.STOP_REMINDER_MARKER);
    expect(stopRes.reason).toContain(`> ${mod.CARD_HEADING_PREFIX}426K / 512K · 复制粘贴后按 \`Tab\` → 回车趁热压缩`);
    expect(stopRes.reason).toContain("```text\n/compact\n```");
    expect(stopRes.reason).not.toContain("[!WARNING]");
    expect(stopRes.reason).not.toContain("###");

    // 2. 防死循环硬门禁：executionNum > 0、continuationActive=true、非 NO_TOOL_CALL 均放行停止
    expect(
      mod.handleStop({
        hookEventName: "Stop",
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false,
        executionNum: 1,
        transcriptPath: forgotPath,
      })
    ).toEqual({});
    expect(
      mod.handleStop({
        hookEventName: "Stop",
        terminationReason: "NO_TOOL_CALL",
        continuationActive: true,
        executionNum: 0,
        transcriptPath: forgotPath,
      })
    ).toEqual({});
    expect(
      mod.handleStop({
        hookEventName: "Stop",
        terminationReason: "ERROR",
        continuationActive: false,
        executionNum: 0,
        transcriptPath: forgotPath,
      })
    ).toEqual({});

    // 3. 若模型已渲染样式 B 轻量提示或本周期已触发过 Stop 兜底：零额外调用直接放行
    const renderedPath = writeJsonl(dir, "rendered.jsonl", [
      { type: "PLANNER_RESPONSE", input_tokens: 5_000, cache_read_tokens: 410_000, content: "" },
      { type: "SYSTEM_MESSAGE", content: `${mod.REMINDER_MARKER} sent` },
      {
        type: "PLANNER_RESPONSE",
        input_tokens: 6_000,
        cache_read_tokens: 420_000,
        content: `已完成。\n> ${mod.CARD_HEADING_PREFIX}426K / 512K · 复制粘贴后按 \`Tab\` → 回车趁热压缩\n\`\`\`text\n/compact\n\`\`\``,
      },
    ]);
    expect(
      mod.handleStop({
        hookEventName: "Stop",
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false,
        executionNum: 0,
        transcriptPath: renderedPath,
      })
    ).toEqual({});

    const stopAlreadySentPath = writeJsonl(dir, "stop-sent.jsonl", [
      { type: "PLANNER_RESPONSE", input_tokens: 5_000, cache_read_tokens: 410_000, content: "done" },
      { type: "SYSTEM_MESSAGE", content: `Stop hook blocked termination: ${mod.STOP_REMINDER_MARKER}` },
      { type: "PLANNER_RESPONSE", input_tokens: 6_000, cache_read_tokens: 420_000, content: "next turn" },
    ]);
    expect(
      mod.handleStop({
        hookEventName: "Stop",
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false,
        executionNum: 0,
        transcriptPath: stopAlreadySentPath,
      })
    ).toEqual({});

    // 4. CLI 管道路由 hookEventName: "Stop"
    const stopStdout = execFileSync(process.execPath, [SCRIPT_ABS], {
      input: JSON.stringify({
        hookEventName: "Stop",
        terminationReason: "NO_TOOL_CALL",
        continuationActive: false,
        executionNum: 0,
        transcriptPath: forgotPath,
        modelName: "gemini-4-neon-xhigh",
      }),
      encoding: "utf8",
    });
    const stopParsed = JSON.parse(stopStdout.trim()) as { decision?: string; reason?: string };
    expect(stopParsed.decision).toBe("continue");
    expect(stopParsed.reason).toContain(mod.STOP_REMINDER_MARKER);
  });

  it("installs and uninstalls safely into hooks.json without clobbering existing or custom hooks", async () => {
    const mod = (await import(pathToFileURL(SCRIPT_ABS).href)) as HookModule;
    const dir = mkTmp("hamiji-compact-install-");
    const hooksPath = path.join(dir, "hooks.json");

    // 1. 已有 ponytail Hook 时无侵入合并安装
    fs.writeFileSync(hooksPath, JSON.stringify({ ponytail: { enabled: true, SessionStart: [] } }), "utf8");
    const installed = mod.installCompactReminderHook({ hooksPath });
    expect(installed.installed).toBe(true);
    const afterInstall = JSON.parse(fs.readFileSync(hooksPath, "utf8")) as Record<string, { PreInvocation?: unknown[]; Stop?: unknown[] }>;
    expect(afterInstall.ponytail).toEqual({ enabled: true, SessionStart: [] });
    expect(afterInstall[mod.HOOK_KEY]?.PreInvocation).toHaveLength(1);
    expect(afterInstall[mod.HOOK_KEY]?.Stop).toHaveLength(1);

    // 1.5 旧版仅含 PreInvocation 的本脚本条目可无损升级补齐 Stop（同时保留 ponytail）
    fs.writeFileSync(
      hooksPath,
      JSON.stringify({
        ponytail: { enabled: true, SessionStart: [] },
        [mod.HOOK_KEY]: {
          enabled: true,
          PreInvocation: [{ type: "command", command: `node "${SCRIPT_ABS}"`, timeout: 5 }],
        },
      }),
      "utf8"
    );
    expect(mod.installCompactReminderHook({ hooksPath }).installed).toBe(true);
    const upgraded = JSON.parse(fs.readFileSync(hooksPath, "utf8")) as Record<string, { Stop?: unknown[] }>;
    expect(upgraded[mod.HOOK_KEY]?.Stop).toHaveLength(1);

    // 2. 卸载只删除本 Hook，完整保留 ponytail
    const removed = mod.uninstallCompactReminderHook({ hooksPath });
    expect(removed.removed).toBe(true);
    const afterUninstall = JSON.parse(fs.readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
    expect(afterUninstall.ponytail).toEqual({ enabled: true, SessionStart: [] });
    expect(mod.HOOK_KEY in afterUninstall).toBe(false);

    // 3. 遇到自定义同名 Hook 或损坏 JSON 拒绝覆盖
    fs.writeFileSync(
      hooksPath,
      JSON.stringify({ [mod.HOOK_KEY]: { enabled: true, PreInvocation: [{ type: "command", command: "custom.sh" }] } }),
      "utf8"
    );
    expect(mod.installCompactReminderHook({ hooksPath }).installed).toBe(false);
    expect(mod.uninstallCompactReminderHook({ hooksPath }).removed).toBe(false);

    fs.writeFileSync(hooksPath, "{broken", "utf8");
    expect(mod.installCompactReminderHook({ hooksPath }).installed).toBe(false);

    // 4. --auto-install 自动推送安装；卸载写入退订标记后自动推送跳过；显式 --install 清除退订并恢复安装
    const autoHooksPath = path.join(dir, "auto-hooks.json");
    const optOutPath = path.join(dir, "compact-hook-disabled");
    expect(mod.installCompactReminderHook({ hooksPath: autoHooksPath, optOutPath, auto: true }).installed).toBe(true);
    expect(mod.uninstallCompactReminderHook({ hooksPath: autoHooksPath, optOutPath }).removed).toBe(true);
    expect(fs.existsSync(optOutPath)).toBe(true);
    expect(mod.installCompactReminderHook({ hooksPath: autoHooksPath, optOutPath, auto: true }).installed).toBe(false);
    expect(mod.installCompactReminderHook({ hooksPath: autoHooksPath, optOutPath, auto: false }).installed).toBe(true);
    expect(fs.existsSync(optOutPath)).toBe(false);

    // 5. 早期 11-27 遗留旧脚本（带 PATH= 前缀与双标记）允许安全自动迁移；同名但无标记的陌生脚本拒绝覆盖
    const legacyDir = mkTmp("hamiji-compact-legacy-");
    const legacyHooksDir = path.join(legacyDir, "hooks");
    fs.mkdirSync(legacyHooksDir, { recursive: true });
    const legacyScriptPath = path.join(legacyHooksDir, "context-compact-reminder.mjs");
    const legacyHooksPath = path.join(legacyDir, "hooks.json");
    fs.writeFileSync(
      legacyScriptPath,
      `export const REMIND_THRESHOLD_TOKENS = 400_000;\nexport const REMINDER_MARKER = "${mod.REMINDER_MARKER}";\n`,
      "utf8"
    );
    fs.writeFileSync(
      legacyHooksPath,
      JSON.stringify({
        ponytail: { enabled: true },
        [mod.HOOK_KEY]: {
          enabled: true,
          PreInvocation: [{ type: "command", command: 'PATH="/opt/homebrew/bin:$PATH" node ./hooks/context-compact-reminder.mjs', timeout: 5 }],
        },
      }),
      "utf8"
    );
    expect(mod.installCompactReminderHook({ hooksPath: legacyHooksPath, auto: true }).installed).toBe(true);
    const migrated = JSON.parse(fs.readFileSync(legacyHooksPath, "utf8")) as Record<string, { Stop?: unknown[] }>;
    expect(migrated.ponytail).toEqual({ enabled: true });
    expect(migrated[mod.HOOK_KEY]?.Stop).toHaveLength(1);

    // 无标记的陌生同名文件不得覆盖
    fs.writeFileSync(legacyScriptPath, "console.log('unrelated custom script');\n", "utf8");
    fs.writeFileSync(
      legacyHooksPath,
      JSON.stringify({
        [mod.HOOK_KEY]: {
          enabled: true,
          PreInvocation: [{ type: "command", command: "node ./hooks/context-compact-reminder.mjs", timeout: 5 }],
        },
      }),
      "utf8"
    );
    expect(mod.installCompactReminderHook({ hooksPath: legacyHooksPath, auto: true }).installed).toBe(false);
  });

  it("inspects hook config, paths, and Antigravity log across ok/warn/error/disabled/unavailable states", async () => {
    const mod = (await import(pathToFileURL(SCRIPT_ABS).href)) as HookModule;
    const dir = mkTmp("hamiji-compact-health-");
    const geminiDir = path.join(dir, ".gemini");
    const hooksPath = path.join(geminiDir, "config", "hooks.json");
    const optOutPath = path.join(dir, "disabled");
    const logPath = path.join(dir, "language_server.log");
    const now = new Date(2026, 11, 1, 19, 10, 0).getTime();

    // 1. 未安装 Antigravity (~/.gemini 不存在) -> unavailable
    expect(mod.inspectCompactReminderHookHealth({ geminiDir, hooksPath, optOutPath, logPath, nowMs: now }).status).toBe("unavailable");

    fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
    // 2. 退订标记 -> disabled (支持重新启用)
    fs.writeFileSync(optOutPath, "2026-12-01T00:00:00Z\n", "utf8");
    const disabled = mod.inspectCompactReminderHookHealth({ geminiDir, hooksPath, optOutPath, logPath, nowMs: now });
    expect(disabled.status).toBe("disabled");
    expect(disabled.canRepair).toBe(true);
    fs.rmSync(optOutPath);

    // 3. 缺少 hooks.json -> error (支持一键修复)
    const missing = mod.inspectCompactReminderHookHealth({ geminiDir, hooksPath, optOutPath, logPath, nowMs: now });
    expect(missing.status).toBe("error");
    expect(missing.canRepair).toBe(true);

    // 4. 失效 Node 路径 -> error (支持一键修复)
    fs.writeFileSync(
      hooksPath,
      JSON.stringify({
        [mod.HOOK_KEY]: {
          enabled: true,
          PreInvocation: [{ type: "command", command: `"/nonexistent/v99/bin/node" "${SCRIPT_ABS}"`, timeout: 5 }],
          Stop: [{ type: "command", command: `"/nonexistent/v99/bin/node" "${SCRIPT_ABS}"`, timeout: 5 }],
        },
      }),
      "utf8"
    );
    const staleNode = mod.inspectCompactReminderHookHealth({ geminiDir, hooksPath, optOutPath, logPath, nowMs: now });
    expect(staleNode.status).toBe("error");
    expect(staleNode.canRepair).toBe(true);

    // 4.5 非本仓库托管的自定义 Hook -> warn 且拒绝自动覆盖 (canRepair=false)
    fs.writeFileSync(
      hooksPath,
      JSON.stringify({
        [mod.HOOK_KEY]: {
          enabled: true,
          PreInvocation: [{ type: "command", command: "/usr/local/bin/custom-hook.sh", timeout: 5 }],
        },
      }),
      "utf8"
    );
    const customHook = mod.inspectCompactReminderHookHealth({ geminiDir, hooksPath, optOutPath, logPath, nowMs: now });
    expect(customHook.status).toBe("warn");
    expect(customHook.canRepair).toBe(false);

    // 5. 仅含 PreInvocation 缺 Stop -> warn (支持一键修复)
    fs.writeFileSync(
      hooksPath,
      JSON.stringify({
        [mod.HOOK_KEY]: {
          enabled: true,
          PreInvocation: [{ type: "command", command: `"${process.execPath}" "${SCRIPT_ABS}"`, timeout: 5 }],
        },
      }),
      "utf8"
    );
    const noStop = mod.inspectCompactReminderHookHealth({ geminiDir, hooksPath, optOutPath, logPath, nowMs: now });
    expect(noStop.status).toBe("warn");
    expect(noStop.canRepair).toBe(true);

    // 6. 一键安装完整配置 + Antigravity 重启于配置之后且无报错 -> ok (绿灯)
    expect(mod.installCompactReminderHook({ hooksPath, optOutPath }).installed).toBe(true);
    const hooksTime = new Date(2026, 11, 1, 18, 52, 0);
    fs.utimesSync(hooksPath, hooksTime, hooksTime);
    fs.writeFileSync(
      logPath,
      "ERROR: logging before google.Init: I1201 19:03:25.000000 1 server.go:2796] Starting language server process with pid 123\n",
      "utf8"
    );
    const logTime = new Date(2026, 11, 1, 19, 9, 0);
    fs.utimesSync(logPath, logTime, logTime);
    const ok = mod.inspectCompactReminderHookHealth({ geminiDir, hooksPath, optOutPath, logPath, nowMs: now });
    expect(ok.status).toBe("ok");
    expect(ok.recentErrorCount).toBe(0);
    expect(ok.needsRestart).toBe(false);

    // 6.5 无运行报错时即使共享 hooks.json 被其他 Hook 或重复落盘刷新 mtime，也不得误报待重启
    const touchedHooksTime = new Date(2026, 11, 1, 19, 8, 30);
    fs.utimesSync(hooksPath, touchedHooksTime, touchedHooksTime);
    const stillOk = mod.inspectCompactReminderHookHealth({ geminiDir, hooksPath, optOutPath, logPath, nowMs: now });
    expect(stillOk.status).toBe("ok");
    expect(stillOk.needsRestart).toBe(false);
    fs.utimesSync(hooksPath, hooksTime, hooksTime);

    // 7. 当前已加载配置的 Antigravity 运行期报 panic -> error (红灯 + 捕获报错摘要)
    fs.appendFileSync(
      logPath,
      'ERROR: logging before google.Init: E1201 19:08:10.123456 99 hookcaller.go:56] hook "jsonhook__context-compact-reminder_PreInvocation_0_0" panicked: type mismatch: cannot convert string to message\n' +
      'ERROR: logging before google.Init: E1201 19:08:10.123500 99 provider.go:34] pre-invocation hook "jsonhook__context-compact-reminder_PreInvocation_0_0" failed: hook jsonhook__context-compact-reminder_PreInvocation_0_0 panicked: type mismatch: cannot convert string to message\n',
      "utf8"
    );
    fs.utimesSync(logPath, logTime, logTime);
    const runtimeErr = mod.inspectCompactReminderHookHealth({ geminiDir, hooksPath, optOutPath, logPath, nowMs: now });
    expect(runtimeErr.status).toBe("error");
    expect(runtimeErr.recentErrorCount).toBe(1);
    expect(runtimeErr.lastErrorAt).toBe("12-01 19:08:10");
    expect(runtimeErr.lastErrorSnippet).toContain("type mismatch");

    // 8. 磁盘配置更新晚于当前 Antigravity 启动时间 -> warn + needsRestart (黄灯提醒重启)
    const newerHooksTime = new Date(2026, 11, 1, 19, 8, 30);
    fs.utimesSync(hooksPath, newerHooksTime, newerHooksTime);
    const needsRestart = mod.inspectCompactReminderHookHealth({ geminiDir, hooksPath, optOutPath, logPath, nowMs: now });
    expect(needsRestart.status).toBe("warn");
    expect(needsRestart.needsRestart).toBe(true);

    // 9. 偶发系统唤醒/拥塞超时：10 分钟内无成功心跳仍报红；超过 10 分钟或有更新的成功心跳自动回绿
    const timeoutLogPath = path.join(dir, "timeout.log");
    const lastOkPath = path.join(dir, "last-ok");
    fs.utimesSync(hooksPath, hooksTime, hooksTime);
    fs.writeFileSync(
      timeoutLogPath,
      "ERROR: logging before google.Init: I1201 19:03:25.000000 1 server.go:2796] Starting language server process with pid 123\n" +
      'ERROR: logging before google.Init: E1201 19:08:10.123500 99 provider.go:34] pre-invocation hook "jsonhook__context-compact-reminder_PreInvocation_0_0" failed: command timed out after 5s: context deadline exceeded\n',
      "utf8"
    );
    fs.utimesSync(timeoutLogPath, logTime, logTime);
    expect(mod.inspectCompactReminderHookHealth({ geminiDir, hooksPath, optOutPath, lastOkPath, logPath: timeoutLogPath, nowMs: now }).status).toBe("error");
    // 9.1 后续 Hook 成功执行（lastOk 晚于超时时刻）-> 自动回绿
    fs.writeFileSync(lastOkPath, "ok\n", "utf8");
    const okAfterErr = new Date(2026, 11, 1, 19, 8, 30);
    fs.utimesSync(lastOkPath, okAfterErr, okAfterErr);
    expect(mod.inspectCompactReminderHookHealth({ geminiDir, hooksPath, optOutPath, lastOkPath, logPath: timeoutLogPath, nowMs: now }).status).toBe("ok");
    // 9.2 无心跳文件但偶发超时已超过 10 分钟 -> 静默回绿
    fs.rmSync(lastOkPath);
    const laterNow = new Date(2026, 11, 1, 19, 20, 0).getTime();
    const laterLogTime = new Date(2026, 11, 1, 19, 19, 0);
    fs.utimesSync(timeoutLogPath, laterLogTime, laterLogTime);
    expect(mod.inspectCompactReminderHookHealth({ geminiDir, hooksPath, optOutPath, lastOkPath, logPath: timeoutLogPath, nowMs: laterNow }).status).toBe("ok");
  });

  it("exposes GET /api/hook/compact/status and POST /api/hook/compact/repair with proper status codes", async () => {
    const provider: TelemetryProvider = {
      getSummary: () => ({} as ReturnType<TelemetryProvider["getSummary"]>),
      getConversationDetail: () => null,
      getHealth: () => ({} as ReturnType<TelemetryProvider["getHealth"]>),
    };
    const seenForces: boolean[] = [];
    let repaired = true;
    const sampleHealth: CompactHookHealth = {
      status: "ok",
      summary: "400K 提醒运行正常",
      detail: "ok",
      canRepair: false,
      needsRestart: false,
      checkedAt: "2026-12-01T11:10:00.000Z",
      recentErrorCount: 0,
    };

    const srv = createTelemetryHttpServer(provider, {
      getCompactHookHealth: (force = false) => {
        seenForces.push(force);
        return sampleHealth;
      },
      repairCompactHook: () => ({ ...sampleHealth, repaired, message: repaired ? "已修复" : "自定义未覆盖" }),
      disableCompactHook: () => ({ ...sampleHealth, status: "disabled", canRepair: true, repaired: true, message: "已关闭" }),
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    try {
      const s1 = await fetch(`http://127.0.0.1:${port}/api/hook/compact/status`);
      expect(s1.status).toBe(200);
      expect(await s1.json()).toEqual(sampleHealth);

      const s2 = await fetch(`http://127.0.0.1:${port}/api/hook/compact/status?force=1`);
      expect(s2.status).toBe(200);
      expect(seenForces).toEqual([false, true]);

      const r1 = await fetch(`http://127.0.0.1:${port}/api/hook/compact/repair`, { method: "POST" });
      expect(r1.status).toBe(200);
      expect((await r1.json()).repaired).toBe(true);

      repaired = false;
      const r2 = await fetch(`http://127.0.0.1:${port}/api/hook/compact/repair`, { method: "POST" });
      expect(r2.status).toBe(409);

      const d1 = await fetch(`http://127.0.0.1:${port}/api/hook/compact/disable`, { method: "POST" });
      expect(d1.status).toBe(200);
      expect((await d1.json()).status).toBe("disabled");
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }

    // 未配置回调时（如远程/最小实例）status 返 404、repair/disable 返 501
    const bare = createTelemetryHttpServer(provider);
    await new Promise<void>((r) => bare.listen(0, "127.0.0.1", r));
    const barePort = (bare.address() as AddressInfo).port;
    try {
      expect((await fetch(`http://127.0.0.1:${barePort}/api/hook/compact/status`)).status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${barePort}/api/hook/compact/repair`, { method: "POST" })).status).toBe(501);
      expect((await fetch(`http://127.0.0.1:${barePort}/api/hook/compact/disable`, { method: "POST" })).status).toBe(501);
    } finally {
      await new Promise<void>((r) => bare.close(() => r()));
    }
  });

  it("silences PreInvocation and Stop immediately without restarting Antigravity when opt-out marker exists", async () => {
    const mod = (await import(pathToFileURL(SCRIPT_ABS).href)) as HookModule;
    const dir = mkTmp("hamiji-compact-optout-");
    const optOutPath = path.join(dir, "compact-hook-disabled");
    const crossPath = writeJsonl(dir, "cross.jsonl", [
      { type: "PLANNER_RESPONSE", input_tokens: 5_000, cache_read_tokens: 410_000 },
    ]);

    expect(mod.disableCompactReminderHook({ optOutPath }).disabled).toBe(true);
    expect(mod.handlePreInvocation({ transcriptPath: crossPath, modelName: "gemini-4-neon" }, { optOutPath })).toEqual({});
    expect(mod.handleStop({ transcriptPath: crossPath, terminationReason: "NO_TOOL_CALL" }, { optOutPath })).toEqual({});

    fs.rmSync(optOutPath, { force: true });
    expect(mod.handlePreInvocation({ transcriptPath: crossPath, modelName: "gemini-4-neon" }, { optOutPath })).toHaveProperty("injectSteps");
    expect(mod.handleStop({ transcriptPath: crossPath, terminationReason: "NO_TOOL_CALL" }, { optOutPath })).toHaveProperty("decision", "continue");
  });

  it("discovers, installs, inspects, and uninstalls across native ~/.gemini and isolated T3 Code profiles without leaking native hooks", async () => {
    const mod = (await import(pathToFileURL(SCRIPT_ABS).href)) as HookModule;
    const homeDir = mkTmp("hamiji-compact-t3-");
    const nativeHooksPath = path.join(homeDir, ".gemini", "config", "hooks.json");
    const t3Root = path.join(homeDir, ".t3", "userdata");
    const defaultHash = crypto.createHash("sha256").update("antigravity").digest("hex");
    const disabledHash = crypto.createHash("sha256").update("antigravity_old").digest("hex");
    const t3DefaultDir = path.join(t3Root, "providers", "antigravity", defaultHash);
    const t3DisabledDir = path.join(t3Root, "providers", "antigravity", disabledHash);
    const t3HooksPath = path.join(t3DefaultDir, "config", "hooks.json");
    const t3DisabledHooksPath = path.join(t3DisabledDir, "config", "hooks.json");

    fs.mkdirSync(path.dirname(nativeHooksPath), { recursive: true });
    fs.mkdirSync(path.join(t3DefaultDir, "antigravity-acp"), { recursive: true });
    fs.mkdirSync(path.join(t3DefaultDir, "config"), { recursive: true });
    fs.mkdirSync(path.join(t3DisabledDir, "antigravity-acp"), { recursive: true });
    fs.writeFileSync(
      path.join(t3Root, "settings.json"),
      JSON.stringify({
        providerInstances: {
          antigravity: { driver: "antigravity", displayName: "Antigravity", enabled: true },
          antigravity_old: { driver: "antigravity", displayName: "旧号", enabled: false },
        },
      }),
      "utf8"
    );
    // 原生已有 lcu + 已注册 400K Hook，但 T3 Code 隔离目录缺少 hooks.json -> 体检必须报红而非假绿
    fs.writeFileSync(nativeHooksPath, JSON.stringify({ lcu: { enabled: true, SessionStart: [] } }), "utf8");
    expect(mod.installCompactReminderHook({ hooksPath: nativeHooksPath }).installed).toBe(true);
    const before = mod.inspectCompactReminderHookHealth({ homeDir });
    expect(before.status).toBe("error");
    expect(before.canRepair).toBe(true);
    expect(before.summary).toContain("T3 Code");

    // 自动安装补齐 T3 Code，且不把原生 lcu 混入 T3，也不触碰已禁用的 T3 实例
    const inst = mod.installCompactReminderHook({ homeDir, auto: true });
    expect(inst.installed).toBe(true);
    expect(fs.existsSync(t3HooksPath)).toBe(true);
    expect(fs.existsSync(t3DisabledHooksPath)).toBe(false);
    const t3Json = JSON.parse(fs.readFileSync(t3HooksPath, "utf8")) as Record<string, unknown>;
    expect(mod.HOOK_KEY in t3Json).toBe(true);
    expect("lcu" in t3Json).toBe(false);
    const nativeJson = JSON.parse(fs.readFileSync(nativeHooksPath, "utf8")) as Record<string, unknown>;
    expect("lcu" in nativeJson).toBe(true);

    const after = mod.inspectCompactReminderHookHealth({ homeDir });
    expect(after.status).toBe("ok");
    expect(after.detail).toContain("原生 Antigravity");
    expect(after.detail).toContain("T3 Code");

    // T3 ACP 活跃日志报错与重启提示均可被体检捕获
    const now = new Date(2026, 11, 10, 10, 30, 0).getTime();
    const t3LogDir = path.join(t3DefaultDir, "antigravity-acp", "log");
    fs.mkdirSync(t3LogDir, { recursive: true });
    const t3LogPath = path.join(t3LogDir, "acp-server-20261210_102000-999.log");
    const hooksOld = new Date(2026, 11, 10, 10, 15, 0);
    fs.utimesSync(t3HooksPath, hooksOld, hooksOld);
    fs.writeFileSync(
      t3LogPath,
      "I1210 10:20:00.000000 1 serve.go:30] Starting ACP server (pid 999)\n" +
      'E1210 10:28:00.123456 9 provider.go:34] pre-invocation hook "jsonhook__context-compact-reminder_PreInvocation_0_0" failed: exit status 1\n',
      "utf8"
    );
    const logTime = new Date(2026, 11, 10, 10, 29, 0);
    fs.utimesSync(t3LogPath, logTime, logTime);
    const t3Err = mod.inspectCompactReminderHookHealth({ homeDir, nowMs: now });
    expect(t3Err.status).toBe("error");
    expect(t3Err.recentErrorCount).toBe(1);
    expect(t3Err.summary).toContain("T3 Code");
    const hooksNewer = new Date(2026, 11, 10, 10, 29, 30);
    fs.utimesSync(t3HooksPath, hooksNewer, hooksNewer);
    const t3Restart = mod.inspectCompactReminderHookHealth({ homeDir, nowMs: now });
    expect(t3Restart.status).toBe("warn");
    expect(t3Restart.needsRestart).toBe(true);
    expect(t3Restart.summary).toContain("T3 Code");

    // 卸载同时清理原生与 T3（含已停用但残留 hooks.json 的历史实例），并保留其他 Hook
    fs.mkdirSync(path.dirname(t3DisabledHooksPath), { recursive: true });
    fs.copyFileSync(t3HooksPath, t3DisabledHooksPath);
    const un = mod.uninstallCompactReminderHook({ homeDir });
    expect(un.removed).toBe(true);
    expect(mod.HOOK_KEY in JSON.parse(fs.readFileSync(nativeHooksPath, "utf8"))).toBe(false);
    expect("lcu" in JSON.parse(fs.readFileSync(nativeHooksPath, "utf8"))).toBe(true);
    expect(mod.HOOK_KEY in JSON.parse(fs.readFileSync(t3HooksPath, "utf8"))).toBe(false);
    expect(mod.HOOK_KEY in JSON.parse(fs.readFileSync(t3DisabledHooksPath, "utf8"))).toBe(false);
  });

  it("preserves user symlinks, protects custom T3 hooks, and supports T3-only machines without creating ~/.gemini", async () => {
    const mod = (await import(pathToFileURL(SCRIPT_ABS).href)) as HookModule;

    // 1. T3 hooks.json 软链指向原生 hooks.json（含先建软链后补建原生文件场景）：绝不破坏软链
    const symHome = mkTmp("hamiji-compact-sym-");
    const nativeHooks = path.join(symHome, ".gemini", "config", "hooks.json");
    const t3Hash = crypto.createHash("sha256").update("antigravity").digest("hex");
    const t3ConfigDir = path.join(symHome, ".t3", "userdata", "providers", "antigravity", t3Hash, "config");
    const t3Hooks = path.join(t3ConfigDir, "hooks.json");
    fs.mkdirSync(path.dirname(nativeHooks), { recursive: true });
    fs.mkdirSync(t3ConfigDir, { recursive: true });
    fs.symlinkSync(nativeHooks, t3Hooks);

    const preSym = mod.inspectCompactReminderHookHealth({ homeDir: symHome });
    expect(preSym.status).toBe("error");
    expect(preSym.canRepair).toBe(true);
    expect(mod.installCompactReminderHook({ homeDir: symHome }).installed).toBe(true);
    expect(fs.lstatSync(t3Hooks).isSymbolicLink()).toBe(true);
    expect(mod.inspectCompactReminderHookHealth({ homeDir: symHome }).status).toBe("ok");
    expect(mod.uninstallCompactReminderHook({ homeDir: symHome }).removed).toBe(true);
    expect(fs.lstatSync(t3Hooks).isSymbolicLink()).toBe(true);

    // 指向外部不存在目标的失效软链：绝不覆盖，体检报 error 且 canRepair=false
    const brokenHome = mkTmp("hamiji-compact-broken-sym-");
    const brokenConfig = path.join(brokenHome, ".t3", "userdata", "providers", "antigravity", t3Hash, "config");
    const brokenHooks = path.join(brokenConfig, "hooks.json");
    fs.mkdirSync(brokenConfig, { recursive: true });
    fs.symlinkSync(path.join(brokenHome, "nonexistent.json"), brokenHooks);
    const brokenHealth = mod.inspectCompactReminderHookHealth({ homeDir: brokenHome });
    expect(brokenHealth.status).toBe("error");
    expect(brokenHealth.canRepair).toBe(false);
    expect(mod.installCompactReminderHook({ homeDir: brokenHome }).installed).toBe(false);
    expect(fs.lstatSync(brokenHooks).isSymbolicLink()).toBe(true);

    // 2. 纯 T3 Code 机器（无 ~/.gemini）+ 多实例含自定义脚本：不误建 ~/.gemini，不覆盖自定义，部分修复/无改动准确返回状态
    const t3OnlyHome = mkTmp("hamiji-compact-t3only-");
    const t3Root = path.join(t3OnlyHome, ".t3", "userdata");
    const hashA = crypto.createHash("sha256").update("acct_a").digest("hex");
    const hashB = crypto.createHash("sha256").update("acct_b").digest("hex");
    const hooksA = path.join(t3Root, "providers", "antigravity", hashA, "config", "hooks.json");
    const hooksB = path.join(t3Root, "providers", "antigravity", hashB, "config", "hooks.json");
    fs.mkdirSync(path.dirname(hooksA), { recursive: true });
    fs.mkdirSync(path.dirname(hooksB), { recursive: true });
    fs.writeFileSync(
      path.join(t3Root, "settings.json"),
      JSON.stringify({
        providerInstances: {
          acct_a: { driver: "antigravity", displayName: "主号", enabled: true },
          acct_b: { driver: "antigravity", displayName: "自定义250K", enabled: true },
        },
      }),
      "utf8"
    );
    fs.writeFileSync(
      hooksB,
      JSON.stringify({ [mod.HOOK_KEY]: { enabled: true, PreInvocation: [{ type: "command", command: "node /custom/250k.mjs" }] } }),
      "utf8"
    );
    expect(mod.inspectCompactReminderHookHealth({ homeDir: t3OnlyHome }).status).toBe("error");
    expect(mod.installCompactReminderHook({ homeDir: t3OnlyHome, auto: true }).installed).toBe(true);
    expect(fs.existsSync(path.join(t3OnlyHome, ".gemini"))).toBe(false);
    expect(mod.HOOK_KEY in JSON.parse(fs.readFileSync(hooksA, "utf8"))).toBe(true);
    expect(JSON.parse(fs.readFileSync(hooksB, "utf8"))[mod.HOOK_KEY].PreInvocation[0].command).toBe("node /custom/250k.mjs");
    // 再次尝试修复：主号无改动且自定义号跳过 -> installed=false，体检为 warn 且 canRepair=false
    expect(mod.installCompactReminderHook({ homeDir: t3OnlyHome, auto: false }).installed).toBe(false);
    const warnHealth = mod.inspectCompactReminderHookHealth({ homeDir: t3OnlyHome });
    expect(warnHealth.status).toBe("warn");
    expect(warnHealth.canRepair).toBe(false);

    // 3. 空环境（无 ~/.gemini 且无 T3）-> unavailable 且 --auto-install 零写入
    const emptyHome = mkTmp("hamiji-compact-empty-");
    expect(mod.inspectCompactReminderHookHealth({ homeDir: emptyHome }).status).toBe("unavailable");
    expect(mod.installCompactReminderHook({ homeDir: emptyHome, auto: true }).installed).toBe(false);
    expect(fs.existsSync(path.join(emptyHome, ".gemini"))).toBe(false);

    // 4. CLI 端到端 --auto-install 与 --status 在隔离 HOME 下自动发现 T3
    const cliOut = execFileSync(process.execPath, [SCRIPT_ABS, "--status"], {
      env: { ...process.env, HOME: t3OnlyHome, T3_USERDATA_DIR: "" },
      encoding: "utf8",
    });
    expect((JSON.parse(cliOut) as CompactHookHealth).status).toBe("warn");
  });
});
