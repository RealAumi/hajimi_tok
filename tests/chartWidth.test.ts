/**
 * Input: vitest 断言与 mock 工具、react / react-dom/server、SvgChartPrimitives、ModelCallChart、DailyUsageCard、CacheHitRateCard、CacheTtlPanel 与遥测类型定义。
 * Output: 校验 observeElementWidth 的同步测量/边界过滤/ResizeObserver 监听/window resize 回退/无 window SSR 安全清理行为，以及核心 SVG 图表防溢出的 viewBox 与 max-w-full 渲染约束。
 * Pos: 图表容器宽度监听与防 SVG 右侧溢出回归测试套件（tests/chartWidth.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { observeElementWidth } from "../src/components/SvgChartPrimitives";
import { ModelCallChart } from "../src/components/ModelCallChart";
import { DailyUsageCard } from "../src/components/DailyUsageCard";
import { CacheHitRateCard } from "../src/components/CacheHitRateCard";
import { CacheTtlPanel } from "../src/components/CacheTtlPanel";
import { ConversationCacheRateChart } from "../src/components/ConversationDetailDialog";
import { ConversationStepList } from "../src/components/ConversationStepList";
import { ConversationDesktopTable } from "../src/components/ConversationDesktopTable";
import { ConversationExplorer } from "../src/components/ConversationExplorer";
import { ConversationMobileList } from "../src/components/ConversationMobileList";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { analyzeStepCacheTtl, resolveCallNodeCacheMeta } from "../src/lib/cacheTtl";
import { parsePbtxtAnnotation } from "../server/scanner";
import type {
  CacheTtlSummary,
  CallNodePoint,
  ConversationUsageSummary,
  ModelUsageBreakdown,
  StepUsageRecord,
  UsageTimeBucket,
} from "../src/types/telemetry";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("observeElementWidth", () => {
  it("measures valid initial width synchronously, filters <=120/non-finite widths, reacts to ResizeObserver updates, and disconnects on cleanup", () => {
    let width = 520.2;
    const callbacks: Array<() => void> = [];
    const observed: unknown[] = [];
    const disconnect = vi.fn();

    class FakeResizeObserver {
      constructor(cb: () => void) {
        callbacks.push(cb);
      }
      observe(target: unknown) {
        observed.push(target);
      }
      disconnect() {
        disconnect();
      }
    }

    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    const el = {
      getBoundingClientRect: () => ({ width }),
    };
    const seen: number[] = [];
    const cleanup = observeElementWidth(el, (w) => seen.push(w));

    // 有效初始宽度应在挂载时同步触发，无需等待 ResizeObserver 首次异步回调
    expect(seen).toEqual([520]);
    expect(observed).toEqual([el]);
    expect(callbacks).toHaveLength(1);

    // 边界值（0 / 120 / Infinity / NaN）均应被过滤，不污染坐标系
    for (const invalid of [0, 120, Number.POSITIVE_INFINITY, Number.NaN]) {
      width = invalid;
      callbacks[0]();
    }
    expect(seen).toEqual([520]);

    // 容器完成两列桌面端布局（564.4px -> 564）与移动端缩窄（341.6px -> 342）
    width = 564.4;
    callbacks[0]();
    width = 341.6;
    callbacks[0]();
    expect(seen).toEqual([520, 564, 342]);

    // 卸载时释放 ResizeObserver
    cleanup();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it("ignores initial 0px hidden layout and updates once ResizeObserver reports real width", () => {
    let width = 0;
    const callbacks: Array<() => void> = [];

    class FakeResizeObserver {
      constructor(cb: () => void) {
        callbacks.push(cb);
      }
      observe() {}
      disconnect() {}
    }

    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    const seen: number[] = [];
    const cleanup = observeElementWidth({ getBoundingClientRect: () => ({ width }) }, (w) =>
      seen.push(w)
    );
    expect(seen).toEqual([]);

    width = 576;
    callbacks[0]();
    expect(seen).toEqual([576]);
    cleanup();
  });

  it("falls back to window resize when ResizeObserver is unavailable and safely no-ops without window", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    vi.stubGlobal("window", undefined);

    const ssrSeen: number[] = [];
    const ssrCleanup = observeElementWidth({ getBoundingClientRect: () => ({ width: 500 }) }, (w) =>
      ssrSeen.push(w)
    );
    expect(ssrSeen).toEqual([500]);
    expect(() => ssrCleanup()).not.toThrow();

    let width = 582;
    const listeners = new Set<() => void>();
    const addEventListener = vi.fn((event: string, fn: () => void) => {
      if (event === "resize") listeners.add(fn);
    });
    const removeEventListener = vi.fn((event: string, fn: () => void) => {
      if (event === "resize") listeners.delete(fn);
    });
    vi.stubGlobal("window", { addEventListener, removeEventListener });

    const seen: number[] = [];
    const cleanup = observeElementWidth({ getBoundingClientRect: () => ({ width }) }, (w) =>
      seen.push(w)
    );

    expect(seen).toEqual([582]);
    expect(addEventListener).toHaveBeenCalledWith("resize", expect.any(Function));

    width = 358;
    for (const fn of listeners) fn();
    expect(seen).toEqual([582, 358]);

    cleanup();
    expect(removeEventListener).toHaveBeenCalledWith("resize", expect.any(Function));
    expect(listeners.size).toBe(0);
  });
});

describe("SVG chart overflow safeguards", () => {
  const sampleNodes: CallNodePoint[] = [
    {
      seq: 1,
      conversationId: "conv-1",
      conversationTitle: "Test Conv",
      callIndex: 0,
      timestamp: "2026-11-29T08:00:00.000Z",
      modelName: "Neon High",
      inputTokens: 1_000,
      cacheReadTokens: 19_000,
      outputTokens: 400,
      totalTokens: 20_400,
      cumulativeTokens: 20_400,
      modelCumulativeTokens: 20_400,
      latencyMs: 2_000,
      ttftMs: 400,
      outputTps: 65,
      estimatedCostUsd: 0.05,
    },
    {
      seq: 2,
      conversationId: "conv-1",
      conversationTitle: "Test Conv",
      callIndex: 1,
      timestamp: "2026-11-29T08:05:00.000Z",
      modelName: "Neon High",
      inputTokens: 800,
      cacheReadTokens: 24_200,
      outputTokens: 500,
      totalTokens: 25_500,
      cumulativeTokens: 45_900,
      modelCumulativeTokens: 45_900,
      latencyMs: 2_100,
      ttftMs: 380,
      outputTps: 70,
      estimatedCostUsd: 0.06,
    },
  ];

  const sampleModels: ModelUsageBreakdown[] = [
    {
      modelName: "Neon High",
      modelId: "neon-high",
      callCount: 2,
      conversationCount: 1,
      inputTokens: 1_800,
      cacheReadTokens: 43_200,
      outputTokens: 900,
      thinkingTokens: 220,
      responseTokens: 680,
      totalTokens: 45_900,
      cacheHitRate: 0.96,
      estimatedCostUsd: 0.11,
      cacheSavedUsd: 0.25,
      shareOfTotalTokens: 1,
      avgOutputTps: 67.5,
      avgStreamingTps: 82.5,
      avgLatencyMs: 2_050,
    },
  ];

  const sampleDaily: UsageTimeBucket[] = [
    {
      bucketKey: "2026-11-28",
      label: "11-28",
      callCount: 2,
      inputTokens: 1_800,
      cacheReadTokens: 43_200,
      outputTokens: 900,
      thinkingTokens: 220,
      totalTokens: 45_900,
      estimatedCostUsd: 0.11,
      models: [
        {
          modelName: "Neon High",
          modelId: "neon-high",
          callCount: 2,
          inputTokens: 1_800,
          cacheReadTokens: 43_200,
          outputTokens: 900,
          totalTokens: 45_900,
          estimatedCostUsd: 0.11,
        },
      ],
    },
  ];

  const sampleTtl: CacheTtlSummary = {
    sampleCount: 4,
    expiredCount: 1,
    maxKeptGapMs: 240_000,
    minExpiredGapMs: 420_000,
    medianExpiredGapMs: 420_000,
    lastEventKind: "kept",
    lastEventGapMs: 120_000,
    lastEventAt: "2026-11-29T08:05:00.000Z",
    buckets: [
      { key: "<2m", label: "<2m", sampleCount: 2, keptCount: 2, expiredCount: 0, avgHitRate: 0.96 },
      { key: "2-5m", label: "2-5m", sampleCount: 1, keptCount: 1, expiredCount: 0, avgHitRate: 0.91 },
      { key: "5-10m", label: "5-10m", sampleCount: 1, keptCount: 0, expiredCount: 1, avgHitRate: 0.12 },
    ],
  };

  it("renders viewBox and max-w-full on ModelCallChart, DailyUsageCard, and CacheTtlPanel", () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(ModelCallChart, {
        variant: "cacheRate",
        nodes: [],
        byModel: [],
        totalCallCount: 0,
        onSelectConversationId: () => {},
        emptyMessage: "今日暂无数据",
      })
    );
    expect(emptyHtml).toContain("今日暂无数据");
    expect(emptyHtml).not.toContain('role="img"');

    const cacheRateHtml = renderToStaticMarkup(
      createElement(ModelCallChart, {
        variant: "cacheRate",
        nodes: sampleNodes,
        byModel: sampleModels,
        totalCallCount: 2,
        onSelectConversationId: () => {},
      })
    );
    expect(cacheRateHtml).toContain('viewBox="0 0 560 188"');
    expect(cacheRateHtml).toContain("max-w-full");

    const dailyHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(DailyUsageCard, {
          dailyTrend: sampleDaily,
          callTimeline: sampleNodes,
          byModel: sampleModels,
          windowKey: "60",
          onWindowKeyChange: () => {},
          hoveredSeq: null,
          onHoverSeq: () => {},
          onSelectConversationId: () => {},
        })
      )
    );
    expect(dailyHtml).toContain('viewBox="0 0 560 196"');
    expect(dailyHtml).toContain("max-w-full");

    const ttlHtml = renderToStaticMarkup(
      createElement(CacheTtlPanel, {
        cacheTtl: sampleTtl,
        byWorkspace: [],
        leadingTabsSlot: null,
      })
    );
    expect(ttlHtml).toContain('viewBox="0 0 560 152"');
    expect(ttlHtml).toContain("max-w-full");
  });

  it("renders viewBox and max-w-full on CacheHitRateCard daily mode", () => {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) =>
          key === "agy_chart_cache_granularity_v1" ? JSON.stringify("7d") : null,
        setItem: () => {},
      },
    });

    const dailyCacheHtml = renderToStaticMarkup(
      createElement(CacheHitRateCard, {
        dailyTrend: sampleDaily,
        callTimeline: sampleNodes,
        byModel: sampleModels,
        windowKey: "60",
        onWindowKeyChange: () => {},
        hoveredSeq: null,
        onHoverSeq: () => {},
        onSelectConversationId: () => {},
      })
    );
    expect(dailyCacheHtml).toContain('viewBox="0 0 560 196"');
    expect(dailyCacheHtml).toContain("max-w-full");
  });

  it("keeps interleaved multi-model lines continuous, hides multi-series area fills, and breaks only on wide gaps", () => {
    const mkNode = (seq: number, minuteOffset: number, modelName: string): CallNodePoint => ({
      ...sampleNodes[1],
      seq,
      callIndex: seq,
      timestamp: new Date(Date.parse("2026-12-01T07:00:00.000Z") + minuteOffset * 60_000).toISOString(),
      modelName,
    });

    // 单模型场景保留柔和渐变面积填充
    const singleHtml = renderToStaticMarkup(
      createElement(ModelCallChart, {
        variant: "cacheRate",
        nodes: sampleNodes,
        byModel: sampleModels,
        totalCallCount: 2,
        onSelectConversationId: () => {},
      })
    );
    expect(singleHtml).toContain('fill="url(#grad-cacheRate-');

    // 双模型在 10 分钟内交替（中间穿插 6 次异模型）：两端都连成平滑折线、关闭多系列面积填充、无垂地虚线
    const interleavedNodes: CallNodePoint[] = [
      mkNode(1, 0, "Gemini 4 Neon"),
      mkNode(2, 1, "Gemini 4 Hydrogen"),
      mkNode(3, 2, "Gemini 4 Hydrogen"),
      mkNode(4, 3, "Gemini 4 Hydrogen"),
      mkNode(5, 4, "Gemini 4 Hydrogen"),
      mkNode(6, 5, "Gemini 4 Hydrogen"),
      mkNode(7, 6, "Gemini 4 Hydrogen"),
      mkNode(8, 7, "Gemini 4 Neon"),
    ];
    const dualModels: ModelUsageBreakdown[] = [
      { ...sampleModels[0], modelName: "Gemini 4 Neon", modelId: "gemini-4-neon" },
      { ...sampleModels[0], modelName: "Gemini 4 Hydrogen", modelId: "gemini-4-hydrogen" },
    ];
    const dualHtml = renderToStaticMarkup(
      createElement(ModelCallChart, {
        variant: "cacheRate",
        nodes: interleavedNodes,
        byModel: dualModels,
        totalCallCount: interleavedNodes.length,
        onSelectConversationId: () => {},
      })
    );
    expect(dualHtml).toContain('stroke="var(--theme-chart-7)"');
    expect(dualHtml).toContain('stroke="var(--theme-chart-1)"');
    expect(dualHtml).not.toContain('fill="url(#grad-cacheRate-');
    expect(dualHtml).not.toContain('stroke-dasharray="2 2"');

    // 长时静默大空窗（跨 7 次异模型且间隔 45 分钟）：Neon 断开为孤立圆点且不画垂地虚线
    const wideGapNodes: CallNodePoint[] = [
      mkNode(1, 0, "Gemini 4 Neon"),
      mkNode(2, 5, "Gemini 4 Hydrogen"),
      mkNode(3, 10, "Gemini 4 Hydrogen"),
      mkNode(4, 15, "Gemini 4 Hydrogen"),
      mkNode(5, 20, "Gemini 4 Hydrogen"),
      mkNode(6, 25, "Gemini 4 Hydrogen"),
      mkNode(7, 30, "Gemini 4 Hydrogen"),
      mkNode(8, 35, "Gemini 4 Hydrogen"),
      mkNode(9, 45, "Gemini 4 Neon"),
    ];
    const wideGapHtml = renderToStaticMarkup(
      createElement(ModelCallChart, {
        variant: "cacheRate",
        nodes: wideGapNodes,
        byModel: dualModels,
        totalCallCount: wideGapNodes.length,
        onSelectConversationId: () => {},
      })
    );
    expect(wideGapHtml).not.toContain('stroke="var(--theme-chart-7)"');
    expect(wideGapHtml).toContain('fill="var(--theme-chart-7)"');
    expect(wideGapHtml).not.toContain('stroke-dasharray="2 2"');
  });

  it("treats /btw first call as cold-start (not cache miss) and defaults DailyUsageCard to today tab when only today is active", () => {
    const btwColdNode: CallNodePoint = {
      ...sampleNodes[0],
      seq: 10,
      conversationId: "btw-conv-1",
      conversationTitle: "添加周剩刷新按钮",
      agentName: "btw",
      callIndex: 0,
      inputTokens: 108_500,
      cacheReadTokens: 0,
    };
    const cacheHtml = renderToStaticMarkup(
      createElement(ModelCallChart, {
        variant: "cacheRate",
        nodes: [btwColdNode, { ...btwColdNode, seq: 11, callIndex: 1, inputTokens: 3_600, cacheReadTokens: 108_500 }],
        byModel: sampleModels,
        totalCallCount: 2,
        onSelectConversationId: () => {},
      })
    );
    expect(cacheHtml).not.toContain("掉 1 次");

    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) =>
          key === "agy_chart_daily_granularity_v1" || key === "agy_chart_cache_granularity_v1"
            ? JSON.stringify("7d")
            : null,
        setItem: () => {},
      },
    });
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const todayKey = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const singleTodayDaily: UsageTimeBucket[] = [{ ...sampleDaily[0], bucketKey: todayKey, label: todayKey.slice(5) }];
    const todayTimeline = [{ ...sampleNodes[0], timestamp: now.toISOString() }];
    const dailyAutoTodayHtml = renderToStaticMarkup(
      createElement(DailyUsageCard, {
        dailyTrend: singleTodayDaily,
        callTimeline: todayTimeline,
        byModel: sampleModels,
        windowKey: "60",
        onWindowKeyChange: () => {},
        hoveredSeq: null,
        onHoverSeq: () => {},
        onSelectConversationId: () => {},
      })
    );
    expect(dailyAutoTodayHtml).toContain("今日消耗");

    const cacheAutoTodayHtml = renderToStaticMarkup(
      createElement(CacheHitRateCard, {
        dailyTrend: singleTodayDaily,
        callTimeline: todayTimeline,
        byModel: sampleModels,
        cacheTtl: sampleTtl,
        windowKey: "60",
        onWindowKeyChange: () => {},
        hoveredSeq: null,
        onHoverSeq: () => {},
        onSelectConversationId: () => {},
      })
    );
    expect(cacheAutoTodayHtml).toContain("今日缓存率");

    // 仅当原偏好为「按日」时才自动切至「今日」，不劫持「TTL 衰减」偏好
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) =>
          key === "agy_chart_cache_granularity_v1" ? JSON.stringify("ttl") : null,
        setItem: () => {},
      },
    });
    const cacheKeepTtlHtml = renderToStaticMarkup(
      createElement(CacheHitRateCard, {
        dailyTrend: singleTodayDaily,
        callTimeline: todayTimeline,
        byModel: sampleModels,
        cacheTtl: sampleTtl,
        windowKey: "60",
        onWindowKeyChange: () => {},
        hoveredSeq: null,
        onHoverSeq: () => {},
        onSelectConversationId: () => {},
      })
    );
    expect(cacheKeepTtlHtml).not.toContain("今日缓存率");
    expect(cacheKeepTtlHtml).toContain('viewBox="0 0 560 152"');
  });

  it("detects plan_execute:true as orchestrator, shows Orchestrator badge in lists, and highlights multi-model phases in detail chart", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitok-pbtxt-"));
    try {
      const orchPbtxt = path.join(tmpDir, "orch.pbtxt");
      fs.writeFileSync(orchPbtxt, 'title:"Orchestrator Demo" plan_execute:true\n', "utf8");
      expect(parsePbtxtAnnotation(orchPbtxt).planExecute).toBe(true);
      const normalPbtxt = path.join(tmpDir, "normal.pbtxt");
      fs.writeFileSync(normalPbtxt, 'title:"普通会话"\n', "utf8");
      expect(parsePbtxtAnnotation(normalPbtxt).planExecute).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    const baseConv: ConversationUsageSummary = {
      conversationId: "orch-demo-0001",
      title: "Orchestrator Plan & Execute Demo",
      firstPromptPreview: "Plan and execute demo",
      workspaceUri: "file:///repo",
      workspaceName: "demo-workspace",
      workspacePath: "/repo",
      parentConversationId: "",
      nestingDepth: 0,
      agentName: "",
      archived: false,
      status: "IDLE",
      createdAt: "2026-12-02T01:36:00.000Z",
      lastModifiedAt: "2026-12-02T02:20:00.000Z",
      models: ["Gemini 4 Neon (XHigh)", "Gemini 4 Hydrogen (High)"],
      primaryModel: "Gemini 4 Neon (XHigh)",
      callCount: 4,
      stepCount: 10,
      inputTokens: 10_000,
      cacheReadTokens: 90_000,
      outputTokens: 2_000,
      thinkingTokens: 800,
      responseTokens: 1_200,
      totalTokens: 102_000,
      cacheHitRate: 0.9,
      peakContextUsed: 100_000,
      contextLimit: 512_000,
      totalLatencyMs: 8_000,
      estimatedCostUsd: 1.2,
      cacheSavedUsd: 4.5,
      subagentCount: 0,
      orchestrator: true,
    };
    const mkGroup = (root: ConversationUsageSummary) => ({
      root,
      children: [],
      siblingRunCount: 1,
      subagentChildCount: 0,
      rolledCallCount: root.callCount,
      rolledInputTokens: root.inputTokens,
      rolledCacheReadTokens: root.cacheReadTokens,
      rolledOutputTokens: root.outputTokens,
      rolledTotalTokens: root.totalTokens,
      rolledCacheHitRate: root.cacheHitRate,
      rolledCostUsd: root.estimatedCostUsd,
      rolledLastModifiedAt: root.lastModifiedAt,
      allModels: root.models,
    });
    const tableHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(ConversationDesktopTable, {
          groups: [mkGroup(baseConv)],
          sortBy: "recent",
          sortDir: "desc",
          maxTokens: 102_000,
          maxCostUsd: 1.2,
          selectedWorkspace: "",
          expandedRootIds: new Set<string>(),
          expandedAllChildrenIds: new Set<string>(),
          onToggleSort: () => {},
          onWorkspaceChange: () => {},
          onToggleExpand: () => {},
          onExpandAllChildren: () => {},
          onInspectConversation: () => {},
        })
      )
    );
    expect(tableHtml).toContain("Orchestrator");

    const mobileHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(ConversationMobileList, {
          groups: [mkGroup(baseConv)],
          sortBy: "recent",
          maxTokens: 102_000,
          maxCostUsd: 1.2,
          selectedWorkspace: "",
          expandedRootIds: new Set<string>(),
          expandedAllChildrenIds: new Set<string>(),
          onWorkspaceChange: () => {},
          onToggleExpand: () => {},
          onExpandAllChildren: () => {},
          onInspectConversation: () => {},
        })
      )
    );
    expect(mobileHtml).toContain("Orchestrator");

    const orchSteps: StepUsageRecord[] = [
      { callIndex: 0, stepIndex: 2, timestamp: "2026-12-02T01:36:00.000Z", modelName: "Gemini 4 Neon (XHigh)", modelId: "gemini-4-neon", inputTokens: 30_000, cacheReadTokens: 0, outputTokens: 500, thinkingTokens: 200, responseTokens: 300, totalTokens: 30_500, contextUsed: 30_000, contextLimit: 512_000, latencyMs: 2_000, ttftMs: 400, estimatedCostUsd: 0.1, cacheSavedUsd: 0, toolNames: [], dataSource: "db" },
      { callIndex: 1, stepIndex: 6, timestamp: "2026-12-02T01:37:00.000Z", modelName: "Gemini 4 Neon (XHigh)", modelId: "gemini-4-neon", inputTokens: 3_000, cacheReadTokens: 30_000, outputTokens: 400, thinkingTokens: 100, responseTokens: 300, totalTokens: 33_400, contextUsed: 33_000, contextLimit: 512_000, latencyMs: 1_500, ttftMs: 300, estimatedCostUsd: 0.03, cacheSavedUsd: 0.1, toolNames: ["exit_plan_mode"], dataSource: "db" },
      { callIndex: 2, stepIndex: 10, timestamp: "2026-12-02T01:38:00.000Z", modelName: "Gemini 4 Hydrogen (High)", modelId: "gemini-4-hydrogen", inputTokens: 35_000, cacheReadTokens: 0, outputTokens: 500, thinkingTokens: 150, responseTokens: 350, totalTokens: 35_500, contextUsed: 35_000, contextLimit: 512_000, latencyMs: 1_800, ttftMs: 320, estimatedCostUsd: 0.06, cacheSavedUsd: 0, toolNames: ["write_file"], dataSource: "db" },
      { callIndex: 3, stepIndex: 14, timestamp: "2026-12-02T01:39:00.000Z", modelName: "Gemini 4 Neon (XHigh)", modelId: "gemini-4-neon", inputTokens: 5_000, cacheReadTokens: 33_000, outputTokens: 400, thinkingTokens: 100, responseTokens: 300, totalTokens: 38_400, contextUsed: 38_000, contextLimit: 512_000, latencyMs: 1_400, ttftMs: 280, estimatedCostUsd: 0.04, cacheSavedUsd: 0.1, toolNames: [], dataSource: "db" },
    ];
    const ttl = analyzeStepCacheTtl(orchSteps, false);
    const chartHtml = renderToStaticMarkup(
      createElement(ConversationCacheRateChart, {
        steps: orchSteps,
        annotations: ttl.annotations,
        ttlSummary: ttl.summary,
        overallCacheHitRate: 0.72,
        onSelectCallIndex: () => {},
      })
    );
    expect(chartHtml).toContain("Neon");
    expect(chartHtml).toContain("Hydrogen");
    expect(chartHtml).toContain("切模 2 次");
    expect(chartHtml).toContain('fill-opacity="0.09"');
    expect(chartHtml).not.toContain('type="range"');

    // <=150 轮会话不显示滑块；>150 轮超长会话仅显示精简区间滑块（无近60/近150按钮）
    const midSteps: StepUsageRecord[] = Array.from({ length: 120 }, (_, idx) => ({
      ...orchSteps[0],
      callIndex: idx,
      stepIndex: idx * 2 + 1,
      timestamp: new Date(Date.parse("2026-12-02T01:00:00.000Z") + idx * 30_000).toISOString(),
      inputTokens: 2_000,
      cacheReadTokens: 48_000,
    }));
    const midTtl = analyzeStepCacheTtl(midSteps, false);
    const midChartHtml = renderToStaticMarkup(
      createElement(ConversationCacheRateChart, {
        steps: midSteps,
        annotations: midTtl.annotations,
        ttlSummary: midTtl.summary,
        overallCacheHitRate: 0.96,
        onSelectCallIndex: () => {},
      })
    );
    expect(midChartHtml).not.toContain('type="range"');

    const longSteps: StepUsageRecord[] = Array.from({ length: 180 }, (_, idx) => ({
      ...orchSteps[0],
      callIndex: idx,
      stepIndex: idx * 2 + 1,
      timestamp: new Date(Date.parse("2026-12-02T01:00:00.000Z") + idx * 30_000).toISOString(),
      inputTokens: 2_000,
      cacheReadTokens: 48_000,
    }));
    const longTtl = analyzeStepCacheTtl(longSteps, false);
    const longChartHtml = renderToStaticMarkup(
      createElement(ConversationCacheRateChart, {
        steps: longSteps,
        annotations: longTtl.annotations,
        ttlSummary: longTtl.summary,
        overallCacheHitRate: 0.96,
        onSelectCallIndex: () => {},
      })
    );
    expect(longChartHtml).toContain('type="range"');
    expect(longChartHtml).not.toContain("近60");
    expect(longChartHtml).toContain("#1–#180 (180轮)");

    // 主会话列表渲染 Swarm vs Orchestrator vs 普通会话模式对比快筛条与 Swarm 徽章
    const swarmConv: ConversationUsageSummary = {
      ...baseConv,
      conversationId: "swarm-demo-0001",
      title: "Swarm Demo",
      orchestrator: false,
      swarm: true,
      estimatedCostUsd: 12.5,
      totalTokens: 5_000_000,
    };
    const explorerHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(ConversationExplorer, {
          conversations: [baseConv, swarmConv],
          selectedWorkspace: "",
          onWorkspaceChange: () => {},
          selectedModel: "",
          onModelChange: () => {},
          onInspectConversation: () => {},
        })
      )
    );
    expect(explorerHtml).toContain("执行模式消耗对比与筛选");
    expect(explorerHtml).toContain("Swarm");
    expect(explorerHtml).toContain("Orchestrator");
    expect(explorerHtml).toContain("$12.50");
  });

  it("shows prev-step gap & TTL status in ModelCallChart tooltip and marks cross-window /compact as purple (not red cache miss)", () => {
    const base = sampleNodes[0];
    const compactedNode: CallNodePoint = {
      ...base, seq: 4158, conversationId: "conv-compact", conversationTitle: "图例显示异常问题排查",
      callIndex: 290, timestamp: "2026-12-03T02:22:23.000Z", modelName: "Gemini 4 Neon (XHigh)",
      inputTokens: 39_602, cacheReadTokens: 0, outputTokens: 500, totalTokens: 40_102,
      prevStepGapMs: 64_843_000, cacheTtlStatus: "compacted",
    };
    const expiredNode: CallNodePoint = {
      ...base, seq: 4059, conversationId: "conv-rl", conversationTitle: "Report Lab Experiment Confusion",
      callIndex: 62, timestamp: "2026-12-03T01:46:26.000Z", modelName: "Gemini 4 Neon (XHigh)",
      inputTokens: 459_169, cacheReadTokens: 0, outputTokens: 1_400, totalTokens: 460_569,
      prevStepGapMs: 40_000, cacheTtlStatus: "expired",
    };
    const shortMissNode: CallNodePoint = { ...expiredNode, seq: 4060, callIndex: 63, timestamp: "2026-12-03T01:46:41.000Z", prevStepGapMs: 15_000, cacheTtlStatus: undefined };
    const switchNode: CallNodePoint = { ...expiredNode, seq: 4061, callIndex: 64, timestamp: "2026-12-03T01:47:42.000Z", modelName: "Gemini 4 Hydrogen (High)", prevStepGapMs: 61_000, cacheTtlStatus: "model-switch" };
    const all = [expiredNode, shortMissNode, switchNode, compactedNode];

    expect(resolveCallNodeCacheMeta(all, all).map((m) => [m.kind, m.ttlStatus, m.gapMs])).toEqual([
      ["miss", "expired", 40_000],
      ["miss", "normal", 15_000],
      ["model-switch", "model-switch", 61_000],
      ["compacted", "compacted", 64_843_000],
    ]);

    // 仅传跨日压缩单点（前步不在窗内）：紫点 #8b5cf6、上下文压缩、距上步 +18h，且不计入掉缓存
    const renderChart = (nodes: CallNodePoint[], hoveredSeq: number) =>
      renderToStaticMarkup(createElement(ModelCallChart, { variant: "cacheRate", nodes, byModel: sampleModels, totalCallCount: nodes.length, hoveredSeq, onSelectConversationId: () => {} }));

    const compactHtml = renderChart([compactedNode], 4158);
    expect(compactHtml).toContain("#8b5cf6");
    expect(compactHtml).toContain("上下文压缩");
    expect(compactHtml).toContain("距上步 +18h");
    expect(compactHtml).not.toContain("真掉缓存");
    expect(compactHtml).not.toContain("掉 1 次");

    // 真实 TTL 失效（+40s）与短间隔失效（+15s），排除 compacted 与 model-switch
    const expiredHtml = renderChart(all, 4059);
    expect(expiredHtml).toContain("掉 2 次");
    expect(expiredHtml).toContain("真掉缓存");
    expect(expiredHtml).toContain("距上步 +40s");
    expect(expiredHtml).toContain("TTL 失效");

    const shortMissHtml = renderChart([expiredNode, shortMissNode], 4060);
    expect(shortMissHtml).toContain("距上步 +15s");
    expect(shortMissHtml).toContain("短间隔失效");

    // 历史快照缺失服务端字段时，基于全量 nodes 回退推导同会话间隔与压缩
    const legacyPrev: CallNodePoint = { ...compactedNode, seq: 1, callIndex: 10, timestamp: "2026-12-03T01:00:00.000Z", inputTokens: 3_000, cacheReadTokens: 300_000, prevStepGapMs: undefined, cacheTtlStatus: undefined };
    const legacyCompact: CallNodePoint = { ...compactedNode, seq: 2, callIndex: 11, timestamp: "2026-12-03T01:05:00.000Z", inputTokens: 40_000, cacheReadTokens: 0, prevStepGapMs: undefined, cacheTtlStatus: undefined };
    expect(resolveCallNodeCacheMeta([legacyPrev, legacyCompact], [legacyCompact])).toEqual([{ kind: "compacted", gapMs: 300_000, ttlStatus: "compacted" }]);
  });

  it("classifies <30s cache wipeouts as short-miss in ConversationDetailDialog and ConversationStepList without polluting TTL stats", () => {
    const mk = (callIndex: number, offsetSec: number, inputTokens: number, cacheReadTokens: number): StepUsageRecord => ({
      callIndex, stepIndex: callIndex * 2 + 1, timestamp: new Date(Date.parse("2026-12-04T05:54:51.000Z") + offsetSec * 1000).toISOString(),
      modelId: "gemini-4-neon", modelName: "Gemini 4 Neon (XHigh)", inputTokens, cacheReadTokens, outputTokens: 200, thinkingTokens: 80, responseTokens: 120,
      totalTokens: inputTokens + cacheReadTokens + 200, contextUsed: inputTokens + cacheReadTokens, contextLimit: 512_000,
      latencyMs: 12_000, ttftMs: 400, estimatedCostUsd: 0.1, cacheSavedUsd: 0, toolNames: [], dataSource: "hybrid",
    });
    const steps = [mk(249, 0, 2_500, 224_100), mk(250, 23, 226_900, 0), mk(251, 37, 4_000, 226_900), mk(252, 121, 230_000, 0)];
    const { annotations, summary } = analyzeStepCacheTtl(steps, false);
    expect(annotations.map((a) => a.status)).toEqual(["normal", "short-miss", "normal", "expired"]);
    expect([summary.sampleCount, summary.expiredCount, summary.medianExpiredGapMs]).toEqual([1, 1, 84_000]);

    const chartHtml = renderToStaticMarkup(createElement(ConversationCacheRateChart, { steps, annotations, ttlSummary: summary, overallCacheHitRate: 0.5, onSelectCallIndex: () => {} }));
    expect(chartHtml).toContain("失效 2 次(中位 1.4m · 含短间隔 1)");
    expect((chartHtml.match(/#f43f5e/g) ?? []).length).toBeGreaterThanOrEqual(2);

    const listHtml = renderToStaticMarkup(createElement(ConversationStepList, { steps, annotations, focusedCallIndex: null }));
    expect(listHtml).toContain("缓存失效");
    expect(listHtml).toContain(">2<");
    expect(listHtml).toContain("短失效 +23s");
    expect(listHtml).toContain("失效 +1.4m");
  });
});
