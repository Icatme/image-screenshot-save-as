# AGENTS.md

本文件记录本仓库（`Image & Screenshot Save As` Chrome MV3 扩展）的开发约束与标准发布流程，供所有自动化代理与协作者遵循。

## 仓库关键信息

- **扩展名称**：Image & Screenshot Save As
- **Chrome Web Store Extension ID**：`icefjegmejnoiphepipcclhjjnnglegj`
- **开源协议**：MITNC-1.0（`MIT + NO CLAUDE License`，`LicenseRef-MITNC-1.0`，见 `LICENSE`）
- **开发运行方式**：无构建步骤，仓库根目录即为开发版未打包扩展目录；`dist/` 为确定性发布产物。
- **支持语言（5 种，键名与占位符契约必须完全一致）**：`en`、`zh_CN`、`zh_TW`、`es`、`de`

## 凭证与安全红线

- **绝对禁止**将任何 OAuth JSON、Client Secret、Refresh Token 或 `.env` 提交到 Git 仓库或写入 `dist/`。
- 本机 Chrome Web Store API 凭证存放在仓库外部的 `V:\env\` 目录：
  - Web 类型 OAuth 客户端 JSON：`V:\env\client_secret_*.json`（顶层包含 `web.client_id` 与 `web.client_secret`，授权重定向 URI 含 `https://developers.google.com/oauthplayground`）
  - 环境变量文件：`V:\env\chrome_store.env`（包含 `CHROME_REFRESH_TOKEN=...`）
- Google Cloud 项目 ID：`img-save-as`（OAuth Consent Screen 需保持 **In production** 状态，避免 Refresh Token 7 天过期）。
- 也支持通过环境变量覆盖：`CHROME_EXTENSION_ID`、`CHROME_CLIENT_ID`、`CHROME_CLIENT_SECRET`、`CHROME_REFRESH_TOKEN`、`CHROME_OAUTH_JSON`、`CHROME_STORE_ENV_FILE`。

## 标准发版流程

### 1. 同步升级版本号
发版版本号必须严格高于当前 Chrome Web Store 线上版本，且以下 **3 处**必须完全一致（`verify-release.ps1` 与 `tests/release-contract.test.mjs` 会强制校验）：
1. `manifest.json` 的 `"version"`
2. `package.json` 的 `"version"`
3. `package-lock.json` 根级 `"version"` 以及 `"packages": { "": { "version": ... } }`

### 2. 运行完整验证
```powershell
node --test tests/*.test.mjs
node --test tests/browser/*.test.mjs
```
（如环境允许 PowerShell 执行策略，也可运行 `npm test` 与 `npm run test:browser`。）

### 3. 确定性打包与一致性校验
```powershell
pwsh -NoProfile -File scripts/package-release.ps1
pwsh -NoProfile -File scripts/verify-release.ps1
```
- `package-release.ps1` 会按白名单（`scripts/release-common.ps1`）生成 `dist/image-screenshot-save-as-chrome-<version>/` 与 `dist/image-screenshot-save-as-chrome-<version>.zip`，并自动清理旧版本的 `dist/image-screenshot-save-as-chrome-*` 产物。
- `verify-release.ps1` 会逐文件 SHA-256 校验源码、staging 目录与 ZIP 完全一致，并校验全部语言包契约和 JS 语法。
- 注意：`assets/icons/icon-1024.png`、`assets/icons/icon-source-cropped.png`、`AGENTS.md`、`docs/`、`tests/`、`scripts/` 等开发/母版文件**不得**进入发布白名单。

### 4. 通过 Chrome Web Store API 发布
项目已提供 `scripts/publish-cws.ps1`（执行 `upload` / `publish` 前会自动先跑 `verify-release.ps1`）：

- **查看商店当前状态（只读，推荐先跑）**：
  ```powershell
  pwsh -NoProfile -File scripts/publish-cws.ps1 -Action status
  ```
- **仅上传 ZIP 到草稿箱（DRAFT，不提交审核）**：
  ```powershell
  pwsh -NoProfile -File scripts/publish-cws.ps1 -Action upload
  ```
- **上传 ZIP 并提交审核发布（默认全量 `default`，也可 `-PublishTarget trustedTesters`）**：
  ```powershell
  pwsh -NoProfile -File scripts/publish-cws.ps1 -Action publish
  ```

### 5. API 更新边界（需要进网页后台的场景）
- **API 上传 ZIP 自动更新**：扩展代码、版本号、`icon-128.png` 商店主图标、5 种语言扩展名（`extName`）与简短摘要（`extDescription`）及扩展内所有 UI 文案。
- **仅能在网页后台修改**（https://chrome.google.com/webstore/devconsole）：
  - 商店详情页各语言的**详细长描述（Detailed description）**
  - 宣传截图、Promo 横幅、分类、支持链接
  - 隐私合规声明（Privacy practices）与新增权限的用途说明

### 6. Git 提交与 GitHub Release（按需）
- 确认 `git status` 不含任何敏感文件后提交源码、`dist/` 产物与文档变更。
- 如需同步发布 GitHub Release，打 tag `v<version>` 并附带 `dist/image-screenshot-save-as-chrome-<version>.zip`。
