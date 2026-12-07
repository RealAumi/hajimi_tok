若本文件夹结构或内容变化，请更新本文件。

# MiTok 通用 Supabase / PostgREST 家庭拼车协议

本目录提供一套**零自建服务器、多家庭组共享同一个托管实例、数据库行级安全隔离（RLS）**的家庭拼车协议，兼容任意标准 Supabase 项目（公域免费版即可）或兼容 PostgREST + GoTrue Auth 的 PostgreSQL BaaS 平台。

- `schema.sql`｜建表与 PostgreSQL RLS 策略脚本（`mitok_family_groups`、`mitok_family_members`、`mitok_family_usage` 及 3 个安全 RPC：`mitok_create_family_group`、`mitok_join_family_group`、`mitok_rotate_invite_code`）。

## 快速初始化

1. 在 Supabase 控制台打开 **SQL Editor**，直接执行 `schema.sql`。
2. 在 Auth 设置中开启你偏好的登录方式（邮箱密码、GitHub、Google 或自定义 OAuth/SSO Provider）。
3. 在 MiTok 看板顶栏点「家庭车」→「云同步设置」，填入项目 `URL` 与 `Anon Key`（所有凭据仅落盘本机 `~/.config/mitok/supabase-family.json`，权限 `0600`，绝不进入仓库），登录后即可一键开组拿邀请码或填码入组。

## 权限与隐私边界

- **组间隔离**：所有表均启用 PostgreSQL RLS，任何用户只能读取自己所在家庭组的数据，不同家庭组彼此完全不可见。
- **写权限隔离**：成员只能写入自己 `auth.uid()` 名下的纯统计指标（等效费用、Token、调用轮数、缓存率、400K 次数、官方总池剩%与重置时间），绝不上传任何提示词正文、标题或本地路径。
