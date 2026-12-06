若本文件夹结构或内容变化，请更新本文件。

- `engine.test.ts`｜Protobuf 解码、双源扫描、周期切分、TTL 反推、公共重置合并与校准单测
- `server.test.ts`｜HTTP `/api/*` 路由、来源安全边界、符号链接防护，以及按需配额刷新策略、单/多账号信号采集、失败重试状态机与入口判定单测
- `multiSource.test.ts`｜T3 Code 多账号自动发现、多源合并/隔离聚合、公共重置继承、`nodeLimit` 与 `ETag 304` 单测
- `regressions.test.ts`｜零写入 WAL 快照、双源步号冲突、失败重试、跨池一致性、损坏保护与 `statusLine` 桥接回归测试
- `compactReminder.test.ts`｜可选 400K 上下文压缩轻量软提醒 Hook 触发、去重、防 `metadata` panic 回归、极简 1 行引用模板、`Stop` 单次兜底与防死循环、UTF-8 分块边界、无侵入安装/遗留自迁移、配置/日志健康体检及 `/api/hook/compact/*` HTTP 路由单测
- `update.test.ts`｜轻量手动更新（`update.mjs` 含空格/中文/符号链接入口识别、外部 `git pull` 陈旧构建补编与 `npm ci` 回滚）与常驻服务管理（`service.mjs` PATH/HOME 与守护退订开关持久化、`AGY_SKIP_STATUSLINE_INSTALL=1`、旧 plist 迁移、回滚与防误删）隔离沙箱测试
- `scriptsHardening.test.ts`｜远程部署密钥 YAML 转义、SSH 主机与目录安全引号、`post-update.sh` 锁与模板指纹、`COOKIE_NAME` 环境变量校验、plist XML 转义、`POLL_MS`/副机参数有限数校验、增量补丁删除置 `null`、副机 env 键保留、Hook 包装命令防覆盖与 `decide-ops.mjs` 失败降级/脱敏回归测试
- `workspaceNormalize.test.ts`｜git/T3/Swarm 工作树项目归并、未绑定与临时目录合为「临时对话」、空壳会话过滤、T3 归档状态同步与子代理继承、跨源去重与落盘缓存单测
- `theme.test.ts`｜外观明暗模式规范化、localStorage 持久化回显、跟随系统解析、8 套视觉主题预设（含 Tremor）与旧预设迁移、`index.html` 冷启动 `bgMap` 同步、虚拟 CSS 变量覆盖及平滑贝塞尔曲线路径单测
- `blessings.test.ts`｜MiTok Logo 三连击隐藏彩蛋 30 句吉祥话唯一性、无 emoji 校验与洗牌抽签不重复单测
- `remoteBoard.test.ts`｜通用远程看板服务端（`deploy/remote-board/server.mjs` + `peerMerge.mjs` + `peerStore.mjs`）静态图标公开访问、口令门禁、SW 离线壳、全量/增量 gzip 推送、副机双向增量同步（Delta Upsert / Delta Pull）、多机云端直合零双算与 VPS 磁盘持久化集成测试
- `remoteBoardCr.test.ts`｜远程看板 CR 专项回归单测（300 节点裁切防旧步双算、同 `accountKey` 首源优先、空闲 7d 与副机壳 `quotaWindow` 回填、GCS 412→503 不提前推进 generation、128MiB 持久化上限 413 护栏、畸形 `{}` 拒绝就绪、反代可信 IP 右侧跳提取及 Argon/Carbon 归入 `pool:gemini`）
- `chartWidth.test.ts`｜图表容器宽度监听（同步测量、`ResizeObserver`、window resize 回退与清理）及 SVG `viewBox` / `max-w-full` 防溢出回归单测
- `resilientFetch.test.ts`｜Safari/iOS `Load failed` 瞬断退避重试、503 恢复、挂起超时重试及后台/取消假错静默过滤回归单测
- `quotaRefresh.test.ts`｜官方周剩手动刷新器单飞防重、成功冷却/失败免冷却、`POST /api/quota/refresh` 路由状态码、远程看板指令队列/回执，以及换号最新隔离邮箱识别、T3 已禁用实例自动隐藏与单源 `accountKey` 透出、100% 滑动假重置过滤、同账号副机实时配额合入与单账号视图副机顶栏保留回归单测
- `uiSmoke.test.tsx`｜本地 TS 与云端 MJS 模型池单一真源一致性、`callChartModel` 纯数据建模，以及 `KpiCards`/`SourceSwitcherBar`/`DailyUsageCard`/`CacheHitRateCard`/`ModelCallChart`/`ConversationExplorer`/`ConversationCacheRateChart`/`ThemeSwitcher` 核心组件 SSR 无崩溃冒烟测试
- `perfAndFeatures.test.ts`｜远程静态资源 brotli/gzip 压缩与 `HEAD`、GCS `ifGenerationNotMatch` 304 轻校验、本地 `/api/summary` SWR 与写失效、副机 `.json.gz` 压缩存储与同步状态、周期环比、配额燃尽预测、可选低配额预警冷却、CSV/JSON 导出及 `TelemetryAdapter` 注册表回归测试
- `historyPerf.test.ts`｜按池全量历史周期推送提取、单视图独立指纹防 60s delta 误杀缓存与 304 复用、副机步时间戳 WeakMap 预索引 O(1) 剪枝，以及前端 CacheStorage 持久历史缓存与下拉预热在途合并回归测试
