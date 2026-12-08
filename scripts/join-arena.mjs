/**
 * Input: node:child_process、node:fs、node:os、node:path 与 CLI 参数（--url、--anon-key、--provider、--label、--arena-url、--bootstrap、--join）。
 * Output: 通用开源的一键接入云同步与 Token 榜单竞技台脚本：校验公开 Anon Key（拒收 service_role）、写入 ~/.config/mitok/supabase-family.json（权限 600）、按需自动定位 Node>=22.12 并构建启 4318 常驻服务，最后立即同步上榜或拉起 OAuth/SSO 登录页。
 * Pos: 公开版 MiTok 通用云同步与竞技台一键接入 CLI（scripts/join-arena.mjs，零硬编码私域域名或密钥）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const LOCAL_BASE = "http://127.0.0.1:4318";
const args = process.argv.slice(2);

function readFlag(name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? String(args[i + 1] || "").trim() : "";
}

const doBootstrap = args.includes("--bootstrap");
const doJoin = args.includes("--join");
const rawUrl = readFlag("--url").replace(/\/+$/, "");
const anonKey = readFlag("--anon-key");
const authProvider = readFlag("--provider");
const providerLabel = readFlag("--label") || "云端账号";
const arenaUrl = readFlag("--arena-url");

function isValidUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost"));
  } catch {
    return false;
  }
}

function isServiceRoleJwt(token) {
  try {
    const parts = token.split(".");
    if (parts.length < 2) return false;
    const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    return typeof payload?.role === "string" && payload.role.toLowerCase().includes("service_role");
  } catch {
    return false;
  }
}

if (!isValidUrl(rawUrl) || anonKey.length < 20) {
  console.error("✗ 用法：node scripts/join-arena.mjs --url <https://...> --anon-key <ANON_KEY> [--provider <oauth>] [--label <名称>] [--arena-url <榜单网址>] [--bootstrap] [--join]");
  process.exit(1);
}
if (isServiceRoleJwt(anonKey)) {
  console.error("✗ 拒绝写入 service_role 密钥，请仅传入公开只读 Anon Key。");
  process.exit(1);
}

function isNode22Plus(verStr) {
  const [maj, min] = String(verStr || "").replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
  return maj > 22 || (maj === 22 && min >= 12);
}

function findNode22Bin() {
  if (isNode22Plus(process.versions.node)) return process.execPath;
  const home = os.homedir();
  const candidates = [
    "/opt/homebrew/opt/node@22/bin/node",
    "/opt/homebrew/bin/node",
    "/usr/local/opt/node@22/bin/node",
    "/usr/local/bin/node",
  ];
  const scanDirs = [
    path.join(home, ".nvm", "versions", "node"),
    path.join(home, ".fnm", "node-versions"),
    path.join(home, ".volta", "tools", "image", "node"),
  ];
  for (const base of scanDirs) {
    try {
      for (const name of fs.readdirSync(base).sort().reverse()) {
        const direct = path.join(base, name, "bin", "node");
        const fnm = path.join(base, name, "installation", "bin", "node");
        if (fs.existsSync(direct)) candidates.push(direct);
        else if (fs.existsSync(fnm)) candidates.push(fnm);
      }
    } catch { /* ignore */ }
  }
  for (const bin of candidates) {
    try {
      if (!fs.existsSync(bin)) continue;
      const ver = execFileSync(bin, ["-v"], { encoding: "utf8", timeout: 3000 }).trim();
      if (isNode22Plus(ver)) return bin;
    } catch { /* ignore */ }
  }
  return "";
}

const configDir = path.join(os.homedir(), ".config", "mitok");
const configPath = path.join(configDir, "supabase-family.json");
fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });

let prev = {};
try {
  if (fs.existsSync(configPath)) {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (parsed && parsed.url === rawUrl) prev = parsed;
  }
} catch { /* ignore */ }

const next = {
  ...prev,
  url: rawUrl,
  anonKey,
  authProvider,
  providerLabel,
  ...(arenaUrl ? { arenaUrl } : {}),
  ...(doJoin ? { arenaOptIn: true } : {}),
};
const tmp = `${configPath}.${process.pid}.tmp`;
fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
fs.renameSync(tmp, configPath);

