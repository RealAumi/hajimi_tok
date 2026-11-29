/**
 * Input: React 状态/引用/副作用钩子、lucide-react 线性图标、@/lib/brandBlessings 30 句吉祥话洗牌抽签与 public/mitok-logo.png。
 * Output: 导出 BrandLogo 可互动品牌徽标组件，支持 1/2/3 连击渐进反馈与三连击隐藏吉祥话彩蛋气泡。
 * Pos: 全局品牌视觉与轻互动彩蛋入口，复用于主看板与重置日历顶栏（src/components/BrandLogo.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { RefreshCw, X } from "lucide-react";
import { drawNextBlessing, type BlessingDeckState } from "@/lib/brandBlessings";
import { cn } from "@/lib/utils";

interface SparkParticle {
  id: number; // 粒子唯一键
  sx: number; // X 方向迸发偏移（px）
  sy: number; // Y 方向迸发偏移（px）
  color: string; // 像素四芒星主色
  size: number; // 像素星尺寸（px）
}

interface ActiveFortune {
  text: string; // 当前展示的吉祥话正文
  index: number; // 1..30 序号
  total: number; // 总句数（30）
  nonce: number; // 切换动画键
}

const COMBO_RESET_MS = 1800; // 1 击 / 2 击等待连点的窗口时长
const SPARK_TTL_MS = 680; // 星花粒子存活时长

const SPARK_SETS: Record<1 | 2 | 3, ReadonlyArray<Omit<SparkParticle, "id">>> = {
  1: [{ sx: 14, sy: -14, color: "#38bdf8", size: 10 }],
  2: [
    { sx: -16, sy: -14, color: "#4285f4", size: 10 },
    { sx: 16, sy: -16, color: "#fbbc05", size: 11 },
  ],
  3: [
    { sx: -22, sy: -14, color: "#4285f4", size: 12 },
    { sx: 0, sy: -24, color: "#38bdf8", size: 13 },
    { sx: 22, sy: -14, color: "#34a853", size: 12 },
    { sx: -20, sy: 10, color: "#fbbc05", size: 10 },
    { sx: 20, sy: 10, color: "#ea4335", size: 10 },
    { sx: 0, sy: 20, color: "#a855f7", size: 10 },
  ],
};

/** 极简内联 2D 像素四芒星图标（零 emoji） */
function PixelStarSvg({ color, size }: { color: string; size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 8 8" aria-hidden="true" shapeRendering="crispEdges">
      <rect x="3" y="0" width="2" height="8" fill={color} />
      <rect x="0" y="3" width="8" height="2" fill={color} />
      <rect x="2" y="2" width="4" height="4" fill={color} />
      <rect x="3" y="3" width="2" height="2" fill="#ffffff" fillOpacity="0.85" />
    </svg>
  );
}

/**
 * 职责：渲染 MiTok 2D 像素蓝发少女徽标；点击 1/2/3 下呈现渐进弹跳与像素星花，第 3 下触发 30 句随机不重复吉祥话彩蛋。
 * 参数：className — 可选图标尺寸覆写类名。
 * 返回值：带互动气泡的品牌徽标节点。
 */
