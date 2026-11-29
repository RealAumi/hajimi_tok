/**
 * Input: Node 22 内置模块、~/.config/mitok/peer-pusher.env 与 ../server/{sources,scanner,peerLedger,resetStore,pricing}。
 * Output: 在副机（如公司 Mac）只读扫描本机 AntiGravity/T3 会话并剥离提示词原文与本地路径后，单向 gzip 推送纯统计账本至共享远程看板（支持 --once / --install / --uninstall）。
 * Pos: 多机跨端周额度还原的副机推送与定时安装 CLI（scripts/peer-push.mjs，挂载为 npm run peer:push:*）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { DEFAULT_MODEL_PRICING } from "../server/pricing";
import { hashAccountEmail, sanitizeConversationForPeer, sanitizePeerId } from "../server/peerLedger";
import { readLiveQuotaSnapshots } from "../server/resetStore";
import { resolveScanCachePath } from "../server/scanCache";
import { createTelemetryScanner, openSqliteSafe } from "../server/scanner";
import { discoverLocalDataSources } from "../server/sources";
import { createT3ThreadIndex } from "../server/t3Threads";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CONFIG_DIR = path.join(os.homedir(), ".config", "mitok");
const DEFAULT_ENV_PATH = path.join(CONFIG_DIR, "peer-pusher.env");
const STATE_PATH = path.join(CONFIG_DIR, "peer-pusher-state.json");
const LAUNCHD_LABEL = process.env.MITOK_PEER_LABEL || "com.mitok.peer-pusher";
const PLIST_PATH = path.join(os.homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);

function sha1(val) {
  return crypto.createHash("sha1").update(JSON.stringify(val) ?? "__undef__").digest("hex").slice(0, 16);
}

function parseArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : "";
}

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const out = {};
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    let val = t.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[t.slice(0, eq).trim()] = val;
  }
  return out;
}

function writeSecretEnv(filePath, entries) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const lines = Object.entries(entries)
    .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== "")
    .map(([k, v]) => `${k}=${String(v).trim()}`);
  fs.writeFileSync(filePath, `${lines.join("\n")}\n`, { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
}

/** 扫描当前副机全部 AntiGravity/T3 账号并构造脱敏账本载荷（默认 14 天窗 + 完全匿名，零标题/项目名/正文/路径出网） */
function buildPeerLedgerPayload(cfg) {
  const peerId = sanitizePeerId(cfg.PEER_ID || os.hostname());
  const label = (cfg.PEER_LABEL || peerId).trim();
  const rawAnon = String(cfg.PEER_ANONYMIZE ?? "1").trim().toLowerCase();
  const anonymize = rawAnon !== "0" && rawAnon !== "false";
  const targetSourceId = (cfg.PEER_TARGET_SOURCE || "").trim() || undefined;
  const maxDays = Math.max(7, Number(cfg.PEER_MAX_DAYS || 14));
  const cutoffMs = Date.now() - maxDays * 24 * 3600_000;

  const stateRoot = process.env.AGY_STATE_DIR?.trim() || path.join(os.homedir(), ".hamiji-sta");
  const sources = discoverLocalDataSources({ customDataDir: process.env.AGY_DATA_DIR, stateRootDir: stateRoot });
  const sharedT3 = createT3ThreadIndex(openSqliteSafe);
  const accounts = [];

  for (const src of sources) {
    const dirs = [...new Set([src.dataDir, ...(src.extraDataDirs ?? [])].filter(Boolean))];
    const byConvId = new Map();
    for (const dir of dirs) {
      const cachePath = resolveScanCachePath(stateRoot, dir);
      const scanner = createTelemetryScanner(dir, DEFAULT_MODEL_PRICING, undefined, sharedT3, cachePath);
      const snap = scanner.scan(false);
      for (const c of snap.conversations) {
        const lastMs = Date.parse(c.lastModifiedAt || "");
        if (Number.isFinite(lastMs) && lastMs < cutoffMs) continue;
        const prev = byConvId.get(c.conversationId);
        if (!prev || c.steps.length > prev.steps.length || c.totalTokens > prev.totalTokens) {
          byConvId.set(c.conversationId, c);
        }
      }
    }

    const rawConvs = [...byConvId.values()].sort((a, b) => (b.lastModifiedAt || "").localeCompare(a.lastModifiedAt || ""));
    const sanitizedConvs = rawConvs.map((c, idx) => sanitizeConversationForPeer(c, { peerLabel: label, anonymize, index: idx }));
    const livePath = src.liveQuotaPath ?? (src.stateDir ? path.join(src.stateDir, "live-quota.json") : undefined);
    const liveQuota = livePath ? readLiveQuotaSnapshots(livePath, Date.now(), src.accountEmail) : {};
    const weeklyQuota = {};
    if (liveQuota["pool:gemini"]) {
      weeklyQuota.gemini = {
        remainingPct: Math.round(liveQuota["pool:gemini"].remainingPct * 10) / 10,
        source: "live",
        ...(liveQuota["pool:gemini"].resetTime ? { resetTime: liveQuota["pool:gemini"].resetTime } : {}),
        ...(liveQuota["pool:gemini"].updatedAt ? { updatedAt: liveQuota["pool:gemini"].updatedAt } : {}),
      };
    }
    if (liveQuota["pool:claude"]) {
      weeklyQuota.claude = {
        remainingPct: Math.round(liveQuota["pool:claude"].remainingPct * 10) / 10,
        source: "live",
        ...(liveQuota["pool:claude"].resetTime ? { resetTime: liveQuota["pool:claude"].resetTime } : {}),
        ...(liveQuota["pool:claude"].updatedAt ? { updatedAt: liveQuota["pool:claude"].updatedAt } : {}),
      };
    }

    const accountKey = hashAccountEmail(src.accountEmail);
    accounts.push({
      sourceId: src.id,
      label: src.label,
      ...(accountKey ? { accountKey } : {}),
      ...(targetSourceId ? { targetSourceId } : {}),
      ...(Object.keys(weeklyQuota).length > 0 ? { weeklyQuota } : {}),
      ...(Object.keys(liveQuota).length > 0 ? { liveQuota } : {}),
      conversations: sanitizedConvs,
    });
  }

  const fingerprint = crypto.createHash("sha1").update(JSON.stringify(accounts)).digest("hex").slice(0, 16);
  return {
    schemaVersion: 1,
    peerId,
    label,
    revision: fingerprint,
    syncedAt: new Date().toISOString(),
    accounts,
  };
}

