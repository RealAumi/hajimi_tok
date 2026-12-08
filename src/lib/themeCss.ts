/**
 * Input: ./themePresetTokens 导出的 8 套主题令牌（Classic / Tremor / Vercel / Tokyo Night / Claude 暖陶 / Nebula 星云 / Nord 北欧 / Terminal HUD），无外部运行时依赖。
 * Output: 导出 buildVirtualThemeCss()，供 vite.config.ts 注入至 virtual:tailwind.css。
 * Pos: 零物理 .css/.scss 约束下的全局视觉引擎：组装 Tailwind v4 导入、8 套主题变量令牌、基础排版、语义化组件材质与 Tremor/Terminal 专属微调样式（src/lib/themeCss.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { CLASSIC_THEME_TOKENS_CSS, THEME_PRESET_TOKENS_CSS } from "./themePresetTokens";

/** 线上独立竞技台专用的精简虚拟样式：仅扫描竞技台与共享基础组件并只保留明/暗 Classic 令牌，剔除主看板 7 套冗余主题与无关工具类 */
export function buildArenaThemeCss(): string {
  return `
@import "tailwindcss" source(none);
@source "./src/arena";
@source "./src/components/ui/button.tsx";
@source "./src/components/ui/badge.tsx";
@source "./src/components/ui/input.tsx";
@source "./arena-web/index.html";
@custom-variant dark (&:where(.dark, .dark *));
${CLASSIC_THEME_TOKENS_CSS}
@layer base {
  html {
    background-color: var(--theme-canvas);
    color: var(--theme-text);
    font-family: "Inter", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    font-feature-settings: "cv02", "cv03", "cv04", "cv11";
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
  }
  body { background-color: var(--theme-canvas); color: var(--theme-text); }
  code, pre, kbd, .font-mono {
    font-family: "JetBrains Mono", "Geist Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }
  ::selection { background-color: var(--theme-accent-soft); color: var(--theme-accent-ink); }
}
@layer components {
  .theme-bg { background-color: var(--theme-canvas); color: var(--theme-text); }
  .theme-card {
    background-color: var(--theme-surface);
    border-color: var(--theme-border);
    box-shadow: var(--theme-shadow-card);
  }
}
`;
}

/**
 * 职责：构造包含 Tailwind v4 导入、暗色变体、8 套高辨识度整站级主题（含 Tremor 极净企业报表风）及语义化组件样式的完整样式源码。
 * 思路：1) 主题变量令牌抽离至 themePresetTokens.ts，本文件专注基础层、组件层与主题专属交互微调，确保单文件清晰可维护且远低于 800 行上限；
 *      2) Tremor 主题额外提供实体浮起胶囊 Tab 选中态与清晰表格/卡片细描边，忠实还原 Tremor Dashboard 的冷灰晴蓝 FinOps 气质。
 * 参数：无。
 * 返回值：供 @tailwindcss/vite 编译的 CSS 文本字符串。
 */
