/**
 * Input: vitest、node:fs/os/path/sqlite/http，以及 ../server/{scannerParsers,scanner,protobuf,app,multiSource}。
 * Output: 验证 transcript.jsonl 增量追加/半行/截断回退、SQLite gen_metadata 主键尾部增量扫描、GET /api/sources?lite=1 与静态 PNG ETag/304 缓存。
 * Pos: 活跃长会话增量解析与静态/元数据快路径单元测试套件（tests/incrementalScan.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTelemetryHttpServer } from "../server/app";
import { createMultiSourceTelemetryService } from "../server/multiSource";
import { concatBytes, encodeBytesField, encodeStringField, encodeVarintField } from "../server/protobuf";
import { createTelemetryScanner } from "../server/scanner";
import { parseTranscriptJsonl, parseTranscriptJsonlIncremental } from "../server/scannerParsers";

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

afterEach(async () => {
  vi.useRealTimers();
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await new Promise<void>((r) => s.close(() => r()));
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  }
});

function makeGenBlob(input: number, cache: number, output: number, lastStepIndex: number): Uint8Array {
  const usage = concatBytes(
    encodeVarintField(2, input),
    encodeVarintField(3, output),
    encodeVarintField(5, cache),
    encodeVarintField(10, output),
  );
  const mapStep = concatBytes(encodeStringField(1, "last_step_index"), encodeStringField(2, String(lastStepIndex)));
  const inner = concatBytes(
    encodeStringField(2, "MODEL_CLAUDE_SONNET"),
    encodeBytesField(5, usage),
    encodeBytesField(13, mapStep),
    encodeStringField(21, "Claude Sonnet 4.6"),
  );
  return encodeBytesField(1, inner);
}

describe("parseTranscriptJsonlIncremental 增量尾部解析", () => {
  it("支持追加写、未封口半行安全合入与截断自动回退全量", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-inc-jsonl-"));
    tempDirs.push(dir);
    const file = path.join(dir, "transcript.jsonl");
    const fallback = "2026-12-08T01:00:00.000Z";
    const line1 = JSON.stringify({ type: "USER_INPUT", step_index: 0, created_at: "2026-12-08T01:00:01.000Z", content: "<user_request>hello world</user_request>" });
    const line2 = JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, created_at: "2026-12-08T01:00:05.000Z", input_tokens: 100, cache_read_tokens: 500, output_tokens: 40 });
    fs.writeFileSync(file, `${line1}\n${line2}\n`);

    const p1 = parseTranscriptJsonlIncremental(file, fallback, null);
    expect(p1.result.steps).toHaveLength(1);
    expect(p1.result.firstPromptPreview).toBe("hello world");

    // 1. 仅追加半行（无末尾换行），当前快照可见但游标不越界
    const line3 = JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 2, created_at: "2026-12-08T01:00:10.000Z", input_tokens: 120, cache_read_tokens: 800, output_tokens: 60 });
    const prevOffset = p1.tail!.byteOffset;
    fs.appendFileSync(file, line3);
    const p2 = parseTranscriptJsonlIncremental(file, fallback, p1.tail);
    expect(p2.result.steps).toHaveLength(2);
    expect(p2.tail!.byteOffset).toBe(prevOffset);

    // 2. 补齐换行并追加第 4 行，结果与全量解析严格一致（零重复）
    const line4 = JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 3, created_at: "2026-12-08T01:00:15.000Z", input_tokens: 150, cache_read_tokens: 900, output_tokens: 75 });
    fs.appendFileSync(file, `\n${line4}\n`);
    const p3 = parseTranscriptJsonlIncremental(file, fallback, p2.tail);
    const full = parseTranscriptJsonl(file, fallback);
    expect(p3.result.steps).toEqual(full.steps);
    expect(p3.result.maxStepIndex).toBe(full.maxStepIndex);
    expect(p3.result.latestAt).toBe(full.latestAt);

    // 3. 文件截断变小后自动回退全量解析
    fs.writeFileSync(file, `${line1}\n${line2}\n`);
    const p4 = parseTranscriptJsonlIncremental(file, fallback, p3.tail);
    expect(p4.result.steps).toHaveLength(1);
    expect(p4.result.steps[0].outputTokens).toBe(40);

    // 4. 同 inode 原地覆写且总字节变大（模拟头行改写），64B 尾部边界指纹命中失配并自动回退全量
    const line1Edited = JSON.stringify({ type: "USER_INPUT", step_index: 0, created_at: "2026-12-08T01:00:01.000Z", content: "<user_request>rewritten prompt with longer payload</user_request>" });
    fs.writeFileSync(file, `${line1Edited}\n${line2}\n`);
    const p5 = parseTranscriptJsonlIncremental(file, fallback, p4.tail);
    expect(p5.result.firstPromptPreview).toBe("rewritten prompt with longer payload");
    expect(p5.result.steps).toHaveLength(1);
  });
});

describe("createTelemetryScanner SQLite 主键尾部增量扫描", () => {
  it("活跃会话追加 gen_metadata 与 transcript 后增量结果与冷扫严格一致，截断重写自动回退", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T02:00:00.000Z"));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-inc-scan-"));
    tempDirs.push(root);
    const convId = "conv-tail-1";
    const convDir = path.join(root, "conversations");
    const logDir = path.join(root, "brain", convId, ".system_generated", "logs");
    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });

    const dbPath = path.join(convDir, `${convId}.db`);
    const jsonlPath = path.join(logDir, "transcript.jsonl");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0)");
    db.prepare("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)").run(0, makeGenBlob(100, 400, 50, 0), 1);
    db.prepare("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)").run(1, makeGenBlob(120, 600, 60, 1), 1);
    db.close();
    fs.writeFileSync(
      jsonlPath,
      [
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, created_at: "2026-12-08T02:00:01.000Z", input_tokens: 100, cache_read_tokens: 400, output_tokens: 50 }),
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 2, created_at: "2026-12-08T02:00:02.000Z", input_tokens: 120, cache_read_tokens: 600, output_tokens: 60 }),
      ].join("\n") + "\n",
    );

    const scanner = createTelemetryScanner(root, undefined, null);
    const s1 = scanner.scan(false);
    expect(s1.conversations[0].callCount).toBe(2);

    // 1. 超过 4s TTL 后追加 1 条 gen_metadata 与 1 条 transcript 行，命中增量尾部路径
    vi.advanceTimersByTime(5000);
    const db2 = new DatabaseSync(dbPath);
    db2.prepare("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)").run(2, makeGenBlob(140, 900, 80, 2), 1);
    db2.close();
    fs.appendFileSync(
      jsonlPath,
      JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 3, created_at: "2026-12-08T02:00:08.000Z", input_tokens: 140, cache_read_tokens: 900, output_tokens: 80 }) + "\n",
    );
    const s2 = scanner.scan(false);
    const fresh = createTelemetryScanner(root, undefined, null).scan(false);
    expect(s2.conversations[0].callCount).toBe(3);
    expect(s2.conversations[0].totalTokens).toBe(fresh.conversations[0].totalTokens);
    expect(s2.conversations[0].steps).toEqual(fresh.conversations[0].steps);

    // 2. 删除尾部行（maxIdx 回退）时自动回退全量读取
    vi.advanceTimersByTime(5000);
    const db3 = new DatabaseSync(dbPath);
    db3.exec("DELETE FROM gen_metadata WHERE idx >= 1");
    db3.close();
    fs.writeFileSync(
      jsonlPath,
      JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, created_at: "2026-12-08T02:00:01.000Z", input_tokens: 100, cache_read_tokens: 400, output_tokens: 50 }) + "\n",
    );
    const s3 = scanner.scan(false);
    expect(s3.conversations[0].callCount).toBe(1);
  });
});

describe("HTTP /api/sources?lite=1 与根静态 PNG ETag/304 缓存", () => {
  it("lite=1 仅返元数据不触发全历史聚合，静态 PNG 支持 max-age=86400 与 ETag 304", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-http-fast-"));
    tempDirs.push(dir);
    const staticDir = path.join(dir, "dist");
    fs.mkdirSync(staticDir, { recursive: true });
    fs.writeFileSync(path.join(staticDir, "icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const dataDir = path.join(dir, "agy");
    fs.mkdirSync(dataDir, { recursive: true });
    const svc = createMultiSourceTelemetryService(dataDir, undefined, {
      isolated: true,
      sources: [{ id: "native", label: "本机账号", kind: "native", dataDir }],
    });
    const server = createTelemetryHttpServer(svc, { staticDir });
    openServers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    const liteRes = await fetch(`${base}/api/sources?lite=1`);
    expect(liteRes.status).toBe(200);
    const liteBody = (await liteRes.json()) as { sources: Array<{ id: string; label: string }> };
    expect(liteBody.sources).toEqual([{ id: "native", label: "本机账号", kind: "native", dataDir }]);

    const png1 = await fetch(`${base}/icon.png`);
    expect(png1.status).toBe(200);
    expect(png1.headers.get("cache-control")).toBe("public, max-age=86400");
    const etag = png1.headers.get("etag");
    expect(etag).toBeTruthy();

    const png2 = await fetch(`${base}/icon.png`, { headers: { "If-None-Match": etag! } });
    expect(png2.status).toBe(304);
  });
});
