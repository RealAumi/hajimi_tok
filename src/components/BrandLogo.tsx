/**
 * Input: React HTML 属性与 public/mitok-logo.png 静态透明像素图资产。
 * Output: 导出 BrandLogo 品牌徽标组件，供主看板与重置日历顶栏复用。
 * Pos: 全局品牌视觉入口组件，统一呈现 MiTok 2D 像素蓝发少女形象（src/components/BrandLogo.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { cn } from "@/lib/utils";

/** MiTok 顶栏与页面复用的 2D 像素少女品牌徽标 */
export function BrandLogo({ className }: { className?: string }) {
  return (
    <img
      src="/mitok-logo.png"
      alt="MiTok"
      width={32}
      height={32}
      decoding="async"
      draggable={false}
      className={cn("size-7 shrink-0 select-none object-contain sm:size-8", className)}
    />
  );
}
