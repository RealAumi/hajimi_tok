/**
 * Input: node:crypto、node:fs、node:os、node:path 与 ../src/types/telemetry 领域类型契约。
 * Output: 导出 hashAccountEmail、sanitizePeerId、sanitizeConversationForPeer、resolvePeersDir、writePeerLedgersToDir、getPeerFilesSignature、readPeerLiveQuotaSnapshots、readPeerLifetimeExtraTokens、buildLifetimeSummaryPatch 与 createPeerLedgerScanner，支撑多机脱敏账本读写、同账号副机实时配额合并与本机/同步/停用历史拆解。
 * Pos: 服务端跨机同步脱敏账本层（server/peerLedger.ts），按匿名邮箱单向哈希归并副机（如公司 Mac）的纯统计会话明细，零正文、零本地路径、零明文邮箱泄露。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ConversationDetail,
  DataSourceHealth,
  DataSourceInfo,
  LifetimeTokenBreakdown,
  LivePoolQuotaSnapshot,
} from "../src/types/telemetry";

/** 单台副机下单个逻辑账号的脱敏账本载荷 */
export interface PeerLedgerAccount {
  sourceId: string; // 副机侧源 ID（如 native / t3:antigravity）
  label: string; // 副机侧账号名称
  accountKey?: string; // 小写邮箱单向 SHA-256 前 16 位（跨机自动匹配同 Google 账号）
  targetSourceId?: string; // 可选显式绑定的主机源 ID（未检测到邮箱时兜底）
  lifetimeTotalTokens?: number; // 副机侧该账号全历史累计 Token（不受 14 天明细窗截断，供全机成就解锁）
  weeklyQuota?: DataSourceInfo["weeklyQuota"]; // 副机侧可选官方周剩快照
  liveQuota?: Record<string, LivePoolQuotaSnapshot>; // 副机侧可选详细 liveQuota
  conversations: ConversationDetail[]; // 脱敏后的完整会话与步级统计明细
}

/** 单台副机上报至云端中转与主机的完整账本契约 */
export interface PeerLedgerPayload {
  schemaVersion: 1;
  peerId: string; // 安全清洗后的副机唯一标识（如 office-mac）
  label: string; // 副机可读标签（如 公司 Mac）
  revision: string; // 内容指纹版本号
  syncedAt: string; // 生成时刻 ISO-8601
  accounts: PeerLedgerAccount[];
}

/** 将邮箱地址转为不可逆 16 位匿名账号匹配键（零明文外传） */
export function hashAccountEmail(email?: string | null): string | undefined {
  if (typeof email !== "string") return undefined;
  const normalized = email.trim().toLowerCase();
  if (!normalized || !normalized.includes("@")) return undefined;
  return crypto.createHash("sha256").update(`mitok-acct-v1:${normalized}`).digest("hex").slice(0, 16);
}

/** 清洗副机 ID 为仅含字母、数字、下划线与连字符的安全标识符 */
export function sanitizePeerId(raw?: string | null): string {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "peer";
}

/** 解析本机存放远端副机账本文件的默认目录（~/.hamiji-sta/peers） */
export function resolvePeersDir(stateRootDir?: string): string {
  const root =
    stateRootDir ||
    process.env.AGY_STATE_DIR?.trim() ||
    path.join(os.homedir(), ".hamiji-sta");
  return path.join(root, "peers");
}

const roundUsd6 = (n: number) => (Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : 0);

