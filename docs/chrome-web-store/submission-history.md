# Chrome Web Store 提交记录

本页记录实际操作与最后核对结果，不代表商店实时状态。

## 最后核对：2026-12-07

| 项目 | 记录 |
| --- | --- |
| 扩展名称 | Profile Media Downloader |
| 扩展 ID | `jpdiaigjgblmajgkjnpliddppepgacai` |
| 商店版本 | `1.0.4`（已发布） |
| 商店状态 | 已上架；2026-12-07 通过 Chrome Web Store API v2 `:fetchStatus` 核对状态为 `PUBLISHED`、版本 `1.0.4` |
| 发布方式 | GitHub Actions 自动上传并提交审核（`DEFAULT_PUBLISH`，审核通过后自动发布） |
| 商店语言 / 类别 | 英语 / 工具 |
| 是否已上架 | 是；当前线上版本 1.0.4 |

[商店页面](https://chromewebstore.google.com/detail/jpdiaigjgblmajgkjnpliddppepgacai)；[开发者控制台状态页](https://chrome.google.com/webstore/devconsole/39304e79-4106-494c-9c5a-23bbcc498b6e/jpdiaigjgblmajgkjnpliddppepgacai/edit/status)（需使用有权限的账号登录）。

## 版本经过

| 版本 | 操作与结果 |
| --- | --- |
| `1.0.0` | 重新上传前，控制台中已有该版本，状态为已拒绝；本次未核实其历史拒绝原因。 |
| `1.0.1` | 从当前源码重建 WASM、清理打包并上传；随后送审，首次提交关闭了自动发布。2026-11-13 查询时已被拒绝，原因为产品说明中有过多关键词。 |
| `1.0.2` | 修改 Manifest 摘要和商店详细说明，重新上传并提交审核，开启自动发布；2026-11-16 确认审核通过并已发布上架。 |
| `1.0.3` | 新增按视频 / 图片类型下载；修复 IG 用户名首尾下划线被删除、昵称只依赖页面标题的问题（改为读取 IG JSON 的 `full_name`）；目录名保留平台原始显示名。扩展回归测试 28 项通过，2026-11-17 上传并提交审核；2026-11-24 在商店详情页确认版本已更新为 `1.0.3`，审核通过并自动发布。 |
| `1.0.4` | 修复 Instagram `/api/graphql` 返回 `text/javascript` 时未被拦截导致无法识别视频的问题；合入小红书 / 哔哩哔哩支持、TikTok / 微博下载改进；新增 `scripts/publish-cws.mjs` 与 GitHub Actions 自动发布步骤（Chrome Web Store API v2 + Service Account）。2026-12-05 通过 Release 工作流（Run `#47515702388`）自动构建并提交审核；2026-12-07 通过 `:fetchStatus` 确认版本 `1.0.4` 已过审上架（`PUBLISHED`）。 |

### 1.0.1 拒绝原因与 1.0.2 整改

- 违规类型：垃圾内容和商店中的排名。
- 违规参考 ID：`Yellow Argon`。
- 审核指出产品说明中过多罗列平台名称，要求移除过多关键词后重新提交。
- 1.0.2 删除摘要和详细说明中的平台名单，保留功能、操作步骤、登录限制和本地处理方式等说明。此修改没有取消平台支持或更改下载功能。
- 新摘要共 87 个字符：

> Preview and batch-download images and videos already loaded on supported profile pages.

- 英文详细说明采用 [listing-en.md](listing-en.md) 的 Detailed description 部分，共 1,363 个字符；已在控制台保存，并刷新核对保存结果。中文文案也同步修订，但本次未新增中文商店本地化。

## 构建与验证范围

1.0.1 重新构建时完成：

- Rust 测试：24 passed；格式与 Clippy 检查通过。
- 扩展回归测试：20 passed；所有扩展 JavaScript 通过语法检查。
- `wasm-pack build --release --target web --out-dir extension/wasm --locked` 成功。
- 将最终 ZIP 解压到干净 Chromium 配置，验证 Manifest V3 Service Worker、弹窗、WASM 加载与执行。
- 测试环境补齐 `document.title`，适配已有的个人主页标题读取逻辑；未修改相关业务实现。

1.0.2 仅修改版本号和文案，复用上述 WASM 构建产物；重新运行 20 项扩展回归测试，检查 Manifest 版本、摘要长度、ZIP 完整性和必需文件，并生成 SHA-256 校验文件。

1.0.3 新增按视频 / 图片类型下载，并修复 IG 昵称读取与用户名下划线保留；重新构建 WASM，扩展回归测试更新为 28 项并全部通过，所有扩展 JavaScript 通过语法检查。2026-11-17 上传到控制台并提交审核。

1.0.4 修复 Instagram GraphQL `text/javascript` 拦截与帖子封面去重，并补充自动发布脚本及单测；Rust 24 项测试、扩展与发布脚本 45 项 Node 测试全部通过，并在 webtop 真实 Instagram 主页实测捕获视频与高清图。2026-12-05 由 GitHub Actions 自动编译 WASM、打包并调用 Chrome Web Store API v2 上传提交审核。

这些检查不代表所有平台都已完成当日真实账号、页面扫描和下载验收。后续完整端到端测试仍按[开发计划](../development-plan.md)推进。

## 本次上传包（1.0.4）

- 文件：`profile-downloader-v1.0.4.zip`，大小 555,494 字节（由 GitHub Actions Release 工作流 Run `#47515702388` 构建并直接上传至 GitHub Release 与 Chrome Web Store）。
- ZIP 根目录直接包含 `manifest.json`，不含 Chrome 生成的 `_metadata/`。
- SHA-256：`a9511332580a8561bf67acac549697fcb44cb85764d6356ffdf07cd12f48eb48`。
- 对应提交与标签：`main` 提交 `5045e5b`，Git 标签 `v1.0.4`。
- 自动发布鉴权：使用 Google Cloud Service Account（凭据存放于 GitHub Actions Secret `CWS_SERVICE_ACCOUNT_KEY`，并已另行在私有密钥库备份）。

## 后续操作

- 1.0.4 已确认上架（2026-12-07 通过 Chrome Web Store API v2 `:fetchStatus` 核对：`PUBLISHED`，版本 `1.0.4`）。
- 后续发版只需更新 `extension/manifest.json` 版本号并推送对应 `vX.Y.Z` 标签即可触发自动构建、GitHub Release 与 Chrome Web Store 提审。
- 若后续版本新增 `manifest.json` 权限或变更数据行为，需同步在控制台更新权限说明与隐私披露后再提审。
- 若后续版本被拒，记录具体版本、日期和审核原文，按明确问题修改后再提交。
- 不把隐私政策、成熟内容、地区等尚未核实的后台设置标为已确认；核对范围见[提交清单](submission-checklist.md)。