function loadSyncState() {
  try {
    if (!fs.existsSync(STATE_PATH)) return null;
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  } catch {
    return null;
  }
}

function buildStateIndex(remoteUrl, payload, cfgMeta) {
  const accounts = {};
  for (const acc of payload.accounts) {
    const convHashes = {};
    for (const c of acc.conversations) convHashes[c.conversationId] = sha1(c);
    accounts[acc.sourceId] = {
      metaHash: sha1({ label: acc.label, accountKey: acc.accountKey, targetSourceId: acc.targetSourceId, weeklyQuota: acc.weeklyQuota, liveQuota: acc.liveQuota }),
      convHashes,
    };
  }
  return { remoteUrl, peerId: payload.peerId, label: payload.label, ...cfgMeta, revision: payload.revision, accounts };
}

function saveSyncState(state) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${STATE_PATH}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, STATE_PATH);
}

async function postPeerBody(remoteUrl, pushToken, bodyObj) {
  const gz = zlib.gzipSync(JSON.stringify(bodyObj), { level: 6 });
  const res = await fetch(`${remoteUrl}/api/peer-ledger`, {
    method: "POST",
    headers: {
      "X-Push-Token": pushToken,
      "Content-Type": "application/json; charset=utf-8",
      "Content-Encoding": "gzip",
    },
    body: gz,
    signal: AbortSignal.timeout(20_000),
  });
  return { status: res.status, ok: res.ok, text: await res.text(), gzLen: gz.length };
}

