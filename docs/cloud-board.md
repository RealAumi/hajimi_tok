# 自托管手机远程看板指南（GCP Cloud Run & 自有 VPS）

MiTok 默认是**纯本地只读**服务（`http://127.0.0.1:4318`，零外传）。如果你希望在手机上随时查看自己的消耗与配额，仓库已内置**零外部依赖、零硬编码密钥**的通用远程镜像模板（`deploy/remote-board/`）和一键引导脚本（`scripts/remote-setup.mjs`、`scripts/remote-push.mjs`），同一套服务端代码自动适配以下两种自托管方式：

- **方案一：GCP Cloud Run**（`min-instances=0` 按需唤醒 + GCS 持久化，适合有 Google Cloud 免费额度或开发者额度的用户）
- **方案二：自有 VPS**（Docker Compose + 本地磁盘文件持久化 + Caddy/Nginx 自动 HTTPS，零云厂商绑定）

## 架构思路

```text
本机 127.0.0.1:4318 (本地只读汇总)
        |
        | scripts/remote-push.mjs 定时单向 gzip 增量推送（仅出站 HTTPS，不开本机端口）
        v
远程只读镜像 (deploy/remote-board/server.mjs)
  |-- 托管 npm run build 产物 (dist/) 与 PWA 图标
  |-- 持久化快照：配了 GCS_BUCKET 走 GCS，否则自动落盘本地 SNAPSHOT_FILE (/data)
  |-- 口令门禁 (VIEW_PASSWORD + HttpOnly 签名 Cookie，免登录 90 天)
        |
        v
手机 / 任意浏览器 HTTPS 访问你自己的专属地址
```

核心优点：
- **本机零暴露**：无需内网穿透或开放本机端口，推送端还会自动清空本机工作区路径与首句提示词预览，只传统计数字与脱敏标题。
- **密钥与仓库完全隔离**：所有口令、Push Token、Cookie 密钥和个人地址统一落在仓库外 `~/.config/mitok/`（权限 `600`），部署打包目录落在 `~/.mitok-remote-bundle/`，不会污染 Git 工作区。

---

## 快速开始：一键交互引导（推荐）

在仓库根目录直接运行：

```bash
npm run remote:setup
```

引导脚本会依次完成：
1. 让你选择部署到 **GCP Cloud Run** 或 **自有 VPS**；
2. 自动生成随机高强度 `VIEW_PASSWORD`、`PUSH_TOKEN`、`COOKIE_SECRET`（也可自定义访问口令）并写入 `~/.config/mitok/remote-deploy.env`（`chmod 600`）；
3. 自动执行 `npm run build` 并在 `~/.mitok-remote-bundle/` 生成干净的部署包；
4. 按你选择的方式执行云端部署或 VPS 打包/SSH 推送，并引导完成首次同步验证与本机定时推送安装。

---

## 方案一：GCP Cloud Run（按需缩容到 0）

### 前置准备（只需做一次）

确保本机已安装并登录 `gcloud`，启用服务并创建私有 GCS 存储桶：

```bash
gcloud config set project <YOUR_GCP_PROJECT_ID>
gcloud services enable run.googleapis.com cloudbuild.googleapis.com storage.googleapis.com

gcloud storage buckets create gs://<YOUR_BUCKET_NAME> \
  --location=<YOUR_REGION> \
  --uniform-bucket-level-access
```

### 部署与日常更新

1. 首次运行 `npm run remote:setup` 选择 `1) GCP Cloud Run`，按提示填入你的项目 ID、区域（如 `us-central1`）、服务名与存储桶名即可完成首次部署。
2. 确保该 Cloud Run 服务账号对 `gs://<YOUR_BUCKET_NAME>` 拥有 `roles/storage.objectAdmin` 权限，验证健康检查：
   ```bash
   curl -fsS https://<YOUR_CLOUD_RUN_URL>/api/healthz
   ```
