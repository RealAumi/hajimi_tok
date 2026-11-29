/**
 * Input: Node 22 内置 crypto/fs/path/zlib 模块与副机上报的脱敏 PeerLedgerPayload / Delta 载荷。
 * Output: 导出 sanitizePeerId、createPeerLedgerStore、handlePeerLedgerRoute 与 findPeerConversationDetail，支持副机账本双存储持久化、强制匿名/天数硬护栏、上传 Delta Upsert 与下载按会话 Delta Pull。
 * Pos: 远程看板副机账本存储与双向增量同步协议层（deploy/remote-board/peerStore.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const PEER_TTL_MS = 60_000;

export function sanitizePeerId(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "peer";
}

function stripInternalConvMeta(conv) {
  if (!conv || typeof conv !== "object") return conv;
  const { _seq: _s, _sig: _g, ...rest } = conv;
  return rest;
}

function convFingerprint(conv) {
  return crypto.createHash("sha1").update(JSON.stringify(stripInternalConvMeta(conv))).digest("hex").slice(0, 12);
}

/** 服务端安全护栏：按配置强制匿名化并裁剪超期历史会话 */
function sanitizePeerConvOnServer(conv, peerLabel, forceAnonymize) {
  if (!conv || typeof conv !== "object") return conv;
  const tag = peerLabel || "副机";
  const shortId = String(conv.conversationId || "").slice(0, 6) || "000000";
  return {
    ...stripInternalConvMeta(conv),
    firstPromptPreview: "",
    workspaceUri: "",
    workspacePath: "",
    ...(forceAnonymize
      ? {
          title: `${tag} ${conv.parentConversationId ? "子代理" : "会话"} (${shortId})`,
          runTitle: undefined,
          agentName: "",
          workspaceName: tag,
          toolUsageCounts: {},
          steps: Array.isArray(conv.steps) ? conv.steps.map((s) => ({ ...s, toolNames: [] })) : [],
        }
      : {}),
  };
}

/** 规范化账号内会话并按内容指纹比对保留未变会话的旧 _seq，确保全量重传也不会触发下载端整包回流 */
function stampNormalizedAccounts(accounts, peerLabel, { forceAnonymize = false, maxDays = 0, prevAccounts = [], seq = 1, baseSeq = 1 } = {}) {
  const cutoffMs = maxDays > 0 ? Date.now() - maxDays * 24 * 3600_000 : -Infinity;
  const prevBySource = new Map(
    (Array.isArray(prevAccounts) ? prevAccounts : []).map((a) => [
      a?.sourceId,
      new Map((Array.isArray(a?.conversations) ? a.conversations : []).map((c) => [c?.conversationId, c])),
    ])
  );
  return (Array.isArray(accounts) ? accounts : []).map((acc) => {
    const prevConvMap = prevBySource.get(acc?.sourceId);
    const convs = (Array.isArray(acc?.conversations) ? acc.conversations : [])
      .filter((c) => {
        if (!c || !c.conversationId) return false;
        const ts = Date.parse(c.lastModifiedAt || "");
        return !Number.isFinite(ts) || ts >= cutoffMs;
      })
      .map((c) => {
        const clean = sanitizePeerConvOnServer(c, peerLabel, forceAnonymize);
        const sig = convFingerprint(clean);
        const prev = prevConvMap?.get(clean.conversationId);
        const prevSig = prev ? prev._sig || convFingerprint(prev) : "";
        const convSeq = prev && prevSig === sig ? Number(prev._seq) || baseSeq : seq;
        return { ...clean, _sig: sig, _seq: convSeq };
      })
      .sort((a, b) => (b.lastModifiedAt || "").localeCompare(a.lastModifiedAt || ""));
    return { ...acc, conversations: convs };
  });
}

function computePeersRevision(peersMap) {
  const keys = Object.keys(peersMap || {}).sort();
  if (keys.length === 0) return "";
  return crypto
    .createHash("sha1")
    .update(keys.map((k) => `${k}:${peersMap[k]?.revision || ""}`).join("|"))
    .digest("hex")
    .slice(0, 16);
}