export function BrandLogo({ className }: { className?: string }) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const comboRef = useRef<number>(0);
  const comboTimerRef = useRef<number | null>(null);
  const sparkTimerRef = useRef<number | null>(null);
  const seqRef = useRef<number>(0);
  const deckRef = useRef<BlessingDeckState | null>(null);

  const [hitVisual, setHitVisual] = useState<{ stage: 0 | 1 | 2 | 3; nonce: number }>({ stage: 0, nonce: 0 });
  const [sparks, setSparks] = useState<SparkParticle[]>([]);
  const [fortune, setFortune] = useState<ActiveFortune | null>(null);

  // 0. 组件卸载时清理计时器
  useEffect(() => {
    return () => {
      if (comboTimerRef.current !== null) window.clearTimeout(comboTimerRef.current);
      if (sparkTimerRef.current !== null) window.clearTimeout(sparkTimerRef.current);
    };
  }, []);

  // 0.1. 气泡打开时支持点击外部或按 Esc 优雅关闭
  useEffect(() => {
    if (!fortune) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setFortune(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setFortune(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [fortune]);

  const emitSparks = useCallback((stage: 1 | 2 | 3) => {
    const baseId = ++seqRef.current * 10;
    const nextSparks = SPARK_SETS[stage].map((spec, idx) => ({ ...spec, id: baseId + idx }));
    setSparks(nextSparks);
    if (sparkTimerRef.current !== null) window.clearTimeout(sparkTimerRef.current);
    sparkTimerRef.current = window.setTimeout(() => {
      setSparks([]);
      sparkTimerRef.current = null;
    }, SPARK_TTL_MS);
  }, []);

  const revealNextFortune = useCallback(() => {
    const drawn = drawNextBlessing(deckRef.current);
    deckRef.current = drawn.nextState;
    setFortune({
      text: drawn.text,
      index: drawn.index,
      total: drawn.total,
      nonce: ++seqRef.current,
    });
  }, []);

  const handleLogoClick = useCallback(() => {
    if (comboTimerRef.current !== null) {
      window.clearTimeout(comboTimerRef.current);
      comboTimerRef.current = null;
    }

    const nextStage = ((comboRef.current % 3) + 1) as 1 | 2 | 3;
    const nonce = ++seqRef.current;
    setHitVisual({ stage: nextStage, nonce });
    emitSparks(nextStage);

    if (nextStage < 3) {
      comboRef.current = nextStage;
      comboTimerRef.current = window.setTimeout(() => {
        comboRef.current = 0;
        comboTimerRef.current = null;
      }, COMBO_RESET_MS);
      return;
    }

    // 第 3 击：重置连击计数并抽取一条新吉祥话
    comboRef.current = 0;
    revealNextFortune();
  }, [emitSparks, revealNextFortune]);

  const animClass =
    hitVisual.stage === 1
      ? "mitok-logo-hit-1"
      : hitVisual.stage === 2
        ? "mitok-logo-hit-2"
        : hitVisual.stage === 3
          ? "mitok-logo-hit-3"
          : "";

  return (
    <div ref={rootRef} className="relative flex shrink-0 items-center">
      <button
        type="button"
        onClick={handleLogoClick}
        aria-label="MiTok 徽标，连点三下触发祝福彩蛋"
        aria-expanded={fortune !== null}
        title="MiTok"
        className="group relative flex shrink-0 cursor-pointer items-center justify-center rounded-lg p-0 outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-accent)]"
      >
        <img
          key={hitVisual.nonce}
          src="/mitok-logo.png"
          alt="MiTok"
          width={32}
          height={32}
          decoding="async"
          draggable={false}
          className={cn(
            "size-7 shrink-0 select-none object-contain transition-transform duration-150 group-hover:scale-105 sm:size-8",
            animClass,
            className
          )}
        />
        {sparks.length > 0 && (
          <span className="pointer-events-none absolute inset-0 overflow-visible" aria-hidden="true">
            {sparks.map((s) => (
              <span
                key={s.id}
                className="mitok-spark absolute top-1/2 left-1/2"
                style={{ "--sx": `${s.sx}px`, "--sy": `${s.sy}px` } as CSSProperties}
              >
                <PixelStarSvg color={s.color} size={s.size} />
              </span>
            ))}
          </span>
        )}
      </button>

      {fortune && (
        <div
          role="status"
          aria-live="polite"
          data-slot="mitok-blessing-popover"
          className="theme-popover-surface mitok-fortune-in absolute top-full left-0 z-50 mt-2 w-[268px] max-w-[calc(100vw-24px)] rounded-xl border p-3"
        >
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <PixelStarSvg color="#38bdf8" size={12} />
              <span className="text-[11px] font-semibold tracking-tight text-[var(--theme-text)]">
                MiTok 彩蛋
              </span>
              <span className="font-mono text-[10px] tabular-nums text-[var(--theme-text-muted)]">
                {String(fortune.index).padStart(2, "0")}/{fortune.total}
              </span>
            </div>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => {
                  emitSparks(3);
                  revealNextFortune();
                }}
                aria-label="换一句吉祥话"
                title="换一句"
                className="flex size-6 cursor-pointer items-center justify-center rounded-md text-[var(--theme-text-muted)] transition-colors hover:bg-[var(--theme-surface-elevated)] hover:text-[var(--theme-text)]"
              >
                <RefreshCw className="size-3.5" strokeWidth={1.9} />
              </button>
              <button
                type="button"
                onClick={() => setFortune(null)}
                aria-label="关闭彩蛋提示"
                title="关闭"
                className="flex size-6 cursor-pointer items-center justify-center rounded-md text-[var(--theme-text-muted)] transition-colors hover:bg-[var(--theme-surface-elevated)] hover:text-[var(--theme-text)]"
              >
                <X className="size-3.5" strokeWidth={1.9} />
              </button>
            </div>
          </div>
          <p
            key={fortune.nonce}
            className="text-[13px] leading-relaxed font-medium text-[var(--theme-text)]"
          >
            {fortune.text}
          </p>
        </div>
      )}
    </div>
  );
}
