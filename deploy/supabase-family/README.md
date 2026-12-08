若本文件夹结构或内容变化，请更新本文件。

# MiTok 通用 Supabase / PostgREST 家庭拼车协议

本目录提供一套**零自建服务器、多家庭组共享同一个托管实例、数据库行级安全隔离（RLS）**的家庭拼车协议，兼容任意标准 Supabase 项目（公域免费版即可）或兼容 PostgREST + GoTrue Auth 的 PostgreSQL BaaS 平台。

- `schema.sql`｜建表与 PostgreSQL RLS 策略脚本（`mitok_family_groups`、`mitok_family_members`、`mitok_family_usage` 私密家庭车表 + `mitok_arena_entries` / `mitok_arena_devices` / `mitok_arena_bans` 竞技台与防刷黑名单表，含物理合理性 `CHECK` 约束及多机安全 RPC）。

## 快速初始化

1. 在 Supabase 控制台打开 **SQL Editor**，直接执行 `schema.sql`。
2. 在 Auth 设置中开启你偏好的登录方式（邮箱密码、GitHub、Google 或自定义 OAuth/SSO Provider）。
3. 在 MiTok 看板顶栏点「家庭车」→「连接 Supabase 云同步」，填入项目 `URL` 与 `Anon Key`（所有凭据仅落盘本机 `~/.config/mitok/supabase-family.json`，权限 `0600`，绝不进入仓库），登录后即可一键开组拿邀请码、填码入组，或自愿打开「同步到榜单竞技台」参与周期 Token / 缓存率 / TPS 排行。

## 权限与隐私边界

- **家庭车组间隔离**：所有家庭车表均启用 PostgreSQL RLS，任何用户只能读取自己所在家庭组的数据，不同家庭组彼此完全不可见。
- **榜单竞技台默认隐身**：`mitok_arena_entries` 与家庭车物理分表；仅在用户主动开启同步时上传周期脱敏总值（Token、等效成本、缓存率、TPS），支持自定义花名或匿名代号，关闭开关即刻删表下榜。
- **榜单竞技台防恶意刷榜**：`mitok_arena_entries` 与 `mitok_arena_devices` 均带表级 `CHECK` 合理性护栏（Token/成本/TPS 上界、调用次数与均耗一致性及分模型 JSONB 校验），`mitok_arena_devices` 回收客户端直写且单账号限 10 台设备；管理员可将恶意刷榜者写入 `mitok_arena_bans` 实时隐藏并禁写。
- **零私密文本出网**：绝不上传任何提示词正文、对话标题或本地目录路径。
