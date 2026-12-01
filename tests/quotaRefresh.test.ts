/**
 * Input: vitest 断言原语、node:net 与 ../server/{app,index} 的手动配额刷新器及 HTTP 服务工厂。
 * Output: 校验手动刷新单飞防重、成功冷却、失败免冷却重试及 POST /api/quota/refresh 状态码与 source 透传。
 * Pos: 官方周剩手动刷新器与 HTTP 路由回归测试套件（tests/quotaRefresh.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import type { TelemetryProvider } from "../src/types/telemetry";
import { createTelemetryHttpServer } from "../server/app";
import { createManualQuotaRefresher } from "../server/index";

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
});
