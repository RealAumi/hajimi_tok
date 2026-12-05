/**
 * Input: 依赖 Vite 自带的 esbuild 打包器与 server/index.ts 服务端入口。
 * Output: 编译生成纯 Node 22 ESM 单文件产物 build/server.mjs，供 macOS 常驻服务脱离 tsx 包装层直接运行以降低常驻内存。
 * Pos: 服务端预编译构建脚本（scripts/build-server.mjs，挂载于 npm run build）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const ROOT = path.resolve(import.meta.dirname, "..");
const ENTRY = path.join(ROOT, "server", "index.ts");
const OUTFILE = path.join(ROOT, "build", "server.mjs");

fs.mkdirSync(path.dirname(OUTFILE), { recursive: true });

await build({
  entryPoints: [ENTRY],
  outfile: OUTFILE,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["node:*"],
  sourcemap: false,
  minifySyntax: true,
  logLevel: "warning",
});

const sizeKb = (fs.statSync(OUTFILE).size / 1024).toFixed(1);
console.log(`[build-server] build/server.mjs (${sizeKb} KB)`);
