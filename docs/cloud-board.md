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

## 安全与隐私红线

- **严禁提交密钥**：`VIEW_PASSWORD`、`PUSH_TOKEN`、`COOKIE_SECRET`、个人域名与 GCP 项目 ID 均只保存在本机 `~/.config/mitok/`（`chmod 600`）或远程运行环境变量中，切勿提交到任何代码仓库。
- **开启预算提醒（GCP）**：建议在个人 GCP 结算台设置低额预算告警（如 $5 / $10），并保持 `--min-instances=0` 与 `--max-instances=2`。
- **仅同步脱敏摘要**：`scripts/remote-push.mjs` 默认剥离本地目录路径与提示词原文片段，切勿直接暴露或上传本地原始 SQLite 库文件。
