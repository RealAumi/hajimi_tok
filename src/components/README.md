若本文件夹结构或内容变化，请更新本文件。

- `BrandLogo.tsx`｜MiTok 2D 像素少女明暗双态与全机累计用量 12 档里程碑徽标（日夜装扮自动切换）及 1/2/3 连击极简隐藏彩蛋组件（移动端单行胶囊 30 句短祝福、2 秒自动关闭）
- `SourceSwitcherBar.tsx`｜紧凑单行分段式多账号切换指令条、悬浮明细与 Google / Claude 品牌图标 7d 周剩余配额徽标
- `KpiCards.tsx`｜一体化建筑级四列核心指标条（含真实内联 Sparkline、3px 占比条、本机/远端同步极简图标拆解、前三格点击跳转至对应图表与周剩余 `%` 手动刷新/满额反算）
- `SvgChartPrimitives.tsx`｜SVG 折线图共享底座（容器宽度监听、路径构造、网格坐标轴、渐变定义、准星与防溢出浮窗）
- `DailyUsageCard.tsx`｜按日分模型堆叠圆角柱状图（支持 Token / 费用切换）与今日单次消耗折线
- `CacheHitRateCard.tsx`｜缓存命中率（今日 / 按日 / TTL 衰减切换，按日仅含今日单活跃日时默认切至今日，含无冲突模型配色与扁平图例）
- `CacheTtlPanel.tsx`｜实测缓存 TTL 衰减曲线与各项目速览
- `ModelCallChart.tsx`｜单次节点折线（消耗 / 缓存率含冷启动、压缩紫点、切模型与距上步 TTL 浮窗 / TPS，大空窗断线、多系列去重叠面积与模型色彩去重器）
- `ConversationExplorer.tsx`｜响应式主会话列表调度容器（搜索、Swarm/Orchestrator 执行模式对比快筛条、极简图标筛选、移动端排序条与首屏分页展开）
- `ConversationDesktopTable.tsx`｜主会话列表桌面端（>=768px）精简 6 列表格（金额深色为主、Token 浅色为辅、Swarm/Orchestrator 编排标、消耗占比条与子行限流展开）
- `ConversationMobileList.tsx`｜主会话列表移动端（<768px）零横滑紧凑双行视图（金额深色加粗为主、Token 浅色为辅）与共享图标/Swarm/Orchestrator/`/btw` 旁路徽章原语
- `ConversationDetailDialog.tsx`｜单会话响应式明细弹窗（移动端 76svh 底部安全抽屉与固定顶栏关闭、主会话+子代理「全部汇总」与成员切换条、2×2 汇总格、Swarm/Orchestrator 标、Top6 可展开工具条、触摸可点多模型分相带与长会话滑块缩放单步缓存率曲线）
- `ConversationStepList.tsx`｜会话单步明细响应式列表（移动端单层滚动 15 轮首屏卡片流、桌面端零横滑精简表、汇总视图归属成员标、多模型色点、缓存失效/工具快筛与分页加载）
- `ResetCalendarPage.tsx`｜`/calendar` 配额重置月历与在线登记页（移动端色点月历 + 点击展开当日明细，支持 SPA 无缝切回主面板）
- `CompactHookIndicator.tsx`｜顶栏右上角极简 400K 绿/红状态灯按钮（无弹窗，悬浮看状态、点击一键修复或复检，远程镜像自动隐藏）
- `ThemeSwitcher.tsx`｜顶栏主题配色弹窗（明暗切换、全机累计 12 档日夜头像装扮解锁栏与本机/同步/停用历史极简图标拆解、经典原版 + 7 套风格主题 2×4 缩略卡实时预览、移动端视口安全定位）与一键明暗切换控件
- `GithubRepoButton.tsx`｜顶栏右上角极简 GitHub 仓库跳转图标按钮（新标签页直达本项目 GitHub 仓库）
- `ui/`｜`shadcn/ui` 基础无障碍组件