3. 后续本地更新 MiTok 前端后，一条命令即可重新构建并发布到你自己的 Cloud Run：
   ```bash
   npm run remote:deploy:gcp
   ```

---

## 方案二：自有 VPS（Docker Compose + 本地持久化）

适合手头已有任意 Linux VPS（且有 Docker / Docker Compose）的用户，无需任何 GCP 账号或对象存储，快照自动原子落盘到容器挂载卷 `./data/snapshot-full.json.gz`。

### 1. 打包或一键推送到 VPS

运行 `npm run remote:setup` 选择 `2) 自有 VPS`：
- 如果填写了 `VPS_SSH_TARGET`（例如 `root@your-vps:/opt/mitok-board`），脚本会自动通过 `rsync` 同步部署包并在 VPS 上执行 `docker compose up -d --build`；
- 如果留空，脚本会在本机生成 `~/.mitok-remote-bundle/vps/`，你可自行拷贝到 VPS 后启动：
  ```bash
  rsync -az --exclude=data/ ~/.mitok-remote-bundle/vps/ user@your-vps:/opt/mitok-board/
  ssh user@your-vps 'cd /opt/mitok-board && docker compose up -d --build'
  ```

### 2. 配置 HTTPS 反向代理（强烈建议）

`docker-compose.yml` 默认仅绑定 `127.0.0.1:8080`，不直接暴露明文 HTTP 端口。推荐用 Caddy 自动签发 HTTPS 证书（参考 `deploy/remote-board/Caddyfile.example`）：

```caddy
your-mitok-domain.example.com {
  reverse_proxy 127.0.0.1:8080
}
```

也可以改用 Nginx 反代至 `http://127.0.0.1:8080` 并透传 `X-Forwarded-Proto: https`。

### 3. 后续更新前端

```bash
npm run remote:pack:vps
```

---

## 本机定时增量推送管理

推送脚本 `scripts/remote-push.mjs` 每 60 秒轮询本机 `http://127.0.0.1:4318`，无变化时发送 0 字节，有变化时仅上传 gzip 增量补丁（服务端重启或版本不匹配返回 `409` 时自动触发一次全量自愈）：

```bash
npm run remote:push:once           # 手动单次全量推送并验证连通性
npm run remote:push:install        # macOS 安装 launchd 常驻推送（Linux 打印 systemd/cron 命令）
npm run remote:push:uninstall      # 停止并卸载推送守护进程
npm run remote:autodeploy:install  # 可选：本机自动更新且 dist 变动时自动同步发版远程看板
npm run remote:autodeploy:uninstall
```

开启 `remote:autodeploy:install` 后，会在仓库外生成 `~/.config/mitok/post-update.sh`（`chmod 700`）：每当本机自动更新拉取新提交或重启常驻时，先比对 `dist/` 文件指纹——**无变化则立即退出零消耗，有变化才在后台静默重新部署远程看板**，手机端随后自动刷新到新界面。

---

## iPhone 快捷指令浮窗（无需切出当前 App 秒看看板）

部署好个人远程看板后，如果你在手机端使用 T3 Code 或其他 App 时希望**不切出当前应用、原地弹出浮窗看一眼额度并立刻退回**，可以用 iOS 自带「快捷指令」的 **「显示网页」（`Show Web Page` / `SFSafariViewController`）** 动作，配合远端内置的 Service Worker 离线壳（`sw.js`）和 `localStorage` 快照，做到弹窗秒出画面、看完即关。

> 关键区别：动作必须选 **「显示网页」**（`is.workflow.actions.showwebpage`），**不要选「打开 URL」**。「打开 URL」会强行切出当前 App 跳去 Safari；「显示网页」会以浮窗直接盖在当前 App 上方，点左上角「完成」或下拉关闭即原地返回，且自动共享 Safari 的 90 天免登 Cookie。

### 方式一：macOS 一键生成苹果已签名 `.shortcut` 文件（推荐）

