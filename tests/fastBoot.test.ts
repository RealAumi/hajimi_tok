/**
 * Input: vitest、node:child_process/fs/net/os/path/url/zlib，deploy/remote-board/{snapshotOps,server}.mjs 与 src/lib/summaryCache.ts。
 * Output: 覆盖同源资产去除 crossorigin 避开 Safari 双 TLS 握手、主 CSS 内联、Brotli HTML 压缩、按 mitok_v Cookie 内联首屏预热 JSON 与 XSS 转义、以及前端 readInitialBootSummary / consumeInlineSummary 一次性复用测试。
 * Pos: 远程看板 1-RTT 极速首屏直出与 Safari H2 复用专项测试套件（tests/fastBoot.test.ts）。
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
import {
  consumeInlineSummary,
  readInitialBootSummary,
} from "../src/lib/summaryCache";
import type { DashboardSummaryPayload } from "../src/types/telemetry";

const children: ChildProcess[] = [];
const tmpDirs: string[] = [];

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => (typeof addr === "object" && addr ? resolve(addr.port) : reject(new Error("no port"))));
    });
    srv.on("error", reject);
  });
}

async function waitHealthz(baseUrl: string, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/healthz`);
      if (res.ok) return;
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error("remote server did not start in time");
}

afterEach(() => {
  while (children.length > 0) {
    const c = children.pop();
    try { c?.kill("SIGKILL"); } catch { /* ignore */ }
  }
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop();
    try { if (d) fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  if (typeof globalThis.window !== "undefined") {
    delete (globalThis.window as { __mitokInlineSummary?: unknown }).__mitokInlineSummary;
  }
});

