/**
 * Input: React 钩子、StepUsageRecord 类型、@/lib/format 与 @/lib/cacheTtl 工具、@/lib/models、@/lib/modelStyle、SvgChartPrimitives 共享绘图原语与 lucide-react 图标。
 * Output: 导出 ConversationCacheRateChart 触摸友好单步缓存率折线图组件（支持多模型分相带/切模标记、TTL 失效标注与超长会话滑块缩放）。
 * Pos: 单会话详情弹窗内的单步缓存率分析子图表组件（src/components/ConversationCacheRateChart.tsx）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Percent } from "lucide-react";
import type { StepUsageRecord } from "@/types/telemetry";
import {
  buildStepCacheRateSeries,
  computeAdaptivePercentBounds,
  formatDateTime,
  formatPercent,
  formatTokens,
  formatUsd,
} from "@/lib/format";
import {
  analyzeStepCacheTtl,
  formatCompactGap,
  isCacheMissStatus,
  type StepCacheTtlAnnotation,
} from "@/lib/cacheTtl";
import { stripModelBrandPrefix } from "@/lib/models";
import { ensureDistinctColors, resolveModelStyle } from "@/lib/modelStyle";
import {
  buildAreaPath,
  buildLinePath,
  ChartFloatingTooltip,
  computeUniformTickIndices,
  formatPercentTick,
  resolveHoverIndexFromClientX,
  SvgAreaGradients,
  SvgCrosshair,
  SvgGridAxes,
  useContainerWidth,
} from "@/components/SvgChartPrimitives";

const STEP_CHART_HEIGHT = 86;
const STEP_PAD_LEFT = 42;
const STEP_PAD_RIGHT = 12;
const STEP_PAD_TOP = 10;
const STEP_PAD_BOTTOM = 20;

export const ConversationCacheRateChart = memo(function ConversationCacheRateChart({
  steps,
  annotations,
  ttlSummary,
  overallCacheHitRate,
  onSelectCallIndex,
}: {
  steps: StepUsageRecord[];
  annotations: StepCacheTtlAnnotation[];
  ttlSummary: ReturnType<typeof analyzeStepCacheTtl>["summary"];
  overallCacheHitRate: number;
  onSelectCallIndex: (callIndex: number) => void;
}) {
  const { containerRef, svgWidth } = useContainerWidth(true, 560);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const hoverRafRef = useRef<number | null>(null);
  const pendingHoverRef = useRef<number | null>(null);
  const scheduleHover = useCallback((idx: number | null) => {
    pendingHoverRef.current = idx;
    if (hoverRafRef.current !== null) return;
    hoverRafRef.current = window.requestAnimationFrame(() => {
      hoverRafRef.current = null;
      setHoveredIdx(pendingHoverRef.current);
    });
  }, []);
  useEffect(() => () => { if (hoverRafRef.current !== null) window.cancelAnimationFrame(hoverRafRef.current); }, []);
  const [startIdx, setStartIdx] = useState(0);

  const chart = useMemo(() => {
    const { points: allPoints } = buildStepCacheRateSeries(steps);
    const totalCount = allPoints.length;
    const minSpan = Math.min(20, totalCount);
    const maxStart = Math.max(0, totalCount - minSpan);
    const clampedStart = Math.min(Math.max(0, startIdx), maxStart);
    const points = allPoints.slice(clampedStart);
    let minRate = 1;
    let maxRate = 0;
    for (const p of points) {
      if (p.stepRate < minRate) minRate = p.stepRate;
      if (p.stepRate > maxRate) maxRate = p.stepRate;
    }
    if (points.length === 0) minRate = 0;

    const stepAnnMap = new Map<string, StepCacheTtlAnnotation>();
    let shortMissCount = 0;
    steps.forEach((s, i) => {
      const ann = annotations[i];
      if (ann?.status === "short-miss") shortMissCount += 1;
      stepAnnMap.set(`${s.callIndex}-${s.stepIndex}`, ann);
    });
    const allPercents = points.flatMap((p) => [p.stepRate * 100, p.cumulativeRate * 100]);
    const { minY, maxY } = computeAdaptivePercentBounds(allPercents);
    const ySpan = Math.max(1, maxY - minY);
    const plotW = Math.max(80, svgWidth - STEP_PAD_LEFT - STEP_PAD_RIGHT);
    const plotH = STEP_CHART_HEIGHT - STEP_PAD_TOP - STEP_PAD_BOTTOM;

    const toX = (i: number) =>
      points.length <= 1
        ? STEP_PAD_LEFT + plotW / 2
        : STEP_PAD_LEFT + (i / (points.length - 1)) * plotW;
    const toY = (rate: number) =>
      STEP_PAD_TOP + plotH - Math.min(1, Math.max(0, (rate * 100 - minY) / ySpan)) * plotH;

    // 0. 按首次出现顺序归并模型家族并分配防撞色，供多模型/Orchestrator 分相带与分段线着色
    const famMap = new Map<
      string,
      { familyKey: string; shortLabel: string; color: string; count: number; input: number; cache: number }
    >();
    points.forEach((p, idx) => {
      const st = resolveModelStyle(p.step.modelName, idx);
      const cur = famMap.get(st.familyKey);
      if (cur) { cur.count += 1; cur.input += p.step.inputTokens; cur.cache += p.step.cacheReadTokens; }
      else famMap.set(st.familyKey, { familyKey: st.familyKey, shortLabel: st.shortLabel, color: st.color, count: 1, input: p.step.inputTokens, cache: p.step.cacheReadTokens });
    });
    const modelLegend = ensureDistinctColors([...famMap.values()]);
    const colorByFamily = new Map(modelLegend.map((m) => [m.familyKey, m.color]));
    const hasMultiModel = modelLegend.length > 1;

    const plotted = points.map((p, idx) => {
      const modelStyle = resolveModelStyle(p.step.modelName, idx);
      return {
        ...p, x: toX(idx), stepY: toY(p.stepRate), cumY: toY(p.cumulativeRate), modelStyle,
        modelColor: colorByFamily.get(modelStyle.familyKey) ?? modelStyle.color,
        ttl: stepAnnMap.get(`${p.step.callIndex}-${p.step.stepIndex}`) ?? { gapMs: null, modelSwitched: false, status: "normal" as const },
      };
    });

    const stepPts = plotted.map((p) => ({ x: p.x, y: p.stepY }));
    const cumPts = plotted.map((p) => ({ x: p.x, y: p.cumY }));

    // 1. 多模型会话拆分为连续同模型区段（背景相带 + 独立色折线）与切模过渡桥
    const modelRuns: Array<{ key: string; color: string; x1: number; x2: number; lineD: string }> = [];
    const switchBridges: Array<{ key: string; x1: number; y1: number; x2: number; y2: number }> = [];
    if (hasMultiModel && plotted.length > 0) {
      const plotRight = STEP_PAD_LEFT + plotW;
      let runStart = 0;
      for (let i = 1; i <= plotted.length; i++) {
        const isEnd = i === plotted.length;
        const switched = !isEnd && plotted[i].modelStyle.familyKey !== plotted[runStart].modelStyle.familyKey;
        if (isEnd || switched) {
          const first = plotted[runStart], last = plotted[i - 1];
          const prev = runStart > 0 ? plotted[runStart - 1] : null, next = !isEnd ? plotted[i] : null;
          const x1 = prev ? (prev.x + first.x) / 2 : STEP_PAD_LEFT;
          const x2 = next ? (last.x + next.x) / 2 : plotRight;
          const runPts = plotted.slice(runStart, i).map((pt) => ({ x: pt.x, y: pt.stepY }));
          modelRuns.push({
            key: `${first.modelStyle.familyKey}-${runStart}`, color: first.modelColor,
            x1: Math.max(STEP_PAD_LEFT, x1), x2: Math.min(plotRight, x2),
            lineD: runPts.length >= 2 ? buildLinePath(runPts) : "",
          });
          if (switched && next) switchBridges.push({ key: `sw-${i}`, x1: last.x, y1: last.stepY, x2: next.x, y2: next.stepY });
          runStart = i;
        }
      }
    }

    return {
      plotted, totalCount, clampedStart, maxStart,
      sliceFirstCall: plotted[0] ? plotted[0].step.callIndex + 1 : 0,
      sliceLastCall: plotted[plotted.length - 1] ? plotted[plotted.length - 1].step.callIndex + 1 : 0,
      modelLegend, hasMultiModel, modelRuns, switchBridges, switchCount: switchBridges.length,
      minRate, maxRate, minY, ySpan, plotW, plotH, shortMissCount,
      stepLineD: buildLinePath(stepPts), stepAreaD: buildAreaPath(stepPts, STEP_PAD_TOP + plotH), cumLineD: buildLinePath(cumPts),
      tickIndices: computeUniformTickIndices(plotted.length, plotW < 360 ? 3 : 6),
    };
  }, [steps, annotations, svgWidth, startIdx]);

  const totalMissCount = ttlSummary.expiredCount + chart.shortMissCount;

  const active =
    hoveredIdx !== null && hoveredIdx >= 0 && hoveredIdx < chart.plotted.length
      ? chart.plotted[hoveredIdx]
      : null;
  const dotRadius = chart.plotted.length <= 40 ? 2.8 : chart.plotted.length <= 100 ? 2.1 : 1.4;

  return (
    <div className="min-w-0 shrink-0 rounded-lg border border-[var(--theme-border)] bg-[var(--theme-surface-muted)]/60 px-3 py-2">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px]">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Percent className="size-3.5 shrink-0 text-emerald-500" />
          <span className="font-semibold text-[var(--theme-text)]">单步缓存率</span>
          <span className="font-mono text-[10px] text-[var(--theme-text-muted)] tabular-nums">
            均 {formatPercent(overallCacheHitRate)} · {formatPercent(chart.minRate)}~
            {formatPercent(chart.maxRate)}
          </span>
          {(ttlSummary.sampleCount > 0 || chart.shortMissCount > 0) && (
            <span className="rounded bg-[var(--theme-surface-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--theme-text-secondary)] tabular-nums">
              {ttlSummary.maxKeptGapMs !== null ? `保活<=${formatCompactGap(ttlSummary.maxKeptGapMs)}` : "暂无保活"}
              {totalMissCount > 0
                ? ttlSummary.expiredCount > 0
                  ? ` · 失效 ${totalMissCount} 次(中位 ${formatCompactGap(ttlSummary.medianExpiredGapMs ?? ttlSummary.minExpiredGapMs)}${chart.shortMissCount > 0 ? ` · 含短间隔 ${chart.shortMissCount}` : ""})`
                  : ` · 短间隔失效 ${chart.shortMissCount} 次`
                : ""}
            </span>
          )}
        </div>
        <div className="hidden items-center gap-3 text-[10px] text-[var(--theme-text-muted)] sm:flex">
          {!chart.hasMultiModel && (
            <span className="inline-flex items-center gap-1">
              <span className="inline-block h-0.5 w-3 rounded-full bg-emerald-500" />
              当步
            </span>
          )}
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-0.5 w-3 border-t-2 border-dashed border-sky-500" />
            累计
          </span>
          {totalMissCount > 0 && (
            <span className="inline-flex items-center gap-1 text-rose-600 dark:text-rose-400">
              <span className="inline-block size-2 rounded-full bg-rose-500" />
              失效
            </span>
          )}
        </div>
      </div>

      {/* 多模型/Orchestrator 分模型图例与切模次数（移动端与桌面端始终可见，直接解释各区段与切模掉缓存） */}
      {chart.hasMultiModel && (
        <div className="mb-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10.5px] tabular-nums">
          {chart.modelLegend.map((m) => {
            const pSum = m.input + m.cache;
            const rate = pSum > 0 ? m.cache / pSum : 0;
            return (
              <span
                key={m.familyKey}
                className="inline-flex items-center gap-1 text-[var(--theme-text-secondary)]"
              >
                <span
                  className="inline-block size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: m.color }}
                />
                <span className="font-medium text-[var(--theme-text)]">{m.shortLabel}</span>
                <span className="font-mono text-[10px] text-[var(--theme-text-muted)]">
                  {m.count}轮{pSum > 0 ? ` · ${formatPercent(rate)}` : ""}
                </span>
              </span>
            );
          })}
          {chart.switchCount > 0 && (
            <span className="inline-flex items-center gap-1 rounded bg-amber-500/12 px-1.5 py-0.2 font-mono text-[10px] font-medium text-amber-700 dark:bg-amber-500/20 dark:text-amber-300">
              <span className="inline-block h-2.5 w-0 border-l border-dashed border-amber-500" />
              切模 {chart.switchCount} 次
            </span>
          )}
        </div>
      )}

      <div
        ref={containerRef}
        className="relative w-full touch-pan-y select-none"
        onPointerMove={(e) => {
          if (e.pointerType === "touch" && e.buttons === 0) return;
          scheduleHover(
            resolveHoverIndexFromClientX(e.clientX, e.currentTarget, STEP_PAD_LEFT, chart.plotW, chart.plotted.length)
          );
        }}
        onPointerDown={(e) => {
          const idx = resolveHoverIndexFromClientX(
            e.clientX,
            e.currentTarget,
            STEP_PAD_LEFT,
            chart.plotW,
            chart.plotted.length
          );
          scheduleHover(idx);
          if (idx !== null && chart.plotted[idx]) {
            onSelectCallIndex(chart.plotted[idx].step.callIndex);
          }
        }}
        onPointerLeave={(e) => {
          if (e.pointerType === "mouse") scheduleHover(null);
        }}
      >
        <svg
          width={svgWidth}
          height={STEP_CHART_HEIGHT}
          viewBox={`0 0 ${svgWidth} ${STEP_CHART_HEIGHT}`}
          role="img"
          aria-label="当前会话逐轮缓存命中率变化折线图"
          className="block w-full max-w-full cursor-crosshair overflow-hidden"
        >
          {!chart.hasMultiModel && (
            <SvgAreaGradients
              items={[{ id: "conv-detail-cache-grad", color: "#10b981", topOpacity: 0.2 }]}
            />
          )}

          {chart.hasMultiModel &&
            chart.modelRuns.map((run) => (
              <rect
                key={`band-${run.key}`}
                x={run.x1}
                y={STEP_PAD_TOP}
                width={Math.max(0, run.x2 - run.x1)}
                height={chart.plotH}
                fill={run.color}
                fillOpacity={0.09}
              />
            ))}

          <SvgGridAxes
            padLeft={STEP_PAD_LEFT}
            padRight={STEP_PAD_RIGHT}
            padTop={STEP_PAD_TOP}
            plotH={chart.plotH}
            svgWidth={svgWidth}
            formatLeftLabel={(ratio) => formatPercentTick(chart.minY + chart.ySpan * ratio)}
          />

          {chart.hasMultiModel && chart.switchBridges.map((sw) => (
            <line key={`div-${sw.key}`} x1={sw.x2} y1={STEP_PAD_TOP} x2={sw.x2} y2={STEP_PAD_TOP + chart.plotH} stroke="#f59e0b" strokeOpacity={0.55} strokeWidth={1} strokeDasharray="2 2" />
          ))}

          {chart.tickIndices.map((idx, pos) => {
            const pt = chart.plotted[idx];
            if (!pt) return null;
            const anchor =
              chart.tickIndices.length === 1
                ? "middle"
                : pos === 0
                  ? "start"
                  : pos === chart.tickIndices.length - 1
                    ? "end"
                    : "middle";
            return (
              <text
                key={`${pt.step.callIndex}-${pt.step.stepIndex}`}
                x={pt.x}
                y={STEP_CHART_HEIGHT - 4}
                textAnchor={anchor}
                className="fill-slate-400 font-mono text-[10px] dark:fill-slate-500"
              >
                #{pt.step.callIndex + 1}
              </text>
            );
          })}

          {!chart.hasMultiModel && chart.stepAreaD && (
            <path d={chart.stepAreaD} fill="url(#conv-detail-cache-grad)" />
          )}
          {chart.cumLineD && (
            <path
              d={chart.cumLineD}
              fill="none"
              stroke="#0ea5e9"
              strokeWidth={1.3}
              strokeDasharray="3 3"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}
          {chart.hasMultiModel ? (
            <>
              {chart.switchBridges.map((sw) => (
                <line key={`bridge-${sw.key}`} x1={sw.x1} y1={sw.y1} x2={sw.x2} y2={sw.y2} stroke="#94a3b8" strokeOpacity={0.45} strokeWidth={1.1} strokeDasharray="2 2" />
              ))}
              {chart.modelRuns.map((run) =>
                run.lineD ? <path key={`line-${run.key}`} d={run.lineD} fill="none" stroke={run.color} strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" /> : null
              )}
            </>
          ) : (
            chart.stepLineD && <path d={chart.stepLineD} fill="none" stroke="#10b981" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" />
          )}

          {active && <SvgCrosshair x={active.x} padTop={STEP_PAD_TOP} plotH={chart.plotH} />}

          {chart.plotted.map((pt, idx) => {
            const isHovered = hoveredIdx === idx;
            const isExpired = isCacheMissStatus(pt.ttl.status);
            const isCompacted = pt.ttl.status === "compacted";
            const isModelSwitch = pt.ttl.status === "model-switch";
            // 点数超过 80 时仅渲染异常/切模/悬停点，消除 500+ 轮会话 1,000+ SVG circle 悬停重排卡顿
            if (chart.plotted.length > 80 && !isHovered && !isExpired && !isCompacted && !isModelSwitch) {
              return null;
            }
            const dotColor = isExpired
              ? "#f43f5e"
              : isCompacted
                ? "#8b5cf6"
                : isModelSwitch && !chart.hasMultiModel
                  ? "#f59e0b"
                  : chart.hasMultiModel
                    ? pt.modelColor
                    : "#10b981";
            return (
              <g key={`${pt.step.callIndex}-${pt.step.stepIndex}`}>
                {(isHovered || isExpired || isCompacted || isModelSwitch) && (
                  <circle
                    cx={pt.x}
                    cy={pt.stepY}
                    r={isHovered ? 6 : 4.8}
                    fill={isModelSwitch && !isExpired && !isCompacted ? "#f59e0b" : dotColor}
                    fillOpacity={isHovered ? 0.24 : 0.22}
                  />
                )}
                <circle
                  cx={pt.x}
                  cy={pt.stepY}
                  r={isHovered ? 3.8 : isExpired || isCompacted || isModelSwitch ? Math.max(dotRadius, 2.8) : dotRadius}
                  fill={dotColor}
                  className="stroke-white stroke-[1.1] dark:stroke-slate-950"
                />
              </g>
            );
          })}
        </svg>

        {active && (
          <ChartFloatingTooltip x={active.x} svgWidth={svgWidth} width={212} top={2} flipRatio={0.56}>
            <div className="flex items-center justify-between gap-1 font-mono text-[10px] text-[var(--theme-text-muted)]">
              <span>#{active.step.callIndex + 1}</span>
              <span>{formatDateTime(active.step.timestamp)}</span>
            </div>
            <div className="mt-0.5 flex items-center gap-1 truncate text-[10px] font-medium text-[var(--theme-text-secondary)]">
              <span
                className="size-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: active.modelColor }}
              />
              <span className="truncate">{stripModelBrandPrefix(active.step.modelName)}</span>
            </div>
            <div className="mt-1 flex items-baseline justify-between border-t border-[var(--theme-border)] pt-1 tabular-nums">
              <span className="text-[var(--theme-text-muted)]">当步缓存率</span>
              <span
                className={
                  isCacheMissStatus(active.ttl.status)
                    ? "font-bold text-rose-600 dark:text-rose-400"
                    : active.ttl.status === "compacted"
                      ? "font-bold text-violet-600 dark:text-violet-400"
                      : active.stepRate < 0.5
                        ? "font-bold text-amber-600 dark:text-amber-400"
                        : "font-bold text-emerald-600 dark:text-emerald-400"
                }
              >
                {formatPercent(active.stepRate)}
              </span>
            </div>
            <div className="flex items-baseline justify-between text-[10px] tabular-nums">
              <span className="text-[var(--theme-text-muted)]">累计至今</span>
              <span className="font-mono font-medium text-sky-600 dark:text-sky-400">
                {formatPercent(active.cumulativeRate)}
              </span>
            </div>
            <div className="mt-0.5 flex items-center justify-between text-[10px] text-[var(--theme-text-muted)] tabular-nums">
              <span>缓 {formatTokens(active.step.cacheReadTokens)}</span>
              <span>新 {formatTokens(active.step.inputTokens)}</span>
              <span className="font-semibold text-[var(--theme-text)]">
                {formatUsd(active.step.estimatedCostUsd)}
              </span>
            </div>
            {active.ttl.gapMs !== null && (
              <div className="mt-0.5 flex items-center justify-between border-t border-[var(--theme-border)] pt-0.5 text-[10px] tabular-nums">
                <span className="text-[var(--theme-text-muted)]">
                  距上步 +{formatCompactGap(active.ttl.gapMs)}
                </span>
                <span
                  className={
                    isCacheMissStatus(active.ttl.status)
                      ? "font-semibold text-rose-600 dark:text-rose-400"
                      : active.ttl.status === "kept"
                        ? "font-medium text-emerald-600 dark:text-emerald-400"
                        : active.ttl.status === "compacted"
                          ? "font-medium text-violet-600 dark:text-violet-400"
                          : active.ttl.status === "model-switch"
                            ? "font-medium text-amber-600 dark:text-amber-400"
                            : "text-[var(--theme-text-muted)]"
                  }
                >
                  {active.ttl.status === "expired"
                    ? "TTL 失效"
                    : active.ttl.status === "short-miss"
                      ? "短间隔失效"
                      : active.ttl.status === "kept"
                        ? "缓存保活"
                        : active.ttl.status === "compacted"
                          ? "上下文压缩"
                          : active.ttl.status === "model-switch"
                            ? "切换模型"
                            : "连续调用"}
                </span>
              </div>
            )}
          </ChartFloatingTooltip>
        )}
      </div>

      {/* 超长会话（>150 轮）起始轮次滑块：右滑聚焦最近一段，拖回最左查看全部 */}
      {chart.totalCount > 150 && (
        <div className="mt-1.5 flex items-center gap-2 border-t border-[var(--theme-border)]/60 pt-1.5 text-[10px]">
          <input
            type="range"
            min={0}
            max={chart.maxStart}
            value={chart.clampedStart}
            onChange={(e) => {
              setStartIdx(Number(e.target.value));
              setHoveredIdx(null);
            }}
            aria-label="单步缓存率区间滑块"
            title="向右拖动聚焦最近轮次，拖回最左查看全部"
            className="h-1.5 min-w-[110px] flex-1 cursor-pointer accent-[var(--theme-accent)]"
          />
          <span className="shrink-0 font-mono text-[10px] text-[var(--theme-text-muted)] tabular-nums">
            #{chart.sliceFirstCall}–#{chart.sliceLastCall} ({chart.plotted.length}轮)
          </span>
        </div>
      )}
    </div>
  );
});