async function runPushOnce(envPath, force = false) {
  const fileEnv = loadEnvFile(envPath);
  const cfg = { ...fileEnv, ...process.env };
  const remoteUrl = (cfg.REMOTE_URL || cfg.CLOUD_URL || "").trim().replace(/\/+$/, "");
  const pushToken = (cfg.PUSH_TOKEN || "").trim();
  if (!remoteUrl || !pushToken) {
    console.error(`[mitok-peer-push] 缺少 REMOTE_URL 或 PUSH_TOKEN（配置路径：${envPath}）`);
    console.error("请先运行 npm run peer:push:install 完成一次配置。");
    process.exit(1);
  }

  const rawAnon = String(cfg.PEER_ANONYMIZE ?? "1").trim().toLowerCase();
  const cfgMeta = {
    anonymize: rawAnon !== "0" && rawAnon !== "false",
    maxDays: Math.max(7, Number(cfg.PEER_MAX_DAYS || 14)),
  };
  const payload = buildPeerLedgerPayload(cfg);
  const nextState = buildStateIndex(remoteUrl, payload, cfgMeta);
  const prev = loadSyncState();
  const canDelta =
    !process.argv.includes("--full") &&
    prev &&
    prev.remoteUrl === remoteUrl &&
    prev.peerId === payload.peerId &&
    prev.label === payload.label &&
    prev.anonymize === cfgMeta.anonymize &&
    prev.maxDays === cfgMeta.maxDays &&
    prev.revision;

  if (!force && canDelta && prev.revision === payload.revision) {
    return;
  }

  if (canDelta) {
    const accountPatches = [];
    let upserted = 0;
    let removed = 0;
    const curSourceIds = new Set();
    for (const acc of payload.accounts) {
      curSourceIds.add(acc.sourceId);
      const prevAcc = prev.accounts?.[acc.sourceId];
      const prevHashes = prevAcc?.convHashes || {};
      const nextHashes = nextState.accounts[acc.sourceId].convHashes;
      const upsert = acc.conversations.filter((c) => prevHashes[c.conversationId] !== nextHashes[c.conversationId]);
      const removeIds = Object.keys(prevHashes).filter((id) => !(id in nextHashes));
      const metaChanged = !prevAcc || prevAcc.metaHash !== nextState.accounts[acc.sourceId].metaHash;
      if (upsert.length > 0 || removeIds.length > 0 || metaChanged) {
        upserted += upsert.length;
        removed += removeIds.length;
        accountPatches.push({
          sourceId: acc.sourceId,
          label: acc.label,
          ...(acc.accountKey ? { accountKey: acc.accountKey } : {}),
          ...(acc.targetSourceId ? { targetSourceId: acc.targetSourceId } : {}),
          ...(acc.weeklyQuota ? { weeklyQuota: acc.weeklyQuota } : {}),
          ...(acc.liveQuota ? { liveQuota: acc.liveQuota } : {}),
          upsert,
          removeIds,
        });
      }
    }
    const removedAccountSources = Object.keys(prev.accounts || {}).filter((sid) => !curSourceIds.has(sid));
    if (accountPatches.length === 0 && removedAccountSources.length === 0 && !force) {
      return;
    }

    const deltaResp = await postPeerBody(remoteUrl, pushToken, {
      mode: "delta",
      schemaVersion: 1,
      peerId: payload.peerId,
      label: payload.label,
      baseRevision: prev.revision,
      nextRevision: payload.revision,
      syncedAt: payload.syncedAt,
      accounts: accountPatches,
      removedAccountSources,
    });
    if (deltaResp.ok) {
      saveSyncState(nextState);
      console.log(`[mitok-peer-push] ${new Date().toISOString()} DELTA peer=${payload.peerId} upserted=${upserted} removed=${removed} gz=${deltaResp.gzLen}B rev=${payload.revision}`);
      return;
    }
    if (deltaResp.status !== 409) {
      throw new Error(`Delta HTTP ${deltaResp.status}: ${deltaResp.text.slice(0, 200)}`);
    }
  }

  const fullResp = await postPeerBody(remoteUrl, pushToken, { mode: "full", ...payload });
  if (!fullResp.ok) {
    throw new Error(`Full HTTP ${fullResp.status}: ${fullResp.text.slice(0, 200)}`);
  }
  saveSyncState(nextState);
  const totalConvs = payload.accounts.reduce((a, x) => a + x.conversations.length, 0);
  console.log(`[mitok-peer-push] ${new Date().toISOString()} FULL peer=${payload.peerId} accounts=${payload.accounts.length} convs=${totalConvs} gz=${fullResp.gzLen}B rev=${payload.revision}`);
}

