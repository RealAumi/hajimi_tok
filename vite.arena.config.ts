/**
 * Input: Vite 构建 API、@vitejs/plugin-react、@tailwindcss/vite、src/lib/themeCss 与环境变量 PUBLIC_PATH。
 * Output: 默认导出独立线上「Token 竞技台 & 家庭车」单页应用 Vite 构建配置，产物输出至 dist-arena/ 并原生兼容子路径 PUBLIC_PATH 托管。
 * Pos: 独立线上静态托管前端构建配置（vite.arena.config.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { buildVirtualThemeCss } from "./src/lib/themeCss";

const VIRTUAL_TAILWIND_ID = "virtual:tailwind.css";
const RESOLVED_VIRTUAL_TAILWIND_ID = "\0virtual:tailwind.css";

function virtualTailwindPlugin(): Plugin {
  return {
    name: "virtual-tailwind-arena-entry",
    resolveId(id: string) {
      return id === VIRTUAL_TAILWIND_ID ? RESOLVED_VIRTUAL_TAILWIND_ID : null;
    },
    load(id: string) {
      return id === RESOLVED_VIRTUAL_TAILWIND_ID ? buildVirtualThemeCss() : null;
    },
    closeBundle() {
      // 将 dist-arena/arena-web/index.html 提到产物根目录 dist-arena/index.html
      const outDir = path.resolve(import.meta.dirname, "dist-arena");
      const nestedHtml = path.join(outDir, "arena-web", "index.html");
      if (fs.existsSync(nestedHtml)) {
        const html = fs.readFileSync(nestedHtml, "utf8").replace(/\.\.\/assets\//g, "./assets/");
        fs.writeFileSync(path.join(outDir, "index.html"), html, "utf8");
        fs.rmSync(path.join(outDir, "arena-web"), { recursive: true, force: true });
      }
    },
  };
}

export default defineConfig({
  base: process.env.PUBLIC_PATH || "./",
  plugins: [virtualTailwindPlugin(), tailwindcss(), react()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },
  build: {
    outDir: path.resolve(import.meta.dirname, "dist-arena"),
    emptyOutDir: true,
    rollupOptions: {
      input: path.resolve(import.meta.dirname, "arena-web/index.html"),
    },
  },
});
