/**
 * Input: vitest 断言工具、node:crypto/fs/net/os/path/child_process，server/app HTTP 服务工厂与 createCompactHookController 以及 scripts/compact-reminder-hook.mjs 导出函数。
 * Output: 覆盖 T3 多会话并发日志聚合、无引号 panic 日志捕获、原生/T3 分端 last-ok 心跳隔离与防符号链接覆盖回归、可配置阈值（150K~480K 与动态回落重置线）、环境变量合法锁定/无效回退与防原值回显、CLI --set-threshold 与 POST /api/hook/compact/config 路由测试。
 * Pos: 上下文压缩提醒 Hook 体检边界与可配置阈值专项单元测试套件（tests/compactHookEnhancements.test.ts）。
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
import { createCompactHookController, createTelemetryHttpServer } from "../server/app";

const SCRIPT_ABS = path.resolve(process.cwd(), "scripts/compact-reminder-hook.mjs");

interface EnhancedHookModule {
  HOOK_KEY: string;
  computeCycleResetTokens: (thresholdTokens: number) => number;
  resolveCompactThreshold: (opts?: Record<string, unknown>) => {
    thresholdK: number;
    thresholdTokens: number;
    cycleResetTokens: number;
    source: string;
    lockedByEnv: boolean;
  };
  setCompactReminderThreshold: (raw: number | string, opts?: Record<string, unknown>) => {
    saved: boolean;
    lockedByEnv?: boolean;
    thresholdK?: number;
    thresholdTokens?: number;
    reason: string;
  };
  resolveTranscriptLastOkPath: (transcriptPath: string, opts?: { homeDir?: string }) => string;
  touchScopedLastOkFile: (lastOkPath: string, opts?: { nowMs?: number; throttleMs?: number }) => boolean;
  handlePreInvocation: (payload: Record<string, unknown>, extraOpts?: Record<string, unknown>) => Record<string, unknown>;
  handleStop: (payload: Record<string, unknown>, extraOpts?: Record<string, unknown>) => Record<string, unknown>;
  installCompactReminderHook: (opts?: Record<string, unknown>) => { installed: boolean; reason: string };
  inspectCompactReminderHookHealth: (opts?: Record<string, unknown>) => CompactHookHealth;
}

const tempDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJsonl(dir: string, name: string, rows: Array<Record<string, unknown>>): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Compact Hook T3 Multi-Log, Scoped Heartbeat & Configurable Threshold", () => {
  it("aggregates concurrent active T3 ACP logs and catches unquoted panic entries", async () => {
    const mod = (await import(pathToFileURL(SCRIPT_ABS).href)) as EnhancedHookModule;
    const homeDir = mkTmp("hamiji-t3-multilog-");
    const hash = crypto.createHash("sha256").update("antigravity").digest("hex");
    const profileDir = path.join(homeDir, ".t3", "userdata", "providers", "antigravity", hash);
    const acpLogDir = path.join(profileDir, "antigravity-acp", "log");
    const t3HooksPath = path.join(profileDir, "config", "hooks.json");
    fs.mkdirSync(acpLogDir, { recursive: true });
    fs.mkdirSync(path.dirname(t3HooksPath), { recursive: true });

    expect(mod.installCompactReminderHook({ homeDir }).installed).toBe(true);
    const now = new Date(2026, 11, 10, 11, 30, 0).getTime();
    const oldHooksTime = new Date(2026, 11, 10, 11, 0, 0);
    fs.utimesSync(t3HooksPath, oldHooksTime, oldHooksTime);

    // 会话 A（11:20 启动，11:25 报无引号 panic）；会话 B（11:28 启动，11:29 无错更新）
    // 即使 B 是最新写入的日志，多日志聚合仍必须捕获 A 中的无引号 panic 报错
    const logA = path.join(acpLogDir, "acp-server-20261210_112000-1001.log");
    const logB = path.join(acpLogDir, "acp-server-20261210_112800-1002.log");
    fs.writeFileSync(
      logA,
      "I1210 11:20:00.000000 1 serve.go:30] Starting ACP server (pid 1001)\n" +
      "E1210 11:25:00.123456 9 hookcaller.go:56] hook jsonhook__context-compact-reminder_PreInvocation_0_0 panicked: nil pointer dereference\n",
      "utf8"
    );
    fs.writeFileSync(logB, "I1210 11:28:00.000000 1 serve.go:30] Starting ACP server (pid 1002)\n", "utf8");
    const timeA = new Date(2026, 11, 10, 11, 25, 0);
    const timeB = new Date(2026, 11, 10, 11, 29, 0);
    fs.utimesSync(logA, timeA, timeA);
    fs.utimesSync(logB, timeB, timeB);

    const errHealth = mod.inspectCompactReminderHookHealth({ homeDir, nowMs: now });
    expect(errHealth.status).toBe("error");
    expect(errHealth.recentErrorCount).toBe(1);
    expect(errHealth.lastErrorSnippet).toContain("nil pointer dereference");

    // 若磁盘配置在 11:26 更新（晚于报错会话 A 启动时刻 11:20，早于无错会话 B 启动时刻 11:28），应准确判定为 needsRestart
    const fixTime = new Date(2026, 11, 10, 11, 26, 0);
    fs.utimesSync(t3HooksPath, fixTime, fixTime);
    const restartHealth = mod.inspectCompactReminderHookHealth({ homeDir, nowMs: now });
    expect(restartHealth.status).toBe("warn");
    expect(restartHealth.needsRestart).toBe(true);

    // 若 11:28 启动的新会话 B 也在 11:29 报错，则不能误判 needsRestart，必须报红 error
    fs.appendFileSync(
      logB,
      'E1210 11:29:00.123456 9 provider.go:34] stop hook "jsonhook__context-compact-reminder_Stop_0_0" failed: exit status 2\n',
      "utf8"
    );
    fs.utimesSync(logB, timeB, timeB);
    const stillErr = mod.inspectCompactReminderHookHealth({ homeDir, nowMs: now });
    expect(stillErr.status).toBe("error");
    expect(stillErr.needsRestart).toBe(false);
    expect(stillErr.recentErrorCount).toBe(2);
    expect(stillErr.lastErrorSnippet).toContain("exit status 2");

    // 若新会话 C（11:27 启动，晚于配置修复 11:26）仅在 11:27 出现过一次已过期（>10m）的偶发超时，
    // 不得污染旧会话 A 的真实报错与 needsRestart 判定
    const laterNow = new Date(2026, 11, 10, 11, 40, 0).getTime();
    fs.rmSync(logB, { force: true });
    const logC = path.join(acpLogDir, "acp-server-20261210_112700-1003.log");
    fs.writeFileSync(
      logC,
      "I1210 11:27:00.000000 1 serve.go:30] Starting ACP server (pid 1003)\n" +
      'E1210 11:27:30.000000 9 provider.go:34] pre-invocation hook "jsonhook__context-compact-reminder_PreInvocation_0_0" failed: command timed out after 15s\n',
      "utf8"
    );
    const timeC = new Date(2026, 11, 10, 11, 39, 0);
    fs.utimesSync(logC, timeC, timeC);
    const staleTimeoutIsolated = mod.inspectCompactReminderHookHealth({ homeDir, nowMs: laterNow });
    expect(staleTimeoutIsolated.status).toBe("warn");
    expect(staleTimeoutIsolated.needsRestart).toBe(true);
    expect(staleTimeoutIsolated.lastErrorSnippet).toContain("nil pointer dereference");
  });

  it("isolates native and T3 last-ok heartbeats so native success never masks T3 errors", async () => {
    const mod = (await import(pathToFileURL(SCRIPT_ABS).href)) as EnhancedHookModule;
    const homeDir = mkTmp("hamiji-scoped-lastok-");
    const nativeDir = path.join(homeDir, ".gemini");
    const hash = crypto.createHash("sha256").update("antigravity").digest("hex");
    const profileDir = path.join(homeDir, ".t3", "userdata", "providers", "antigravity", hash);
    const acpLogDir = path.join(profileDir, "antigravity-acp", "log");
    const t3HooksPath = path.join(profileDir, "config", "hooks.json");
    fs.mkdirSync(nativeDir, { recursive: true });
    fs.mkdirSync(acpLogDir, { recursive: true });

    expect(mod.installCompactReminderHook({ homeDir }).installed).toBe(true);

    const now = new Date(2026, 11, 10, 12, 10, 0).getTime();
    const hooksOld = new Date(2026, 11, 10, 11, 50, 0);
    fs.utimesSync(t3HooksPath, hooksOld, hooksOld);
    const t3Log = path.join(acpLogDir, "acp-server-20261210_120000-2001.log");
    fs.writeFileSync(
      t3Log,
      "I1210 12:00:00.000000 1 serve.go:30] Starting ACP server (pid 2001)\n" +
      'E1210 12:05:00.123456 9 provider.go:34] pre-invocation hook "jsonhook__context-compact-reminder_PreInvocation_0_0" failed: command timed out after 15s\n',
      "utf8"
    );
    const logTime = new Date(2026, 11, 10, 12, 6, 0);
    fs.utimesSync(t3Log, logTime, logTime);

    // 1. 仅写入原生心跳（晚于 T3 报错）-> 绝不能掩盖 T3 报错
    const nativeLastOk = mod.resolveTranscriptLastOkPath(
      path.join(homeDir, ".gemini", "antigravity", "brain", "abc", "transcript.jsonl"),
      { homeDir }
    );
    fs.mkdirSync(path.dirname(nativeLastOk), { recursive: true });
    fs.writeFileSync(nativeLastOk, "ok\n", "utf8");
    const afterErr = new Date(2026, 11, 10, 12, 8, 0);
    fs.utimesSync(nativeLastOk, afterErr, afterErr);
    const stillRed = mod.inspectCompactReminderHookHealth({ homeDir, nowMs: now });
    expect(stillRed.status).toBe("error");
    expect(stillRed.summary).toContain("T3");

    // 2. 写入对应 T3 实例的独立心跳 -> T3 恢复绿灯
    const t3Transcript = path.join(profileDir, "antigravity-acp", "brain", "conv1", ".system_generated", "logs", "transcript.jsonl");
    const t3LastOk = mod.resolveTranscriptLastOkPath(t3Transcript, { homeDir });
    expect(t3LastOk).not.toBe(nativeLastOk);
    fs.writeFileSync(t3LastOk, "ok\n", "utf8");
    fs.utimesSync(t3LastOk, afterErr, afterErr);
    expect(mod.inspectCompactReminderHookHealth({ homeDir, nowMs: now }).status).toBe("ok");

    // 3. CLI stdin 管道运行真实 T3 transcriptPath（及缺省 transcriptPath 时以 T3 config cwd 兜底）均写入 T3 独立心跳文件
    fs.rmSync(nativeLastOk, { force: true });
    fs.rmSync(t3LastOk, { force: true });
    execFileSync(process.execPath, [SCRIPT_ABS], {
      input: JSON.stringify({ transcriptPath: t3Transcript }),
      env: { ...process.env, HOME: homeDir },
      encoding: "utf8",
    });
    expect(fs.existsSync(t3LastOk)).toBe(true);
    expect(fs.existsSync(nativeLastOk)).toBe(false);

    fs.rmSync(t3LastOk, { force: true });
    execFileSync(process.execPath, [SCRIPT_ABS], {
      input: JSON.stringify({}),
      cwd: path.join(profileDir, "config"),
      env: { ...process.env, HOME: homeDir },
      encoding: "utf8",
    });
    expect(fs.existsSync(t3LastOk)).toBe(true);
    expect(fs.existsSync(nativeLastOk)).toBe(false);
  });

  it("atomically replaces symlinked heartbeat entries without modifying the link target while updating normal heartbeats", async () => {
    const mod = (await import(pathToFileURL(SCRIPT_ABS).href)) as EnhancedHookModule;
    const homeDir = mkTmp("hamiji-heartbeat-symlink-");
    const targetFile = path.join(homeDir, "precious-target.txt");
    const originalContent = "KEEP_THIS_CONTENT_INTACT\nLINE_2\n";
    fs.writeFileSync(targetFile, originalContent, "utf8");

    const hash = crypto.createHash("sha256").update("antigravity").digest("hex");
    const t3Transcript = path.join(homeDir, ".t3", "userdata", "providers", "antigravity", hash, "antigravity-acp", "brain", "c1", "transcript.jsonl");
    const t3LastOk = mod.resolveTranscriptLastOkPath(t3Transcript, { homeDir });
    fs.mkdirSync(path.dirname(t3LastOk), { recursive: true });
    fs.symlinkSync(targetFile, t3LastOk);

    // 1. CLI stdin 刷新符号链接位置的心跳：目标文件内容必须完整无损，且心跳目录项被原子替换为普通文件
    execFileSync(process.execPath, [SCRIPT_ABS], {
      input: JSON.stringify({ transcriptPath: t3Transcript }),
      env: { ...process.env, HOME: homeDir },
      encoding: "utf8",
    });
    expect(fs.readFileSync(targetFile, "utf8")).toBe(originalContent);
    expect(fs.lstatSync(t3LastOk).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(t3LastOk).isFile()).toBe(true);

    // 2. 普通心跳文件：30s 节流窗内跳过，超过 30s 后正常原子更新内容与 mtime
    const t1 = Date.now() + 60_000;
    const oldTime = new Date(t1 - 5_000);
    fs.utimesSync(t3LastOk, oldTime, oldTime);
    expect(mod.touchScopedLastOkFile(t3LastOk, { nowMs: t1, throttleMs: 30_000 })).toBe(false);
    const t2 = t1 + 60_000;
    expect(mod.touchScopedLastOkFile(t3LastOk, { nowMs: t2, throttleMs: 30_000 })).toBe(true);
    expect(fs.readFileSync(t3LastOk, "utf8").trim()).toBe(new Date(t2).toISOString());
    expect(fs.readFileSync(targetFile, "utf8")).toBe(originalContent);
  });

  it("supports configurable 150K~480K threshold with dynamic cycle reset, env override, CLI flag, and HTTP config API", async () => {
    const mod = (await import(pathToFileURL(SCRIPT_ABS).href)) as EnhancedHookModule;
    const homeDir = mkTmp("hamiji-threshold-");
    const configPath = path.join(homeDir, ".hamiji-sta", "compact-hook-config.json");
    const tDir = mkTmp("hamiji-threshold-t-");

    // 1. 动态周期重置线：400K->250K、300K->188K、250K->156K
    expect(mod.computeCycleResetTokens(400_000)).toBe(250_000);
    expect(mod.computeCycleResetTokens(300_000)).toBe(188_000);
    expect(mod.computeCycleResetTokens(250_000)).toBe(156_000);

    // 2. 校验拒收越界值；保存 250K 生效并驱动 PreInvocation / Stop 与动态回落重置
    expect(mod.setCompactReminderThreshold(100, { configPath }).saved).toBe(false);
    expect(mod.setCompactReminderThreshold(600, { configPath }).saved).toBe(false);
    const saved = mod.setCompactReminderThreshold(250, { configPath });
    expect(saved.saved).toBe(true);
    expect(saved.thresholdK).toBe(250);
    expect(saved.thresholdTokens).toBe(250_000);

    // 240K 未达 250K 不触发；260K 触发带 [CONTEXT_COMPACT_250K] 与 ≥250K 提示
    const under250 = writeJsonl(tDir, "under250.jsonl", [{ type: "PLANNER_RESPONSE", input_tokens: 10_000, cache_read_tokens: 230_000 }]);
    expect(mod.handlePreInvocation({ transcriptPath: under250 }, { configPath })).toEqual({});

    const cross250 = writeJsonl(tDir, "cross250.jsonl", [{ type: "PLANNER_RESPONSE", input_tokens: 10_000, cache_read_tokens: 250_000 }]);
    const preRes = mod.handlePreInvocation({ transcriptPath: cross250, modelName: "gemini-4-neon" }, { configPath }) as {
      injectSteps: Array<{ systemMessage: { systemMessage: string } }>;
    };
    expect(preRes.injectSteps[0].systemMessage.systemMessage).toContain("[CONTEXT_COMPACT_250K]");
    expect(preRes.injectSteps[0].systemMessage.systemMessage).toContain("≥250K");

    // 200K 未低于 250K 的动态重置线（156K），同周期已提醒后不再重复；回落至 140K（<156K）再升至 260K 则视为新周期重新提醒
    const sameCycle250 = writeJsonl(tDir, "same250.jsonl", [
      { type: "PLANNER_RESPONSE", input_tokens: 10_000, cache_read_tokens: 250_000 },
      { type: "SYSTEM_MESSAGE", content: "[CONTEXT_COMPACT_250K] sent" },
      { type: "PLANNER_RESPONSE", input_tokens: 10_000, cache_read_tokens: 190_000 },
      { type: "PLANNER_RESPONSE", input_tokens: 10_000, cache_read_tokens: 260_000 },
    ]);
    expect(mod.handlePreInvocation({ transcriptPath: sameCycle250 }, { configPath })).toEqual({});

    const resetCycle250 = writeJsonl(tDir, "reset250.jsonl", [
      { type: "PLANNER_RESPONSE", input_tokens: 10_000, cache_read_tokens: 250_000 },
      { type: "SYSTEM_MESSAGE", content: "[CONTEXT_COMPACT_250K] sent" },
      { type: "PLANNER_RESPONSE", input_tokens: 10_000, cache_read_tokens: 130_000 },
      { type: "PLANNER_RESPONSE", input_tokens: 10_000, cache_read_tokens: 260_000 },
    ]);
    expect(mod.handlePreInvocation({ transcriptPath: resetCycle250 }, { configPath })).toHaveProperty("injectSteps");

    // 跨阈值去重：用户从 250K 切到 300K 后，同周期内已发过 [CONTEXT_COMPACT_250K] 不重复刷屏
    expect(mod.setCompactReminderThreshold(300, { configPath }).saved).toBe(true);
    const crossThreshold = writeJsonl(tDir, "cross-threshold.jsonl", [
      { type: "PLANNER_RESPONSE", input_tokens: 10_000, cache_read_tokens: 250_000 },
      { type: "SYSTEM_MESSAGE", content: "[CONTEXT_COMPACT_250K] sent" },
      { type: "PLANNER_RESPONSE", input_tokens: 10_000, cache_read_tokens: 310_000 },
    ]);
    expect(mod.handlePreInvocation({ transcriptPath: crossThreshold }, { configPath })).toEqual({});

    // Stop 兜底使用当前 300K 阈值与 [CONTEXT_COMPACT_300K_STOP]
    const stop300 = writeJsonl(tDir, "stop300.jsonl", [
      { type: "PLANNER_RESPONSE", input_tokens: 10_000, cache_read_tokens: 305_000, content: "done" },
    ]);
    const stopRes = mod.handleStop(
      { hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", executionNum: 0, transcriptPath: stop300 },
      { configPath }
    ) as { decision?: string; reason?: string };
    expect(stopRes.decision).toBe("continue");
    expect(stopRes.reason).toContain("[CONTEXT_COMPACT_300K_STOP]");

    // 3. 环境变量 MITOK_COMPACT_THRESHOLD_K 合法值优先并锁定保存（且绝不回显原始值）；无效/越界文本读写一致回退且不泄露原值
    const envRes = mod.resolveCompactThreshold({ configPath, env: { MITOK_COMPACT_THRESHOLD_K: "350K" } });
    expect(envRes.thresholdK).toBe(350);
    expect(envRes.source).toBe("env");
    expect(envRes.lockedByEnv).toBe(true);
    const lockedSave = mod.setCompactReminderThreshold(280, { configPath, env: { MITOK_COMPACT_THRESHOLD_K: "350K" } });
    expect(lockedSave.saved).toBe(false);
    expect(lockedSave.lockedByEnv).toBe(true);
    expect(lockedSave.reason).toContain("MITOK_COMPACT_THRESHOLD_K");
    expect(lockedSave.reason).not.toContain("350K");

    for (const invalidVal of ["secret-invalid-text", "999", "50"]) {
      const fallback = mod.resolveCompactThreshold({ configPath, env: { MITOK_COMPACT_THRESHOLD_K: invalidVal } });
      expect(fallback.source).toBe("file");
      expect(fallback.thresholdK).toBe(300);
      expect(fallback.lockedByEnv).toBe(false);
      const allowedSave = mod.setCompactReminderThreshold(280, { configPath, env: { MITOK_COMPACT_THRESHOLD_K: invalidVal } });
      expect(allowedSave.saved).toBe(true);
      expect(allowedSave.thresholdK).toBe(280);
      expect(allowedSave.reason).not.toContain(invalidVal);
      // 恢复为 300 便于后续用例断言
      expect(mod.setCompactReminderThreshold(300, { configPath }).saved).toBe(true);
    }

    // 3.5 CLI 在无效环境变量下仍允许 --set-threshold 且绝不回显环境变量文本；合法环境变量下锁定退出非零且仅提变量名
    const invalidCliOut = execFileSync(process.execPath, [SCRIPT_ABS, "--set-threshold", "270"], {
      env: { ...process.env, HOME: homeDir, MITOK_COMPACT_THRESHOLD_K: "bad-secret-value" },
      encoding: "utf8",
    });
    expect(invalidCliOut).toContain("270K");
    expect(invalidCliOut).not.toContain("bad-secret-value");

    let lockedCliErr = "";
    try {
      execFileSync(process.execPath, [SCRIPT_ABS, "--set-threshold", "260"], {
        env: { ...process.env, HOME: homeDir, MITOK_COMPACT_THRESHOLD_K: "360K" },
        encoding: "utf8",
      });
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string };
      lockedCliErr = `${e.stdout || ""}${e.stderr || ""}`;
    }
    expect(lockedCliErr).toContain("MITOK_COMPACT_THRESHOLD_K");
    expect(lockedCliErr).not.toContain("360K");

    // 4. CLI --set-threshold 与 --status 端到端联动
    fs.mkdirSync(path.join(homeDir, ".gemini", "config"), { recursive: true });
    execFileSync(process.execPath, [SCRIPT_ABS, "--install", "--threshold", "300"], {
      env: { ...process.env, HOME: homeDir, T3_USERDATA_DIR: "", MITOK_COMPACT_THRESHOLD_K: "" },
      encoding: "utf8",
    });
    const statusJson = JSON.parse(
      execFileSync(process.execPath, [SCRIPT_ABS, "--status"], {
        env: { ...process.env, HOME: homeDir, T3_USERDATA_DIR: "", MITOK_COMPACT_THRESHOLD_K: "" },
        encoding: "utf8",
      })
    ) as CompactHookHealth;
    expect(statusJson.status).toBe("ok");
    expect(statusJson.thresholdK).toBe(300);
    expect(statusJson.thresholdTokens).toBe(300_000);
    expect(statusJson.summary).toContain("300K");

    // 4.5 生产 CLI stdin（无 VITEST）读取自定义 300K 配置；VITEST 环境下不读取宿主默认配置避免污染单测
    const prodCliEnv: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir, MITOK_COMPACT_THRESHOLD_K: "" };
    delete prodCliEnv.VITEST;
    const cliStdinOut = execFileSync(process.execPath, [SCRIPT_ABS], {
      input: JSON.stringify({ transcriptPath: stop300, modelName: "gemini-4-neon" }),
      env: prodCliEnv,
      encoding: "utf8",
    });
    expect(cliStdinOut).toContain("[CONTEXT_COMPACT_300K]");

    const vitestCliOut = execFileSync(process.execPath, [SCRIPT_ABS], {
      input: JSON.stringify({ transcriptPath: stop300, modelName: "gemini-4-neon" }),
      env: { ...process.env, HOME: homeDir, MITOK_COMPACT_THRESHOLD_K: "", VITEST: "true" },
      encoding: "utf8",
    });
    expect(vitestCliOut.trim()).toBe("{}");

    // 4.6 配置路径为目录时优雅失败不抛未捕获异常
    const dirCollision = mkTmp("hamiji-cfg-dir-");
    expect(mod.setCompactReminderThreshold(300, { configPath: dirCollision }).saved).toBe(false);

    // 5. HTTP POST /api/hook/compact/config 路由状态码（200 / 400 / 409 / 501）
    const provider: TelemetryProvider = {
      getSummary: () => ({} as ReturnType<TelemetryProvider["getSummary"]>),
      getConversationDetail: () => null,
      getHealth: () => ({} as ReturnType<TelemetryProvider["getHealth"]>),
    };
    let locked = false;
    const srv = createTelemetryHttpServer(provider, {
      setCompactHookThreshold: (raw) => {
        const k = Number(raw);
        if (locked) {
          return {
            status: "ok", summary: "350K 提醒运行正常", detail: "ok", canRepair: false, needsRestart: false,
            checkedAt: new Date().toISOString(), recentErrorCount: 0, thresholdK: 350, thresholdTokens: 350_000,
            saved: false, lockedByEnv: true, message: "由环境变量锁定",
          };
        }
        if (!Number.isFinite(k) || k < 150 || k > 480) {
          return {
            status: "ok", summary: "400K 提醒运行正常", detail: "ok", canRepair: false, needsRestart: false,
            checkedAt: new Date().toISOString(), recentErrorCount: 0, thresholdK: 400, thresholdTokens: 400_000,
            saved: false, message: "阈值越界",
          };
        }
        return {
          status: "ok", summary: `${k}K 提醒运行正常`, detail: "ok", canRepair: false, needsRestart: false,
          checkedAt: new Date().toISOString(), recentErrorCount: 0, thresholdK: k, thresholdTokens: k * 1000,
          saved: true, message: `已设为 ${k}K`,
        };
      },
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    try {
      const okRes = await fetch(`http://127.0.0.1:${port}/api/hook/compact/config`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ thresholdK: 300 }),
      });
      expect(okRes.status).toBe(200);
      expect((await okRes.json()).thresholdK).toBe(300);

      const badRes = await fetch(`http://127.0.0.1:${port}/api/hook/compact/config`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ thresholdK: 99 }),
      });
      expect(badRes.status).toBe(400);

      locked = true;
      const lockRes = await fetch(`http://127.0.0.1:${port}/api/hook/compact/config`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ thresholdK: 280 }),
      });
      expect(lockRes.status).toBe(409);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }

    // 5.5 真实 createCompactHookController 端到端验证合法/无效环境变量经本地 HTTP 响应绝不回显原始值
    const prevEnvThreshold = process.env.MITOK_COMPACT_THRESHOLD_K;
    const ctrlConfigPath = path.join(mkTmp("hamiji-ctrl-cfg-"), "compact-hook-config.json");
    const realCtrl = createCompactHookController(process.cwd(), { homeDir, configPath: ctrlConfigPath });
    const realSrv = createTelemetryHttpServer(provider, realCtrl);
    await new Promise<void>((r) => realSrv.listen(0, "127.0.0.1", r));
    const realPort = (realSrv.address() as AddressInfo).port;
    try {
      process.env.MITOK_COMPACT_THRESHOLD_K = " 355k ";
      const envLockedRes = await fetch(`http://127.0.0.1:${realPort}/api/hook/compact/config`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ thresholdK: 280 }),
      });
      expect(envLockedRes.status).toBe(409);
      const envLockedText = await envLockedRes.text();
      expect(envLockedText).not.toContain("355k");
      const envLockedJson = JSON.parse(envLockedText) as CompactHookHealth & { saved: boolean; lockedByEnv?: boolean; message: string };
      expect(envLockedJson.saved).toBe(false);
      expect(envLockedJson.lockedByEnv).toBe(true);
      expect(envLockedJson.thresholdK).toBe(355);
      expect(envLockedJson.message).toContain("MITOK_COMPACT_THRESHOLD_K");
      expect(envLockedJson.message).not.toContain("355");

      process.env.MITOK_COMPACT_THRESHOLD_K = "invalid-raw-secret-token";
      const invalidEnvPost = await fetch(`http://127.0.0.1:${realPort}/api/hook/compact/config`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ thresholdK: 290 }),
      });
      expect(invalidEnvPost.status).toBe(200);
      const invalidEnvPostText = await invalidEnvPost.text();
      expect(invalidEnvPostText).not.toContain("invalid-raw-secret-token");
      const invalidEnvPostJson = JSON.parse(invalidEnvPostText) as CompactHookHealth & { saved: boolean };
      expect(invalidEnvPostJson.saved).toBe(true);
      expect(invalidEnvPostJson.thresholdK).toBe(290);
      expect(invalidEnvPostJson.thresholdLockedByEnv).toBeUndefined();

      // 严格按字段单位校验：thresholdTokens=300（非 tokens 量级）与 thresholdK=300000（非 K 量级）必须拒收 400
      delete process.env.MITOK_COMPACT_THRESHOLD_K;
      expect(
        (await fetch(`http://127.0.0.1:${realPort}/api/hook/compact/config`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ thresholdTokens: 300 }),
        })).status
      ).toBe(400);
      expect(
        (await fetch(`http://127.0.0.1:${realPort}/api/hook/compact/config`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ thresholdK: 300000 }),
        })).status
      ).toBe(400);
      const validTokensRes = await fetch(`http://127.0.0.1:${realPort}/api/hook/compact/config`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ thresholdTokens: 320_000 }),
      });
      expect(validTokensRes.status).toBe(200);
      expect((await validTokensRes.json()).thresholdK).toBe(320);
    } finally {
      if (prevEnvThreshold === undefined) delete process.env.MITOK_COMPACT_THRESHOLD_K;
      else process.env.MITOK_COMPACT_THRESHOLD_K = prevEnvThreshold;
      await new Promise<void>((r) => realSrv.close(() => r()));
    }

    const bare = createTelemetryHttpServer(provider);
    await new Promise<void>((r) => bare.listen(0, "127.0.0.1", r));
    const barePort = (bare.address() as AddressInfo).port;
    try {
      expect(
        (await fetch(`http://127.0.0.1:${barePort}/api/hook/compact/config`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ thresholdK: 300 }),
        })).status
      ).toBe(501);
    } finally {
      await new Promise<void>((r) => bare.close(() => r()));
    }
  });
});
