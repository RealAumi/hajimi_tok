若本文件夹结构或内容变化，请更新本文件。

- `server.mjs`｜零外部依赖的 MiTok 远程只读镜像服务端（支持口令门禁、增量快照接收，按配置自动切换 GCP GCS 或 VPS 本地磁盘持久化）
- `login.html`｜远程看板独立口令登录页（适配亮/暗双色与移动端 PWA 主屏图标）
- `Dockerfile`｜Cloud Run 与自有 VPS 通用 Node 22 容器构建文件
- `docker-compose.yml`｜自有 VPS 一键启动编排（默认仅监听 `127.0.0.1:8080` 并挂载 `./data` 持久化卷）
- `Caddyfile.example`｜VPS 自动 HTTPS 反向代理示例配置
