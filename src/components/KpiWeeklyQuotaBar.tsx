/**
 * Input: 周配额校准控制态、反算满额结果、QuotaCycleInfo、@/lib/format 与 @/lib/quotaForecast 纯计算函数及 UI 基础组件。
 * Output: 导出 WowDeltaPill 极简周期环比徽标与 KpiWeeklyQuotaBar 单池 7d 周剩余校准及燃尽预测底栏组件。
 * Pos: KpiCards 配套子视图层（src/components/KpiWeeklyQuotaBar.tsx），承载周期环比徽标与周配额燃尽预测条，保持 KpiCards 结构紧凑。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { RefreshCw } from "lucide-react";
import type { QuotaCycleInfo, WeeklyQuotaCalibration } from "@/types/telemetry";
import { formatTokens, formatUsd } from "@/lib/format";
import { computeQuotaBurnForecast, formatDeltaText, formatRunwayShort } from "@/lib/quotaForecast";
import { Input } from "@/components/ui/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** 极简周期环比徽标（仅在存在有效上周期基线时展示，悬浮看上周期精确基线） */
export function WowDeltaPill({
  delta,
  suffix,
  positiveGood,
  baselineLabel,
}: {
  delta: number | null | undefined;
  suffix: "%" | "pp";
  positiveGood?: boolean;
  baselineLabel: string;
}) {
  const text = formatDeltaText(delta, suffix);
  if (!text) return null;
  const val = delta ?? 0;
  const toneCls =
    Math.abs(val) < 0.05
      ? "text-[var(--theme-text-muted)]"
      : positiveGood
        ? val > 0
          ? "text-emerald-600 dark:text-emerald-400"
          : "text-rose-600 dark:text-rose-400"
        : "text-[var(--theme-text-secondary)]";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={`inline-block shrink-0 font-mono text-[10px] leading-none font-medium tabular-nums sm:text-[10.5px] ${toneCls}`}
        >
          {text}
        </span>
      </TooltipTrigger>
      <TooltipContent className="font-mono text-[11px]">{baselineLabel}</TooltipContent>
    </Tooltip>
  );
}

/** KpiWeeklyQuotaBar 入参属性 */
export interface KpiWeeklyQuotaBarProps {
  quotaWindow?: QuotaCycleInfo;
  canWriteWeeklyCalibration: boolean;
  isCalibrationReadOnly: boolean;
  calibrationSyncError: string;
  activeCalibration: WeeklyQuotaCalibration | null;
  draftPct: string;
  weeklyProjection: { fullCostUsd: number; fullTokens: number } | null;
  canRefreshQuota: boolean;
  refreshingQuota: boolean;
  quotaRefreshNotice: string;
  onRemainingPctChange: (val: string) => void;
  onDraftBlur: () => void;
  onRefreshQuota: () => void;
}

