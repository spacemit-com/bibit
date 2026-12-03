# BiBit GUI

BiBit 是面向 Agent 协作工作区的桌面客户端，由 React 前端和 Tauri/Rust 桌面宿主组成，提供对话、运行时会话、工具、附件、设置和键盘优先的快速对话入口。

[English](README.md) | 中文

已安装应用的普通用户请阅读 [BiBit 用户使用指南（Bianbu 桌面）](docs/user-guide/bianbu-desktop-user-guide.zh-CN.md)。

## 概览

| 项目 | 内容 |
| --- | --- |
| 产品名称 | BiBit |
| 应用标识 | `com.dc.bibit.gui` |
| 当前打包版本 | 以 [`debian/changelog`](debian/changelog) 为准 |
| 默认数据目录 | XDG 数据目录下的 `BiBit/data`，通常为 `~/.local/share/BiBit/data` |
| 默认助手名称 | `BiBit` |
| 许可证 | 按组件区分，见 [`NOTICE`](NOTICE) 与 `LICENSES/` |

## 功能

- 对话界面：流式回复、富消息、附件与会话历史。
- **Bianbu HTTP** 运行时 Gateway，处理 Agent 会话、提示词、工具事件、取消与权限请求。
- 远程模型 Provider：支持 OpenAI-compatible 接口，包括 DeepSeek；API Key 通过系统密钥环保存，支持自定义 Header 与多 Key 轮换。
- Feature SDK 与插件扩展面；当前打包输入以各组件的有效构建指南为准。
- 键盘优先的主窗口与快速对话输入，支持截图附件，并提供桌面悬浮球和系统托盘快速提问入口。
- 面向 Bianbu/SpacemiT K3 `riscv64` 的 Debian 打包。

## 架构

```text
+--------------------------------------------------------------+
|                     React / TypeScript UI                    |
|  对话 | 会话 | 模型 | 附件 | 设置 | 快速对话                 |
+------------------------------+-------------------------------+
                               | Tauri IPC
+------------------------------v-------------------------------+
|                      Tauri 2 / Rust 宿主                     |
| Runtime Gateway | Commands | MCP | Voice Tool | Keyring      |
+------------------------------+-------------------------------+
| 运行时 Adapter               | 模型 Provider                 |
| - Bianbu HTTP Gateway        | - OpenAI-compatible API       |
|                              | - 本地及远程模型              |
+------------------------------+-------------------------------+
```

### 目录结构

```text
web-app/       React 应用与 UI 功能模块
src-tauri/     Tauri 宿主、Rust Runtime Gateway、命令与测试
core/          共享 TypeScript 包
extensions/    内置扩展与集成
features/      BiBit 功能模块及功能契约
packages/      Workspace 包
autoqa/        自动化 UI 与验收工具
debian/        Debian/Bianbu 打包元数据与脚本
docs/          架构、协议、开发与验证文档
```

## 从源码构建

在 K3 / Bianbu Desktop 上开发 BiBit，请阅读[构建指南](BUILDING.zh-CN.md)。指南按准备环境、编译、打包、安装和排错的顺序展开，使用仓库已有的 Yarn / Tauri 和 Debian 工具链，无需额外编写构建脚本。

- 只编译 GUI 时，无需先部署 Voice、Gateway、模型或全部插件。
- 当前原生构建生成适合本地开发与集成的 debug Debian 包。
- 已有安装包时，可以直接阅读[安装与启动](BUILDING.zh-CN.md#安装并启动)。

工具链就绪后，也可以使用标准 Debian 构建命令：

```bash
sudo apt build-dep .
dpkg-checkbuilddeps
dpkg-buildpackage -us -uc -b
```

输出为 `../bi-bit_<package-version>_riscv64.deb`。工具版本和运行依赖见[构建指南](BUILDING.zh-CN.md)。

## 对接 DeepSeek

DeepSeek 走通用 OpenAI-compatible Provider 路径；本仓库没有 DeepSeek 专用 Runtime 或 harness。

1. 打开 **Settings > Model Providers**。
2. 添加 OpenAI-compatible Provider，Base URL 使用 DeepSeek 文档给出的端点。公共 API 通常为 `https://api.deepseek.com/v1`，以 DeepSeek 当前文档为准。
3. 填写 API Key，并选择或手动添加该账号实际提供的模型 ID，例如 `deepseek-chat`。模型可用性会变化，应使用服务返回的 ID，不要写死“最新”模型。
4. 可选配置自定义 Header 和备用 API Key。备用 Key 仅在 HTTP `401`、`403` 或 `429` 时尝试。

API Key 保存在操作系统密钥环中，不得提交到仓库。Provider 与自定义端点说明见 [`docs/src/pages/docs/desktop/remote-models/openai.mdx`](docs/src/pages/docs/desktop/remote-models/openai.mdx) 和 [`docs/src/pages/docs/desktop/remote-models/custom-endpoint.mdx`](docs/src/pages/docs/desktop/remote-models/custom-endpoint.mdx)。

## 对接 Bibit Voice

> 本版本只开放键盘输入界面，语音入口已隐藏；本节仅说明宿主侧的集成方式。

桌面宿主可以通过 Unix Socket 连接本地语音服务。Voice 仓库约定的当前路径是当前桌面会话下的 `$XDG_RUNTIME_DIR/bibit/audio.sock` 与 `$XDG_RUNTIME_DIR/bibit/tool.sock`；整机级 `/run/bibit` 只作为升级过渡回退保留，不是当前契约。客户端不自行加载 KWS、VAD 或 ASR 模型。服务部署与协议见 [Bibit Voice 仓库](https://github.com/spacemit-com/bibit-voice)。

## 配置与安全

- API Key 属于敏感信息，不以明文写入 Provider 配置文件。
- Runtime 工作区与权限回执位于应用数据目录。
- 驱动返回未知权限动作时按拒绝处理，保持 fail-closed。
- 在 BiBit 具备签名密钥和更新通道前，不启用桌面自动更新。
- Tauri 能力显式声明；启用新命令或插件前先审查 [`src-tauri/capabilities/`](src-tauri/capabilities/) 中的变更。

## 测试与验证

常用检查：

```bash
node .yarn/releases/yarn-4.5.3.cjs test
node --test scripts/linux-deb-config.test.mjs
node .yarn/releases/yarn-4.5.3.cjs feature:registry:check
```



## 上游与许可证

本仓库基于 Jan 固定基线提交 `978d7eb4d7cc1393f29dfd88ba0e222066f72285` 开始改造。内部 `@janhq/*` 包名、`jan` 助手 ID、Jan 模型名称、`jan-cli` 和历史迁移键仅在兼容或上游依赖需要的位置保留，不是对外 BiBit 产品名称。

- 上游仓库：<https://github.com/janhq/jan>
- 上游开发者：Menlo Research
- BiBit 仓库：<https://github.com/spacemit-com/bibit>

项目沿用上游的混合许可结构：根目录上游作品适用 Apache License 2.0；Rust/Tauri 主包及部分插件声明 MIT；`core` 和多个扩展声明 AGPL-3.0。每个组件以其 `Cargo.toml` 或 `package.json` 中的许可字段为准。完整文本见 [`LICENSE`](LICENSE)、[`LICENSES/MIT.txt`](LICENSES/MIT.txt)、[`LICENSES/AGPL-3.0.txt`](LICENSES/AGPL-3.0.txt) 和 [`NOTICE`](NOTICE)。
