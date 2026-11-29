# 用自己的 GCP Cloud Run 自托管手机远程看板（可选最佳实践）

MiTok 默认是**纯本地只读**服务（`http://127.0.0.1:4318`，零外传）。如果你希望在手机上随时查看自己的配额与消耗，并且手头有 Google Cloud 免费额度或开发者额度，可以按下面的无公网暴露架构，在自己的 GCP 项目里搭一个带密码门禁的私有远程看板。

## 架构思路

```text
本机 127.0.0.1:4318 (本地只读汇总)
        |
        | 定时单向推送（Bearer PUSH_TOKEN，仅出站 HTTPS，不开本机端口）
        v
Google Cloud Run (min-instances=0, max-instances=2)
  |-- 静态托管 npm run build 产物 (dist/)
  |-- 持久化快照到自有 GCS Bucket (单个 JSON 文件)
  |-- 登录密码门禁 (VIEW_PASSWORD + HttpOnly 签名 Cookie)
        |
        v
手机 / 任意浏览器 HTTPS 访问自己的专属网址
```

核心优点：
- **本机零暴露**：无需内网穿透或开放本机端口，只由本机主动单向推送脱敏后的统计快照。
- **接近零成本**：Cloud Run 配置 `min-instances=0` 按请求唤醒，无访问时不计费；GCS 仅存单份统计快照文件，日常使用可落在免费层或少量开发者额度内。
- **独立私密**：前后端与快照完全落在你自己的 GCP 项目与存储桶，且外层有访问密码保护。

## 部署步骤

### 1. 准备本地构建产物

```bash
npm install
npm run build
```

构建完成后，`dist/` 即为纯静态前端资源，与本地看板完全一致。

### 2. 准备 GCP 项目与 GCS 存储桶

将下面命令中的 `<YOUR_GCP_PROJECT_ID>`、`<YOUR_REGION>`（如 `us-central1`）、`<YOUR_BUCKET_NAME>` 替换为你自己的值：

```bash
gcloud config set project <YOUR_GCP_PROJECT_ID>
gcloud services enable run.googleapis.com cloudbuild.googleapis.com storage.googleapis.com

# 创建用于存放统计快照的私有存储桶（统一桶级权限）
gcloud storage buckets create gs://<YOUR_BUCKET_NAME> \
  --location=<YOUR_REGION> \
  --uniform-bucket-level-access
```

### 3. 准备轻量云端容器目录

在仓库外的独立工作目录（例如 `~/hajimi-cloud-board/cloudrun/`，避免误把密钥提交进 Git）放置：
- `dist/`：从本仓库同步 `rsync -a --delete ./dist/ ~/hajimi-cloud-board/cloudrun/dist/`
- `server.mjs`：极简 Node 22 HTTP 服务，负责：
  - 托管 `dist/` 与 `/api/healthz` 健康检查；
  - 校验登录密码（`VIEW_PASSWORD`）并签发 HttpOnly Cookie（`COOKIE_SECRET`）；
  - 接收带 `Authorization: Bearer <PUSH_TOKEN>` 的 `POST /api/push` 快照写入 GCS（`GCS_BUCKET` / `GCS_OBJECT`）；
  - 向已登录页面提供 `/api/summary`、`/api/conversations/:id`、`/api/resets` 与 `/api/calibrations`（返回 `readOnly: true`，前端自动跟随实时官方周剩余）等只读快照响应。
- `Dockerfile`：

```dockerfile
FROM node:22-alpine
WORKDIR /app
COPY server.mjs ./
COPY dist ./dist
ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "server.mjs"]
```

### 4. 部署到 Cloud Run（按需缩容到 0）

先本地生成随机高强度密钥（切勿写入仓库）：

```bash
PUSH_TOKEN="$(openssl rand -hex 24)"
COOKIE_SECRET="$(openssl rand -hex 32)"
VIEW_PASSWORD="<YOUR_STRONG_PASSWORD>"

gcloud run deploy hajimi-board \
  --source ~/hajimi-cloud-board/cloudrun \
  --region <YOUR_REGION> \
  --project <YOUR_GCP_PROJECT_ID> \
  --allow-unauthenticated \
  --min-instances=0 \
  --max-instances=2 \
  --memory=256Mi \
  --set-env-vars="VIEW_PASSWORD=${VIEW_PASSWORD},PUSH_TOKEN=${PUSH_TOKEN},COOKIE_SECRET=${COOKIE_SECRET},GCS_BUCKET=<YOUR_BUCKET_NAME>,GCS_OBJECT=snapshot.json"
```

部署完成后，确保该 Cloud Run 服务账号对 `gs://<YOUR_BUCKET_NAME>` 具备 `roles/storage.objectAdmin` 读写权限，并验证：

```bash
curl -fsS https://<YOUR_CLOUD_RUN_URL>/api/healthz
```

### 5. 本机定时同步快照

在本地维护一份仅自己可读的环境变量文件（如 `chmod 600 ~/.config/hajimi-cloud-pusher.env`，存放 `CLOUD_URL` 与 `PUSH_TOKEN`），再通过 macOS `launchd` 或 Linux `cron` 每 1~2 分钟从 `http://127.0.0.1:4318/api/summary` 抓取最新汇总与近期会话明细，推送至 `https://<YOUR_CLOUD_RUN_URL>/api/push`。

### 6. 后续更新前端页面

本地拉取最新代码并构建后，只需同步 `dist/` 并重新部署一次即可（`--set-env-vars` 省略时会保留原有环境变量）：

```bash
npm run build
rsync -a --delete ./dist/ ~/hajimi-cloud-board/cloudrun/dist/
gcloud run deploy hajimi-board \
  --source ~/hajimi-cloud-board/cloudrun \
  --region <YOUR_REGION> \
  --project <YOUR_GCP_PROJECT_ID>
```

## 安全与费用注意

- **严禁提交密钥**：`VIEW_PASSWORD`、`PUSH_TOKEN`、`COOKIE_SECRET` 与个人项目 URL 只放本机 `chmod 600` 文件或 Cloud Run Secret/环境变量，切勿写进任何代码或文档。
- **开启预算提醒**：建议在 GCP 结算台为项目设置低额预算提醒（例如 $5 / $10），并保持 `--min-instances=0` 与 `--max-instances=2`，避免异常刷量。
- **仅传汇总不传原始敏感库**：推送脚本只同步面板展示所需的统计汇总与脱敏步骤数值，切勿直接上传本地 SQLite 原始数据库文件。