/** 剥离会话中的提示词正文与本机绝对路径；默认开启完全匿名（稳定短 ID 命名，零标题/项目名/工具名出网，且不破坏增量指纹） */
export function sanitizeConversationForPeer(
  conv: ConversationDetail,
  opts: { peerLabel: string; anonymize?: boolean; index?: number }
): ConversationDetail {
  const anon = opts.anonymize !== false;
  const tag = opts.peerLabel || "副机";
  const shortId = String(conv.conversationId || "").slice(0, 6) || String((opts.index ?? 0) + 1);
  return {
    ...conv,
    title: anon ? `${tag} ${conv.parentConversationId ? "子代理" : "会话"} (${shortId})` : conv.title,
    runTitle: anon ? undefined : conv.runTitle,
    agentName: anon ? "" : conv.agentName,
    firstPromptPreview: "",
    workspaceUri: "",
    workspacePath: "",
    workspaceName: anon ? tag : conv.workspaceName || tag,
    estimatedCostUsd: roundUsd6(conv.estimatedCostUsd),
    cacheSavedUsd: roundUsd6(conv.cacheSavedUsd),
    steps: (conv.steps || []).map((s) => ({
      ...s,
      estimatedCostUsd: roundUsd6(s.estimatedCostUsd),
      cacheSavedUsd: roundUsd6(s.cacheSavedUsd),
      toolNames: anon ? [] : s.toolNames || [],
    })),
    toolUsageCounts: anon ? {} : conv.toolUsageCounts || {},
  };
}