在仓库根目录执行（自动读取 `~/.config/mitok/remote-pusher.env` 中的个人地址，也可通过 `--url` 手动指定）：

```bash
npm run remote:shortcut
# 或手动指定你的远程看板地址（输出至仓库外 ~/.config/mitok/MiTok看板.shortcut，权限 600）：
npm run remote:shortcut -- --url https://your-mitok-domain.example.com
```

脚本会在本机调用 `plutil` 与 `shortcuts sign --mode anyone` 完成苹果签名，输出到 `~/.config/mitok/MiTok看板.shortcut`（不进入 Git）。导入到手机任选一种方式：
- **同 Apple ID 自动同步**：在 Mac 上双击生成的 `.shortcut` 文件点击「添加快捷指令」，几秒后通过 iCloud 同步到 iPhone 的「快捷指令」App；
- **隔空投送（AirDrop）**：右键该文件隔空投送到 iPhone，点击「添加快捷指令」。

### 方式二：直接在 iPhone 上 20 秒手动创建（无需 Mac）

1. 打开 iPhone 自带 **「快捷指令」** App，点右上角 **`+`**。
2. 底部搜索并添加 **「显示网页」**（英文系统搜 `Show Web Page`，切勿选「打开 URL」）。
3. 点击动作里的 `URL` 槽位，粘贴你的远程看板地址（如 `https://your-mitok-domain.example.com`）。
4. 点动作右侧展开箭头，确认 **「进入阅读器视图」为关闭**，顶部重命名为 `MiTok看板` 后点「完成」。

### 绑定系统触发入口（在任意 App 内原地秒弹，任选其一）

- **控制中心按钮（最稳、不误触，推荐）**：屏幕右上角下拉打开控制中心 -> 点左上角 **`+`** -> 底部「添加控制」-> 搜「快捷指令」-> 选「运行快捷指令」-> 点击控件并指定为 **`MiTok看板`**。
- **轻点背面两下 / 三下**：打开 iPhone「设置」->「辅助功能」->「触控」-> 滑到底部进入「轻点背面」-> 选「轻点两下」或「轻点三下」-> 滑到底部快捷指令分区选 **`MiTok看板`**。
- **操作按钮（iPhone 15 Pro 及以上）**：「设置」->「操作按钮」-> 切换至「快捷指令」-> 选 **`MiTok看板`**。

### 首次使用与秒开说明

- **首次免登与缓存预热**：先在 iPhone 系统 **Safari** 中打开一次你的远程看板地址并输入口令完成登录（顺带激活 90 天免登 Cookie 与 `/sw.js` 离线壳缓存）。之后每次通过快捷指令弹浮窗都无需重输口令；从第 2 次弹窗起，本地 Service Worker 会瞬间吐出首页外壳并配合前端 `localStorage` 快照立即绘制上次视图，同时后台静默刷新最新数字。
- **首次运行授权**：第一次通过控制中心 / 轻点背面触发时，若 iOS 弹出隐私权限提示，点 **「始终允许」** 即可。
- **网络与冷启动提示**：若部署在 GCP Cloud Run，国内网络环境访问 `*.run.app` 通常需要代理且空闲缩容到 0 后存在首次冷启动；若希望国内直连且零冷启动，建议使用上文方案二（自有 VPS + Caddy HTTPS）。

---

## 家庭拼车（多人共享 7d 总池）

如果你与家人/朋友共用同一个配额池（如 20X / 200X 共享池），可在看板顶栏点击 **「家庭车」**，支持以下两种跨机同步方式：

### 方式一：通用 Supabase / PostgREST 云端同步（推荐，免自建服务器）

适合不希望单独维护 VPS/公网看板、希望成员用各自账号登录并严格隔离组内数据的车队：

