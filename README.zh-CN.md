# <img src="apps/desktop/src-tauri/icons/icon.svg" width="28" height="28" alt="Mira 图标" align="center" /> Mira

Mira 是一个跨平台的编码智能体桌面工作台：智能体替你编写、评审和测试代码，能放手到什么程度由你决定。

[English](README.md) | **简体中文** | [官网](https://getmira.cv)

## 界面截图

![Mira 窗口（示例数据）：左侧是项目和会话，中间是对话，右侧是待审阅的两个文件改动](docs/assets/window-zh.webp)

## 能做什么

- **让一个团队做任务。** 团队模式下，主控智能体把工作分给编码、评审、测试等成员，每个成员的进展都看得到。
- **用「托管」放手。** 普通托管在你离开时替会话处理提问和审批，高风险操作会留给你。全托管还会在你选定的项目里领取新任务，由可选插件或外部助手驾驶。
- **用需求看板推进项目。** 查看、新建、认领和开工项目需求，需求可以来自 GitHub，也可以是项目目录里的 Markdown 文件。
- **控制权限。** 每个会话可选「计划」「请求审阅」「默认」「自动」或「全速」，需要批准的操作由你放行或拒绝。
- **就地审阅改动。** 看 diff、按行批注，然后暂存、放弃或提交。
- **自选模型。** 添加自己的模型服务或兼容接口。你填写的 API 密钥在 macOS 上保存在钥匙串，在 Windows 上按当前用户加密保存，在 Linux 上存入密钥环服务。
- **在 iPhone 上跟进。** 配套应用通过 Tailscale 或局域网连接运行 Mira 的电脑。目前只有连接 Mac 的用法有文档，Windows 和 Linux 还没有试过。远程访问默认关闭，iOS 应用需要[自行构建](apps/ios/README.md)。

## 平台支持

Mira 在设计上是跨平台的。Windows 和 Linux 版本还处于早期阶段：安装包会自动构建和检查，但还没有人在真实桌面上手动试用过。

| 平台 | 支持情况 | 安装包 | 说明 |
| --- | --- | --- | --- |
| macOS 13 或更高版本，Apple 芯片 | 支持 | `.zip` | 支持应用内更新。 |
| Windows x64 | 早期版本 | `.exe` 安装程序 | 没有代码签名。更新需重新下载。 |
| Linux x64，Ubuntu 22.04 或更高版本 | 早期版本 | `.AppImage`、`.deb` | 保存 API 密钥需要 `secret-tool` 和密钥环服务。更新需重新下载。 |
| macOS，Intel 芯片 | 没有安装包，未经验证 | | |

智能体执行 shell 命令时，macOS 和 Linux 使用 `/bin/sh`；Windows 优先使用已安装的 PowerShell 7，否则使用系统自带的 Windows PowerShell 5.1，不需要 Git Bash 或 WSL。

## 安装

Mira 不自带模型，请准备自己的账号或 API 密钥。

从 [GitHub Releases](https://github.com/imhuso/mira/releases) 下载适合你系统的安装包。如果还没有发布版本，请从源码构建。安装前可以先[校验下载文件](SECURITY.md#verifying-a-download)。

### macOS

解压下载的文件，把 `Mira.app` 拖进「应用程序」后打开。

应用使用临时（ad hoc）签名，**未经 Apple 公证**，因此首次打开会被 macOS 拦下，提示无法验证该应用。确认下载来源可信后，打开 **系统设置 → 隐私与安全性**，选择 **仍要打开**。

### Windows

运行 `.exe` 安装程序。它没有代码签名，SmartScreen 可能会发出警告；确认下载来源可信后，选择 **更多信息 → 仍要运行**。

### Linux

安装 `.deb`，它会一并安装 `secret-tool`：

```bash
sudo apt install ./Mira-vX.Y.Z-linux-x64.deb
```

也可以给 AppImage 加上执行权限后直接运行：

```bash
chmod +x Mira-vX.Y.Z-linux-x64.AppImage
./Mira-vX.Y.Z-linux-x64.AppImage
```

使用 AppImage 需要自行安装 `secret-tool`（Ubuntu 上的软件包是 `libsecret-tools`）。要保存 API 密钥，还需要 GNOME Keyring 或 KWallet 这类密钥环服务在运行。缺少它们时，Mira 只把密钥保存在内存中并给出提示，退出后密钥丢失。

应用内更新只支持 Apple 芯片的 Mac。更新通过 HTTPS 从本仓库的 GitHub Releases 获取，并按发布清单中的 SHA-256 校验；更新没有签名，因此其安全性取决于本仓库的安全。Windows 和 Linux 需要自行下载新安装包并安装。

### 从源码构建

需要 [Bun](https://bun.sh) 1.4.4、Node.js 24、ripgrep 和 Rust 1.93.1。

```bash
git clone https://github.com/imhuso/mira.git
cd mira
bun install --frozen-lockfile
```

在 Linux 上，先安装构建所需的软件包（Ubuntu 包名）：

```bash
sudo apt-get install -y libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev libxdo-dev patchelf
```

然后按系统构建：

```bash
# macOS
bun run build:desktop

# Windows
bun run build:sidecar
bun run --cwd apps/desktop tauri build --bundles nsis

# Linux
bun run build:sidecar
NO_STRIP=true bun run --cwd apps/desktop tauri build --bundles appimage,deb
```

构建结果位于 `apps/desktop/src-tauri/target/release/bundle/`：macOS 在 `macos/`，Windows 在 `nsis/`，Linux 在 `appimage/` 和 `deb/`。检查和测试方法见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 上手

1. **添加模型。** 打开 **设置 → 模型服务**，添加服务商。
2. **打开项目。** 把一个本地文件夹添加到项目列表。
3. **开始会话。** 选择 **新会话**，说出你想做什么。

安装版的 macOS 应用还会在 `~/.local/bin` 放一个 `mira` 命令（同名命令已被占用时不会覆盖）。如果终端找不到它，请重新打开终端。Windows 和 Linux 安装包目前不会安装 `mira` 命令。

```bash
mira workspace add ~/code/my-app
mira session create ~/code/my-app
mira session prompt <session-id> "给登录表单补一个测试"
```

用 `mira session list` 查看会话。界面上的操作也都有对应的命令。

## 插件

内置：

- 模型来源：自定义模型服务，以及智能体运行时提供的模型
- 基于文件的项目记忆
- 需求看板，支持 GitHub Issues 和本地 Markdown 需求
- 联网搜索
- 发现本机其他编码工具已有的技能、MCP 服务和 `AGENTS.md` 指令
- 识别密钥和个人信息用于脱敏的隐私规则，另有可选的姓名地址识别（仅限 Apple 芯片的 Mac）

可选插件在 [imhuso/mira-plugins](https://github.com/imhuso/mira-plugins)，在 **设置 → 插件 → 安装插件** 里安装，详见[插件说明](docs/plugins.zh-CN.md)。插件拥有与 Mira 相同的访问权限，请只安装你信任的插件。

## 技术栈

- 桌面外壳：Tauri 2 和 Rust，不是 Electron
- 界面：TypeScript、React 19、Vite 和 Tailwind CSS 4
- Core 与 `mira` 命令：运行在 Bun 上的 TypeScript，编译成单个可执行文件
- 本地数据：SQLite

## 构成方式

- 实际工作由本机的 Core 服务完成，应用和命令行都连接它。
- 智能体运行时位于适配器之后。默认使用 PI，上层不依赖它。
- 各层只向下依赖，并通过契约通信。
- 内核之外的能力以插件方式提供。

详见 [CONTRIBUTING.md](CONTRIBUTING.md#where-a-change-belongs)（英文）。

## 文档

- [插件说明](docs/plugins.zh-CN.md)
- [远程访问与设备配对](docs/remote.md)（英文）

## 项目状态

Mira 处于早期开发阶段。

## 参与贡献

欢迎用中文或英文提交 Issue 和 Pull Request，请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 安全

请按 [SECURITY.md](SECURITY.md) 的说明私下报告漏洞。

## 许可证

[MIT](LICENSE)。Copyright (c) 2026 The Mira authors。第三方组件沿用各自的许可证，相关声明随应用分发。
