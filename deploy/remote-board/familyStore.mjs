/**
 * Input: Node 22 内置 crypto/fs 模块、./peerStore.mjs 持久化原语与 ./familyCore.mjs 纯分摊/配置算法层。
 * Output: 导出 createFamilyStore、dispatchFamilyWebhook、createFamilyNotifier 与 handleFamilyRoute，并透传导出 familyCore.mjs 的公共配置与分摊函数。
 * Pos: 远程看板家庭拼车 / 共享配额池持久化存储、成员令牌路由鉴权与群播报层（deploy/remote-board/familyStore.mjs）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import {
  createWriteQueue,
  decodeJsonBody,
  encodeStorageJson,
  fetchGcsGeneration,
  gunzipSafe,
  parseCookies,
  readGcsObject,
  safeDecodeSegment,
  writeDiskAtomic,
  writeGcsObject,
} from "./peerStore.mjs";
import {
  buildMemberBudgetStatus,
  clampNum,
  computeFamilyDashboard,
  defaultFamilyConfig,
  generateMemberToken,
  isAllowedWebhookUrl,
  normalizeFamilyConfig,
  redactFamilyConfig,
  resolvePeerMemberId,
  safeEqual,
  sanitizeMemberId,
  sanitizeMemberPeerPayload,
  toBjDayKey,
} from "./familyCore.mjs";

export {
  buildMemberBudgetStatus,
  computeFamilyDashboard,
  defaultFamilyConfig,
  generateMemberToken,
  isAllowedWebhookUrl,
  normalizeFamilyConfig,
  redactFamilyConfig,
  resolvePeerMemberId,
  sanitizeMemberId,
  sanitizeMemberPeerPayload,
};

const FAMILY_TTL_MS = 60_000;

/** 自动识别飞书 / 企微 / 钉钉 / Discord / 通用 Webhook 格式并发送脱敏文本播报 */
export async function dispatchFamilyWebhook(webhookUrl, text, event = "alert") {
  if (!isAllowedWebhookUrl(webhookUrl)) return { ok: false, error: "Invalid webhook URL" };
  const lower = webhookUrl.toLowerCase();
  let body;
  if (lower.includes("open.feishu.cn") || lower.includes("open.larksuite.com")) {
    body = { msg_type: "text", content: { text } };
  } else if (lower.includes("qyapi.weixin.qq.com") || lower.includes("oapi.dingtalk.com")) {
    body = { msgtype: "text", text: { content: text } };
  } else if (lower.includes("discord.com/api/webhooks")) {
    body = { content: text };
  } else {
    body = { source: "mitok-family", event, text, content: text, timestamp: new Date().toISOString() };
  }
  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(6000),
    });
    return { ok: res.ok, status: res.status, error: res.ok ? undefined : `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** 带冷却去重的事件播报器（个人破 80%/100%、总池吃紧、大额未归因黑洞、每日简报） */
export function createFamilyNotifier() {
  const sentAt = new Map();
  const canSend = (key, cooldownMs, nowMs) => {
    const prev = sentAt.get(key) || 0;
    if (nowMs - prev < cooldownMs) return false;
    sentAt.set(key, nowMs);
    if (sentAt.size > 200) sentAt.delete(sentAt.keys().next().value);
    return true;
  };
  return async function checkAndNotify(rawConfig, dashboard, nowMs = Date.now()) {
    const url = rawConfig?.rules?.webhookUrl;
    if (!rawConfig?.enabled || !url || !isAllowedWebhookUrl(url) || !dashboard?.configured) return;
    const pool = dashboard.pool;
    const rules = rawConfig.rules;
    const cycleTag = pool.officialResetTime || toBjDayKey(nowMs);
    const lines = [];

    if (!pool.graceActive) {
      for (const m of dashboard.members || []) {
        if (m.status === "over" && canSend(`over:${cycleTag}:${m.id}`, 12 * 3600_000, nowMs)) {
          lines.push(`🔴 ${m.label} 本周已达个人份额 ${m.usedPctOfFairShare}%（$${m.costUsd.toFixed(2)} / $${m.budgetUsd?.toFixed(2) ?? "--"}）`);
        } else if (m.status === "warn" && m.usedPctOfFairShare !== null && m.usedPctOfFairShare >= rules.warnPct && canSend(`warn:${cycleTag}:${m.id}`, 24 * 3600_000, nowMs)) {
          lines.push(`🟡 ${m.label} 本周已用个人份额 ${m.usedPctOfFairShare}%（$${m.costUsd.toFixed(2)}）`);
        }
      }
      if (pool.officialRemainingPct !== null && pool.officialRemainingPct <= Math.min(20, rules.poolTightPct) && canSend(`pool:${cycleTag}`, 6 * 3600_000, nowMs)) {
        lines.push(`⚠️ 总池官方剩余仅 ${pool.officialRemainingPct}%（距重置约 ${pool.officialResetInHours ?? "--"} 小时）`);
      }
      if (pool.unattributedCostUsd !== null && pool.unattributedPct !== null && pool.unattributedCostUsd >= 3 && pool.unattributedPct >= 20 && canSend(`hole:${cycleTag}`, 6 * 3600_000, nowMs)) {
        lines.push(`🕳️ 检测到约 $${pool.unattributedCostUsd.toFixed(2)}（${pool.unattributedPct}%）未归因消耗，请核对是否有离线成员未上报`);
      }
    }

    if (lines.length > 0) {
      const msg = `【MiTok · ${rules.poolName}】配额提醒\n${lines.join("\n")}`;
      await dispatchFamilyWebhook(url, msg, "alert");
    }

    const dayKey = toBjDayKey(nowMs);
    if (rules.dailyReportEnabled && dashboard.members.length > 0 && canSend(`daily:${dayKey}`, 20 * 3600_000, nowMs)) {
      const summaryLines = dashboard.members.map(
        (m) => `• ${m.label}: $${m.costUsd.toFixed(2)}（占已报 ${m.shareOfReportedPct}%${m.usedPctOfFairShare !== null ? ` / 个人份额 ${m.usedPctOfFairShare}%` : ""}，缓存 ${Math.round(m.cacheHitRate * 100)}%）`
      );
      const poolLine = pool.officialRemainingPct !== null ? `官方总池剩余 ${pool.officialRemainingPct}%` : `全车累计已报 $${pool.reportedTotalCostUsd.toFixed(2)}`;
      const msg = `【MiTok · ${rules.poolName}】${dayKey} 简报（${poolLine}）\n${summaryLines.join("\n")}`;
      await dispatchFamilyWebhook(url, msg, "daily_report");
    }
  };
}

/** 家庭车配置持久化存储层（GCS 乐观锁 / VPS 磁盘原子写） */
export function createFamilyStore({ gcsBucket, gcsObject = "family-config.json.gz", diskFile, getGcpToken }) {
  let cache = defaultFamilyConfig();
  let loadedAt = 0;
  let generation = null;
  let ready = !gcsBucket;
  let loadPromise = null;
  const withWriteLock = createWriteQueue();

  async function readFromStorage() {
    if (gcsBucket) return readGcsObject({ bucket: gcsBucket, object: gcsObject, getGcpToken });
    try {
      const buf = fs.readFileSync(diskFile);
      return { ok: true, empty: false, data: JSON.parse(gunzipSafe(buf).toString("utf8")), generation: null };
    } catch (err) {
      if (err?.code === "ENOENT") return { ok: true, empty: true, data: null, generation: null };
      console.error("[mitok-family] Disk read error:", err.message);
      return { ok: false, empty: false, data: null, generation: null };
    }
  }

  async function writeToStorage(gzBuf, expectedGen) {
    if (gcsBucket) return writeGcsObject({ bucket: gcsBucket, object: gcsObject, gzBuf, getGcpToken, expectedGeneration: expectedGen });
    return writeDiskAtomic(diskFile, gzBuf);
  }

  async function refresh(bypass = false) {
    if (!bypass && loadPromise) return loadPromise;
    const p = readFromStorage()
      .then((res) => {
        if (!res.ok) { ready = false; return cache; }
        ready = true;
        generation = res.generation;
        loadedAt = Date.now();
        if (res.empty || !res.data) { cache = defaultFamilyConfig(); return cache; }
        cache = res.data;
        return cache;
      })
      .finally(() => { if (loadPromise === p) loadPromise = null; });
    if (!bypass) loadPromise = p;
    return p;
  }

  async function get(force = false) {
    if (force || loadedAt === 0 || (gcsBucket && Date.now() - loadedAt > FAMILY_TTL_MS)) return refresh(force);
    return cache;
  }

  async function mutate(fn) {
    return withWriteLock(async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const cur = await refresh(true);
        if (!ready) return { ok: false, status: 503, error: "Family config storage unavailable" };
        let next;
        try {
          next = fn(cur);
        } catch (err) {
          return { ok: false, status: 400, error: err instanceof Error ? err.message : String(err) };
        }
        const encoded = encodeStorageJson(next);
        if (!encoded.ok) return { ok: false, status: 413, error: encoded.error };
        let attemptGen = generation;
        if (gcsBucket && (attemptGen === null || attempt > 0)) {
          const meta = await fetchGcsGeneration({ bucket: gcsBucket, object: gcsObject, getGcpToken });
          if (!meta.ok) return { ok: false, status: 503, error: "Storage meta unavailable" };
          attemptGen = meta.generation;
        }
        const w = await writeToStorage(encoded.gzBuf, attemptGen);
        if (w.preconditionFailed && attempt < 2) continue;
        if (!w.ok) return { ok: false, status: 503, error: "Storage write failed" };
        cache = next;
        generation = w.generation ?? attemptGen;
        loadedAt = Date.now();
        return { ok: true, config: next };
      }
      return { ok: false, status: 503, error: "Storage conflict" };
    });
  }

  return {
    get,
    isReady: () => ready,
    async resolveMemberByToken(token) {
      if (!token) return null;
      const cfg = await get(false);
      if (!cfg?.enabled) return null;
      for (const m of cfg.members || []) {
        if (m.token && safeEqual(token, m.token)) return m;
      }
      return null;
    },
    saveConfig(input) {
      return mutate((cur) => normalizeFamilyConfig(input, cur));
    },
    rotateMemberToken(memberId) {
      return mutate((cur) => {
        const idx = (cur.members || []).findIndex((m) => m.id === memberId);
        if (idx < 0) throw new Error("未找到指定成员");
        const members = [...cur.members];
        members[idx] = { ...members[idx], token: generateMemberToken() };
        return { ...cur, updatedAt: new Date().toISOString(), members };
      });
    },
    updateMemberAction(memberId, patch) {
      return mutate((cur) => {
        const idx = (cur.members || []).findIndex((m) => m.id === memberId);
        if (idx < 0) throw new Error("未找到指定成员");
        const members = [...cur.members];
        const prev = members[idx];
        const nextAction = patch.action === "pause" || patch.action === "warn" || patch.action === "normal" ? patch.action : prev.action || "normal";
        const nextBonus = patch.bonusPct !== undefined ? Math.round(clampNum(patch.bonusPct, -50, 200, prev.bonusPct || 0)) : prev.bonusPct || 0;
        members[idx] = { ...prev, action: nextAction, bonusPct: nextBonus };
        return { ...cur, updatedAt: new Date().toISOString(), members };
      });
    },
  };
}

/** 统一处理远程看板的成员上报令牌拦截、本人预算心跳与车主管理路由 */
export async function handleFamilyRoute(req, res, pathname, url, deps) {
  const {
    familyStore, peerStore, getSnapshot, notifier,
    extractPushToken, pushToken, adminPassword, cookieSecret, cookieName, authLimiter,
    isAuthed, readBody, sendJson, maxBodyBytes,
  } = deps;

  const adminSecret = String(adminPassword || pushToken || "");
  const adminCookieName = `${cookieName}_admin`;
  const expectedAdminVal = crypto
    .createHmac("sha256", cookieSecret)
    .update("admin-v1:" + crypto.createHash("sha256").update(adminSecret).digest("hex"))
    .digest("hex");
  const isAdmin = () => {
    const c = parseCookies(req)[adminCookieName];
    return Boolean(c && safeEqual(c, expectedAdminVal));
  };
  const buildAdminCookie = (clear = false) => {
    const isHttps = req.headers["x-forwarded-proto"] === "https" || Boolean(process.env.K_SERVICE);
    const attrs = [`${adminCookieName}=${clear ? "" : expectedAdminVal}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${clear ? 0 : 90 * 24 * 3600}`];
    if (isHttps) attrs.push("Secure");
    return attrs.join("; ");
  };

  if (pathname === "/api/family/my-budget" && req.method === "GET") {
    const tok = extractPushToken(req);
    const member = await familyStore.resolveMemberByToken(tok);
    if (!member) { sendJson(res, 401, { error: "Unauthorized" }, req); return true; }
    const [cfg, snap, peerState] = await Promise.all([familyStore.get(false), getSnapshot(false), peerStore.get(false)]);
    const dash = computeFamilyDashboard({ config: cfg, snap, peerState, cycle: "7d", model: "", canManage: false });
    sendJson(res, 200, { ok: true, memberId: member.id, familyBudget: buildMemberBudgetStatus(dash, member.id) }, req);
    return true;
  }

  if (pathname === "/api/peer-ledger" || pathname.startsWith("/api/peer-ledger/")) {
    const tok = extractPushToken(req);
    if (tok && !safeEqual(tok, pushToken)) {
      const member = await familyStore.resolveMemberByToken(tok);
      if (!member) return false;
      if (pathname !== "/api/peer-ledger" || req.method !== "POST") {
        sendJson(res, 403, { error: "成员上报令牌仅允许提交本人脱敏账本" }, req);
        return true;
      }
      const rawBuf = await readBody(req, maxBodyBytes);
      let payload;
      try {
        payload = decodeJsonBody(rawBuf, String(req.headers["content-encoding"] || "").toLowerCase());
      } catch {
        sendJson(res, 400, { error: "Invalid peer ledger JSON" }, req);
        return true;
      }
      if (!payload || typeof payload !== "object" || !Array.isArray(payload.accounts)) {
        sendJson(res, 400, { error: "Invalid peer ledger shape" }, req);
        return true;
      }
      const locked = sanitizeMemberPeerPayload(payload, member);
      const result = locked.mode === "delta" ? await peerStore.applyDelta(locked) : await peerStore.upsert(locked);
      if (!result.ok) { sendJson(res, result.status || 409, result, req); return true; }
      const [cfg, snap, peerState] = await Promise.all([familyStore.get(false), getSnapshot(false), peerStore.get(false)]);
      const dash = computeFamilyDashboard({ config: cfg, snap, peerState, cycle: "7d", model: "", canManage: false });
      const familyBudget = buildMemberBudgetStatus(dash, member.id);
      if (notifier) void notifier(cfg, dash).catch(() => {});
      sendJson(res, 200, { ...result, memberId: member.id, familyBudget }, req);
      return true;
    }
    return false;
  }

  if (!pathname.startsWith("/api/family")) return false;
  if (!isAuthed(req)) { sendJson(res, 401, { error: "Unauthorized" }, req); return true; }

  if (pathname === "/api/family" && req.method === "GET") {
    const cycle = (url.searchParams.get("cycle") || "7d").trim() || "7d";
    const model = (url.searchParams.get("model") || "").trim();
    const force = url.searchParams.get("refresh") === "1";
    const [cfg, snap, peerState] = await Promise.all([familyStore.get(force), getSnapshot(force), peerStore.get(force)]);
    const admin = isAdmin();
    sendJson(res, 200, computeFamilyDashboard({
      config: cfg, snap, peerState, cycle, model, canManage: admin, mode: "remote", requiresAdminUnlock: !admin,
    }), req);
    return true;
  }

  if (pathname === "/api/family/unlock" && req.method === "POST") {
    const ip = authLimiter.getIp(req);
    if (authLimiter.isLimited(ip)) { sendJson(res, 429, { error: "尝试过于频繁，请 30 秒后再试" }, req); return true; }
    let body = {};
    try { body = JSON.parse((await readBody(req, 4096)).toString("utf8")); } catch { sendJson(res, 400, { error: "Invalid JSON" }, req); return true; }
    if (!safeEqual(String(body.password || "").trim(), adminSecret)) {
      authLimiter.fail(ip);
      sendJson(res, 401, { error: "车主管理口令不正确（未单设 ADMIN_PASSWORD 时请输入 PUSH_TOKEN）" }, req);
      return true;
    }
    authLimiter.clear(ip);
    sendJson(res, 200, { ok: true, canManage: true }, req, { "Set-Cookie": buildAdminCookie(false) });
    return true;
  }

  if (pathname === "/api/family/lock" && req.method === "POST") {
    sendJson(res, 200, { ok: true, canManage: false }, req, { "Set-Cookie": buildAdminCookie(true) });
    return true;
  }

  if (!isAdmin()) { sendJson(res, 403, { error: "需要车主管理权限，请先输入管理口令解锁" }, req); return true; }

  if (pathname === "/api/family/config" && (req.method === "PUT" || req.method === "POST")) {
    let body = {};
    try { body = JSON.parse((await readBody(req, 256 * 1024)).toString("utf8")); } catch { sendJson(res, 400, { error: "Invalid JSON" }, req); return true; }
    const saved = await familyStore.saveConfig(body);
    if (!saved.ok) { sendJson(res, saved.status || 400, { error: saved.error }, req); return true; }
    const [snap, peerState] = await Promise.all([getSnapshot(false), peerStore.get(false)]);
    sendJson(res, 200, computeFamilyDashboard({ config: saved.config, snap, peerState, cycle: "7d", model: "", canManage: true, mode: "remote", requiresAdminUnlock: false }), req);
    return true;
  }

  if (pathname === "/api/family/webhook/test" && req.method === "POST") {
    let body = {};
    try { body = JSON.parse((await readBody(req, 8192)).toString("utf8")); } catch {}
    const cfg = await familyStore.get(false);
    const targetUrl = typeof body.webhookUrl === "string" && body.webhookUrl.trim() && body.webhookUrl.trim() !== "__KEEP__"
      ? body.webhookUrl.trim()
      : cfg?.rules?.webhookUrl || "";
    if (!isAllowedWebhookUrl(targetUrl)) { sendJson(res, 400, { ok: false, error: "请先填写合法的 HTTPS Webhook 地址" }, req); return true; }
    const r = await dispatchFamilyWebhook(targetUrl, `【MiTok · ${cfg?.rules?.poolName || "家庭拼车"}】群播报连通测试成功！`, "test");
    sendJson(res, r.ok ? 200 : 502, r, req);
    return true;
  }

  const mRotate = pathname.match(/^\/api\/family\/members\/([^/]+)\/rotate-token$/);
  if (mRotate && req.method === "POST") {
    const memberId = safeDecodeSegment(mRotate[1]);
    const saved = memberId ? await familyStore.rotateMemberToken(memberId) : { ok: false, status: 400, error: "Invalid member id" };
    if (!saved.ok) { sendJson(res, saved.status || 400, { error: saved.error }, req); return true; }
    const [snap, peerState] = await Promise.all([getSnapshot(false), peerStore.get(false)]);
    sendJson(res, 200, computeFamilyDashboard({ config: saved.config, snap, peerState, cycle: "7d", model: "", canManage: true, mode: "remote", requiresAdminUnlock: false }), req);
    return true;
  }

  const mAction = pathname.match(/^\/api\/family\/members\/([^/]+)\/action$/);
  if (mAction && req.method === "POST") {
    const memberId = safeDecodeSegment(mAction[1]);
    let body = {};
    try { body = JSON.parse((await readBody(req, 4096)).toString("utf8")); } catch { sendJson(res, 400, { error: "Invalid JSON" }, req); return true; }
    const saved = memberId ? await familyStore.updateMemberAction(memberId, body) : { ok: false, status: 400, error: "Invalid member id" };
    if (!saved.ok) { sendJson(res, saved.status || 400, { error: saved.error }, req); return true; }
    const [snap, peerState] = await Promise.all([getSnapshot(false), peerStore.get(false)]);
    sendJson(res, 200, computeFamilyDashboard({ config: saved.config, snap, peerState, cycle: "7d", model: "", canManage: true, mode: "remote", requiresAdminUnlock: false }), req);
    return true;
  }

  sendJson(res, 404, { error: "Family API not found" }, req);
  return true;
}
