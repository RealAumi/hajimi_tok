/**
 * Input: vitest 断言原语、node:child_process/fs/net/os/path、../server/{app,index} 的手动配额刷新器及 deploy/remote-board/server.mjs。
 * Output: 校验本机手动刷新单飞防重、成功冷却、失败免冷却重试、POST /api/quota/refresh 状态码透传，以及远程看板无凭证指令队列（POST/GET /api/quota/refresh + X-Quota-Refresh-* 捎带头 + refresh-ack）。
 * Pos: 官方周剩本机与远程手动刷新回归测试套件（tests/quotaRefresh.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { TelemetryProvider } from "../src/types/telemetry";
import { createTelemetryHttpServer } from "../server/app";
import { createManualQuotaRefresher } from "../server/index";

const REMOTE_SERVER_SCRIPT = path.resolve(process.cwd(), "deploy", "remote-board", "server.mjs");
const spawnedProcs: ChildProcess[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (spawnedProcs.length > 0) {
    const proc = spawnedProcs.pop();
    if (proc && proc.exitCode === null) {
      proc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 80));
      if (proc.exitCode === null) proc.kill("SIGKILL");
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createMinimalProvider(): TelemetryProvider {
  return {
    getSummary: () => ({} as ReturnType<TelemetryProvider["getSummary"]>),
    getConversationDetail: () => null,
    getHealth: () => ({} as ReturnType<TelemetryProvider["getHealth"]>),
  };
}

describe("manual live quota refresh", () => {
  it("deduplicates concurrent refreshes, applies post-success cooldown, and skips cooldown on failure", async () => {
    let nowMs = 1_000_000;
    let execCalls = 0;
    let shouldSucceed = false;
    let release!: () => void;

    const refresher = createManualQuotaRefresher({
      findAgyBin: () => "/usr/local/bin/agy",
      resolveTargets: (sourceId) => [{ env: { SOURCE: sourceId ?? "all" }, liveQuotaPath: "/tmp/lq.json" }],
      execTarget: async () => {
        execCalls += 1;
        await new Promise<void>((r) => { release = r; });
        return shouldSucceed;
      },
      cooldownMs: 15_000,
      now: () => nowMs,
    });

    // 1. 失败不进入冷却，允许立即重试
    const firstFail = refresher("t3:work");
    const dedupFail = refresher("t3:work");
    release();
    const [r1, r2] = await Promise.all([firstFail, dedupFail]);
    expect(execCalls).toBe(1);
    expect(r1.ok).toBe(false);
    expect(r2).toEqual(r1);

    // 2. 立即重试成功并进入 15 秒冷却
    shouldSucceed = true;
    const secondOk = refresher("t3:work");
    release();
    const r3 = await secondOk;
    expect(execCalls).toBe(2);
    expect(r3).toEqual({ ok: true, refreshed: 1, total: 1 });

    nowMs += 4_000;
    const throttled = await refresher("t3:work");
    expect(throttled.ok).toBe(false);
    expect(throttled.throttled).toBe(true);
    expect(throttled.retryAfterSec).toBe(11);
    expect(execCalls).toBe(2);

    // 3. 冷却过期后再次放行
    nowMs += 11_000;
    const thirdOk = refresher("t3:work");
    release();
    expect((await thirdOk).ok).toBe(true);
    expect(execCalls).toBe(3);

    // 4. 未安装 agy 或未接入 statusLine 给出清晰中文错误
    const noBin = createManualQuotaRefresher({ findAgyBin: () => null });
    expect((await noBin()).ok).toBe(false);
    const noTarget = createManualQuotaRefresher({ findAgyBin: () => "/bin/agy", resolveTargets: () => [] });
    expect((await noTarget("t3:none")).ok).toBe(false);
  });

  it("exposes POST /api/quota/refresh with 200 / 429 / 503 / 501 status codes and source forwarding", async () => {
    const seenSources: Array<string | undefined> = [];
    let mode: "ok" | "throttled" | "fail" = "ok";
    const srv = createTelemetryHttpServer(createMinimalProvider(), {
      refreshLiveQuota: async (source) => {
        seenSources.push(source);
        if (mode === "throttled") return { ok: false, throttled: true, retryAfterSec: 9, error: "too fast" };
        if (mode === "fail") return { ok: false, error: "cli failed" };
        return { ok: true, refreshed: 1, total: 1 };
      },
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    try {
      const okRes = await fetch(`http://127.0.0.1:${port}/api/quota/refresh?source=t3%3Amain`, { method: "POST" });
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ ok: true, refreshed: 1, total: 1 });
      expect(seenSources).toEqual(["t3:main"]);

      mode = "throttled";
      const rateRes = await fetch(`http://127.0.0.1:${port}/api/quota/refresh`, { method: "POST" });
      expect(rateRes.status).toBe(429);
      expect(rateRes.headers.get("retry-after")).toBe("9");

      mode = "fail";
      const failRes = await fetch(`http://127.0.0.1:${port}/api/quota/refresh`, { method: "POST" });
      expect(failRes.status).toBe(503);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }

    const noHookSrv = createTelemetryHttpServer(createMinimalProvider());
    await new Promise<void>((r) => noHookSrv.listen(0, "127.0.0.1", r));
    const noHookPort = (noHookSrv.address() as AddressInfo).port;
    try {
      const res = await fetch(`http://127.0.0.1:${noHookPort}/api/quota/refresh`, { method: "POST" });
      expect(res.status).toBe(501);
    } finally {
      await new Promise<void>((r) => noHookSrv.close(() => r()));
    }
  });

  it("queues remote quota refresh in deploy/remote-board/server.mjs, piggybacks header on peer-ledger, and completes on ack", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-remote-qref-"));
    tempDirs.push(dir);
    const distDir = path.join(dir, "dist");
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, "index.html"), "<html><title>MiTok</title></html>", "utf8");

    const port = await new Promise<number>((resolve, reject) => {
      const s = net.createServer();
      s.listen(0, "127.0.0.1", () => {
        const addr = s.address();
        s.close(() => (addr && typeof addr === "object" ? resolve(addr.port) : reject(new Error("no port"))));
      });
      s.on("error", reject);
    });
    const proc = spawn(process.execPath, [REMOTE_SERVER_SCRIPT], {
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(port),
        VIEW_PASSWORD: "pw",
        PUSH_TOKEN: "tok",
        COOKIE_SECRET: "sec",
        DIST_DIR: distDir,
        SNAPSHOT_FILE: path.join(dir, "snap.json.gz"),
        GCS_BUCKET: "",
      },
      stdio: "ignore",
    });
    spawnedProcs.push(proc);
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 40; i += 1) {
      try {
        if ((await fetch(`${base}/api/healthz`)).ok) break;
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 80));
    }

    // 1. 未登录拒绝
    expect((await fetch(`${base}/api/quota/refresh`, { method: "POST" })).status).toBe(401);

    // 2. 登录后入队刷新指令，立即重复点击进入 429 冷却
    const login = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "pw" }),
    });
    const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
    const q1 = await fetch(`${base}/api/quota/refresh?source=t3%3Amain`, { method: "POST", headers: { Cookie: cookie } });
    expect(q1.status).toBe(200);
    const q1Body = (await q1.json()) as { ok: boolean; queued: boolean; requestId: string };
    expect(q1Body.ok).toBe(true);
    expect(q1Body.queued).toBe(true);
    expect(q1Body.requestId).toMatch(/^[0-9a-f]{12}$/);

    const dup = await fetch(`${base}/api/quota/refresh`, { method: "POST", headers: { Cookie: cookie } });
    expect(dup.status).toBe(429);
    expect(Number(dup.headers.get("retry-after"))).toBeGreaterThan(0);

    // 3. 无推送令牌绝不泄露刷新头；有效令牌在 GET /api/peer-ledger 上捎带指令头
    const unauthPeer = await fetch(`${base}/api/peer-ledger`);
    expect(unauthPeer.status).toBe(401);
    expect(unauthPeer.headers.get("x-quota-refresh-id")).toBeNull();

    const authPeer = await fetch(`${base}/api/peer-ledger`, { headers: { "X-Push-Token": "tok" } });
    expect(authPeer.headers.get("x-quota-refresh-id")).toBe(q1Body.requestId);
    expect(authPeer.headers.get("x-quota-refresh-source")).toBe("t3:main");

    const pendingPoll = await fetch(`${base}/api/quota/refresh?id=${q1Body.requestId}`, { headers: { Cookie: cookie } });
    expect(await pendingPoll.json()).toMatchObject({ ok: true, status: "pending" });

    // 4. 伪造回执拒绝；合法失败回执结束指令且不阻断立即重试
    expect((await fetch(`${base}/api/quota/refresh-ack`, { method: "POST", body: JSON.stringify({ id: q1Body.requestId, ok: true }) })).status).toBe(401);
    const failAck = await fetch(`${base}/api/quota/refresh-ack`, {
      method: "POST",
      headers: { "X-Push-Token": "tok", "Content-Type": "application/json" },
      body: JSON.stringify({ id: q1Body.requestId, ok: false, error: "agy offline" }),
    });
    expect(failAck.status).toBe(200);
    const failPoll = await fetch(`${base}/api/quota/refresh?id=${q1Body.requestId}`, { headers: { Cookie: cookie } });
    expect(await failPoll.json()).toMatchObject({ ok: true, status: "done", refreshOk: false, error: "agy offline" });

    // 5. 失败后可立即重试，且 peer: 来源自动归一为空（刷新全部本机账号），成功回执后响应头清除
    const q2 = await fetch(`${base}/api/quota/refresh?source=peer%3Aoffice`, { method: "POST", headers: { Cookie: cookie } });
    expect(q2.status).toBe(200);
    const q2Body = (await q2.json()) as { requestId: string };
    const peer2 = await fetch(`${base}/api/peer-ledger`, { headers: { "X-Push-Token": "tok" } });
    expect(peer2.headers.get("x-quota-refresh-id")).toBe(q2Body.requestId);
    expect(peer2.headers.get("x-quota-refresh-source")).toBeNull();

    await fetch(`${base}/api/quota/refresh-ack`, {
      method: "POST",
      headers: { "X-Push-Token": "tok", "Content-Type": "application/json" },
      body: JSON.stringify({ id: q2Body.requestId, ok: true }),
    });
    const okPoll = await fetch(`${base}/api/quota/refresh?id=${q2Body.requestId}`, { headers: { Cookie: cookie } });
    expect(await okPoll.json()).toMatchObject({ ok: true, status: "done", refreshOk: true });
    const peerAfter = await fetch(`${base}/api/peer-ledger`, { headers: { "X-Push-Token": "tok" } });
    expect(peerAfter.headers.get("x-quota-refresh-id")).toBeNull();
  }, 20_000);
});
