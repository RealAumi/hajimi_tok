若本文件夹结构或内容变化，请更新本文件。

- `protobuf.ts`｜`gen_metadata` Protobuf 零依赖解码
- `pricing.ts`｜Google / Anthropic 官方标准 API 模型单价预设与成本计算
- `workspaceNormalize.ts`｜git/T3/Swarm 工作树项目归并、未绑定与临时目录合为「临时对话」及无调用空壳会话过滤
- `t3Threads.ts`｜`~/.t3/userdata/statev2.sqlite` 零拷贝优先只读索引（共享实例 + 短窗复用），关联同 T3 线程多次 `fresh_session` 运行与 T3 `/btw`（`sideChat`）/委派子线程父级归属、还原正式标题并同步 T3 侧归档/删除状态
- `scanCache.ts`｜扫描结果持久化磁盘索引（`~/.hamiji-sta/scan-cache/*.json.gz`，自动跟踪源码与费率指纹免手工维护，异步线程池 gzip 压缩防阻塞 HTTP 主线程与 8s 防抖落盘）
- `scannerParsers.ts`｜底层只读解析辅助层：零拷贝优先 SQLite 打开器（`openSqliteSafe`）、`pbtxt` 标注解码、`transcript.jsonl` 非推理大行快扫与双源步骤 $O(N)$ 配对融合
- `scanner.ts`｜主扫描编排器 + 落盘扫描索引 + `peek()` 新鲜快照零阻塞直返（含 `conversation_summaries.db` 指纹复用、`/btw` 与分叉会话继承旧步剥离、工作区归并、T3 线程关联与归档继承、空壳过滤）
- `sources.ts`｜本机原生 Antigravity（含 `antigravity-cli`）与 T3 Code 多账号自动发现（16KB 头部快读、跳过 T3 已禁用 `enabled=false` 实例并单独导出 `discoverDisabledLocalDataDirs` 保留成就累计、优先采纳最新隔离登录邮箱支持无感换号）、同 Google 账号无侵入归并与 `live-quota.json` 精准绑定
- `quotaCycle.ts`｜按配额池切分 5h / 7d 周期与倒计时（含 `WeakMap` 预解析时间戳与分池升序时间线索引）
- `resetStore.ts`｜合并仓库与远端缓存 `shared-resets.json`、本机重置/校准/实时配额读写与择新合并，支持从 `live-quota.json` 自动落盘新周期重置（跳过满血 100% 滑动窗口）与 ETag 静默拉取公共重置表
- `aggregatorHelpers.ts`｜服务端聚合辅助层：`WeakMap` TTL 缓存、15 分钟日桶键缓存、轻量列表剥离与跨周期单步精确投影
- `aggregator.ts`｜KPI（含本机/远端同步 Token 拆解）、模型、项目、TTL、自动同步本机与同账号副机 `live-quota` 重置日历与严格 `nodeLimit` 调用时间线聚合
- `multiSourceHelpers.ts`｜多源编排辅助层：跨目录/跨源扫描器去重合并、状态文件非破坏兼容继承与单账号 7d 周剩余配额徽章计算
- `multiSource.ts`｜多账号共享扫描与 T3 索引、跨源 `conversationId` 去重、同账号多目录与副机脱敏账本及副机实时配额合并、单源 `accountKey` 身份透出防云端副机误拆、融合已停用历史源与副机全历史总额的成就累计拆解、多源组合响应缓存、单账号周剩余配额直出与分账号状态隔离编排
- `peerLedger.ts`｜跨机脱敏账本模型（6 位小数费用舍入精简、副机全历史 `lifetimeTotalTokens` 透传）、匿名邮箱哈希账号匹配、副机文件原子落盘、按文件指纹缓存的同账号副机实时配额与窗外历史差额提取、本机/同步/停用历史成就汇总与本机只读扫描适配层
- `app.ts`｜HTTP API（`/api/*`、`GET /api/sources`、`GET /api/hook/compact/status`、`POST /api/hook/compact/repair`、`?source=`、`nodeLimit`、`summary`/`conversations/:id` `WeakMap` 序列化+ETag 304+gzip 缓存）与不可变静态资源内存缓存托管
- `index.ts`｜本地常驻服务入口（`:4318`）、多账号编排、400K 压缩提醒启动与每 30 分钟幂等自愈、每 30 分钟远端 `shared-resets.json` 静默同步、每 10 分钟后台静默自更新、可选仓库外后置远程发版钩子，以及支持单/多账号、每 10 分钟 ±15% 抖动按需刷新、手动刷新接口与有界失败重试的 `agy` 官方周剩同步
