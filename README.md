# Profile Media Downloader

一个由 Rust + WebAssembly 驱动的 Chrome 扩展，用于预览并批量下载个人主页中**当前账号可访问、且已加载到页面中的**图片和视频。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/ZeroMarker/profile-downloader/actions/workflows/ci.yml/badge.svg)](https://github.com/ZeroMarker/profile-downloader/actions/workflows/ci.yml)

## 版本与商店状态

2026-12-07 最后核对：线上商店版本为 **1.0.4**（已上架），与源码版本一致。扩展 ID 为 `jpdiaigjgblmajgkjnpliddppepgacai`。商店链接：<https://chromewebstore.google.com/detail/jpdiaigjgblmajgkjnpliddppepgacai>。

1.0.4 修复了 Instagram GraphQL `text/javascript` 响应未被拦截导致无法识别视频的问题，新增小红书 / 哔哩哔哩 / 微博 CDN 代理抓取等改进，并接入 GitHub Actions → Chrome Web Store API v2 自动发布流程；webtop 中的本地安装已同步。版本记录、验证范围和上传包校验值见[商店提交记录](docs/chrome-web-store/submission-history.md)。

## 支持的平台

| 平台 | 主页示例 | 说明 |
| --- | --- | --- |
| X / Twitter | `x.com/username` | 支持页面图片和可识别的视频源 |
| 抖音 | `douyin.com/user/用户ID` | 支持已加载的视频和图集 |
| 哔哩哔哩 | `space.bilibili.com/用户UID` | 支持已加载的投稿视频 |
| 快手 | `kuaishou.com/profile/用户ID` | 支持已加载的视频和图集 |
| 小红书 | `xiaohongshu.com/user/profile/用户ID` | 支持已加载的图文笔记和视频笔记 |
| TikTok | `tiktok.com/@username` | 支持当前页面已加载的视频和图文轮播 |
| Instagram | `instagram.com/username` | 支持图片、视频和轮播内容 |
| 微博 | `weibo.com/u/用户ID` | 支持当前页面已加载的图片和视频 |
| OnlyFans | `onlyfans.com/username` | 需要登录；只处理当前账号有权访问的内容 |

平台页面和媒体接口会持续变化。如果扫描结果不完整，请先向下滚动以加载更多内容，再重新打开扩展。

抖音媒体会在源页面内获取并检查返回内容，再交给下载队列保存。下载期间请保持抖音源标签页打开。更新扩展后请重新加载扩展并刷新抖音主页，再重试失败项目。

快手媒体同样在源页面内获取并检查返回内容；下载期间请保持快手源标签页打开。

小红书媒体同样在源页面内获取并检查返回内容；下载期间请保持小红书源标签页打开。打开笔记详情可捕获完整多图与视频流。

B 站支持个人空间首页和「投稿 → 视频」页。每个投稿下载第一分 P，使用 B 站提供的单文件 MP4 播放源。

TikTok 下载期间请保持源标签页打开。关闭或刷新源页面会将尚未启动的视频任务标记为失败；重新进入主页后可重试，其他下载任务会继续执行。

## 功能

- 自动识别当前平台并扫描媒体
- 网格预览、单选、全选和批量下载
- 可只下载视频或只下载图片（所有支持的平台通用）
- 按媒体 ID 去重，并按时间倒序排列
- 持久化下载队列；默认最多同时下载 3 个文件
- WASM 加载失败时自动使用 JavaScript 回退逻辑
- 全程在浏览器本地处理，不向本项目的服务器上传数据
- 界面支持 English / 简体中文，按浏览器界面语言自动切换（`_locales` + `chrome.i18n`）

## 安装

### 使用发布包

1. 从 GitHub Releases 下载 ZIP 并解压。
2. 打开 `chrome://extensions/`。
3. 开启右上角的「开发者模式」。
4. 点击「加载已解压的扩展程序」，选择解压后的目录。

> Chrome 应用商店线上版本为 **1.0.4**（已上架，包含 Instagram 视频识别修复、小红书 / 哔哩哔哩支持及自动发布流程）。也可继续使用 GitHub Release 或源码安装。

### 从源码构建

需要安装 [Rust](https://www.rust-lang.org/tools/install)、`wasm-pack` 和 Chrome：

```bash
cargo install wasm-pack --version 0.15.0 --locked
wasm-pack build --release --target web --out-dir extension/wasm --locked
```

构建完成后，在 `chrome://extensions/` 中加载仓库里的 `extension/` 目录。

## 使用方法

1. 登录目标平台，并进入用户个人主页。
2. 向下滚动，让需要下载的内容加载到页面中。
3. 点击浏览器工具栏中的扩展图标。
4. 在预览网格中选择媒体，或按类型（视频 / 图片）或全部下载。
5. 文件会保存到 Chrome 默认下载目录下的 `ProfileDownloader/平台/ID_昵称/` 文件夹。ID 使用账号用户名或用户 ID，并保留用户名首尾的下划线；昵称缺失时只使用 ID。昵称按平台返回的原样保留（包括中文、韩文和 emoji），只替换文件系统不允许的字符。

OnlyFans 支持不会解锁内容、绕过付费墙，或获取当前账号无权访问的媒体。使用本扩展时，请遵守平台条款、创作者权利和所在地法律。

## 开发

```bash
# 运行 Rust 测试
cargo test --locked

# 检查格式和常见问题
cargo fmt -- --check
cargo clippy --locked --all-targets -- -D warnings

# 检查扩展脚本语法
node --check extension/background.js
node --check extension/content_script.js
node --check extension/popup.js

# 运行扩展回归测试（无需安装 npm 依赖）
node --test tests/extension.test.cjs
```

核心目录：

```text
profile-downloader/
├── src/                         # Rust/WASM 核心
│   ├── lib.rs                   # WASM 导出接口
│   ├── models.rs                # 平台、媒体和下载数据模型
│   ├── downloader.rs            # 文件名与下载任务模型
│   └── platforms/               # 六个平台的解析器
├── extension/                   # Chrome Manifest V3 扩展
│   ├── background.js            # 下载队列与 Service Worker
│   ├── content_script.js        # 页面媒体提取
│   ├── *_interceptor.js         # 页面主环境中的媒体请求捕获
│   ├── popup.html / popup.js    # 扩展弹窗
│   └── wasm/                    # wasm-pack 构建输出
├── docs/
│   ├── technical-design.md      # 架构、数据流与安全边界
│   └── development-plan.md      # 当前状态与后续计划
└── .github/workflows/           # CI 与发布流程
```

更详细的实现说明见[技术设计文档](docs/technical-design.md)，项目状态见[开发计划](docs/development-plan.md)，商店材料见[提交清单](docs/chrome-web-store/submission-checklist.md)。

## 发布

发布标签必须与 `extension/manifest.json` 中的版本一致：

```bash
release_version=$(node -p "require('./extension/manifest.json').version")
git tag "v$release_version"
git push origin "v$release_version"
```

Release 工作流会执行质量检查、构建 WASM、打包扩展、发布 GitHub Release（附带 ZIP 与 SHA-256 校验文件），并在配置了 Chrome Web Store 发布凭据（`CWS_SERVICE_ACCOUNT_KEY` 或 OAuth2 Secrets）时，通过 `scripts/publish-cws.mjs` 调用 Chrome Web Store API v2 自动上传并提交审核（默认 `DEFAULT_PUBLISH`，过审后自动发布）。

也可以在 GitHub 的 **Actions → Release → Run workflow** 中输入已推送的标签（例如 `v1.0.4`）手动发布或重试，并可选择是否推送到 Chrome Web Store 以及发布模式（`DEFAULT_PUBLISH` / `STAGED_PUBLISH` / `UPLOAD_ONLY`）。工作流会检出该标签，核对扩展版本，并排除 Chrome 生成的 `_metadata`。重试已有 Release 时会更新同名 ZIP 和校验文件。

从 `1.0.4` 起，GitHub Release 与 Chrome 应用商店上传提审已在 `Release` 工作流中联动完成；未配置商店凭据时会自动跳过商店步骤，不影响 GitHub Release。

## 贡献

欢迎提交 Issue 和 Pull Request。修复平台解析问题时，建议同时提供：

- 出现问题的平台和页面类型
- 可复现步骤及浏览器版本
- 已脱敏的控制台日志或页面结构样本

请勿在 Issue 中提交 Cookie、访问令牌、付费内容或其他敏感数据。

## 许可证

[MIT License](LICENSE) © 2026 Mark Chen