async function probeLocalFamily() {
  try {
    const res = await fetch(`${LOCAL_BASE}/api/family`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    const data = await res.json();
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

async function waitForHealth(timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${LOCAL_BASE}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return true;
    } catch { /* retrying */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

function openBrowserBestEffort(targetUrl) {
  if (process.env.MITOK_NO_OPEN === "1" || !targetUrl) return false;
  const cmd = process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : "";
  if (!cmd) return false;
  try {
    const child = spawn(cmd, [targetUrl], { detached: true, stdio: "ignore" });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

if (!doBootstrap) {
  console.log(`✓ 已写入云同步配置：${configPath}（权限 600）`);
  console.log(`  打开 ${LOCAL_BASE}/ -> 右上角「家庭车」登录即可接入。`);
  process.exit(0);
}

// 若本机 4318 已是支持云同步与竞技台的新版，免装依赖免重编译 1 秒极速直通
let familyState = await probeLocalFamily();
if (!(familyState?.cloud?.configured && typeof familyState?.cloud?.arenaOptIn === "boolean")) {
  const nodeBin = findNode22Bin();
  if (!nodeBin) {
    console.error(`✗ 当前 Node v${process.versions.node} 低于最低要求（需 Node >= 22.12，依赖内置 node:sqlite）。`);
    console.error("→ 请先安装：brew install node  或  nvm install 22 && nvm use 22，然后重新运行本命令。");
    process.exit(1);
  }
  const nodeDir = path.dirname(nodeBin);
  const env = { ...process.env, PATH: `${nodeDir}${path.delimiter}${process.env.PATH || ""}` };
  const npmBin = path.join(nodeDir, process.platform === "win32" ? "npm.cmd" : "npm");
  const resolvedNpm = fs.existsSync(npmBin) ? npmBin : (process.platform === "win32" ? "npm.cmd" : "npm");
  const runSync = (cmd, cmdArgs) => execFileSync(cmd, cmdArgs, { cwd: ROOT, env, stdio: "inherit" });

  if (!fs.existsSync(path.join(ROOT, "node_modules"))) {
    console.log("→ 首次安装依赖...");
    runSync(resolvedNpm, ["install", "--no-audit", "--no-fund", "--loglevel=error"]);
  }
  console.log("→ 构建本机 MiTok 看板...");
  runSync(resolvedNpm, ["run", "build"]);
  if (process.platform === "darwin") {
    console.log("→ 启动常驻后台服务（127.0.0.1:4318）...");
    runSync(nodeBin, [path.join(ROOT, "scripts", "service.mjs"), "install"]);
  } else {
    const child = spawn(nodeBin, ["--no-warnings", path.join(ROOT, "build", "server.mjs")], {
      cwd: ROOT,
      env,
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  }
  const healthy = await waitForHealth(10_000);
  if (!healthy) {
    console.error(`✗ 本机服务未在 ${LOCAL_BASE} 正常就绪，请检查日志后重试。`);
    process.exit(1);
  }
  familyState = await probeLocalFamily();
}

const arenaTabUrl = arenaUrl ? `${arenaUrl.replace(/\?.*$/, "")}?tab=arena` : "";
const ssoLoginUrl = authProvider
  ? `${rawUrl}/auth/v1/authorize?provider=${encodeURIComponent(authProvider)}&redirect_to=${encodeURIComponent(`${LOCAL_BASE}/`)}`
  : `${LOCAL_BASE}/`;

if (familyState?.cloud?.loggedIn) {
  if (doJoin) {
    await fetch(`${LOCAL_BASE}/api/family/cloud/arena`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ optIn: true, anonymous: Boolean(next.arenaAnonymous), alias: String(next.arenaAlias || "") }),
      signal: AbortSignal.timeout(8000),
    }).catch(() => {});
  }
  openBrowserBestEffort(arenaTabUrl || `${LOCAL_BASE}/`);
  console.log("✓ MiTok 本机服务与云同步已就绪，最新数据已同步上榜！");
  if (arenaTabUrl) console.log(`  榜单直达：${arenaTabUrl}（本机看板：${LOCAL_BASE}/）`);
} else {
  const opened = openBrowserBestEffort(ssoLoginUrl);
  console.log(`✓ 本机 MiTok 服务已就绪（${LOCAL_BASE}/）${doJoin ? "并已预开启「榜单同步」" : ""}，无需其他终端操作。`);
  console.log(
    opened
      ? `→ 已在浏览器为你弹出 ${providerLabel} 登录页，点一次登录即自动完成上榜：${ssoLoginUrl}`
      : `→ 请在浏览器打开以下链接完成一次 ${providerLabel} 登录（登录后自动上榜）：${ssoLoginUrl}`
  );
  if (arenaTabUrl) console.log(`  登录完成后访问榜单：${arenaTabUrl}`);
}
