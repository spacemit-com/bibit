# 在 K3 上构建 BiBit

[English（主版本）](BUILDING.md) | [简体中文](BUILDING.zh-CN.md)

本文带你在运行 Bianbu Desktop 的 SpacemiT K3 上，从源码构建 BiBit 桌面客户端，并生成可安装的 Debian 包。所有编译步骤都在 `riscv64` 设备上完成；交叉编译不在本文范围内。

BiBit 由 React 前端和 Tauri/Rust 桌面宿主组成。**只编译 GUI 时，无需先启动 Voice、Gateway，也无需安装模型或部署全部插件。**这些组件在安装和使用相应功能时再准备。

如果你已经有可用的安装包，只想运行应用，可以直接阅读[安装并启动](#安装并启动)；日常操作见[用户使用指南](docs/user-guide/bianbu-desktop-user-guide.zh-CN.md)。

- [准备构建环境](#准备构建环境)
- [获取源码并安装项目依赖](#获取源码并安装项目依赖)
- [构建 Debian 包](#构建-debian-包)
- [运行检查与开发调试](#运行检查与开发调试)
- [安装并启动](#安装并启动)
- [确认应用可用](#确认应用可用)
- [遇到问题时](#遇到问题时)

## 准备构建环境

### 系统与工具

本文面向 K3 上的 Bianbu Desktop 4.0 系列。其他发行版的系统库和图形栈可能不同，需要单独验证。

| 工具或组件 | 要求 |
| --- | --- |
| Node.js | 推荐 22 LTS；较低版本未在本文流程中验证 |
| Yarn | `4.5.3`，使用仓库自带版本即可 |
| Rust / Cargo | Rust 至少 `1.88`，见 [Cargo.toml](src-tauri/Cargo.toml) |
| 系统编译工具 | GCC/G++、Make、pkg-config |
| GUI 开发库 | WebKitGTK 4.1、GTK 3、gtk-layer-shell 等，见下方安装命令 |
| Debian 打包工具 | debhelper、dpkg-dev；后者提供包版本查询、依赖检查和打包命令 |

构建可以在终端中完成。运行应用时，再使用普通用户的 Bianbu 桌面会话和系统提供的 PowerVR 图形栈。

### 安装系统依赖

在 K3 上执行：

```bash
sudo apt update
sudo apt install build-essential debhelper dpkg-dev ca-certificates curl git \
  nodejs python3 pkgconf cargo rustc \
  libdbus-1-dev libgtk-3-dev libgtk-layer-shell-dev \
  libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev \
  libssl-dev libxdo-dev
```

安装后检查工具版本和开发库是否可用：

```bash
node --version
rustc --version
cargo --version
pkg-config --modversion gtk+-3.0 webkit2gtk-4.1 gtk-layer-shell-0 openssl
```

如果软件源中的 Node.js 或 Rust 版本低于要求，先使用适用于 Bianbu `riscv64` 的可信发行包升级。下载前确认目标架构；通用 Linux 安装器不一定提供 `riscv64` 包。

网络还需要能访问 npm Registry、crates.io 以及 [Cargo.lock](src-tauri/Cargo.lock) 中的 Git 依赖。构建还会在 [src-tauri/plugins](src-tauri/plugins/) 中按独立锁文件安装插件依赖，离线环境需要为这两套 Yarn 依赖和 Cargo 依赖提前准备缓存。

## 获取源码并安装项目依赖

公开源码见 [spacemit-com/bibit](https://github.com/spacemit-com/bibit)。从源码仓根目录开始，并使用该版本的构建指南。

```bash
uname -m
dpkg --print-architecture
git rev-parse HEAD
dpkg-parsechangelog --show-field Version
```

前两条命令应输出 `riscv64`。后两条分别记录源码提交与包版本，便于之后复现同一次构建。需要复现某个发行版本时，请使用维护者指定的 tag 或提交。

以下命令均从仓库根目录执行，构建过程使用普通用户。Yarn 已随源码提供，不需要额外全局安装：

```bash
node .yarn/releases/yarn-4.5.3.cjs --version
node .yarn/releases/yarn-4.5.3.cjs install --immutable
node scripts/bump-version.mjs --check
node .yarn/releases/yarn-4.5.3.cjs feature:registry:check
```

Yarn 版本应为 `4.5.3`，其余命令正常结束、退出码为 0 后即可继续。

`--immutable` 会按锁文件安装依赖，避免构建时改变版本组合。如果安装失败，先检查 Yarn 版本、网络和完整错误信息。仓库为部分前端依赖选择了 WASM 实现，以适配 `riscv64`；保留 [.yarnrc.yml](.yarnrc.yml)、锁文件和 `package.json` 中的 resolutions，有助于复现这套组合。

## 构建 Debian 包

### 使用 Yarn / Tauri 构建

首次构建会编译前端、插件 API 和 Rust 代码，需要较多时间与内存。下面的设置限制了部分并行任务；Node.js 堆上限为 12 GiB，请按设备可用内存调低，内存紧张时也可以降低 Cargo 并行度。

```bash
export YARN_TASK_POOL_CONCURRENCY=1
export NODE_OPTIONS=--max-old-space-size=12288
export CARGO_BUILD_JOBS=4
node .yarn/releases/yarn-4.5.3.cjs build:deb:linux
```

这个入口会按顺序生成 Feature registry、编译插件 JS API 和共享扩展、准备图标与许可证资源，再由 Tauri 构建前端和原生程序。前端构建已经包含在流程中，无需提前单独运行 `build:web`。

> **构建类型**
>
> `build:deb:linux` 生成供本地开发与集成使用的 **debug Debian 包**，自动更新保持关闭。分发产物时请一并说明这一构建类型。

默认产物位置如下。`<版本>` 可用 `dpkg-parsechangelog -S Version` 查询。

| 路径 | 内容 |
| --- | --- |
| `web-app/dist/` | 嵌入桌面程序的前端资源 |
| `src-tauri/target/debug/bibit-gui` | 原生可执行文件 |
| `src-tauri/target/debug/bundle/deb/BiBit_<版本>_riscv64.deb` | 可供本地安装的开发包 |

如果设置了 `CARGO_TARGET_DIR`，将表中的 `src-tauri/target` 替换为该目录。

### 使用 Debian 打包工具

需要通过 Debian 工具链生成包、`.buildinfo` 和 `.changes` 等文件时，可以选择这条路径。它会调用同一个 Yarn / Tauri 构建入口，**无需先手工完成上一节构建**。

```bash
dpkg-checkbuilddeps
dpkg-buildpackage -us -uc -b
```

`dpkg-checkbuilddeps` 会列出尚未满足的构建依赖。也可以在源码根目录使用 `sudo apt build-dep .` 按 [debian/control](debian/control) 安装它们，前提是已配置的软件源能提供所需版本。

[debian/rules](debian/rules) 会安装锁定的 Yarn 依赖、检查版本、运行 `build:deb:linux` 和 Linux 打包测试，再交给 debhelper 生成最终包。输出位于源码目录的上一级，例如：

```text
../bi-bit_<版本>_riscv64.deb
```

两条打包路径包含相同的 debug 程序。这里的 `-us -uc` 只表示不签署 Debian 构建相关文件，与插件打包步骤无关。

## 运行检查与开发调试

先运行耗时较短的版本、插件注册表与 Linux 打包检查：

```bash
node scripts/bump-version.mjs --check
node .yarn/releases/yarn-4.5.3.cjs feature:registry:check
node .yarn/releases/yarn-4.5.3.cjs test:packaging:linux
```

需要检查前端、共享包和扩展的单元/组件行为时，再运行：

```bash
node .yarn/releases/yarn-4.5.3.cjs test
```

修改了插件平台的代码时，还应运行 `test:features`。这些检查用于发现代码或打包配置问题；安装和实际业务仍需按后文确认。

如果要边修改边调试，可以在已登录的桌面会话中启动开发模式：

```bash
node .yarn/releases/yarn-4.5.3.cjs dev
```

## 安装并启动

### 准备运行依赖

构建完成后，使用 `apt` 安装本地包，它会同时检查运行依赖。主要组件包括：

- `bibit-voice` 以及 runtime、filesearch、agenthub、memory 四个插件包。
- `bianbu-agent-runtime >= 0.1.200`。
- GTK/WebKit、gtk-layer-shell、EGL/GLES 和 Bianbu PowerVR 组件。

完整清单见 [debian/control](debian/control) 和 [Tauri Linux 配置](src-tauri/tauri.linux.conf.json)。插件需要的后台服务由各组件提供；Security 组件按所需功能另行安装。

先确认相应的 Bianbu 软件源可用，或准备好组件的本地安装包。若 `apt` 提示找不到包，检查系统版本和组件来源后再继续。

### 检查并安装本地包

以下以默认目录下的 Tauri 产物为例，在构建时使用的源码目录执行：

```bash
VERSION=$(dpkg-parsechangelog -S Version)
CARGO_OUTPUT=${CARGO_TARGET_DIR:-src-tauri/target}
BIBIT_DEB="$CARGO_OUTPUT/debug/bundle/deb/BiBit_${VERSION}_riscv64.deb"
dpkg-deb -f "$BIBIT_DEB" Package Version Architecture Depends
dpkg-deb -c "$BIBIT_DEB"
sudo apt install "$(realpath "$BIBIT_DEB")"
```

安装前确认架构为 `riscv64`，包名和版本与预期一致。若使用 Debian 工具链的产物，将 `BIBIT_DEB` 设为 `../bi-bit_${VERSION}_riscv64.deb`。两者选择一个安装。

### 启动应用

在普通用户的 Bianbu 桌面会话中，从应用菜单打开 BiBit，或执行：

```bash
bibit-gui
```

`bibit --help` 可以查看随包提供的 CLI 入口。桌面应用使用普通用户身份运行，无需 root 权限。

使用 **Bianbu Runtime** 时，在 **设置 → 管理 → 模型列表** 添加模型、测试连接并确认它被选为当前模型。未固定模型的专家使用这个模型；发送新的 Runtime 对话消息前仍需先选中模型。连接地址与 API Key 由 Runtime 保存，不进入 GUI 自有提供商的系统密钥环。设置里没有「管理」分组时，检查 Runtime 插件是否安装、启用并成功加载。设备上的 Gateway 本地模型就绪不等于 Runtime 已选中聊天模型。


## 确认应用可用

可以按以下顺序做一次基本检查。建议使用专门的测试账户或工作区，记录 GUI 提交、Runtime、模型 ID 和服务版本。

1. 打开设置，确认所选 Runtime 可用。使用 Bianbu Runtime 时检查 **管理 → 模型列表** 已选中当前模型；尚未安装的服务应有相应提示。
2. 新建会话并发送“只回复：原生构建验证通过”。确认收到所配置模型的流式回复，且没有鉴权或连接错误。
3. 关闭并重新打开应用，确认会话和回复仍在。再发送一条消息并取消，检查界面能恢复到可发送状态。
4. 如果安装了插件，按应用提示重启后确认插件已加载，并实际调用对应功能。
5. 如果启用了文件检索或记忆，继续按相应组件的文档检查。当前 GUI 只开放键盘输入；如需验证 Voice 服务，请在 Voice 仓库中按其指南单独检查。

看到窗口或收到一条模型回复，说明对应环节已工作；其他组件的功能可以按需继续检查。

## 遇到问题时

| 问题 | 建议先检查 |
| --- | --- |
| Rust 版本不足或 Cargo 下载失败 | 查看 `rustc --version`、`cargo --version` 和第一条错误；确认 CA、crates.io 及锁文件中的 Git 依赖可访问 |
| 找不到 WebKit、GTK 或 gtk-layer-shell | 重跑前文 `pkg-config --modversion`，确认安装的是对应开发包（`-dev`） |
| 前端报 native binding 不支持 riscv64 | 确认 Yarn 为 `4.5.3`，保留仓库的锁文件、WASM resolutions 和 `supportedArchitectures` 配置 |
| 构建进程被结束、内存或磁盘不足 | 查看系统日志和剩余空间，降低 `CARGO_BUILD_JOBS`，按实际内存调整 `NODE_OPTIONS` |
| `apt` 无法满足 Bibit 或 PowerVR 依赖 | 确认 Bianbu 版本、软件源和组件包；保留 `apt` 的具体缺包信息 |
| 插件没有加载 | 检查插件版本、安装位置、启用状态和宿主日志，并完成提示的重启 |
| 窗口、图形或托盘显示异常 | 记录桌面会话、GPU 和 WebKit 版本及日志，确认系统 PowerVR 组件完整 |

反馈问题时，请附上源码提交、系统与工具版本、执行的命令，以及从第一条错误开始的相关日志。请隐去密钥和账户信息。