1. **初始化表与行级隔离（RLS）**：在任意 [Supabase](https://supabase.com/)（或兼容 PostgreSQL + PostgREST + GoTrue 的 BaaS）项目的 SQL Editor 中执行 [`deploy/supabase-family/schema.sql`](../deploy/supabase-family/schema.sql)（详细说明见 [`deploy/supabase-family/README.md`](../deploy/supabase-family/README.md)）。
2. **连接云端服务**：在本地 MiTok 看板点顶栏 **「家庭车」→「连接 Supabase 云同步」**，填入项目 `URL`、公开 `Anon Key`（切勿使用 `service_role` Key）及可选的 OAuth Provider（如 `github` / `google`，留空则走邮箱密码登录）。
3. **凭邀请码上车**：
   - 车主登录后选人数（`2 ~ 6 人`）点「创建」，将生成的 **8 位邀请码** 发给成员；
   - 成员用自己账号登录后输入邀请码即自动上车并定时上报匿名 7d 统计（绝不上传对话标题、正文或目录路径）；
   - 数据库 RLS 严格保证**只能查看自己所在家庭组、只能写入本人用量**，跨组完全不可见。
4. **可选：自愿上榜「Token 竞技台」与统一静态网页**：
   - 登录后可在弹窗里自主开关「同步到 Token 榜单竞技台」（默认隐身，支持 SSO 实名或自定义匿名花名，只上传周期 Token、缓存率与 TPS 总值）；
   - 如需托管统一的线上静态网页（同时查看全员自愿上榜的竞技台排行与私密家庭车），设置 `VITE_SUPABASE_URL`、`VITE_SUPABASE_ANON_KEY`（及可选 `VITE_SUPABASE_AUTH_PROVIDER`）后执行 `npm run build:arena`，将 `dist-arena/` 部署到任意静态托管平台即可。

### 方式二：复用自托管远程看板（成员令牌上报）

如果你已按上文部署了个人远程看板，也可直接在远程看板使用：

1. **车主选人数**：在远程看板输入车主口令解锁（支持可选环境变量 `ADMIN_PASSWORD`，未单独配置时默认直接输入已有的 `PUSH_TOKEN`），直接点选 **`2 / 3 / 4 / 5 / 6 人`**（或点「加人」/「调比例」微调），系统自动按人数平分 7d 总池百分比，无需手动填美元上限或复杂阈值。
2. **成员一键匿名上车**：点击成员右侧 **「上车码」** 复制发给对方，对方在 MiTok 目录运行一次即可完成绑定并开启定时匿名上报与本机提醒：
   ```bash
   npm run family:join -- --url https://your-mitok-domain.example.com --token mtk_xxxx --name "我的设备"
   ```
   - 成员令牌（`mtk_*`）严格限定只允许写入本人名下数据（服务端强制锁定归属并剥离对话标题、正文、项目名、路径与工具名，绝不可读取或修改其他成员记录）；
   - 成员下车时车主点击 **重置上车码** 即可让旧令牌立刻作废。
3. **百分比分摊与本机提醒**：看板按 7d 总池百分比直览每人已用比例（如 `已用 18.5% / 20%`）、缓存命中率、最近心跳与未归因差值；个人达到 80%/100% 或车主点「停手」时，由本机 Antigravity Hook 温和提醒（重置前最后 24h 且总池剩 ≥40% 自动宽限放开，不浪费余量）。

---

## 安全与隐私红线

- **严禁提交密钥与个人地址**：`VIEW_PASSWORD`、`PUSH_TOKEN`、`COOKIE_SECRET`、个人域名、GCP 项目 ID 以及生成的 `.shortcut` 安装包均只保存在本机 `~/.config/mitok/`（`chmod 600`）或远程运行环境变量中，切勿提交到任何代码仓库。
- **开启预算提醒（GCP）**：建议在个人 GCP 结算台设置低额预算告警（如 $5 / $10），并保持 `--min-instances=0` 与 `--max-instances=2`。
- **仅同步脱敏摘要**：`scripts/remote-push.mjs` 默认剥离本地目录路径与提示词原文片段，切勿直接暴露或上传本地原始 SQLite 库文件。