/** 将云端拉回的全部副机账本原子落盘到本机 peersDir，仅在 revision 变化时写入，并清理已下线副机 */
export function writePeerLedgersToDir(
  peersDir: string,
  peers: Record<string, PeerLedgerPayload>
): { updated: number; removed: number } {
  fs.mkdirSync(peersDir, { recursive: true, mode: 0o700 });
  const validFiles = new Set<string>();
  let updated = 0;
  let removed = 0;

  for (const [rawId, ledger] of Object.entries(peers || {})) {
    if (!ledger || !Array.isArray(ledger.accounts)) continue;
    const peerId = sanitizePeerId(ledger.peerId || rawId);
    const fileName = `${peerId}.json`;
    validFiles.add(fileName);
    const abs = path.join(peersDir, fileName);

    let prevRev = "";
    if (fs.existsSync(abs)) {
      try {
        const prev = JSON.parse(fs.readFileSync(abs, "utf8")) as { revision?: string };
        prevRev = typeof prev?.revision === "string" ? prev.revision : "";
      } catch {
        /* 损坏文件覆盖重写 */
      }
    }
    if (prevRev && ledger.revision && prevRev === ledger.revision) continue;

    const tmp = `${abs}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify({ ...ledger, peerId }), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, abs);
    updated += 1;
  }

  try {
    for (const name of fs.readdirSync(peersDir)) {
      if (!name.endsWith(".json") || validFiles.has(name)) continue;
      fs.rmSync(path.join(peersDir, name), { force: true });
      removed += 1;
    }
  } catch {
    /* 忽略目录清理异常 */
  }
  return { updated, removed };
}

function listPeerFilesSignature(peersDir: string): { sig: string; files: string[] } {
  if (!peersDir || !fs.existsSync(peersDir)) return { sig: "", files: [] };
  try {
    const names = fs
      .readdirSync(peersDir)
      .filter((n) => n.endsWith(".json"))
      .sort();
    const parts: string[] = [];
    const files: string[] = [];
    for (const name of names) {
      const full = path.join(peersDir, name);
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        files.push(full);
        parts.push(`${name}:${st.mtimeMs}:${st.size}`);
      } catch {
        /* 忽略瞬态文件 */
      }
    }
    return { sig: parts.join("|"), files };
  } catch {
    return { sig: "", files: [] };
  }
}

/** 副机账号匹配条件（优先 accountKey，其次 targetSourceId/sourceId，matchAll=true 匹配全部） */
export interface PeerAccountMatch {
  accountKey?: string;
  sourceId?: string;
  matchAll?: boolean;
}

function matchesPeerAccount(
  acc: Pick<PeerLedgerAccount, "accountKey" | "sourceId" | "targetSourceId">,
  match: PeerAccountMatch
): boolean {
  if (match.matchAll) return true;
  const accKey = typeof acc.accountKey === "string" ? acc.accountKey.trim() : "";
  const matchKey = typeof match.accountKey === "string" ? match.accountKey.trim() : "";
  if (accKey) return Boolean(matchKey) && accKey === matchKey;
  return Boolean(
    match.sourceId &&
      (acc.targetSourceId ? acc.targetSourceId === match.sourceId : acc.sourceId === match.sourceId)
  );
}

/** 返回 peersDir 内全部副机账本文件的轻量指纹，供缓存失效与配额同步检测复用 */
export function getPeerFilesSignature(peersDir: string): string {
  return listPeerFilesSignature(peersDir).sig;
}

type CachedPeerAccMeta = Pick<PeerLedgerAccount, "accountKey" | "sourceId" | "targetSourceId" | "liveQuota"> & {
  extraLifetimeTokens: number;
};
const peerMetaCache = new Map<string, { sig: string; accounts: CachedPeerAccMeta[] }>();

function loadCachedPeerAccounts(peersDir: string): CachedPeerAccMeta[] {
  const { sig, files } = listPeerFilesSignature(peersDir);
  if (files.length === 0) {
    peerMetaCache.delete(peersDir);
    return [];
  }
  const cached = peerMetaCache.get(peersDir);
  if (cached && cached.sig === sig) return cached.accounts;
  const accounts: CachedPeerAccMeta[] = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as PeerLedgerPayload;
      if (!parsed || !Array.isArray(parsed.accounts)) continue;
      for (const acc of parsed.accounts) {
        if (!acc || typeof acc !== "object") continue;
        const winSum = Array.isArray(acc.conversations)
          ? acc.conversations.reduce((s, c) => s + (Number(c?.totalTokens) || 0), 0)
          : 0;
        const lt = Number(acc.lifetimeTotalTokens);
        const extraLifetimeTokens = Number.isFinite(lt) && lt > winSum ? Math.round(lt - winSum) : 0;
        if (!acc.liveQuota && extraLifetimeTokens <= 0) continue;
        accounts.push({
          accountKey: acc.accountKey,
          sourceId: acc.sourceId,
          targetSourceId: acc.targetSourceId,
          liveQuota: acc.liveQuota && typeof acc.liveQuota === "object" ? acc.liveQuota : undefined,
          extraLifetimeTokens,
        });
      }
    } catch {
      /* 单个损坏副机文件静默跳过 */
    }
  }
  if (peerMetaCache.size >= 16 && !peerMetaCache.has(peersDir)) {
    const oldest = peerMetaCache.keys().next().value;
    if (oldest !== undefined) peerMetaCache.delete(oldest);
  }
  peerMetaCache.set(peersDir, { sig, accounts });
  return accounts;
}

/** 只读提取 peersDir 中匹配指定账号的副机 liveQuota 实时配额快照（按文件指纹缓存免重复解析大账本、按 updatedAt 择新、过滤超 7 天过期项） */
export function readPeerLiveQuotaSnapshots(
  peersDir: string,
  match: PeerAccountMatch,
  nowMs = Date.now()
): Record<string, LivePoolQuotaSnapshot> {
  const accounts = loadCachedPeerAccounts(peersDir);
  const out: Record<string, LivePoolQuotaSnapshot> = {};
  const cutoffMs = nowMs - 7 * 86_400_000;
  for (const acc of accounts) {
    if (!acc.liveQuota || !matchesPeerAccount(acc, match)) continue;
    for (const [poolKey, item] of Object.entries(acc.liveQuota)) {
      if (!item || typeof item !== "object") continue;
      const pct = Number(item.remainingPct);
      const updMs = Date.parse(typeof item.updatedAt === "string" ? item.updatedAt : "");
      if (!Number.isFinite(pct) || pct < 0 || pct > 100 || !Number.isFinite(updMs) || updMs < cutoffMs) continue;
      const prevMs = out[poolKey] ? Date.parse(out[poolKey].updatedAt) : -1;
      if (!out[poolKey] || updMs > prevMs) {
        out[poolKey] = {
          remainingPct: pct,
          resetTime: typeof item.resetTime === "string" ? item.resetTime : "",
          updatedAt: new Date(updMs).toISOString(),
        };
      }
    }
  }
  return out;
}

/** 读取副机账本中超出 14 天明细窗的额外全历史 Token 差额（按文件指纹缓存，零重复解析） */
export function readPeerLifetimeExtraTokens(peersDir: string | null, match: PeerAccountMatch): number {
  if (!peersDir) return 0;
  let extra = 0;
  for (const acc of loadCachedPeerAccounts(peersDir)) {
    if (acc.extraLifetimeTokens > 0 && matchesPeerAccount(acc, match)) {
      extra += acc.extraLifetimeTokens;
    }
  }
  return extra;
}

/** 汇总活跃会话、副机窗外全历史差额与本机已停用历史目录，输出权威全机成就累计与来源拆解 */
export function buildLifetimeSummaryPatch(
  activeConvs: ConversationDetail[],
  archivedConvs: ConversationDetail[],
  peerExtraTokens = 0
): { lifetimeTotalTokens: number; lifetimeBreakdown: LifetimeTokenBreakdown } {
  let localTokens = 0;
  let windowPeerTokens = 0;
  const activeIds = new Set<string>();
  for (const c of activeConvs) {
    activeIds.add(c.conversationId);
    if (c.peerId) windowPeerTokens += c.totalTokens;
    else localTokens += c.totalTokens;
  }
  let archivedTokens = 0;
  for (const c of archivedConvs) {
    if (!activeIds.has(c.conversationId)) archivedTokens += c.totalTokens;
  }
  const peerTokens = windowPeerTokens + Math.max(0, peerExtraTokens);
  const lifetimeBreakdown: LifetimeTokenBreakdown = {
    localTokens,
    peerTokens,
    ...(archivedTokens > 0 ? { archivedTokens } : {}),
  };
  return {
    lifetimeTotalTokens: localTokens + peerTokens + archivedTokens,
    lifetimeBreakdown,
  };
}

/**
 * 职责：将本机 peersDir 中属于指定账号的副机脱敏账本包装为标准只读扫描器，供 multiSource.ts 直接并入 combineScanners。
 * 参数：peersDir — 副机账本目录；match — 目标账号匹配条件（优先 accountKey，其次 targetSourceId/sourceId，matchAll=true 时合入全部）。
 */
export function createPeerLedgerScanner(
  peersDir: string,
  match: PeerAccountMatch
) {
  let lastSig = "__init__";
  let version = 0;
  let lastSnap: { conversations: ConversationDetail[]; health: DataSourceHealth; version: number } | null = null;

  return {
    peek() {
      return lastSnap;
    },
    scan(forceRefresh = false) {
      const { sig, files } = listPeerFilesSignature(peersDir);
      if (lastSnap && !forceRefresh && sig === lastSig) {
        return lastSnap;
      }
      lastSig = sig;
      version += 1;

      const conversations: ConversationDetail[] = [];
      for (const file of files) {
        try {
          const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as PeerLedgerPayload;
          if (!parsed || !Array.isArray(parsed.accounts)) continue;
          const resolvedPeerId = sanitizePeerId(parsed.peerId || path.basename(file, ".json"));
          for (const acc of parsed.accounts) {
            if (!acc || !Array.isArray(acc.conversations)) continue;
            if (!matchesPeerAccount(acc, match)) continue;
            for (const c of acc.conversations) {
              if (!c || typeof c.conversationId !== "string" || !Array.isArray(c.steps)) continue;
              conversations.push(c.peerId ? c : { ...c, peerId: resolvedPeerId });
            }
          }
        } catch {
          /* 单个损坏副机文件静默跳过，绝不中断主遥测扫描 */
        }
      }

      lastSnap = {
        conversations,
        health: {
          dataDir: peersDir,
          exists: conversations.length > 0,
          summaryDbAvailable: false,
          conversationDbCount: conversations.length,
          transcriptCount: 0,
          sqliteReadMode: "none",
          scanDurationMs: 0,
          scannedAt: new Date().toISOString(),
          warnings: [],
        },
        version,
      };
      return lastSnap;
    },
  };
}