async function installPeerPusher(envPath) {
  const existing = loadEnvFile(envPath);
  let remoteUrl = (process.env.REMOTE_URL || existing.REMOTE_URL || "").trim();
  let pushToken = (process.env.PUSH_TOKEN || existing.PUSH_TOKEN || "").trim();
  let peerId = (process.env.PEER_ID || existing.PEER_ID || "office-mac").trim();
  let peerLabel = (process.env.PEER_LABEL || existing.PEER_LABEL || "公司 Mac").trim();
  const anonymize = (process.env.PEER_ANONYMIZE || existing.PEER_ANONYMIZE || "1").trim();
  const maxDays = String(Math.max(7, Number(process.env.PEER_MAX_DAYS || existing.PEER_MAX_DAYS || 14)));
  const intervalSec = Math.max(60, Number(process.env.PEER_INTERVAL_SEC || existing.PEER_INTERVAL_SEC || 180));

  if ((!remoteUrl || !pushToken) && process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      remoteUrl = (await rl.question(`远程看板地址 REMOTE_URL [${remoteUrl || "https://..."}]: `)).trim() || remoteUrl;
      pushToken = (await rl.question(`共享推送令牌 PUSH_TOKEN [${pushToken ? "已配置，回车沿用" : "粘贴主机的 PUSH_TOKEN"}]: `)).trim() || pushToken;
      peerId = sanitizePeerId((await rl.question(`本副机标识 PEER_ID [${peerId}]: `)).trim() || peerId);
      peerLabel = (await rl.question(`本副机显示名 PEER_LABEL [${peerLabel}]: `)).trim() || peerLabel;
    } finally {
      rl.close();
    }
  }

  if (!remoteUrl || !pushToken) {
    throw new Error("未提供 REMOTE_URL 或 PUSH_TOKEN，请在交互终端或通过环境变量传入后重试。");
  }

  writeSecretEnv(envPath, {
    REMOTE_URL: remoteUrl.replace(/\/+$/, ""),
    PUSH_TOKEN: pushToken,
    PEER_ID: sanitizePeerId(peerId),
    PEER_LABEL: peerLabel,
    PEER_ANONYMIZE: anonymize,
    PEER_MAX_DAYS: maxDays,
    PEER_INTERVAL_SEC: String(intervalSec),
  });
  console.log(`已保存副机推送配置（chmod 600）：${envPath}`);

  await runPushOnce(envPath, true);

  if (process.platform !== "darwin") {
    console.log(`\n当前非 macOS，可加入定时任务每 ${Math.round(intervalSec / 60)} 分钟执行一次：`);
    console.log(`  cd ${REPO_ROOT} && npm run peer:push:once`);
    return;
  }

  const tsxBin = path.join(REPO_ROOT, "node_modules", ".bin", "tsx");
  const scriptPath = path.join(REPO_ROOT, "scripts", "peer-push.mjs");
  const logDir = path.join(CONFIG_DIR, "logs");
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${process.execPath}</string>
    <string>${tsxBin}</string>
    <string>${scriptPath}</string>
    <string>--sync</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${REPO_ROOT}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${os.homedir()}</string>
    <key>PATH</key>
    <string>${path.dirname(process.execPath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>MITOK_PEER_ENV</key>
    <string>${envPath}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>${intervalSec}</integer>
  <key>StandardOutPath</key>
  <string>${path.join(logDir, "peer-pusher.out.log")}</string>
  <key>StandardErrorPath</key>
  <string>${path.join(logDir, "peer-pusher.err.log")}</string>
</dict>
</plist>
`;
  fs.mkdirSync(path.dirname(PLIST_PATH), { recursive: true });
  fs.writeFileSync(PLIST_PATH, plist, "utf8");
  const uid = process.getuid();
  spawnSync("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`], { stdio: "ignore" });
  const boot = spawnSync("launchctl", ["bootstrap", `gui/${uid}`, PLIST_PATH], { stdio: "inherit" });
  if (boot.status !== 0) throw new Error(`launchctl bootstrap 失败 (exit=${boot.status})`);
  console.log(`已安装定时同步任务 ${LAUNCHD_LABEL}（每 ${intervalSec} 秒静默推一次，跑完即退出不常驻内存）`);
}

function uninstallPeerPusher() {
  if (process.platform === "darwin") {
    const uid = process.getuid();
    spawnSync("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`], { stdio: "ignore" });
    if (fs.existsSync(PLIST_PATH)) fs.unlinkSync(PLIST_PATH);
    console.log(`已停止并卸载副机定时同步任务：${LAUNCHD_LABEL}`);
  } else {
    console.log("请从 cron/systemd 中移除 peer-push 任务。");
  }
}

const envPath = path.resolve(parseArgValue("--env") || process.env.MITOK_PEER_ENV || DEFAULT_ENV_PATH);
if (process.argv.includes("--install")) {
  await installPeerPusher(envPath);
} else if (process.argv.includes("--uninstall")) {
  uninstallPeerPusher();
} else {
  await runPushOnce(envPath, process.argv.includes("--force") || process.argv.includes("--once"));
}