function ensureStateShape(raw, fallbackEpoch = "") {
  const peers = raw && typeof raw === "object" && raw.peers && typeof raw.peers === "object" ? raw.peers : {};
  const hasPeers = Object.keys(peers).length > 0;
  const epoch = typeof raw?.epoch === "string" && raw.epoch ? raw.epoch : fallbackEpoch || crypto.randomBytes(4).toString("hex");
  const parsedSeq = Number(raw?.seq);
  const seq = Number.isInteger(parsedSeq) && parsedSeq > 0 ? parsedSeq : hasPeers ? 1 : 0;
  const revision = typeof raw?.revision === "string" ? raw.revision : computePeersRevision(peers);
  return { epoch, seq, revision, peers };
}

/** 从副机账本集合中按 conversationId 查找原始脱敏会话详情（含完整 steps[]，已剥离内部 _seq/_sig） */
export function findPeerConversationDetail(peerState, convId) {
  const peers = peerState?.peers ? Object.values(peerState.peers) : [];
  let best = null;
  for (const peer of peers) {
    for (const acc of peer?.accounts || []) {
      for (const c of acc?.conversations || []) {
        if (c && c.conversationId === convId) {
          if (!best || (c.steps?.length || 0) > (best.steps?.length || 0)) best = c;
        }
      }
    }
  }
  return best ? stripInternalConvMeta(best) : null;
}

/** 构造 GET /api/peer-ledger 的全量或按会话增量响应（Delta Pull） */
function buildPeerGetResponse(state, reqUrl) {
  const url = new URL(reqUrl || "/api/peer-ledger", "http://localhost");
  const sinceEpoch = String(url.searchParams.get("sinceEpoch") || "").trim();
  const sinceSeqRaw = Number(url.searchParams.get("sinceSeq"));
  const sinceSeq = Number.isInteger(sinceSeqRaw) && sinceSeqRaw > 0 ? sinceSeqRaw : 0;
  const canDelta = Boolean(sinceEpoch && state.epoch && sinceEpoch === state.epoch && sinceSeq > 0 && sinceSeq <= state.seq);

  if (canDelta && sinceSeq === state.seq) {
    return { notModified: true };
  }
  if (canDelta) {
    const deltaPeers = {};
    for (const [pid, peer] of Object.entries(state.peers || {})) {
      if (!peer || !Array.isArray(peer.accounts)) continue;
      deltaPeers[pid] = {
        schemaVersion: peer.schemaVersion || 1,
        peerId: peer.peerId || pid,
        label: peer.label || pid,
        revision: peer.revision || "",
        syncedAt: peer.syncedAt || "",
        receivedAt: peer.receivedAt || "",
        accounts: peer.accounts.map((acc) => {
          const convs = Array.isArray(acc.conversations) ? acc.conversations : [];
          const { conversations: _c, ...accMeta } = acc;
          return {
            ...accMeta,
            keepIds: convs.map((c) => c.conversationId),
            upsert: convs.filter((c) => (Number(c._seq) || 1) > sinceSeq).map(stripInternalConvMeta),
          };
        }),
      };
    }
    return {
      notModified: false,
      body: { ok: true, mode: "delta", epoch: state.epoch, seq: state.seq, revision: state.revision || "", peers: deltaPeers },
    };
  }

  const cleanPeers = {};
  for (const [pid, peer] of Object.entries(state.peers || {})) {
    if (!peer || !Array.isArray(peer.accounts)) continue;
    cleanPeers[pid] = {
      ...peer,
      accounts: peer.accounts.map((acc) => ({
        ...acc,
        conversations: (Array.isArray(acc.conversations) ? acc.conversations : []).map(stripInternalConvMeta),
      })),
    };
  }
  return {
    notModified: false,
    body: { ok: true, mode: "full", epoch: state.epoch, seq: state.seq, revision: state.revision || "", peers: cleanPeers },
  };
}

