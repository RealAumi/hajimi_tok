/**
 * Input: vitest、node:child_process、node:fs、node:os、node:path、node:zlib 与 deploy/remote-board/server.mjs。
 * Output: 端到端验证远程看板服务端的静态 Logo 公开访问、口令门禁、全量/增量 gzip 推送、本地磁盘持久化与重启恢复。
 * Pos: GCP Cloud Run / 自有 VPS 通用远程看板服务端集成测试（tests/remoteBoard.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";

const SERVER_SCRIPT = path.resolve(process.cwd(), "deploy", "remote-board", "server.mjs");

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => {
        if (addr && typeof addr === "object") resolve(addr.port);
        else reject(new Error("failed to allocate free port"));
      });
    });
    srv.on("error", reject);
  });
}

async function waitForHealth(baseUrl: string): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(`${baseUrl}/api/healthz`);
      if (res.ok) return;
    } catch {
      /* 等待进程启动 */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`remote board did not become ready at ${baseUrl}`);
}

const activeProcs: ChildProcess[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (activeProcs.length > 0) {
    const proc = activeProcs.pop();
    if (proc && proc.exitCode === null) {
      proc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 120));
      if (proc.exitCode === null) proc.kill("SIGKILL");
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("deploy/remote-board/server.mjs (VPS disk persistence mode)", () => {
  it("enforces login gate, serves public MiTok assets, accepts full+delta gzip pushes, and recovers from disk", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-remote-test-"));
    tempDirs.push(tmp);

    const distDir = path.join(tmp, "dist");
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, "index.html"), "<!doctype html><html><head><title>MiTok</title></head><body>ok</body></html>");
    fs.writeFileSync(path.join(distDir, "mitok-logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(distDir, "mitok-logo-dark.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(distDir, "mitok-logo-2b-dark.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(distDir, "favicon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(distDir, "favicon-dark.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const snapshotFile = path.join(tmp, "data", "snapshot.json.gz");

    const spawnBoard = async (port: number) => {
      const proc = spawn(process.execPath, [SERVER_SCRIPT], {
        env: {
          ...process.env,
          HOST: "127.0.0.1",
          PORT: String(port),
          DIST_DIR: distDir,
          SNAPSHOT_FILE: snapshotFile,
          VIEW_PASSWORD: "test-view-pass-999",
          PUSH_TOKEN: "test-push-token-abc",
          COOKIE_SECRET: "test-cookie-secret-xyz",
          GCS_BUCKET: "",
        },
        stdio: "ignore",
      });
      activeProcs.push(proc);
      const base = `http://127.0.0.1:${port}`;
      await waitForHealth(base);
      return { proc, base };
    };

    const port1 = await getFreePort();
    const { proc: proc1, base: base1 } = await spawnBoard(port1);

    // 1. Public assets & healthz work without login; /api/summary requires auth
    const health0 = (await (await fetch(`${base1}/api/healthz`)).json()) as { ok: boolean; storage: string; hasSnapshot: boolean };
    expect(health0).toMatchObject({ ok: true, storage: "disk", hasSnapshot: false });

    const logoRes = await fetch(`${base1}/mitok-logo.png`);
    expect(logoRes.status).toBe(200);
    expect(logoRes.headers.get("content-type")).toBe("image/png");

    const darkLogoRes = await fetch(`${base1}/mitok-logo-dark.png`);
    expect(darkLogoRes.status).toBe(200);
    expect(darkLogoRes.headers.get("content-type")).toBe("image/png");

    const milestoneLogoRes = await fetch(`${base1}/mitok-logo-2b-dark.png`);
    expect(milestoneLogoRes.status).toBe(200);
    expect(milestoneLogoRes.headers.get("content-type")).toBe("image/png");

    const darkFavRes = await fetch(`${base1}/favicon-dark.png`);
    expect(darkFavRes.status).toBe(200);
    expect(darkFavRes.headers.get("content-type")).toBe("image/png");

    const unauthSummary = await fetch(`${base1}/api/summary`);
    expect(unauthSummary.status).toBe(401);

    const swRes = await fetch(`${base1}/sw.js`);
    expect(swRes.status).toBe(200);
    expect(swRes.headers.get("content-type")).toContain("application/javascript");
    expect(swRes.headers.get("cache-control")).toBe("no-cache");
    expect(await swRes.text()).toContain("mitok-shell-");

    const unauthRoot = await fetch(`${base1}/`);
    expect(unauthRoot.status).toBe(200);
    expect(unauthRoot.headers.get("x-mitok-app")).toBeNull();

    // 2. Push full gzipped snapshot using Bearer token
    const fullSnap = {
      mode: "full",
      schemaVersion: 2,
      revision: "rev-001",
      syncedAt: "2026-11-29T08:00:00.000Z",
      sources: [{ id: "all", label: "全部账号" }],
      health: { all: { dataDir: "", exists: true } },
      resets: { all: { resets: [] } },
      calibrations: { all: { calibrations: {}, initialized: true } },
      summaries: {
        "all|7d|": {
          totals: { totalTokens: 1000, callCount: 1, estimatedCostUsd: 0.1 },
          conversations: [{ conversationId: "c1", title: "Demo", totalTokens: 1000, callCount: 1 }],
          callTimeline: [{ seq: 1, conversationId: "c1", totalTokens: 1000, timestamp: "2026-11-29T08:00:00.000Z" }],
        },
      },
    };
    const pushFullRes = await fetch(`${base1}/api/push`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-push-token-abc",
        "Content-Type": "application/json",
        "Content-Encoding": "gzip",
      },
      body: zlib.gzipSync(JSON.stringify(fullSnap)),
    });
    expect(pushFullRes.status).toBe(200);
    expect(await pushFullRes.json()).toMatchObject({ ok: true, mode: "full", revision: "rev-001", persisted: true });
    expect(fs.existsSync(snapshotFile)).toBe(true);

    // 3. Push delta patch using X-Push-Token
    const deltaPatch = {
      mode: "delta",
      baseRevision: "rev-001",
      nextRevision: "rev-002",
      syncedAt: "2026-11-29T08:01:00.000Z",
      viewPatches: {
        "all|7d|": {
          fields: { totals: { totalTokens: 2500, callCount: 2, estimatedCostUsd: 0.25 } },
          callTimelineDelta: {
            mode: "splice",
            startIdx: 0,
            keepCount: 1,
            tailNodes: [{ seq: 2, conversationId: "c1", totalTokens: 1500, timestamp: "2026-11-29T08:01:00.000Z" }],
          },
        },
      },
    };
    const pushDeltaRes = await fetch(`${base1}/api/push`, {
      method: "POST",
      headers: {
        "X-Push-Token": "test-push-token-abc",
        "Content-Type": "application/json",
        "Content-Encoding": "gzip",
      },
      body: zlib.gzipSync(JSON.stringify(deltaPatch)),
    });
    expect(pushDeltaRes.status).toBe(200);
    expect(await pushDeltaRes.json()).toMatchObject({ ok: true, mode: "delta", revision: "rev-002", persisted: true });

    // 4. Restart server on a new port and verify snapshot auto-restores from disk + login cookie unlocks summary
    proc1.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 150));

    const port2 = await getFreePort();
    const { base: base2 } = await spawnBoard(port2);
    const loginRes = await fetch(`${base2}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "test-view-pass-999" }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];
    expect(cookie).toContain("mitok_auth=");

    const authedRoot = await fetch(`${base2}/`, { headers: { Cookie: cookie } });
    expect(authedRoot.status).toBe(200);
    expect(authedRoot.headers.get("x-mitok-app")).toBe("1");
    expect(await authedRoot.text()).toContain('serviceWorker.register("/sw.js"');

    const summaryRes = await fetch(`${base2}/api/summary?cycle=7d`, { headers: { Cookie: cookie } });
    expect(summaryRes.status).toBe(200);
    const summaryData = (await summaryRes.json()) as { totals: { totalTokens: number }; callTimeline: Array<{ seq: number }> };
    expect(summaryData.totals.totalTokens).toBe(2500);
    expect(summaryData.callTimeline.map((n) => n.seq)).toEqual([1, 2]);
  });

  it("builds a valid XML-escaped Show Web Page iOS Shortcut plist and rejects non-HTTP(S) URLs", async () => {
    const mod = (await import(pathToFileURL(path.resolve(process.cwd(), "scripts", "remote-setup.mjs")).href)) as {
      buildIosShortcutPlistXml: (url: string) => string;
    };
    const xml = mod.buildIosShortcutPlistXml("https://mitok.example.com/?a=1&b=2/");
    expect(xml).toContain("<string>is.workflow.actions.showwebpage</string>");
    expect(xml).toContain("<key>WFEnterSafariReader</key>");
    expect(xml).toContain("<false/>");
    expect(xml).toContain("<string>https://mitok.example.com/?a=1&amp;b=2</string>");
    expect(() => mod.buildIosShortcutPlistXml("javascript:alert(1)")).toThrow(/仅支持 http\/https/);
    expect(() => mod.buildIosShortcutPlistXml("not-a-url")).toThrow(/无效/);
  });
});
