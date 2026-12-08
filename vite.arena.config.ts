/**
 * Input: Vite 构建 API、@vitejs/plugin-react、@tailwindcss/vite、src/lib/themeCss、public/ MiTok 像素 IP 资产与环境变量 PUBLIC_PATH。
 * Output: 默认导出独立线上「Token 竞技台 & 家庭车」单页应用 Vite 构建配置，内联虚拟样式与 Base64 像素 IP 图（兼容单文件 HTML 托管与子路径 PUBLIC_PATH），产物输出至 dist-arena/。
 * Pos: 独立线上静态托管前端构建配置（vite.arena.config.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { buildArenaThemeCss } from "./src/lib/themeCss";

const VIRTUAL_TAILWIND_ID = "virtual:tailwind.css";
const RESOLVED_VIRTUAL_TAILWIND_ID = "\0virtual:tailwind.css";
const VIRTUAL_ASSETS_ID = "virtual:arena-assets";
const RESOLVED_VIRTUAL_ASSETS_ID = "\0virtual:arena-assets";

function loadPublicPngDataUri(filename: string): string {
  const buf = fs.readFileSync(path.resolve(import.meta.dirname, "public", filename));
  return `data:image/png;base64,${buf.toString("base64")}`;
}

function virtualArenaPlugin(): Plugin {
  return {
    name: "virtual-arena-entry",
    resolveId(id: string) {
      if (id === VIRTUAL_TAILWIND_ID) return RESOLVED_VIRTUAL_TAILWIND_ID;
      if (id === VIRTUAL_ASSETS_ID) return RESOLVED_VIRTUAL_ASSETS_ID;
      return null;
    },
    load(id: string) {
      if (id === RESOLVED_VIRTUAL_TAILWIND_ID) return buildArenaThemeCss();
      if (id === RESOLVED_VIRTUAL_ASSETS_ID) {
        // 直接把领奖台 128px 像素 IP 图内联为 Base64，logo 复用 <head> 中同一 favicon data URI 避免双份打包
        const podium = {
          1: { light: loadPublicPngDataUri("mitok-logo-3b.png"), dark: loadPublicPngDataUri("mitok-logo-3b-dark.png") },
          2: { light: loadPublicPngDataUri("mitok-logo-2b.png"), dark: loadPublicPngDataUri("mitok-logo-2b-dark.png") },
          3: { light: loadPublicPngDataUri("mitok-logo-1_5b.png"), dark: loadPublicPngDataUri("mitok-logo-1_5b-dark.png") },
        };
        return `export const ARENA_LOGO_SRC = (typeof document !== "undefined" && document.getElementById("mitok-arena-icon")?.getAttribute("href")) || "";\nexport const PODIUM_AVATARS = ${JSON.stringify(podium)};\n`;
      }
      return null;
    },
    transformIndexHtml(html: string) {
      const iconUri = loadPublicPngDataUri("mitok-arena-logo.png");
      let preconnectTag = "";
      try {
        const rawUrl = (process.env.VITE_SUPABASE_URL || "").trim();
        if (rawUrl) {
          const origin = new URL(rawUrl).origin;
          preconnectTag = `    <link rel="preconnect" href="${origin}" crossorigin />\n`;
        }
      } catch { /* ignore invalid env url */ }
      return html.replace(
        "</head>",
        `${preconnectTag}    <link id="mitok-arena-icon" rel="icon" type="image/png" href="${iconUri}" />\n  </head>`
      );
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
  publicDir: false,
  plugins: [virtualArenaPlugin(), tailwindcss(), react()],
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