/** 统一处理 /api/peer-ledger 的 GET（支持 Delta Pull）/ POST（支持 Delta Upsert）/ DELETE 请求 */
export async function handlePeerLedgerRoute(req, res, pathname, peerStore, { extractToken, isTokenValid, readBody, sendJson }) {
  if (pathname !== "/api/peer-ledger" && !pathname.startsWith("/api/peer-ledger/")) return false;
  const token = extractToken(req);
  if (!token || !isTokenValid(token)) {
    sendJson(res, 401, { error: "Unauthorized" });
    return true;
  }
  if (pathname === "/api/peer-ledger" && req.method === "GET") {
    const state = await peerStore.get(false);
    if (typeof peerStore.isReady === "function" && !peerStore.isReady()) {
      sendJson(res, 503, { error: "Peer store temporarily unavailable" });
      return true;
    }
    const etag = state?.revision ? `W/"peer-${state.revision}"` : `W/"peer-empty"`;
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, { ETag: etag, "Cache-Control": "no-store" });
      res.end();
      return true;
    }
    const built = buildPeerGetResponse(state, req.url);
    if (built.notModified) {
      res.writeHead(304, { ETag: etag, "Cache-Control": "no-store" });
      res.end();
      return true;
    }
    sendJson(res, 200, built.body, req, { ETag: etag });
    return true;
  }
  if (pathname === "/api/peer-ledger" && req.method === "POST") {
    const rawBuf = await readBody(req);
    const enc = String(req.headers["content-encoding"] || "").toLowerCase();
    let payload;
    try {
      payload = JSON.parse((enc === "gzip" ? zlib.gunzipSync(rawBuf) : rawBuf).toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "Invalid peer ledger JSON" });
      return true;
    }
    if (!payload || typeof payload !== "object" || !payload.peerId || !Array.isArray(payload.accounts)) {
      sendJson(res, 400, { error: "Invalid peer ledger shape" });
      return true;
    }
    const result = payload.mode === "delta" ? await peerStore.applyDelta(payload) : await peerStore.upsert(payload);
    sendJson(res, result.ok ? 200 : result.status || 409, result, req);
    return true;
  }
  if (pathname.startsWith("/api/peer-ledger/") && req.method === "DELETE") {
    const peerId = decodeURIComponent(pathname.slice("/api/peer-ledger/".length));
    const result = await peerStore.remove(peerId);
    sendJson(res, result.ok ? 200 : result.status || 503, result, req);
    return true;
  }
  sendJson(res, 405, { error: "Method not allowed" });
  return true;
}

