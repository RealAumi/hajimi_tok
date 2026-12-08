/**
 * Input: node:crypto、node:fs、node:os、node:path、../deploy/remote-board/familyStore.mjs 算法模块与 ../src/types/telemetry 类型契约。
 * Output: 导出 createLocalFamilyController，为本地 MiTok 看板（127.0.0.1:4318）提供 1~N 人家庭车/个人预算配置读写、本机副机账本融合计算、乘客本机预算展示与本地 Hook 预算快照同步。
 * Pos: 本地服务端家庭拼车与个人预算护栏控制器（server/familyLocal.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import type {
  FamilyBudgetStatus,
  FamilyDashboardPayload,
  QuotaCycleMode,
  TelemetryProvider,
} from "../src/types/telemetry";
import { resolvePeersDir, type PeerLedgerPayload } from "./peerLedger";
import { createSupabaseFamilyBridge } from "./supabaseFamily";
// 复用远程看板零依赖百分比平分引擎，保证本地与云端规则/状态机唯一事实源
// @ts-expect-error 无 .d.ts 的纯 ESM 模板模块，由 Vitest 与 Node 22 原生执行
import { buildMemberBudgetStatus, computeFamilyDashboard, defaultFamilyConfig, generateMemberToken, normalizeFamilyConfig } from "../deploy/remote-board/familyStore.mjs";

export interface LocalFamilyControllerOptions {
  stateRootDir?: string;
  configDir?: string;
  fetchImpl?: typeof fetch;
}

export interface LocalFamilyController {
  getDashboard: (opts?: { cycle?: string; model?: string; forceSync?: boolean }) => Promise<FamilyDashboardPayload>;
  backgroundSync: () => Promise<void>;
  saveConfig: (body: Record<string, unknown>) => Promise<{ ok: boolean; status: number; payload: unknown }>;
  rotateMemberToken: (memberId: string) => Promise<{ ok: boolean; status: number; payload: unknown }>;
  updateMemberAction: (memberId: string, body: Record<string, unknown>) => Promise<{ ok: boolean; status: number; payload: unknown }>;
  handleCloudRoute: (
    req: http.IncomingMessage,
    url: URL,
    readJsonBody: (req: http.IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown>>,
    replyJson: (statusCode: number, payload: unknown) => void
  ) => Promise<boolean>;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function readEnvValue(filePath: string, key: string): string {
  try {
    if (!fs.existsSync(filePath)) return "";
    for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const eq = t.indexOf("=");
      if (eq <= 0 || t.slice(0, eq).trim() !== key) continue;
      let val = t.slice(eq + 1).trim();
      if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
        val = val.slice(1, -1);
      }
      return val;
    }
  } catch {
    /* ignore */
  }
  return "";
}

const peerFileCache = new Map<string, { sig: string; payload: PeerLedgerPayload }>();

function readLocalPeersState(peersDir: string): { peers: Record<string, PeerLedgerPayload> } {
  const peers: Record<string, PeerLedgerPayload> = {};
  if (!peersDir || !fs.existsSync(peersDir)) return { peers };
  const seen = new Set<string>();
  try {
    for (const name of fs.readdirSync(peersDir)) {
      if (!name.endsWith(".json") && !name.endsWith(".json.gz")) continue;
      const fp = path.join(peersDir, name);
      seen.add(fp);
      try {
        const st = fs.statSync(fp);
        const sig = `${st.mtimeMs}:${st.size}`;
        const hit = peerFileCache.get(fp);
        if (hit && hit.sig === sig) {
          peers[hit.payload.peerId] = hit.payload;
          continue;
        }
        const raw = fs.readFileSync(fp);
        const text = name.endsWith(".json.gz") || (raw[0] === 0x1f && raw[1] === 0x8b)
          ? zlib.gunzipSync(raw).toString("utf8")
          : raw.toString("utf8");
        const parsed = JSON.parse(text) as PeerLedgerPayload;
        if (parsed && parsed.peerId && Array.isArray(parsed.accounts)) {
          peerFileCache.set(fp, { sig, payload: parsed });
          peers[parsed.peerId] = parsed;
        }
      } catch {
        /* 跳过损坏副机文件 */
      }
    }
    for (const k of peerFileCache.keys()) {
      if (k.startsWith(peersDir) && !seen.has(k)) peerFileCache.delete(k);
    }
  } catch {
    /* ignore */
  }
  return { peers };
}