describe("1-RTT HTML fast boot & Safari H2 connection reuse", () => {
  it("optimizeAppHtml strips same-origin crossorigin, inlines main CSS, and buildInlineBootHtml escapes script tags", async () => {
    const snapOpsUrl = pathToFileURL(path.resolve("deploy/remote-board/snapshotOps.mjs")).href;
    const { optimizeAppHtml, parseViewCookie, buildSummaryQueryStringServer, buildInlineBootHtml } = (await import(snapOpsUrl)) as {
      optimizeAppHtml: (raw: string, distDir: string) => string;
      parseViewCookie: (raw: string) => { sourceParam: string; cycle: string; workspace: string; model: string; rawLimit: string; nodeLimit: number };
      buildSummaryQueryStringServer: (p: { sourceParam: string; cycle: string; workspace: string; model: string; rawLimit: string }) => string;
      buildInlineBootHtml: (base: string, o: { qs: string; etag: string; bodyJson: string; totals?: Record<string, number> }) => string;
    };

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-opthtml-"));
    tmpDirs.push(dir);
    fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
    fs.writeFileSync(path.join(dir, "assets", "index-ABC123.css"), "body{color:red}/*</style>*/", "utf8");
    const raw = `<!doctype html><html><head><title>MiTok</title><script type="module" crossorigin src="/assets/index-XYZ.js"></script><link rel="modulepreload" crossorigin href="/assets/vendor-react.js"><link rel="stylesheet" crossorigin href="/assets/index-ABC123.css"></head><body><div id="root"></div></body></html>`;

    const opt = optimizeAppHtml(raw, dir);
    expect(opt).not.toContain("crossorigin");
    expect(opt).toContain('<script type="module" src="/assets/index-XYZ.js">');
    expect(opt).toContain('<link rel="modulepreload" href="/assets/vendor-react.js">');
    expect(opt).toContain("<style>body{color:red}/*<\\/style>*/</style>");
    expect(opt).not.toContain("index-ABC123.css");

    const pref = parseViewCookie("t3%3Aminyi_anti|7d||pool%3Agemini|60");
    expect(pref).toEqual({ sourceParam: "t3:minyi_anti", cycle: "7d", workspace: "", model: "pool:gemini", rawLimit: "60", nodeLimit: 60 });
    expect(buildSummaryQueryStringServer(pref)).toBe("source=t3%3Aminyi_anti&cycle=7d&model=pool%3Agemini&nodeLimit=60");

    const xssBody = JSON.stringify({ totals: { totalTokens: 2_090_000_000, cacheHitRate: 0.947, outputTokens: 11_510_000, estimatedCostUsd: 765.26 }, note: "</script><script>alert(1)</script>" });
    const inlined = buildInlineBootHtml(opt, {
      qs: "source=all&cycle=7d&nodeLimit=60",
      etag: 'W/"abc"',
      bodyJson: xssBody,
      totals: { totalTokens: 2_090_000_000, cacheHitRate: 0.947, outputTokens: 11_510_000, estimatedCostUsd: 765.26 },
    });
    expect(inlined).not.toContain("</script><script>alert(1)");
    expect(inlined).toContain("\\u003c/script\\u003e");
    expect(inlined).toContain("2.09B");
    expect(inlined).toContain("94.7%");
    expect(inlined).toContain("$765.26");
  });

  it("readInitialBootSummary & consumeInlineSummary hydrate inline payload once then clear window global", () => {
    const fakeData = { totals: { totalTokens: 12345 }, conversations: [], callTimeline: [] } as unknown as DashboardSummaryPayload;
    const fakeWin = {
      __mitokInlineSummary: { qs: "source=all&cycle=7d&nodeLimit=60", etag: 'W/"inl1"', fresh: true, data: fakeData },
      localStorage: { getItem: () => null },
    };
    const prevWin = globalThis.window;
    (globalThis as unknown as { window: unknown }).window = fakeWin;
    try {
      const peek = readInitialBootSummary("all|7d||", "source=all&cycle=7d&nodeLimit=60");
      expect(peek?.data.totals.totalTokens).toBe(12345);
      expect(peek?.etag).toBe('W/"inl1"');
      const consumed = consumeInlineSummary("source=all&cycle=7d&nodeLimit=60");
      expect(consumed?.fresh).toBe(true);
      expect(consumed?.etag).toBe('W/"inl1"');
      expect(consumeInlineSummary("source=all&cycle=7d&nodeLimit=60")).toBeNull();
    } finally {
      (globalThis as unknown as { window: unknown }).window = prevWin;
    }
  });

  it("remote server serves Brotli 1-RTT GET / with inlined CSS and cookie-matched prewarmed summary JSON", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-1rtt-"));
    tmpDirs.push(tmp);
    const distDir = path.join(tmp, "dist");
    fs.mkdirSync(path.join(distDir, "assets"), { recursive: true });
    fs.writeFileSync(path.join(distDir, "assets", "index-TEST1.css"), ".mitok-inline{display:block}", "utf8");
    fs.writeFileSync(
      path.join(distDir, "index.html"),
      `<!doctype html><html><head><title>MiTok</title><script type="module" crossorigin src="/assets/index-TEST1.js"></script><link rel="stylesheet" crossorigin href="/assets/index-TEST1.css"></head><body><div id="root"></div></body></html>`,
      "utf8"
    );
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, [path.resolve("deploy/remote-board/server.mjs")], {
      env: {
        ...process.env,
        PORT: String(port),
        HOST: "127.0.0.1",
        DIST_DIR: distDir,
        SNAPSHOT_FILE: path.join(tmp, "snapshot-full.json.gz"),
        VIEW_PASSWORD: "fast-boot-view-pass",
        PUSH_TOKEN: "fast-boot-push-tok",
        COOKIE_SECRET: "fast-boot-cookie-sec",
      },
      stdio: "ignore",
    });
    children.push(child);
    await waitHealthz(baseUrl);

    const viewGem = {
      totals: { totalTokens: 88_000_000, cacheHitRate: 0.96, outputTokens: 1_200_000, estimatedCostUsd: 42.5, callCount: 12 },
      callTimeline: [],
      dailyTrend: [],
      byModel: [],
      byWorkspace: [],
      conversations: [],
    };
    const pushRes = await fetch(`${baseUrl}/api/push`, {
      method: "POST",
      headers: { "X-Push-Token": "fast-boot-push-tok", "Content-Type": "application/json", "Content-Encoding": "gzip" },
      body: zlib.gzipSync(JSON.stringify({
        revision: "rev-fast-1",
        syncedAt: new Date().toISOString(),
        sources: [{ id: "t3:acct1", label: "主账号" }],
        summaries: { "all|7d|": viewGem, "all|7d|pool:gemini": viewGem },
      })),
    });
    expect(pushRes.status).toBe(200);

    const login = await fetch(`${baseUrl}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "fast-boot-view-pass" }),
    });
    const authCookie = (login.headers.get("set-cookie") || "").split(";")[0];

    const pageRes = await fetch(`${baseUrl}/`, {
      headers: { Cookie: `${authCookie}; mitok_v=t3%3Aacct1|7d||pool%3Agemini|60`, "Accept-Encoding": "br, gzip" },
    });
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get("content-encoding")).toBe("br");
    const html = await pageRes.text();
    expect(html).toContain("<style>.mitok-inline{display:block}</style>");
    expect(html).not.toContain('crossorigin src="/assets/');
    expect(html).toContain('crossorigin="use-credentials"');
    expect(html).toContain("window.__mitokInlineSummary=");
    expect(html).toContain("\\u0026cycle=7d\\u0026model=pool%3Agemini\\u0026nodeLimit=60");
    const m = html.match(/window\.__mitokInlineSummary=(\{.*?\});<\/script>/);
    expect(m).toBeTruthy();
    const parsedInline = JSON.parse(m![1]) as { qs: string; fresh: boolean; etag: string };
    expect(parsedInline.qs).toBe("source=t3%3Aacct1&cycle=7d&model=pool%3Agemini&nodeLimit=60");
    expect(parsedInline.fresh).toBe(true);
    expect(parsedInline.etag).toBeTruthy();
    expect(html).toContain("88.00M");
    expect(html).toContain("$42.50");
  });
});
