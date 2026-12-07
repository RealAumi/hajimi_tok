/**
 * Input: react、react-dom/client、virtual:tailwind.css 与 ArenaApp 组件。
 * Output: 挂载独立线上「MiTok Token 竞技台 & 家庭车」单页应用至 #root。
 * Pos: 独立线上静态托管前端挂载入口（src/arena/main.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import "virtual:tailwind.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ArenaApp } from "@/arena/ArenaApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ArenaApp />
  </StrictMode>
);