function readLocalMemberBudget(budgetPath: string): FamilyBudgetStatus | null {
  try {
    if (!fs.existsSync(budgetPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(budgetPath, "utf8")) as FamilyBudgetStatus;
    if (!parsed || typeof parsed !== "object" || !parsed.memberId || !parsed.updatedAt) return null;
    const ageMs = Date.now() - Date.parse(parsed.updatedAt);
    if (!Number.isFinite(ageMs) || ageMs > 14 * 86_400_000) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 创建本地看板家庭拼车 / 个人预算护栏控制器（配置原子落盘至 ~/.hamiji-sta/family-config.json） */
export function createLocalFamilyController(
  provider: TelemetryProvider,
  options: LocalFamilyControllerOptions = {}
): LocalFamilyController {
  const stateRoot =
    options.stateRootDir ||
    process.env.AGY_STATE_DIR?.trim() ||
    path.join(os.homedir(), ".hamiji-sta");
  const configDir = options.configDir || path.join(os.homedir(), ".config", "mitok");
  const configPath = path.join(stateRoot, "family-config.json");
  const budgetPath = path.join(configDir, "family-budget.json");
  const peersDir = resolvePeersDir(stateRoot);
  const cloudBridge = createSupabaseFamilyBridge(provider, { configDir, fetchImpl: options.fetchImpl });
  let lastLocalBudgetSig = "";
  let lastLocalBudgetWriteAt = 0;

  const loadConfig = () => {
    try {
      if (!fs.existsSync(configPath)) return defaultFamilyConfig();
      const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : defaultFamilyConfig();
    } catch {
      return defaultFamilyConfig();
    }
  };

  const detectRemoteUrl = () =>
    readEnvValue(path.join(configDir, "remote-pusher.env"), "REMOTE_URL") ||
    readEnvValue(path.join(configDir, "peer-pusher.env"), "REMOTE_URL") ||
    "";

  const isPeerPusherManaged = () => fs.existsSync(path.join(configDir, "peer-pusher.env"));

  const buildDashboard = (cycle = "7d", model = ""): FamilyDashboardPayload => {
    const cfg = loadConfig();
    const safeCycle = (cycle || "7d") as QuotaCycleMode;
    const peerState = readLocalPeersState(peersDir);
    // 无副机账本时今日费用直接复用 totals.todayEstimatedCostUsd，免构建 5000 节点 callTimeline
    const summary = provider.getSummary({
      source: "all",
      cycle: safeCycle,
      model: model || undefined,
      nodeLimit: Object.keys(peerState.peers).length > 0 ? 5000 : 0,
    });
    const calibrations = provider.getCalibrations ? provider.getCalibrations("all") : {};
    const syntheticSnap = {
      syncedAt: summary.health.scannedAt,
      receivedAt: summary.health.scannedAt,
      calibrations: { all: { calibrations } },
      summaries: { [`all|${safeCycle}|${model}`]: summary },
    };
    const remoteUrl = detectRemoteUrl();
    const localMemberBudget = readLocalMemberBudget(budgetPath);
    const dashboard = computeFamilyDashboard({
      config: cfg,
      snap: syntheticSnap,
      peerState,
      cycle: safeCycle,
      model,
      canManage: true,
      mode: "local",
      requiresAdminUnlock: false,
      remoteUrl,
      localMemberBudget,
      ownerFallbackSummary: summary,
    }) as FamilyDashboardPayload;

    // 单人自用或本地开启车队护栏且非远程成员托管时，按内容指纹去重同步本机 owner 预算给本地 Hook
    if (dashboard.configured && !isPeerPusherManaged() && safeCycle === "7d" && !model) {
      const owner = (cfg.members || []).find((m: { isOwner?: boolean }) => m.isOwner) || cfg.members?.[0];
      if (owner?.id) {
        const budget = buildMemberBudgetStatus(dashboard, owner.id, remoteUrl);
        if (budget) {
          const { updatedAt: _omit, ...stable } = budget;
          const sig = JSON.stringify(stable);
          const nowMs = Date.now();
          if (sig !== lastLocalBudgetSig || nowMs - lastLocalBudgetWriteAt > 15 * 60_000 || !fs.existsSync(budgetPath)) {
            try {
              writeJsonAtomic(budgetPath, { ...budget, source: "local-self" });
              lastLocalBudgetSig = sig;
              lastLocalBudgetWriteAt = nowMs;
            } catch {
              /* 不阻断看板查询 */
            }
          }
        }
      }
    }
    return dashboard;
  };

  return {
    async getDashboard(opts) {
      const cloudRes = await cloudBridge.getDashboard({ forceSync: opts?.forceSync, cycle: opts?.cycle, model: opts?.model });
      if (cloudRes.active && cloudRes.payload) return cloudRes.payload;
      const localDash = buildDashboard(opts?.cycle || "7d", opts?.model || "");
      return { ...localDash, cloud: cloudRes.cloud };
    },
    backgroundSync: cloudBridge.backgroundSync,
    async saveConfig(body) {
      try {
        const prev = loadConfig();
        const next = normalizeFamilyConfig(body, prev);
        writeJsonAtomic(configPath, next);
        if (!next.enabled && !isPeerPusherManaged() && fs.existsSync(budgetPath)) {
          try {
            const cur = JSON.parse(fs.readFileSync(budgetPath, "utf8")) as { source?: string };
            if (cur?.source === "local-self") fs.rmSync(budgetPath, { force: true });
          } catch {
            /* ignore */
          }
        }
        const localDash = buildDashboard("7d", "");
        const cloudRes = await cloudBridge.getDashboard();
        return { ok: true, status: 200, payload: { ...localDash, cloud: cloudRes.cloud } };
      } catch (err) {
        return { ok: false, status: 400, payload: { error: err instanceof Error ? err.message : String(err) } };
      }
    },
    async rotateMemberToken(memberId) {
      const cur = loadConfig();
      const idx = (cur.members || []).findIndex((m: { id: string }) => m.id === memberId);
      if (idx < 0) return { ok: false, status: 404, payload: { error: "未找到指定成员" } };
      const members = [...cur.members];
      members[idx] = { ...members[idx], token: generateMemberToken() };
      writeJsonAtomic(configPath, { ...cur, updatedAt: new Date().toISOString(), members });
      const cloudRes = await cloudBridge.getDashboard();
      return { ok: true, status: 200, payload: { ...buildDashboard("7d", ""), cloud: cloudRes.cloud } };
    },
    async updateMemberAction(memberId, body) {
      const cur = loadConfig();
      const idx = (cur.members || []).findIndex((m: { id: string }) => m.id === memberId);
      if (idx < 0) return { ok: false, status: 404, payload: { error: "未找到指定成员" } };
      const members = [...cur.members];
      const prev = members[idx];
      const action = body.action === "pause" || body.action === "warn" || body.action === "normal" ? body.action : prev.action || "normal";
      const rawBonus = body.bonusPct !== undefined ? Number(body.bonusPct) : prev.bonusPct || 0;
      const bonusPct = Number.isFinite(rawBonus) ? Math.max(-50, Math.min(200, Math.round(rawBonus))) : prev.bonusPct || 0;
      members[idx] = { ...prev, action, bonusPct };
      writeJsonAtomic(configPath, { ...cur, updatedAt: new Date().toISOString(), members });
      const cloudRes = await cloudBridge.getDashboard();
      return { ok: true, status: 200, payload: { ...buildDashboard("7d", ""), cloud: cloudRes.cloud } };
    },
    handleCloudRoute: cloudBridge.handleCloudHttpRoute,
  };
}

/** 处理本地 HTTP 服务全部 /api/family* 路由（供 server/app.ts 单行委托调用） */
export async function handleLocalFamilyHttpRoute(
  req: http.IncomingMessage,
  url: URL,
  fc: LocalFamilyController,
  readJsonBody: (req: http.IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown>>,
  replyJson: (statusCode: number, payload: unknown, enableEtag?: boolean) => void
): Promise<boolean> {
  const { pathname } = url;
  if (!pathname.startsWith("/api/family")) return false;
  if (pathname.startsWith("/api/family/cloud")) {
    return fc.handleCloudRoute(req, url, readJsonBody, replyJson);
  }
  if (pathname === "/api/family" && req.method === "GET") {
    replyJson(200, await fc.getDashboard({
      cycle: url.searchParams.get("cycle")?.trim() || "7d",
      model: url.searchParams.get("model")?.trim() || "",
      forceSync: url.searchParams.get("refresh") === "1",
    }), true);
    return true;
  }
  if (pathname === "/api/family/config" && (req.method === "PUT" || req.method === "POST")) {
    const out = await fc.saveConfig(await readJsonBody(req, 256 * 1024));
    replyJson(out.status, out.payload);
    return true;
  }
  const mRotate = pathname.match(/^\/api\/family\/members\/([^/]+)\/rotate-token$/);
  if (mRotate && req.method === "POST") {
    const out = await fc.rotateMemberToken(decodeURIComponent(mRotate[1]));
    replyJson(out.status, out.payload);
    return true;
  }
  const mAction = pathname.match(/^\/api\/family\/members\/([^/]+)\/action$/);
  if (mAction && req.method === "POST") {
    const out = await fc.updateMemberAction(decodeURIComponent(mAction[1]), await readJsonBody(req, 4096));
    replyJson(out.status, out.payload);
    return true;
  }
  replyJson(404, { error: "Family API not found" });
  return true;
}