/** 单池 7d 周剩余校准输入、官方刷新触发与燃尽速率预测底栏 */
export function KpiWeeklyQuotaBar({
  quotaWindow,
  canWriteWeeklyCalibration,
  isCalibrationReadOnly,
  calibrationSyncError,
  activeCalibration,
  draftPct,
  weeklyProjection,
  canRefreshQuota,
  refreshingQuota,
  quotaRefreshNotice,
  onRemainingPctChange,
  onDraftBlur,
  onRefreshQuota,
}: KpiWeeklyQuotaBarProps) {
  const burnForecast =
    weeklyProjection && activeCalibration && quotaWindow && !quotaWindow.isIdleReset && quotaWindow.mode === "7d"
      ? computeQuotaBurnForecast({
          remainingPct: activeCalibration.remainingPct,
          fullTokens: weeklyProjection.fullTokens,
          fullCostUsd: weeklyProjection.fullCostUsd,
          windowStart: quotaWindow.windowStart,
          windowEnd: quotaWindow.windowEnd,
        })
      : null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t border-[var(--theme-border)] bg-[var(--theme-surface)] px-3 py-2 text-[11px] tabular-nums sm:px-5">
      <div className="inline-flex min-w-0 items-center gap-1.5 text-[var(--theme-text-muted)]">
        <label className="inline-flex shrink-0 items-center gap-1.5">
          <span>周剩</span>
          <Input
            type="text"
            inputMode="decimal"
            disabled={!canWriteWeeklyCalibration}
            title={
              calibrationSyncError
                ? calibrationSyncError
                : canWriteWeeklyCalibration
                  ? undefined
                  : isCalibrationReadOnly
                    ? "云端只读镜像，周剩自动跟随官方实时快照（手工修改请前往本机看板）"
                    : "历史周视图或同步中仅支持只读查看，切回当前 7d 整池可修改校准"
            }
            aria-label="输入官方周剩余百分比以反算周满额"
            placeholder="--"
            value={draftPct}
            onChange={(e) => onRemainingPctChange(e.target.value)}
            onBlur={onDraftBlur}
            className="h-5.5 w-14 rounded px-1.5 text-center font-mono text-[11px] tabular-nums"
          />
          <span>%</span>
        </label>
        {canRefreshQuota && (
          <button
            type="button"
            onClick={onRefreshQuota}
            disabled={refreshingQuota}
            aria-label="手动刷新官方周剩余配额"
            aria-busy={refreshingQuota}
            title={refreshingQuota ? "正在同步官方周剩..." : "立即刷新官方周剩"}
            className="inline-flex size-5.5 shrink-0 cursor-pointer items-center justify-center rounded text-[var(--theme-text-muted)] transition-colors hover:bg-[var(--theme-surface-elevated)] hover:text-[var(--theme-text)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--theme-accent)] disabled:cursor-wait disabled:opacity-60"
          >
            <RefreshCw className={`size-3 ${refreshingQuota ? "animate-spin" : ""}`} />
          </button>
        )}
        {quotaRefreshNotice && (
          <span className="truncate text-[10.5px] text-amber-600 dark:text-amber-400">
            {quotaRefreshNotice}
          </span>
        )}
      </div>

      {weeklyProjection && activeCalibration ? (
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-x-2.5 gap-y-1 font-mono text-[11px]">
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="truncate font-medium text-amber-700 dark:text-amber-300">
                满额 ≈ {formatUsd(weeklyProjection.fullCostUsd)} ·{" "}
                {formatTokens(weeklyProjection.fullTokens)}
              </span>
            </TooltipTrigger>
            <TooltipContent className="max-w-xs space-y-1 p-2.5 text-[11px] tabular-nums">
              <div className="font-medium">
                按官方周剩 {activeCalibration.remainingPct}% 反算（已用{" "}
                {Number((100 - activeCalibration.remainingPct).toFixed(1))}%）
              </div>
              <div>
                100% 周满额：{formatUsd(weeklyProjection.fullCostUsd)} ·{" "}
                {formatTokens(weeklyProjection.fullTokens)} tokens
              </div>
            </TooltipContent>
          </Tooltip>
          {burnForecast && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium tabular-nums ${
                    burnForecast.status === "safe"
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                      : burnForecast.status === "tight"
                        ? "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                        : "border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300"
                  }`}
                >
                  <span
                    className={`size-1.5 rounded-full ${
                      burnForecast.status === "safe"
                        ? "bg-emerald-500"
                        : burnForecast.status === "tight"
                          ? "bg-amber-500"
                          : "bg-rose-500"
                    }`}
                  />
                  {burnForecast.canLastUntilReset ? (
                    <>
                      <span>可撑至重置</span>
                      <span className="hidden opacity-80 sm:inline">
                        · 日均 {formatTokens(burnForecast.dailyBudgetTokens)}
                      </span>
                    </>
                  ) : (
                    <>
                      <span>约 {formatRunwayShort(burnForecast.runwayMs)} 触顶</span>
                      <span className="hidden opacity-80 sm:inline">
                        · 日均 {formatTokens(burnForecast.dailyBudgetTokens)}
                      </span>
                    </>
                  )}
                </span>
              </TooltipTrigger>
              <TooltipContent className="max-w-xs space-y-1 p-2.5 text-[11px] tabular-nums">
                <div className="font-medium">
                  {burnForecast.canLastUntilReset
                    ? `按当前日均消耗 ${burnForecast.burnPctPerDay}% 可稳撑至重置`
                    : `按当前日均消耗 ${burnForecast.burnPctPerDay}% 预计约 ${formatRunwayShort(burnForecast.runwayMs)} 后触顶`}
                </div>
                <div className="font-mono text-[10.5px] opacity-90">
                  余量估算：{formatTokens(burnForecast.remainingTokensEst)} · 日均可用{" "}
                  {formatTokens(burnForecast.dailyBudgetTokens)}（{formatUsd(burnForecast.dailyBudgetCostUsd)}/天）
                </div>
              </TooltipContent>
            </Tooltip>
          )}
        </div>
      ) : calibrationSyncError ? (
        <span title={calibrationSyncError} className="truncate text-[10.5px] text-amber-600 dark:text-amber-400">
          校准同步异常（已保留本地）
        </span>
      ) : (
        <span className="truncate text-[10.5px] text-[var(--theme-text-muted)]">
          填剩余%反算满额
        </span>
      )}
    </div>
  );
}
