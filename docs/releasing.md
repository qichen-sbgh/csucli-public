# CI 与发版

## 开发验证

`CI` 自动检查 `main`、`dev/**` 的推送和以这些分支为目标的 PR。日常 PR 跑 Linux 检查，不为每个 PR 重复跑三套流水线；Windows 在推送或手动触发时跑，macOS 在 `main` 推送或手动触发时跑。各平台用 Node.js 22 和 `npm ci` / `npm test`。

平台开发分支先按[开发与合入规范](development.md)验收。`CI / Test (ubuntu-latest)` 是 PR 的必需检查，所有启用的必需检查通过后才能合入。涉及跨平台存储或路径行为时，按需手动跑 Windows 和 macOS 检查并在 PR 记录结果。流水线只用模拟数据，不需要学校账号、密码或会话。

Linux CI 与发布作业都在源码目录外安装 tarball，验证版本、帮助、参数错误 JSON、离线会话状态、命令索引和 Skill 同步。使用临时 `CODEX_HOME` 检查预览不落盘、能从安装包离线安装 Skill、引用文件完整。

## 预演和正式发布

1. **先合功能，再定包版本。** 每个平台的稳定 PR 不单独改根版本。准备发版时，从最新 `main` 单独提交 `package.json` 和 `package-lock.json` 的版本变更，例如运行 `npm version patch --no-git-tag-version`；新增向后兼容能力用 `minor`，破坏性变更用 `major`。版本 PR 也需要通过 CI。
2. **可选预演。** 版本 PR 合入后，在 GitHub 的 `Actions → Release → Run workflow` 选择 `main`。它只测试、打包并上传可下载的 Actions artifact，不创建 Release。也可用 `gh workflow run release.yml --ref main`。
3. **推版本标签。** 在最新且 CI 全绿的 `main` 提交上创建与包版本一致的标签。例如包版本为 `0.2.1` 时：

   ```sh
   git switch main
   git pull --ff-only
   git tag -a v0.2.1 -m "csucli v0.2.1"
   git push origin refs/tags/v0.2.1
   ```

4. **核对产物。** 标签触发 `Release`。它校验提交已合入 `main`、标签和包版本一致，并重新测试及安装 tarball。成功后发布 GitHub Release，附带 `csucli-<version>.tgz` 和 `.sha256` 文件；不发布 npm。只有发布步骤拥有 `contents: write`。

发布后用有仓库权限的账号下载附件，按 `.sha256` 校验后执行 `npm install -g ./csucli-<version>.tgz`。再运行 `csucli self skill status` / `csucli self skill sync --dry-run`，确认后加 `--yes` 同步配套 Skill。不要移动或覆盖已对外使用的标签；有问题就修复后发新的版本。若某次构建失败但未创建 Release，修复运行环境后可重跑原作业；代码或版本需要改变时走新 PR 和新标签。
