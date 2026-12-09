/**
 * Input: vitest、node:child_process/crypto/fs/os/path/url，server/sources.ts 与 scripts/{remote-setup,remote-push,peer-push,statusline-bridge,compact-reminder-hook}.mjs 导出纯函数。
 * Output: 验证远程部署密钥 YAML 转义、SSH/rsync 空格目录引号、post-update.sh 锁存活保护与模板变更触发、COOKIE_NAME 定制校验、T3 statusline 与 sources.ts 路径一致性、plist XML 转义、POLL_MS/PEER 参数有限数校验、增量补丁删除字段置 null、副机 env 键保留与 Hook 包装命令防覆盖。
 * Pos: 脚本与 CLI 安全加固回归测试套件（tests/scriptsHardening.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { discoverLocalDataSources } from "../server/sources";

const tempDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("scripts/remote-setup.mjs hardening", () => {
  it("strips matching quotes in loadEnv, formats YAML env vars safely, guards SSH args, and escapes plist XML", async () => {
    const mod = (await import(pathToFileURL(path.resolve("scripts/remote-setup.mjs")).href)) as {
      loadEnv: (filePath: string) => Record<string, string>;
      formatGcloudEnvVarsYaml: (entries: Record<string, string>) => string;
      shellSingleQuote: (val: string) => string;
      parseVpsSshTarget: (target: string) => { hostSpec: string; remoteDir: string };
      buildPusherPlistXml: (opts: {
        label: string;
        execPath: string;
        pushScript: string;
        homeDir: string;
        envPath: string;
        outLog: string;
        errLog: string;
      }) => string;
    };

    const dir = mkTmp("mitok-setup-hardening-");
    const envFile = path.join(dir, "remote-deploy.env");
    fs.writeFileSync(
      envFile,
      [
        "# comment",
        'VIEW_PASSWORD="p@ss,with:colon\'quote"',
        "PUSH_TOKEN='single-quoted'",
        "PLAIN=abc",
      ].join("\n"),
      "utf8"
    );
    expect(mod.loadEnv(envFile)).toEqual({
      VIEW_PASSWORD: "p@ss,with:colon'quote",
      PUSH_TOKEN: "single-quoted",
      PLAIN: "abc",
    });

    const complexPwd = 'a,b:c"d\'e\\f #g';
    const yaml = mod.formatGcloudEnvVarsYaml({
      VIEW_PASSWORD: complexPwd,
      GCS_BUCKET: "my-bucket",
    });
    const pwdLine = yaml.split("\n").find((l) => l.startsWith("VIEW_PASSWORD:"))!;
    expect(JSON.parse(pwdLine.slice("VIEW_PASSWORD: ".length))).toBe(complexPwd);

    expect(mod.shellSingleQuote("/opt/a'b c/$HOME")).toBe("'/opt/a'\\''b c/$HOME'");
    expect(mod.parseVpsSshTarget("root@1.2.3.4:/opt/mitok board")).toEqual({
      hostSpec: "root@1.2.3.4",
      remoteDir: "/opt/mitok board",
    });
    expect(() => mod.parseVpsSshTarget("-oProxyCommand=evil:/opt/mitok")).toThrow(/禁止以 - 开头/);

    const plist = mod.buildPusherPlistXml({
      label: "com.mitok.test&1",
      execPath: "/opt/R&D/bin/node",
      pushScript: "/Users/a'b/scripts/remote-push.mjs",
      homeDir: "/Users/<home>",
      envPath: "/Users/a\"b/.config/mitok/remote-pusher.env",
      outLog: "/tmp/out&1.log",
      errLog: "/tmp/err<2>.log",
    });
    expect(plist).toContain("<string>com.mitok.test&amp;1</string>");
    expect(plist).toContain("<string>/opt/R&amp;D/bin/node</string>");
    expect(plist).toContain("<string>/Users/a&apos;b/scripts/remote-push.mjs</string>");
    expect(plist).toContain("<string>/Users/&lt;home&gt;</string>");
    expect(plist).toContain("<string>/Users/a&quot;b/.config/mitok/remote-pusher.env</string>");
  });
});

describe("scripts/remote-push.mjs hardening", () => {
  it("guards POLL_MS against NaN/invalid strings and emits null for deleted fields in buildViewDelta", async () => {
    const mod = (await import(pathToFileURL(path.resolve("scripts/remote-push.mjs")).href)) as {
      parseFiniteInt: (raw: unknown, fallback: number, min?: number) => number;
      buildViewDelta: (
        prev: Record<string, unknown> | null,
        next: Record<string, unknown>
      ) => { fields?: Record<string, unknown> } | null;
      sanitizeRemoteSource: (src: Record<string, unknown>) => Record<string, unknown>;
    };

    expect(mod.parseFiniteInt("60s", 60_000, 15_000)).toBe(60_000);
    expect(mod.parseFiniteInt("", 60_000, 15_000)).toBe(60_000);
    expect(mod.parseFiniteInt("5000", 60_000, 15_000)).toBe(15_000);
    expect(mod.parseFiniteInt("30000", 60_000, 15_000)).toBe(30_000);

    const prevView = {
      totals: { totalTokens: 100 },
      liveQuota: { "pool:gemini": { remainingPct: 80 } },
      callTimeline: [],
      conversations: [],
    };
    const nextView = {
      totals: { totalTokens: 100 },
      callTimeline: [],
      conversations: [],
    };
    const delta = mod.buildViewDelta(prevView, nextView);
    expect(delta?.fields).toEqual({ liveQuota: null });
    expect(JSON.parse(JSON.stringify(delta))).toEqual({ fields: { liveQuota: null } });

    const sanitized = mod.sanitizeRemoteSource({
      id: "t3:a",
      label: "T3 (41afae33)",
      dataDir: "/Users/secret/.t3/providers/antigravity/41afae33/antigravity-acp",
      accountKey: "abcdef0123456789",
      accountEmail: "alice@example.com",
    });
    expect(sanitized).toEqual({
      id: "t3:a",
      label: "T3 (41afae33)",
      dataDir: "",
      accountKey: "abcdef0123456789",
    });
    expect("accountEmail" in sanitized).toBe(false);

    // T3 孤儿目录无 acp 日志时，能从 antigravity-cli 日志或状态目录 live-quota.json 补全完整邮箱
    const t3Tmp = mkTmp("mitok-t3-email-fallback-");
    const t3Root = path.join(t3Tmp, ".t3", "userdata");
    const stateRoot = path.join(t3Tmp, ".hamiji-sta");
    const hashCli = "41afae3300000000000000000000000000000000000000000000000000000000";
    const hashLive = "66e6f76400000000000000000000000000000000000000000000000000000000";
    fs.mkdirSync(path.join(t3Root, "providers", "antigravity", hashCli, "antigravity-acp"), { recursive: true });
    fs.mkdirSync(path.join(t3Root, "providers", "antigravity", hashCli, "antigravity-cli", "log"), { recursive: true });
    fs.writeFileSync(
      path.join(t3Root, "providers", "antigravity", hashCli, "antigravity-cli", "log", "cli-20261209_100000.log"),
      "Using file-based token storage\napplyAuthResult: email=cli.user@example.com, authMethod=consumer\n"
    );
    fs.mkdirSync(path.join(t3Root, "providers", "antigravity", hashLive, "antigravity-acp"), { recursive: true });
    fs.mkdirSync(path.join(stateRoot, "sources", "t3_66e6f764"), { recursive: true });
    fs.writeFileSync(
      path.join(stateRoot, "sources", "t3_66e6f764", "live-quota.json"),
      JSON.stringify({ updatedAt: new Date().toISOString(), accountEmail: "live.user@example.com", pools: {} })
    );
    const discovered = discoverLocalDataSources({ homeDir: t3Tmp, t3UserdataDir: t3Root, stateRootDir: stateRoot });
    expect(discovered.find((s) => s.id === "t3:41afae33")?.accountEmail).toBe("cli.user@example.com");
    expect(discovered.find((s) => s.id === "t3:66e6f764")?.accountEmail).toBe("live.user@example.com");
  });
});

describe("scripts/peer-push.mjs hardening", () => {
  it("validates finite ints, preserves PEER_TARGET_SOURCE, emits null on cleared quotas, and escapes plist XML", async () => {
    const mod = (await import(pathToFileURL(path.resolve("scripts/peer-push.mjs")).href)) as {
      parseFiniteInt: (raw: unknown, fallback: number, min?: number) => number;
      buildPeerEnvEntries: (
        existing: Record<string, string>,
        resolved: {
          remoteUrl: string;
          pushToken: string;
          peerId: string;
          peerLabel: string;
          anonymize: string;
          maxDays: number | string;
          intervalSec: number | string;
        }
      ) => Record<string, string>;
      buildStateIndex: (
        remoteUrl: string,
        payload: Record<string, unknown>,
        cfgMeta: Record<string, unknown>
      ) => { accounts: Record<string, Record<string, unknown>> };
      buildPeerAccountDelta: (
        prevAccounts: Record<string, Record<string, unknown>> | undefined,
        nextPayloadAccounts: Array<Record<string, unknown>>,
        nextStateAccounts: Record<string, Record<string, unknown>>
      ) => { accountPatches: Array<Record<string, unknown>> };
      buildPeerPlistXml: (opts: {
        label: string;
        execPath: string;
        tsxBin: string;
        scriptPath: string;
        repoRoot: string;
        homeDir: string;
        pathEnv: string;
        envPath: string;
        intervalSec: number | string;
        outLog: string;
        errLog: string;
      }) => string;
    };

    expect(mod.parseFiniteInt("14d", 14, 7)).toBe(14);
    expect(mod.parseFiniteInt("2", 14, 7)).toBe(7);
    expect(mod.parseFiniteInt("bad", 180, 60)).toBe(180);
    expect(mod.parseFiniteInt("10", 180, 60)).toBe(60);

    const envEntries = mod.buildPeerEnvEntries(
      { PEER_TARGET_SOURCE: "t3:work", CUSTOM_KEY: "keep-me" },
      {
        remoteUrl: "https://board.example.com/",
        pushToken: "tok",
        peerId: "office-mac",
        peerLabel: "Office",
        anonymize: "1",
        maxDays: "bad",
        intervalSec: "bad",
      }
    );
    expect(envEntries.PEER_TARGET_SOURCE).toBe("t3:work");
    expect(envEntries.CUSTOM_KEY).toBe("keep-me");
    expect(envEntries.PEER_MAX_DAYS).toBe("14");
    expect(envEntries.PEER_INTERVAL_SEC).toBe("180");

    const prevPayload = {
      peerId: "office-mac",
      label: "Office",
      revision: "r1",
      accounts: [
        {
          sourceId: "default",
          label: "Default",
          weeklyQuota: { gemini: { remainingPct: 70, source: "live" } },
          liveQuota: { "pool:gemini": { remainingPct: 70 } },
          conversations: [],
        },
      ],
    };
    const nextPayload = {
      peerId: "office-mac",
      label: "Office",
      revision: "r2",
      accounts: [
        {
          sourceId: "default",
          label: "Default",
          conversations: [],
        },
      ],
    };
    const prevState = mod.buildStateIndex("https://board.example.com", prevPayload, { anonymize: true, maxDays: 14 });
    const nextState = mod.buildStateIndex("https://board.example.com", nextPayload, { anonymize: true, maxDays: 14 });
    const delta = mod.buildPeerAccountDelta(prevState.accounts, nextPayload.accounts, nextState.accounts);
    expect(delta.accountPatches).toHaveLength(1);
    expect(delta.accountPatches[0].weeklyQuota).toBeNull();
    expect(delta.accountPatches[0].liveQuota).toBeNull();

    const plist = mod.buildPeerPlistXml({
      label: "com.mitok.peer&1",
      execPath: "/opt/node&22/bin/node",
      tsxBin: "/Users/a'b/node_modules/.bin/tsx",
      scriptPath: "/Users/a'b/scripts/peer-push.mjs",
      repoRoot: "/Users/a'b/repo",
      homeDir: "/Users/<me>",
      pathEnv: "/opt/bin:/usr/bin",
      envPath: "/Users/a'b/.config/mitok/peer-pusher.env",
      intervalSec: "NaN",
      outLog: "/tmp/out.log",
      errLog: "/tmp/err.log",
    });
    expect(plist).toContain("<string>com.mitok.peer&amp;1</string>");
    expect(plist).toContain("<string>/Users/a&apos;b/scripts/peer-push.mjs</string>");
    expect(plist).toContain("<key>NODE_OPTIONS</key>\n    <string>--no-warnings</string>");
    expect(plist).toContain("<integer>180</integer>");
    expect(plist).not.toContain("NaN");
  });
});

describe("Hook ownership hardening (statusline-bridge & compact-reminder-hook)", () => {
  it("protects custom wrapper commands while allowing bare Node path upgrades", async () => {
    const bridge = (await import(pathToFileURL(path.resolve("scripts/statusline-bridge.mjs")).href)) as {
      installAgyStatuslineHook: (opts: { agyDir: string; settingsPath: string; expectedCmd?: string }) => {
        installed: boolean;
      };
    };
    const compact = (await import(pathToFileURL(path.resolve("scripts/compact-reminder-hook.mjs")).href)) as {
      HOOK_KEY: string;
      installCompactReminderHook: (opts: { hooksPath: string; expectedCmd?: string }) => { installed: boolean };
    };

    const dir = mkTmp("mitok-hook-own-");
    const settingsPath = path.join(dir, "settings.json");

    // statusline-bridge: bare stale Node path IS upgraded cleanly
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        statusLine: {
          type: "command",
          command: '"/opt/homebrew/Cellar/node/22.12.0/bin/node" "/old/repo/scripts/statusline-bridge.mjs"',
          enabled: true,
          stack_with_default: true,
        },
      }),
      "utf8"
    );
    expect(bridge.installAgyStatuslineHook({ agyDir: dir, settingsPath, expectedCmd: '"/new/node" "/new/scripts/statusline-bridge.mjs"' }).installed).toBe(true);
    expect(JSON.parse(fs.readFileSync(settingsPath, "utf8")).statusLine.command).toBe('"/new/node" "/new/scripts/statusline-bridge.mjs"');

    // statusline-bridge: custom wrapper with shell metacharacters is NOT clobbered
    for (const wrapper of [
      "my-wrap && node /repo/scripts/statusline-bridge.mjs",
      "node /repo/scripts/statusline-bridge.mjs || true",
      "echo hi; node /repo/scripts/statusline-bridge.mjs",
      "node /repo/scripts/statusline-bridge.mjs | tee /tmp/x",
      "$(which node) /repo/scripts/statusline-bridge.mjs",
      "env FOO=1 node /repo/scripts/statusline-bridge.mjs",
    ]) {
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({ statusLine: { type: "command", command: wrapper, enabled: true } }),
        "utf8"
      );
      expect(bridge.installAgyStatuslineHook({ agyDir: dir, settingsPath }).installed).toBe(false);
    }

    // compact-reminder-hook: custom wrapper with shell metacharacters is NOT clobbered
    const hooksPath = path.join(dir, "hooks.json");
    for (const wrapper of [
      "my-wrap && node /repo/scripts/compact-reminder-hook.mjs",
      "node /repo/scripts/compact-reminder-hook.mjs || true",
      "foo; node /repo/scripts/compact-reminder-hook.mjs",
      "node /repo/scripts/compact-reminder-hook.mjs | logger",
    ]) {
      fs.writeFileSync(
        hooksPath,
        JSON.stringify({
          [compact.HOOK_KEY]: {
            enabled: true,
            PreInvocation: [{ type: "command", command: wrapper, timeout: 5 }],
          },
        }),
        "utf8"
      );
      expect(compact.installCompactReminderHook({ hooksPath }).installed).toBe(false);
    }

    // compact-reminder-hook: bare stale Node path IS upgraded cleanly
    fs.writeFileSync(
      hooksPath,
      JSON.stringify({
        [compact.HOOK_KEY]: {
          enabled: true,
          PreInvocation: [{ type: "command", command: '"/old/node" "/old/scripts/compact-reminder-hook.mjs"', timeout: 5 }],
        },
      }),
      "utf8"
    );
    expect(compact.installCompactReminderHook({ hooksPath, expectedCmd: '"/new/node" "/new/scripts/compact-reminder-hook.mjs"' }).installed).toBe(true);
  });

  it("aligns statusline-bridge listT3AntigravityProfiles liveQuotaPath 100% with server/sources.ts", async () => {
    const bridge = (await import(pathToFileURL(path.resolve("scripts/statusline-bridge.mjs")).href)) as {
      listT3AntigravityProfiles: (opts?: { t3Root?: string; stateRoot?: string }) => Array<{
        id: string;
        label: string;
        profileDir: string;
        liveQuotaPath: string;
      }>;
    };

    const dir = mkTmp("mitok-t3-parity-");
    const homeDir = path.join(dir, "home");
    const t3Root = path.join(dir, "t3-userdata");
    const stateRoot = path.join(dir, "state");
    const providersDir = path.join(t3Root, "providers", "antigravity");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(providersDir, { recursive: true });

    const keys = ["antigravity", "work.1", "work_1", "工作账号A", "工作账号B", "Work", "work"];
    const providerInstances: Record<string, { driver: string; displayName: string }> = {};
    for (const key of keys) {
      providerInstances[key] = { driver: "antigravity", displayName: `Label ${key}` };
      const hash = crypto.createHash("sha256").update(key).digest("hex");
      fs.mkdirSync(path.join(providersDir, hash, "antigravity-acp"), { recursive: true });
    }
    fs.writeFileSync(path.join(t3Root, "settings.json"), JSON.stringify({ providerInstances }), "utf8");

    const profiles = bridge.listT3AntigravityProfiles({ t3Root, stateRoot });
    const discovered = discoverLocalDataSources({ homeDir, t3UserdataDir: t3Root, stateRootDir: stateRoot })
      .filter((s) => s.kind === "t3")
      .sort((a, b) => a.id.localeCompare(b.id));

    expect(profiles).toHaveLength(keys.length);
    expect(discovered).toHaveLength(keys.length);
    expect(profiles.map((p) => ({ id: p.id, liveQuotaPath: p.liveQuotaPath }))).toEqual(
      discovered.map((s) => ({ id: s.id, liveQuotaPath: path.join(s.stateDir!, "live-quota.json") }))
    );
    expect(new Set(profiles.map((p) => p.liveQuotaPath.toLowerCase())).size).toBe(keys.length);
    expect(profiles.find((p) => p.id === "t3:antigravity")?.liveQuotaPath).toBe(
      path.join(stateRoot, "sources", "t3_antigravity", "live-quota.json")
    );
  });
});

describe("scripts/remote-setup.mjs VPS rsync quoting & post-update lock hardening", () => {
  it("handles both modern rsync (-s) and legacy openrsync quoting across ordinary and special-char paths", async () => {
    const mod = (await import(pathToFileURL(path.resolve("scripts/remote-setup.mjs")).href)) as {
      buildVpsDeployCommands: (
        stageDir: string,
        sshTarget: string,
        options?: { rsyncProtectArgs?: boolean }
      ) => Array<{ cmd: string; args: string[] }>;
    };

    // 1. Modern rsync (>= 3.2.4 / --protect-args) + ordinary path -> -s + unquoted dest
    expect(
      mod.buildVpsDeployCommands("/tmp/stage", "root@1.2.3.4:/opt/mitok-board", { rsyncProtectArgs: true })
    ).toEqual([
      { cmd: "ssh", args: ["root@1.2.3.4", "mkdir -p '/opt/mitok-board'"] },
      { cmd: "rsync", args: ["-az", "-s", "--delete", "--exclude=data/", "/tmp/stage/", "root@1.2.3.4:/opt/mitok-board/"] },
      { cmd: "ssh", args: ["root@1.2.3.4", "cd '/opt/mitok-board' && docker compose up -d --build"] },
    ]);

    // 2. Modern rsync + spaced/quoted path -> -s + raw unquoted dest (no literal quotes passed over protocol)
    expect(
      mod.buildVpsDeployCommands("/tmp/stage", "root@1.2.3.4:/opt/a'b/my mitok board///", { rsyncProtectArgs: true })
    ).toEqual([
      { cmd: "ssh", args: ["root@1.2.3.4", "mkdir -p '/opt/a'\\''b/my mitok board///'"] },
      { cmd: "rsync", args: ["-az", "-s", "--delete", "--exclude=data/", "/tmp/stage/", "root@1.2.3.4:/opt/a'b/my mitok board/"] },
      { cmd: "ssh", args: ["root@1.2.3.4", "cd '/opt/a'\\''b/my mitok board///' && docker compose up -d --build"] },
    ]);

    // 3. Legacy openrsync + ordinary path -> no -s, no spurious single quotes
    expect(
      mod.buildVpsDeployCommands("/tmp/stage", "root@1.2.3.4:/opt/mitok-board", { rsyncProtectArgs: false })
    ).toEqual([
      { cmd: "ssh", args: ["root@1.2.3.4", "mkdir -p '/opt/mitok-board'"] },
      { cmd: "rsync", args: ["-az", "--delete", "--exclude=data/", "/tmp/stage/", "root@1.2.3.4:/opt/mitok-board/"] },
      { cmd: "ssh", args: ["root@1.2.3.4", "cd '/opt/mitok-board' && docker compose up -d --build"] },
    ]);

    // 4. Legacy openrsync + spaced/quoted path -> no -s, shell-single-quoted dest
    expect(
      mod.buildVpsDeployCommands("/tmp/stage", "root@1.2.3.4:/opt/a'b/my mitok board///", { rsyncProtectArgs: false })
    ).toEqual([
      { cmd: "ssh", args: ["root@1.2.3.4", "mkdir -p '/opt/a'\\''b/my mitok board///'"] },
      { cmd: "rsync", args: ["-az", "--delete", "--exclude=data/", "/tmp/stage/", "root@1.2.3.4:'/opt/a'\\''b/my mitok board/'"] },
      { cmd: "ssh", args: ["root@1.2.3.4", "cd '/opt/a'\\''b/my mitok board///' && docker compose up -d --build"] },
    ]);
  });

  it("generates valid post-update.sh that never reaps live PIDs, reaps dead PIDs, and guards EXIT cleanup by PID", async () => {
    const mod = (await import(pathToFileURL(path.resolve("scripts/remote-setup.mjs")).href)) as {
      buildAutoDeployHookScript: (opts: {
        uniquePath: string;
        repoRoot: string;
        stampFile: string;
        logFile: string;
        lockDir?: string;
        execPath: string;
        subcmd: string;
      }) => string;
    };

    const dir = mkTmp("mitok-autodeploy-lock-");
    const repoRoot = path.join(dir, "repo");
    const tmpDir = path.join(dir, "tmp");
    const stampFile = path.join(dir, "last.sha1");
    const logFile = path.join(dir, "post-update.log");
    const markerFile = path.join(dir, "deploy-ran.txt");
    const hookPath = path.join(dir, "post-update.sh");
    const lockDir = path.join(tmpDir, "mitok-remote-autodeploy.lock");
    const lockPidFile = path.join(lockDir, "pid");

    fs.mkdirSync(path.join(repoRoot, "dist"), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, "scripts"), { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(path.join(repoRoot, "dist", "index.html"), "v1", "utf8");
    fs.writeFileSync(
      path.join(repoRoot, "scripts", "remote-setup.mjs"),
      `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(markerFile)}, "ran\\n", "utf8");
if (process.env.HIJACK_LOCK_PID) {
  fs.writeFileSync(${JSON.stringify(lockPidFile)}, process.env.HIJACK_LOCK_PID + "\\n", "utf8");
}
`,
      "utf8"
    );

    const script = mod.buildAutoDeployHookScript({
      uniquePath: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
      repoRoot,
      stampFile,
      logFile,
      execPath: process.execPath,
      subcmd: "pack-vps",
    });
    fs.writeFileSync(hookPath, script, { mode: 0o700 });

    const syntax = spawnSync("sh", ["-n", hookPath], { encoding: "utf8" });
    expect(syntax.status).toBe(0);

    const runHook = (extraEnv: Record<string, string> = {}) =>
      spawnSync("sh", [hookPath], {
        env: { ...process.env, TMPDIR: tmpDir, ...extraEnv },
        encoding: "utf8",
      });

    // 1. Live PID with old (> 20m) mtime must NEVER be reaped
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(lockPidFile, `${process.pid}\n`, "utf8");
    const oldTime = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(lockDir, oldTime, oldTime);
    expect(runHook().status).toBe(0);
    expect(fs.existsSync(markerFile)).toBe(false);
    expect(fs.readFileSync(lockPidFile, "utf8").trim()).toBe(String(process.pid));

    // 2. Fresh lock without PID file must NOT be reaped; >20m stale lock without PID IS reaped
    fs.rmSync(lockDir, { recursive: true, force: true });
    fs.mkdirSync(lockDir, { recursive: true });
    expect(runHook().status).toBe(0);
    expect(fs.existsSync(markerFile)).toBe(false);
    expect(fs.existsSync(lockDir)).toBe(true);
    fs.utimesSync(lockDir, oldTime, oldTime);
    expect(runHook().status).toBe(0);
    expect(fs.readFileSync(markerFile, "utf8").trim()).toBe("ran");
    expect(fs.existsSync(lockDir)).toBe(false);

    // 3. Dead PID IS reaped immediately (even with fresh mtime) and own lock is cleaned on exit
    fs.rmSync(stampFile, { force: true });
    fs.rmSync(markerFile, { force: true });
    fs.mkdirSync(lockDir, { recursive: true });
    const shortChild = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
    const deadPid = shortChild.pid!;
    fs.writeFileSync(lockPidFile, `${deadPid}\n`, "utf8");
    expect(runHook().status).toBe(0);
    expect(fs.readFileSync(markerFile, "utf8").trim()).toBe("ran");
    expect(fs.existsSync(lockDir)).toBe(false);

    // 4. EXIT trap must NOT remove a lock whose PID was replaced by another owner
    fs.rmSync(stampFile, { force: true });
    expect(runHook({ HIJACK_LOCK_PID: "99999" }).status).toBe(0);
    expect(fs.existsSync(lockDir)).toBe(true);
    expect(fs.readFileSync(lockPidFile, "utf8").trim()).toBe("99999");

    // 5. Updating deploy/remote-board/server.mjs alone (without dist changes) also triggers auto-deploy
    fs.rmSync(lockDir, { recursive: true, force: true });
    fs.mkdirSync(path.join(repoRoot, "deploy", "remote-board"), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, "deploy", "remote-board", "server.mjs"), "// v1\n", "utf8");
    fs.rmSync(markerFile, { force: true });
    fs.rmSync(stampFile, { force: true });
    expect(runHook().status).toBe(0);
    expect(fs.readFileSync(markerFile, "utf8").trim().split("\n")).toHaveLength(1);
    // Re-running with identical dist + template is a no-op
    expect(runHook().status).toBe(0);
    expect(fs.readFileSync(markerFile, "utf8").trim().split("\n")).toHaveLength(1);
    // Changing backend template only re-triggers deploy
    fs.writeFileSync(path.join(repoRoot, "deploy", "remote-board", "server.mjs"), "// v2\n", "utf8");
    expect(runHook().status).toBe(0);
    expect(fs.readFileSync(markerFile, "utf8").trim().split("\n")).toHaveLength(2);

    // 6. Explicit lockDir ignores varying TMPDIR across launchd and interactive shells
    const fixedLock = path.join(dir, "fixed-config.lock");
    const fixedScript = mod.buildAutoDeployHookScript({
      uniquePath: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
      repoRoot,
      stampFile,
      logFile,
      lockDir: fixedLock,
      execPath: process.execPath,
      subcmd: "pack-vps",
    });
    expect(fixedScript).toContain(`LOCK_DIR='${fixedLock}'`);
  });

  it("honors valid COOKIE_NAME env override and rejects malformed cookie names in remote-board server", async () => {
    const serverScript = path.resolve("deploy", "remote-board", "server.mjs");
    const getFreePort = () =>
      new Promise<number>((resolve, reject) => {
        const srv = net.createServer();
        srv.listen(0, "127.0.0.1", () => {
          const addr = srv.address();
          srv.close(() => (addr && typeof addr === "object" ? resolve(addr.port) : reject(new Error("no port"))));
        });
        srv.on("error", reject);
      });
    const probeCookie = async (cookieEnv: string): Promise<string> => {
      const dir = mkTmp("mitok-cookie-env-");
      const distDir = path.join(dir, "dist");
      fs.mkdirSync(distDir, { recursive: true });
      fs.writeFileSync(path.join(distDir, "index.html"), "<html></html>", "utf8");
      const port = await getFreePort();
      const proc: ChildProcess = spawn(process.execPath, [serverScript], {
        env: {
          ...process.env,
          HOST: "127.0.0.1",
          PORT: String(port),
          VIEW_PASSWORD: "secret-pass",
          PUSH_TOKEN: "push-tok",
          COOKIE_SECRET: "cookie-sec",
          COOKIE_NAME: cookieEnv,
          DIST_DIR: distDir,
          SNAPSHOT_FILE: path.join(dir, "snap.json.gz"),
          GCS_BUCKET: "",
        },
        stdio: "ignore",
      });
      try {
        for (let i = 0; i < 40; i += 1) {
          try {
            const h = await fetch(`http://127.0.0.1:${port}/api/healthz`);
            if (h.ok) break;
          } catch { /* wait */ }
          await new Promise((r) => setTimeout(r, 80));
        }
        const login = await fetch(`http://127.0.0.1:${port}/api/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password: "secret-pass" }),
        });
        expect(login.status).toBe(200);
        return login.headers.get("set-cookie") || "";
      } finally {
        proc.kill("SIGTERM");
      }
    };

    expect(await probeCookie("hb_auth")).toContain("hb_auth=");
    expect(await probeCookie("bad;inject=1")).toContain("mitok_auth=");
  }, 20_000);
});

describe("scripts/decide-ops.mjs fail-open wrapper", () => {
  it("resolves optional binaries cleanly, degrades on missing/error, and sanitizes metric_anomaly evidence", async () => {
    const mod = (await import(pathToFileURL(path.resolve("scripts/decide-ops.mjs")).href)) as {
      resolveOptionalBin: (name: string, opts?: Record<string, string>) => string | null;
      runFailOpenCommand: (
        bin: string | null,
        args: string[],
        opts?: { binLabel?: string; failOpenOnNonZero?: boolean; spawnImpl?: (...a: unknown[]) => unknown }
      ) => { ok: boolean; degraded: boolean; reason: string; exitCode: number };
      buildMetricAnomalyEvidence: (ctx: {
        health?: Record<string, unknown>;
        summary?: Record<string, unknown>;
        customInput?: string;
      }) => { flags: string[]; evidenceText: string };
    };

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-decide-ops-"));
    try {
      const fakeBin = path.join(tmp, ".local", "bin", "decide-watchdog");
      fs.mkdirSync(path.dirname(fakeBin), { recursive: true });
      fs.writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      expect(mod.resolveOptionalBin("decide-watchdog", { binDir: "", pathEnv: "", homeDir: tmp })).toBe(fakeBin);
      expect(mod.resolveOptionalBin("nonexistent-bin-xyz", { binDir: "", pathEnv: "", homeDir: tmp })).toBeNull();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    expect(mod.runFailOpenCommand(null, [], { binLabel: "decide" })).toMatchObject({
      ok: true,
      degraded: true,
      reason: "not_installed",
      exitCode: 0,
    });
    expect(
      mod.runFailOpenCommand("/fake/decide", [], {
        binLabel: "decide",
        spawnImpl: () => ({ error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }) }),
      })
    ).toMatchObject({ ok: true, degraded: true, reason: "ETIMEDOUT", exitCode: 0 });
    expect(
      mod.runFailOpenCommand("/fake/decide", [], {
        binLabel: "decide",
        failOpenOnNonZero: true,
        spawnImpl: () => ({ status: 2 }),
      })
    ).toMatchObject({ ok: true, degraded: true, reason: "exit_2", exitCode: 0 });
    expect(
      mod.runFailOpenCommand("/fake/decide-watchdog", [], {
        binLabel: "decide-watchdog",
        failOpenOnNonZero: false,
        spawnImpl: () => ({ status: 1 }),
      })
    ).toMatchObject({ ok: false, degraded: false, exitCode: 1 });

    const { flags, evidenceText } = mod.buildMetricAnomalyEvidence({
      health: { exists: true, summaryDbAvailable: true, sqliteReadMode: "wal-readonly", warnings: ["wal-lag"], dataDir: "/Users/secret/path" },
      summary: {
        totals: { callCount: 10, conversationCount: 2, inputTokens: 80_000, cacheReadTokens: 20_000, totalTokens: 100_000, cacheHitRate: 0.2, estimatedCostUsd: 12.34 },
        prevCycleComparison: { tokenDeltaPct: 350, costDeltaPct: 320, cacheHitRateDeltaPp: -45 },
        quotaWindow: { mode: "7d", windowStart: "2026-12-06T00:00:00Z", windowEnd: "2026-12-13T00:00:00Z" },
        peerStatuses: [{ peerId: "office-mac", status: "offline", ageMs: 99_999_999 }],
        conversations: [{ title: "SECRET_TITLE", firstPromptPreview: "SECRET_PROMPT", workspacePath: "/Users/secret/repo" }],
      },
    });
    expect(flags).toEqual(
      expect.arrayContaining(["health_warnings:1", "low_cache_hit:20.0%", "wow_token_swing:350%", "peer_offline:office-mac"])
    );
    expect(evidenceText).not.toContain("SECRET_TITLE");
    expect(evidenceText).not.toContain("SECRET_PROMPT");
    expect(evidenceText).not.toContain("/Users/secret");
  });
});