/** 创建支持 GCS / 本地磁盘双模式持久化的副机账本存储管理器（支持上传 Delta Upsert 与下载 Delta Pull 序号追踪） */
export function createPeerLedgerStore({
  gcsBucket,
  gcsObject = "peer-ledgers.json.gz",
  diskFile,
  getGcpToken,
  forceAnonymize = false,
  maxDays = 0,
}) {
  let cache = ensureStateShape({});
  let loadedAt = 0;
  let ready = !gcsBucket && !diskFile;
  let loadingPromise = null;

  async function readFromStorage() {
    if (gcsBucket && getGcpToken) {
      try {
        const token = await getGcpToken();
        const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(gcsBucket)}/o/${encodeURIComponent(gcsObject)}?alt=media`;
        const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
        if (res.status === 404) return { ok: true, data: null };
        if (!res.ok) throw new Error(`GCS peer read HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        const raw = buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf) : buf;
        return { ok: true, data: JSON.parse(raw.toString("utf8")) };
      } catch (err) {
        console.error("[mitok-peer] GCS read error:", err.message);
        return { ok: false, data: null };
      }
    }
    if (!diskFile) return { ok: true, data: null };
    try {
      if (!fs.existsSync(diskFile)) return { ok: true, data: null };
      const buf = fs.readFileSync(diskFile);
      const raw = buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf) : buf;
      return { ok: true, data: JSON.parse(raw.toString("utf8")) };
    } catch (err) {
      console.error("[mitok-peer] Disk read error:", err.message);
      return { ok: false, data: null };
    }
  }

  async function writeToStorage(state) {
    const gz = zlib.gzipSync(JSON.stringify(state), { level: 6 });
    if (gcsBucket && getGcpToken) {
      try {
        const token = await getGcpToken();
        const url = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(gcsBucket)}/o?uploadType=media&name=${encodeURIComponent(gcsObject)}`;
        const res = await fetch(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/gzip" },
          body: gz,
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) throw new Error(`GCS peer write HTTP ${res.status}`);
        return true;
      } catch (err) {
        console.error("[mitok-peer] GCS write error:", err.message);
        return false;
      }
    }
    if (!diskFile) return false;
    try {
      fs.mkdirSync(path.dirname(diskFile), { recursive: true });
      const tmp = `${diskFile}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, gz, { mode: 0o600 });
      fs.renameSync(tmp, diskFile);
      return true;
    } catch (err) {
      console.error("[mitok-peer] Disk write error:", err.message);
      return false;
    }
  }

  function refreshFromStorage() {
    if (!loadingPromise) {
      loadingPromise = readFromStorage()
        .then((res) => {
          if (res.ok) {
            if (res.data && typeof res.data === "object" && res.data.peers) {
              cache = ensureStateShape(res.data, cache.epoch);
            }
            ready = true;
            loadedAt = Date.now();
          }
          return cache;
        })
        .finally(() => { loadingPromise = null; });
    }
    return loadingPromise;
  }

  return {
    isReady() {
      return ready;
    },
    async get(forceRefresh = false) {
      // Cloud Run 按请求计费会在响应结束后冻结 CPU，必须在请求内 await GCS 读取，避免悬空后台 Promise 超时污染空缓存
      if (!ready || forceRefresh || (gcsBucket && Date.now() - loadedAt > PEER_TTL_MS)) {
        return refreshFromStorage();
      }
      return cache;
    },
    async upsert(payload) {
      const peerId = sanitizePeerId(payload.peerId);
      const label = String(payload.label || peerId).trim().slice(0, 64);
      const cur = ensureStateShape(await this.get(false), cache.epoch);
      if (gcsBucket && !ready) {
        return { ok: false, status: 503, error: "Peer store temporarily unavailable" };
      }
      const nextSeq = cur.seq + 1;
      const baseSeq = cur.seq > 0 ? cur.seq : 1;
      const prevAccounts = cur.peers?.[peerId]?.accounts || [];
      const cleanAccounts = stampNormalizedAccounts(payload.accounts, label, { forceAnonymize, maxDays, prevAccounts, seq: nextSeq, baseSeq });
      const nextPeers = {
        ...cur.peers,
        [peerId]: {
          schemaVersion: 1,
          peerId,
          label,
          revision: String(payload.revision || crypto.randomBytes(6).toString("hex")),
          syncedAt: payload.syncedAt || new Date().toISOString(),
          receivedAt: new Date().toISOString(),
          accounts: cleanAccounts,
        },
      };
      const nextRev = computePeersRevision(nextPeers);
      cache = { epoch: cur.epoch, seq: nextSeq, revision: nextRev, peers: nextPeers };
      ready = true;
      loadedAt = Date.now();
      const persisted = await writeToStorage(cache);
      return { ok: true, mode: "full", peerId, epoch: cur.epoch, seq: nextSeq, revision: nextRev, peerRevision: nextPeers[peerId].revision, peerCount: Object.keys(nextPeers).length, persisted };
    },
    async applyDelta(payload) {
      const peerId = sanitizePeerId(payload.peerId);
      const cur = ensureStateShape(await this.get(false), cache.epoch);
      if (gcsBucket && !ready) {
        return { ok: false, status: 503, error: "Peer store temporarily unavailable" };
      }
      const prevPeer = cur.peers?.[peerId];
      if (!prevPeer || !payload.baseRevision || prevPeer.revision !== payload.baseRevision) {
        return { ok: false, status: 409, needFull: true, reason: prevPeer ? "revision_mismatch" : "no_base", serverPeerRevision: prevPeer?.revision || null };
      }
      const label = String(payload.label || prevPeer.label || peerId).trim().slice(0, 64);
      const prevAccBySource = new Map((prevPeer.accounts || []).map((a) => [a.sourceId, a]));
      const removedAccSet = new Set(Array.isArray(payload.removedAccountSources) ? payload.removedAccountSources : []);
      let upserted = 0;
      let removed = 0;

      for (const patch of Array.isArray(payload.accounts) ? payload.accounts : []) {
        if (!patch || !patch.sourceId) continue;
        const prevAcc = prevAccBySource.get(patch.sourceId);
        const convMap = new Map((prevAcc?.conversations || []).map((c) => [c.conversationId, c]));
        for (const id of Array.isArray(patch.removeIds) ? patch.removeIds : []) {
          if (convMap.delete(id)) removed += 1;
        }
        for (const c of Array.isArray(patch.upsert) ? patch.upsert : []) {
          if (!c || !c.conversationId) continue;
          convMap.set(c.conversationId, c);
          upserted += 1;
        }
        prevAccBySource.set(patch.sourceId, {
          ...(prevAcc || {}),
          sourceId: patch.sourceId,
          label: patch.label ?? prevAcc?.label ?? patch.sourceId,
          ...(patch.accountKey !== undefined ? { accountKey: patch.accountKey } : {}),
          ...(patch.targetSourceId !== undefined ? { targetSourceId: patch.targetSourceId } : {}),
          ...(patch.weeklyQuota !== undefined ? { weeklyQuota: patch.weeklyQuota } : {}),
          ...(patch.liveQuota !== undefined ? { liveQuota: patch.liveQuota } : {}),
          conversations: [...convMap.values()],
        });
      }
      for (const sid of removedAccSet) prevAccBySource.delete(sid);

      const nextSeq = cur.seq + 1;
      const baseSeq = cur.seq > 0 ? cur.seq : 1;
      const cleanAccounts = stampNormalizedAccounts([...prevAccBySource.values()], label, {
        forceAnonymize,
        maxDays,
        prevAccounts: prevPeer.accounts || [],
        seq: nextSeq,
        baseSeq,
      });
      const peerRevision = String(payload.nextRevision || crypto.randomBytes(6).toString("hex"));
      const nextPeers = {
        ...cur.peers,
        [peerId]: {
          schemaVersion: 1,
          peerId,
          label,
          revision: peerRevision,
          syncedAt: payload.syncedAt || new Date().toISOString(),
          receivedAt: new Date().toISOString(),
          accounts: cleanAccounts,
        },
      };
      const nextRev = computePeersRevision(nextPeers);
      cache = { epoch: cur.epoch, seq: nextSeq, revision: nextRev, peers: nextPeers };
      loadedAt = Date.now();
      const persisted = await writeToStorage(cache);
      return { ok: true, mode: "delta", peerId, epoch: cur.epoch, seq: nextSeq, revision: nextRev, peerRevision, upserted, removed, peerCount: Object.keys(nextPeers).length, persisted };
    },
    async remove(rawPeerId) {
      const peerId = sanitizePeerId(rawPeerId);
      const cur = ensureStateShape(await this.get(false), cache.epoch);
      if (gcsBucket && !ready) {
        return { ok: false, status: 503, error: "Peer store temporarily unavailable" };
      }
      const nextPeers = { ...cur.peers };
      const existed = peerId in nextPeers;
      delete nextPeers[peerId];
      const nextSeq = existed ? cur.seq + 1 : cur.seq;
      const nextRev = computePeersRevision(nextPeers);
      cache = { epoch: cur.epoch, seq: nextSeq, revision: nextRev, peers: nextPeers };
      ready = true;
      loadedAt = Date.now();
      const persisted = await writeToStorage(cache);
      return { ok: true, peerId, existed, epoch: cur.epoch, seq: nextSeq, peerCount: Object.keys(nextPeers).length, persisted };
    },
  };
}
