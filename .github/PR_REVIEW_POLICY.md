# PR 自动化 Code Review、修复与合并规范

本仓库启用「GitHub Actions 云端 CI 门禁 + 维护者侧自动 Code Review / 修复 / 合并」双层自动化流程。所有向 `main` 提交的非 Draft Pull Request 将按以下标准自动处理。

## 1. 自动检查与审查维度

1. **云端 CI 门禁（`.github/workflows/ci.yml`）**
   - `npm run lint`（`tsc --noEmit` + `scripts/check-rules.mjs`）
   - `npm test`（Vitest 全量单测）
   - `npm run build`（生产构建）
2. **工程规范门禁（`scripts/check-rules.mjs`）**
   - 严禁新增物理 `.css` / `.scss` 文件（采用 Tailwind + 虚拟 CSS 变量方案）。
   - 单源码文件不超过 `800` 行。
   - 所有 `.ts/.tsx/.js/.jsx/.mjs` 源码顶部具备 `Input:` / `Output:` / `Pos:` 头注释及同步更新尾句。
   - 改动职责目录结构时同步更新对应目录的 `README.md`。
3. **功能与回归质量**
   - 逻辑正确、边界条件完整、不破坏多账号归并 / 5h & 7d 周期 / 缓存诊断 / 本地常驻服务等核心能力。
   - 非平凡逻辑改动应包含对应单测覆盖。
4. **前端界面与视觉一致性（涉及 `src/` 改动时）**
   - 保持默认白天亮色、极简 Icon 优先、无冗余说明文案、界面与文档严禁使用 emoji。
   - 适配桌面端与 390px 移动端视口，不出现溢出、遮挡或文字截断。
   - 所有主题色与基础组件遵循 `--theme-*` 变量体系，浅色/深色对比度清晰。

## 2. 安全红线（触发即暂停自动合并，转交 `@ledondev520` 人工审核）

本仓库为公开项目且核心定位为「纯本地只读、零代理、零上传」。命中以下任意情况时，自动化流程**不会**在本地执行不可信代码，也**不会**自动合并，而是发表 `Request Changes` 评审意见并交由维护者人工处理：

- 引入新的外部网络请求、遥测上报或第三方数据上传逻辑。
- 读取无关敏感路径或凭据（如 `~/.ssh`、`~/.aws`、`~/.config`、系统钥匙串、环境变量外泄）。
- 修改 `.github/workflows/*`、变更 `package.json` 生命周期脚本（`preinstall` / `postinstall` / `prepare` 等）或新增未经确认的第三方依赖。
- 包含混淆、加密载荷、`eval` / `new Function` 或可疑命令拼接。
- 对 `scripts/service.mjs`、`scripts/compact-reminder-hook.mjs`、`scripts/statusline-bridge.mjs`、`scripts/update.mjs` 等本机持久化/Hook 脚本进行高风险改动。
- 涉及破坏性架构变更或产品方向分歧，不宜由自动化静默拍板。

## 3. 自动修复、合并与回复约定

- **零问题且 CI 通过**：直接以 merge commit 合并至 `main`（完整保留贡献者原始提交与归属），并发表中文 PR Comment 致谢及汇总验证结果。
- **存在可安全自动修复的小问题**（如规范头注释/目录 README 缺失、类型或单测小错、边界 Bug、移动端样式或主题变量细节）：
  - 在隔离环境完成最小精准修复并复跑 `npm run lint && npm test && npm run build`。
  - 若 PR 开启了 **Allow edits by maintainers**（GitHub 默认开启），将修复 Commit 推回 PR 分支，待云端 CI 全绿后自动合并。
  - 若 PR 未开启维护者编辑权限，则在全部本地验证通过后与贡献者提交一并原子合并至 `main`（保留原始提交归属，且不让 `main` 出现破损中间态）。
  - 自动修复最多进行 2 轮；超过 2 轮仍未通过则停止修改并转人工。
- **合并后回执 Comment**：每次自动合并后均会在 PR 下发布清晰的中文 Comment，感谢贡献者并逐条列出审查结论、自动修复内容及对应 Commit 短哈希。