export function buildVirtualThemeCss(): string {
  return `
@import "tailwindcss";
@custom-variant dark (&:where(.dark, .dark *));
${THEME_PRESET_TOKENS_CSS}
@layer base {
  html {
    background-color: var(--theme-canvas);
    color: var(--theme-text);
    font-family: "Inter", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    font-feature-settings: "cv02", "cv03", "cv04", "cv11";
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
    text-rendering: optimizeLegibility;
  }

  body {
    background-color: var(--theme-canvas);
    color: var(--theme-text);
  }

  code, pre, kbd, .font-mono {
    font-family: "JetBrains Mono", "Geist Mono", "SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }

  :root[data-theme="terminal"] h1,
  :root[data-theme="terminal"] [data-slot="card-title"] {
    font-family: "JetBrains Mono", "Geist Mono", "SF Mono", ui-monospace, monospace;
    letter-spacing: -0.01em;
  }

  ::selection {
    background-color: var(--theme-accent-soft);
    color: var(--theme-accent-ink);
  }

  * {
    scrollbar-width: thin;
    scrollbar-color: var(--theme-scrollbar-thumb) transparent;
  }

  *::-webkit-scrollbar {
    width: 6px;
    height: 6px;
  }

  *::-webkit-scrollbar-track {
    background: transparent;
  }

  *::-webkit-scrollbar-thumb {
    border-radius: 9999px;
    background-color: var(--theme-scrollbar-thumb);
  }

  *::-webkit-scrollbar-thumb:hover {
    background-color: var(--theme-scrollbar-thumb-hover);
  }
}

@layer components {
  .theme-canvas {
    background-color: var(--theme-canvas);
    background-image: var(--theme-canvas-overlay);
    background-size: var(--theme-canvas-overlay-size);
    background-attachment: fixed;
    color: var(--theme-text);
    transition: color 180ms ease;
  }

  .theme-header {
    background-color: var(--theme-surface-header);
    border-color: var(--theme-border);
    backdrop-filter: blur(14px) saturate(150%);
    -webkit-backdrop-filter: blur(14px) saturate(150%);
  }

  @media (max-width: 639px), (hover: none) {
    .theme-header { background-color: var(--theme-canvas); backdrop-filter: none; -webkit-backdrop-filter: none; }
  }

  .theme-brand-badge {
    background-color: var(--theme-accent);
    color: var(--theme-accent-contrast);
    border-radius: var(--theme-radius-control);
  }

  .theme-account-rail {
    background-color: var(--theme-surface);
    border-color: var(--theme-border);
    border-radius: var(--theme-radius-card);
    box-shadow: var(--theme-shadow-card);
  }

  .theme-kpi-strip {
    border-radius: var(--theme-radius-card);
    transition: border-color 180ms ease, box-shadow 180ms ease, border-radius 180ms ease;
  }

  .theme-card,
  [data-slot="card"] {
    background-color: var(--theme-surface);
    border-color: var(--theme-border);
    border-radius: var(--theme-radius-card);
    box-shadow: var(--theme-shadow-card);
    color: var(--theme-text);
    transition: border-color 180ms ease, box-shadow 180ms ease, background-color 220ms ease, border-radius 180ms ease;
  }

  .theme-kpi-card {
    position: relative;
  }

  .theme-kpi-card:hover {
    border-color: var(--theme-border-strong);
    box-shadow: var(--theme-shadow-card-hover);
  }

  .theme-surface-solid,
  .theme-popover-surface {
    background-color: var(--theme-surface-solid);
    border-color: var(--theme-border);
    border-radius: var(--theme-radius-card);
    color: var(--theme-text);
    box-shadow: var(--theme-shadow-popover);
  }

  .theme-accent-pill {
    background-color: var(--theme-accent-soft);
    border-color: var(--theme-accent-border);
    color: var(--theme-accent-ink);
  }

  .theme-accent-text {
    color: var(--theme-accent-ink);
  }

  .theme-accent-icon {
    color: var(--theme-accent);
  }

  .theme-text {
    color: var(--theme-text);
  }

  .theme-text-secondary {
    color: var(--theme-text-secondary);
  }

  .theme-text-muted {
    color: var(--theme-text-muted);
  }

  [data-slot="tabs-list"] {
    background-color: var(--theme-surface-muted);
    border: 1px solid var(--theme-border);
    border-radius: var(--theme-radius-control);
    color: var(--theme-text-muted);
  }

  [data-slot="tabs-trigger"] {
    border-radius: calc(var(--theme-radius-control) - 2px);
    color: var(--theme-text-muted);
  }

  [data-slot="tabs-trigger"]:hover {
    color: var(--theme-text);
  }

  [data-slot="tabs-trigger"][data-state="active"] {
    background-color: var(--theme-accent-soft);
    color: var(--theme-accent-ink);
    border-color: var(--theme-accent-border);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
  }

  [data-slot="select-trigger"],
  [data-slot="button"][data-variant="outline"] {
    background-color: var(--theme-surface-solid);
    border-color: var(--theme-border);
    border-radius: var(--theme-radius-control);
    color: var(--theme-text);
  }

  [data-slot="select-trigger"]:hover,
  [data-slot="button"][data-variant="outline"]:hover {
    border-color: var(--theme-border-strong);
    background-color: var(--theme-surface-elevated);
  }

  [data-slot="select-content"],
  [data-slot="dialog-content"] {
    background-color: var(--theme-surface-solid);
    border-color: var(--theme-border);
    border-radius: var(--theme-radius-card);
    color: var(--theme-text);
    box-shadow: var(--theme-shadow-popover);
  }

  [data-slot="input"] {
    background-color: var(--theme-surface-solid);
    border-color: var(--theme-border);
    border-radius: var(--theme-radius-control);
    color: var(--theme-text);
  }

  [data-slot="input"]:focus-visible {
    border-color: var(--theme-accent);
    box-shadow: 0 0 0 2px var(--theme-accent-soft);
  }

  [data-slot="table-row"] {
    border-color: var(--theme-border);
  }

  [data-slot="table-row"]:hover {
    background-color: var(--theme-row-hover);
  }

  [data-slot="badge"][data-variant="secondary"] {
    background-color: var(--theme-surface-elevated);
    color: var(--theme-text-secondary);
  }

  :root[data-theme="tremor"] [data-slot="table-header"] {
    background-color: var(--theme-surface-muted);
  }

  .mitok-logo-hit-1 {
    animation: mitok-hit-1 360ms cubic-bezier(0.22, 1.4, 0.36, 1);
  }

  .mitok-logo-hit-2 {
    animation: mitok-hit-2 420ms cubic-bezier(0.22, 1.45, 0.36, 1);
  }

  .mitok-logo-hit-3 {
    animation: mitok-hit-3 620ms cubic-bezier(0.22, 1.35, 0.36, 1);
  }

  .mitok-spark {
    animation: mitok-spark-burst 640ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
  }

  .mitok-fortune-in {
    animation: mitok-fortune-pop 220ms cubic-bezier(0.16, 1, 0.3, 1);
  }
}

/* Tremor 专属非分层微调：覆盖 Tailwind v4 @layer utilities 中的默认激活态，同时通过 --tw-shadow 保留键盘 focus-visible ring */
:root[data-theme="tremor"] [data-slot="tabs-trigger"][data-state="active"] {
  background-color: var(--theme-surface-solid);
  color: var(--theme-text);
  border-color: var(--theme-border);
  --tw-shadow: 0 1px 2px 0 rgba(17, 24, 39, 0.08);
}

:root.dark[data-theme="tremor"] [data-slot="tabs-trigger"][data-state="active"] {
  background-color: var(--theme-surface-elevated);
  color: var(--theme-text);
  border-color: var(--theme-border-strong);
  --tw-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.36);
}

:root[data-theme="tremor"] [data-slot="card-title"] {
  letter-spacing: -0.015em;
}

@keyframes mitok-hit-1 {
  0% { transform: scale(1) rotate(0deg); }
  35% { transform: scale(1.13) rotate(-10deg); }
  72% { transform: scale(0.96) rotate(4deg); }
  100% { transform: scale(1) rotate(0deg); }
}

@keyframes mitok-hit-2 {
  0% { transform: translateY(0) scale(1) rotate(0deg); }
  32% { transform: translateY(-4px) scale(1.18) rotate(12deg); }
  68% { transform: translateY(1px) scale(0.95) rotate(-5deg); }
  100% { transform: translateY(0) scale(1) rotate(0deg); }
}

@keyframes mitok-hit-3 {
  0% { transform: translateY(0) scale(1) rotate(0deg); }
  30% { transform: translateY(-6px) scale(1.24) rotate(-14deg); }
  62% { transform: translateY(-3px) scale(1.12) rotate(360deg); }
  84% { transform: translateY(1px) scale(0.97) rotate(360deg); }
  100% { transform: translateY(0) scale(1) rotate(360deg); }
}

@keyframes mitok-spark-burst {
  0% { opacity: 1; transform: translate(-50%, -50%) scale(0.45); }
  45% { opacity: 1; transform: translate(calc(-50% + var(--sx)), calc(-50% + var(--sy))) scale(1.08); }
  100% { opacity: 0; transform: translate(calc(-50% + var(--sx) * 1.25), calc(-50% + var(--sy) * 1.25 - 4px)) scale(0.35); }
}

@keyframes mitok-fortune-pop {
  0% { opacity: 0; transform: translateY(-4px) scale(0.96); }
  100% { opacity: 1; transform: translateY(0) scale(1); }
}

@media (prefers-reduced-motion: reduce) {
  .mitok-logo-hit-1,
  .mitok-logo-hit-2,
  .mitok-logo-hit-3,
  .mitok-spark,
  .mitok-fortune-in {
    animation: none;
  }
}
`;
}
