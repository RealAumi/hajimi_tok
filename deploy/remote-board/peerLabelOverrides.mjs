/**
 * Input: Node 22 内置 crypto 模块、环境变量 PEER_LABEL_OVERRIDES 原始文本或对象，以及云端 peerStore 账本状态。
 * Output: 导出 sanitizePeerIdKey、parsePeerLabelOverrides、resolveEffectivePeerLabel、computeEffectivePeerRevision、rewriteConvForPeerLabel、rewriteAccountsForPeerLabel、applyOverridesToPeerRecord 与 applyOverridesToPeerState。
 * Pos: 远程看板服务端副机别名覆写唯一真源（deploy/remote-board/peerLabelOverrides.mjs），统一覆写副机 label、匿名会话标题前缀与 workspaceName，并将覆写指纹纳入 peer revision、epoch 与 ETag 计算。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";

const ANON_TITLE_RE = /^(.+?)\s+(会话|子代理)\s+\(([a-zA-Z0-9_-]{1,12})\)$/;

function sha1Short(text, len = 8) {
  return crypto.createHash("sha1").update(String(text || "")).digest("hex").slice(0, len);
}

/** 清洗副机 ID 键（与 peerStore.sanitizePeerId 保持一致，空值返回空串） */
export function sanitizePeerIdKey(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

/**
 * 解析服务端副机别名映射（支持对象、JSON 字符串或逗号/分号/换行分隔的 peerId=显示名 列表）。
 * 返回归一化映射表 map 与确定性短指纹 sig（空映射时 sig 为空串）。
 */
export function parsePeerLabelOverrides(raw) {
  const map = {};
  const put = (rawKey, rawVal) => {
    const key = sanitizePeerIdKey(rawKey);
    const val = String(rawVal ?? "").trim().slice(0, 64);
    if (key && val) map[key] = val;
  };
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) put(k, v);
  } else if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    let parsedObj = null;
    if (trimmed.startsWith("{")) {
      try {
        const candidate = JSON.parse(trimmed);
        if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) parsedObj = candidate;
      } catch { /* 非法 JSON 回退键值切分 */ }
    }
    if (parsedObj) {
      for (const [k, v] of Object.entries(parsedObj)) put(k, v);
    } else {
      for (const part of trimmed.split(/[,;\r\n]+/)) {
        const eq = part.indexOf("=");
        if (eq <= 0) continue;
        put(part.slice(0, eq), part.slice(eq + 1));
      }
    }
  }
  const keys = Object.keys(map).sort();
  const sig = keys.length > 0 ? sha1Short(keys.map((k) => `${k}=${map[k]}`).join("|"), 8) : "";
  return { map, sig };
}

/** 解析生效的副机显示名：服务端别名映射命中时忽略副机本地 PEER_LABEL */
export function resolveEffectivePeerLabel(peerId, fallbackLabel, overrideMap) {
  const pid = sanitizePeerIdKey(peerId);
  if (pid && overrideMap?.[pid]) return overrideMap[pid];
  return String(fallbackLabel || pid || "peer").trim().slice(0, 64);
}

/** 将覆写显示名混入对外 peer revision（无覆写时原样返回 rawRevision，保持向后兼容） */
export function computeEffectivePeerRevision(rawRevision, overrideLabel) {
  const base = String(rawRevision || "");
  if (!overrideLabel) return base;
  return `${base}~${sha1Short(overrideLabel, 6)}`;
}

/** 按服务端覆写显示名重写单条会话的匿名标题前缀与工作区名 */
export function rewriteConvForPeerLabel(conv, overrideLabel, prevPeerLabel = "") {
  if (!overrideLabel || !conv || typeof conv !== "object") return conv;
  const rawTitle = typeof conv.title === "string" ? conv.title : "";
  const m = ANON_TITLE_RE.exec(rawTitle);
  const isAnonTitle = Boolean(m);
  const nextTitle = m ? `${overrideLabel} ${m[2]} (${m[3]})` : rawTitle;
  const rawWs = typeof conv.workspaceName === "string" ? conv.workspaceName : "";
  const prevTrim = String(prevPeerLabel || "").trim();
  const shouldRewriteWs = !rawWs || rawWs === prevTrim || rawWs === "副机" || isAnonTitle;
  const nextWs = shouldRewriteWs ? overrideLabel : rawWs;
  if (nextTitle === conv.title && nextWs === conv.workspaceName) return conv;
  return { ...conv, title: nextTitle, workspaceName: nextWs };
}

/** 按服务端覆写显示名重写账号列表下全部会话的匿名标题前缀与工作区名 */
export function rewriteAccountsForPeerLabel(accounts, overrideLabel, prevPeerLabel = "") {
  if (!overrideLabel || !Array.isArray(accounts)) return accounts;
  return accounts.map((acc) => {
    if (!acc || !Array.isArray(acc.conversations)) return acc;
    let changed = false;
    const nextConvs = acc.conversations.map((c) => {
      const next = rewriteConvForPeerLabel(c, overrideLabel, prevPeerLabel);
      if (next !== c) changed = true;
      return next;
    });
    return changed ? { ...acc, conversations: nextConvs } : acc;
  });
}

/** 对单台持久化副机记录应用服务端别名覆写，并保留 rawRevision 供 applyDelta 精准匹配 */
export function applyOverridesToPeerRecord(peer, overrideMap) {
  if (!peer || typeof peer !== "object") return peer;
  const pid = sanitizePeerIdKey(peer.peerId);
  const overrideLabel = pid ? overrideMap?.[pid] || "" : "";
  const rawRevision = typeof peer.rawRevision === "string" && peer.rawRevision ? peer.rawRevision : String(peer.revision || "");
  if (!overrideLabel) {
    if (peer.rawRevision && peer.revision !== rawRevision) return { ...peer, revision: rawRevision };
    return peer;
  }
  const prevLabel = String(peer.label || "").trim();
  const accounts = rewriteAccountsForPeerLabel(peer.accounts, overrideLabel, prevLabel);
  const revision = computeEffectivePeerRevision(rawRevision, overrideLabel);
  if (peer.label === overrideLabel && peer.revision === revision && peer.rawRevision === rawRevision && accounts === peer.accounts) {
    return peer;
  }
  return { ...peer, label: overrideLabel, rawRevision, revision, accounts };
}

/** 对整份 peerStore 状态应用服务端别名覆写，联动派生 epoch 与总 revision 避免拉取端误命 304 */
export function applyOverridesToPeerState(state, overrides, computePeersRevisionFn) {
  if (!state || typeof state !== "object") return state;
  const sig = overrides?.sig || "";
  const map = overrides?.map || {};
  const baseEpoch = typeof state.baseEpoch === "string" && state.baseEpoch ? state.baseEpoch : String(state.epoch || "");
  const hasAnyRawRev = Object.values(state.peers || {}).some((p) => Boolean(p?.rawRevision));
  if (!sig && !state.baseEpoch && !hasAnyRawRev) return state;
  const nextEpoch = sig ? (baseEpoch ? `${baseEpoch}-${sig}` : sig) : baseEpoch;
  const nextPeers = {};
  for (const [pid, peer] of Object.entries(state.peers || {})) {
    nextPeers[pid] = applyOverridesToPeerRecord(peer, map);
  }
  const nextRevision = computePeersRevisionFn(nextPeers, sig);
  return { ...state, ...(sig || state.baseEpoch ? { baseEpoch } : {}), epoch: nextEpoch, revision: nextRevision, peers: nextPeers };
}
