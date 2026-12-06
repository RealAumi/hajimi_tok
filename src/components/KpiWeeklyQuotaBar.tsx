/**
 * Input: 周配额校准控制态、反算满额结果、@/lib/format、@/lib/quotaForecast 环比格式化函数及 UI 基础组件。
 * Output: 导出 WowDeltaPill 极简周期环比徽标与 KpiWeeklyQuotaBar 单池 7d 周剩余校准及满额反算单行底栏组件。
 * Pos: KpiCards 配套子视图层（src/components/KpiWeeklyQuotaBar.tsx），承载周期环比徽标与单行周配额校准底栏，保持 KpiCards 布局紧凑齐平。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import { RefreshCw } from "lucide-react";
import type { WeeklyQuotaCalibration } from "@/types/telemetry";
import { formatTokens, formatUsd } from "@/lib/format";
import { formatDeltaText } from "@/lib/quotaForecast";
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

/** 单池 7d 周剩余校准输入、官方刷新触发与周满额反算单行底栏 */
export function KpiWeeklyQuotaBar({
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
  return (
    <div className="flex items-center justify-between gap-2 border-t border-[var(--theme-border)] bg-[var(--theme-surface)] px-3 py-2 text-[11px] tabular-nums sm:px-5">
      <div className="inline-flex min-w-0 shrink-0 items-center gap-1.5 text-[var(--theme-text-muted)]">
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
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="min-w-0 truncate font-mono text-[11px] font-medium text-amber-700 dark:text-amber-300">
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
