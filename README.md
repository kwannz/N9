<p align="center"><img src="./assets/prod/logo.svg" width="96" height="96" alt="N9" /></p>

<h1 align="center">N9</h1>

<p align="center">一个界面，驱动你电脑上所有的编程智能体。</p>

<p align="center">
  <a href="#下载安装">下载安装</a> ·
  <a href="#五分钟上手">五分钟上手</a> ·
  <a href="#功能图解">功能图解</a> ·
  <a href="#用手机查看和审批">手机使用</a> ·
  <a href="#安全须知">安全须知</a> ·
  <a href="#常见问题">常见问题</a>
</p>

<p align="center"><img src="./.github/readme/overview.webp" alt="N9 主界面：左侧是按项目分组的会话，中间是对话，右上角是分支和改动" /></p>

<p align="center"><sub>本页截图均为 N9 真实界面，其中的项目和对话是演示数据。</sub></p>

## N9 是什么

Claude Code、Codex、OpenCode 这类编程智能体，各有各的命令行和窗口。N9 把它们放进同一个界面：你在一处布置任务、看改动、做审批，它们在你自己的电脑上干活。

- **用你自己的账号。** 智能体直接连接你选的模型服务，代码和提示词不经过 N9 的服务器。
- **可以同时开很多任务。** 每个任务是一个会话，还能分到独立的 Git 工作树，互不干扰。
- **离开电脑也能管。** 用手机或另一台电脑的浏览器查看进度、批准操作。
- **代码公开。** 可以自己构建和修改。

### 界面怎么看

| 位置       | 内容                                                                 |
| ---------- | -------------------------------------------------------------------- |
| 左侧       | 按项目分组的会话。状态直接标在后面：**工作中**、**待批准**、**完成** |
| 中间       | 与智能体的对话。中途的读写和命令会折叠起来，点“工作了 … 秒”展开      |
| 右上角卡片 | 运行在哪台机器、哪个分支、改了多少行，以及提交和用编辑器打开的入口   |
| 底部输入框 | 写任务，选模型和权限                                                 |

### 支持哪些智能体

Codex、Claude Code、Cursor、Grok Build、Google Antigravity、OpenCode、Kiro、Pi、Muse Code、fx，以及任何支持 [ACP](./docs/user/providers-acp.md) 协议的智能体。也可以给 [Claude Code](./docs/user/providers-claude.md) 填自己的 API 地址和密钥。

没有订阅也能用：在“设置 → 智能体提供方”的 Berserk 卡片里直接粘贴 [Berserk](./docs/user/berserk.md) 的 API Key，不用在 N9 里登录；也可以登录 [NOEXP](./docs/user/noexp.md)。两者都是预付费的模型服务，此时请求会经过对应的服务商。

## 下载安装

到 [N9 官网](https://platform.berserkapi.com/n9/) 下载，或到 [Releases](../../releases/latest) 页面，在 **Assets** 里下载对应的文件：

| 系统                       | 文件                 | 安装方法                                          |
| -------------------------- | -------------------- | ------------------------------------------------- |
| Windows 10/11（x64）       | `N9-*-x64.exe`       | 双击安装，之后从开始菜单打开                      |
| macOS（Apple 芯片 M 系列） | `N9-*-arm64.dmg`     | 打开 dmg，把 N9 拖进“应用程序”                    |
| Linux（x64）               | `N9-x86_64.AppImage` | `chmod +x N9-x86_64.AppImage`，然后双击或直接运行 |

目前没有 Intel Mac 和 ARM 版 Windows、Linux 的安装包。

<details>
<summary><b>第一次打开被系统拦住怎么办</b></summary>

安装包还没有商业签名，系统会提醒一次：

- **Windows**：出现“Windows 已保护你的电脑”时，点 **更多信息 → 仍要运行**。
- **macOS**：提示“无法打开”时，到 **系统设置 → 隐私与安全性**，在底部点 **仍要打开**。如果提示“已损坏”，在终端运行 `xattr -cr /Applications/N9.app` 后再打开。
- **Linux**：AppImage 需要 FUSE。Ubuntu 22.04 及以上如果打不开，先运行 `sudo apt install libfuse2`。

想确认下载的文件完整，可以与同页的 `SHA256SUMS` 比对。

</details>

## 五分钟上手

**1. 准备一个智能体。** 至少装好并登录一个，例如：

```bash
claude auth login   # Claude Code
codex login         # Codex
```

然后在 **设置 → 智能体提供方** 里确认它显示为可用。

**2. 添加项目。** 点左侧搜索框旁的文件夹图标，选择你的代码文件夹。Git 仓库的体验最完整，因为分支、工作树和改动对比都依赖 Git。

**3. 选好权限。** 新会话默认是 **完全访问**，智能体执行命令和改文件前不会问你。想先看着它做，就在输入框下方把权限改成 **需审批**，见[权限与审批](#权限与审批)。

**4. 布置任务。** 描述你要的结果，发送即可。输入框里可以用：

| 输入 | 作用                             |
| ---- | -------------------------------- |
| `@`  | 引用文件                         |
| `$`  | 使用技能                         |
| `/`  | 输入命令                         |
| 📎   | 添加图片或文件，也可以拖入或粘贴 |

**5. 检查结果。** 智能体完成后，点右上角的 **更改** 看它改了什么，没问题再点 **提交**。

## 功能图解

### 权限与审批

<p align="center"><img src="./.github/readme/approval.webp" alt="命令审批卡片，有拒绝、批准、批准并在本会话不再询问三个按钮" /></p>

需要你决定时，对话里会出现审批卡片，写明要执行的命令：

- **批准**：只同意这一次。
- **批准，本会话不再询问**：同意这一次，并把本会话切换到“完全访问”。任务不会中断，后面的审批自动通过。
- **拒绝**：不执行。也可以直接在输入框里写新的要求，等于拒绝并说明该怎么改。

想恢复询问，在权限菜单里改回来就行：

<p align="center"><img src="./.github/readme/permission.webp" width="720" alt="权限菜单，有四种权限模式" /></p>

| 模式             | 智能体可以做什么                                               |
| ---------------- | -------------------------------------------------------------- |
| **需审批**       | 执行命令和修改文件前询问                                       |
| **自动接受编辑** | 自动通过文件修改，命令等操作仍可能询问                         |
| **自动**         | 由智能体自带的审查放行常规操作，有风险的再问你；部分智能体支持 |
| **完全访问**     | 不再询问（默认）                                               |

各家智能体的执行细节不完全相同，见[权限模式](./docs/user/permission-modes.md)。

### 看清每一处改动

<p align="center"><img src="./.github/readme/diff.webp" alt="右侧差异面板，按文件显示新增和删除的行" /></p>

- 可以看某一轮的改动、未提交的改动，也可以拿整个分支与 `main` 对比。
- 支持上下和左右两种排版，可以隐藏测试文件、忽略空白变化。
- 在某一行上写评论，就能直接发给智能体让它修改。

详见[差异与文件](./docs/user/diffs.md)。

### 自带终端

<p align="center"><img src="./.github/readme/terminal.webp" alt="对话下方的终端" /></p>

点右上角的面板图标打开终端，它就在当前会话的工作目录里。断线重连后，之前的输出还在。详见[终端](./docs/user/terminal.md)。

### 命令面板

<p align="center"><img src="./.github/readme/palette.webp" alt="命令面板，可以搜索命令、项目和会话" /></p>

按 `⌘K`（Windows 和 Linux 是 `Ctrl+K`），可以搜索命令、项目和会话。常用快捷键：

| 操作           | macOS | Windows / Linux |
| -------------- | ----- | --------------- |
| 选择模型       | `⌘⇧M` | `Ctrl+Shift+M`  |
| 选择权限       | `⌘⇧A` | `Ctrl+Shift+A`  |
| 选择分支       | `⌘⇧G` | `Ctrl+Shift+G`  |
| 在当前会话查找 | `⌘F`  | `Ctrl+F`        |
| 语音输入       | `⌘⇧D` | `Ctrl+Shift+D`  |
| 打开用量       | `⌘U`  | `Ctrl+U`        |

全部快捷键都能在 **设置 → 快捷键** 里修改。

### 给智能体接上外部工具（MCP）

<p align="center"><img src="./.github/readme/tools.webp" alt="设置里的 MCP 服务器列表" /></p>

在 **设置 → 工具** 添加一次 MCP 服务器，支持的智能体都能使用。需要登录的服务器会显示 **登录** 按钮；标记为机密的密钥单独保存，不写进配置文件。

Muse Code 和 Pi 暂不支持在这里添加的服务器。详见 [MCP 与技能](./docs/user/tools.md)。

### 定时任务

<p align="center"><img src="./.github/readme/scheduled.webp" alt="定时任务页面和三个示例模板" /></p>

让智能体按时间自动干活，例如每晚检查依赖、工作日早上整理新 issue。每次运行都是一个普通会话，出现在左侧列表里。运行 N9 的电脑需要保持开机。

### 外观

<p align="center"><img src="./.github/readme/light.webp" alt="浅色主题下的主界面" /></p>

<p align="center"><img src="./.github/readme/appearance.webp" alt="外观设置，有六套主题" /></p>

浅色、深色或跟随系统，自带六套主题，也可以创建自己的。界面默认是简体中文，可以切换语言。

### 还能做什么

| 功能                                           | 用途                                                      |
| ---------------------------------------------- | --------------------------------------------------------- |
| [子智能体](./docs/user/subagents.md)           | 把一个任务拆给多个智能体并行做，可以用不同的模型          |
| [N9 机器人](./docs/user/rooms.md)（实验功能）  | 多个机器人在同一个房间里协作，像群聊一样                  |
| [工作流](./docs/user/workflows.md)（实验功能） | 把多个步骤、定时和人工审批串起来，重启后从断点继续        |
| [PR 与 issue](./docs/user/source-control.md)   | 连接 GitHub、GitLab、Gitea 等，创建和审查 PR              |
| [内置浏览器](./docs/user/browser.md)           | 在对话旁预览网页、圈出问题发给智能体                      |
| [设备](./docs/user/devices.md)                 | 在对话旁操作 iOS 模拟器、Android 模拟器和真机             |
| [电脑操作](./docs/user/computer-use.md)        | 让智能体操作电脑上的应用，使用前请看[安全须知](#安全须知) |
| [用量](./docs/user/usage.md)                   | 查看各家的 token 用量、估算费用和订阅额度                 |

## 用手机查看和审批

<p align="center"><img src="./.github/readme/phone.webp" width="720" alt="手机浏览器里的会话列表和审批卡片" /></p>

智能体仍在电脑上运行，手机只是遥控器。不用装 App，手机浏览器就能用：

1. 让手机和电脑连同一个局域网。
2. 在电脑上打开 **设置 → 共享与访问**，开启 **网络访问**（桌面端会重启一次）。
3. 点 **创建链接**，用手机浏览器打开这个链接。

配对链接是一次性的，拿到它的人就能连接你的 N9，不要发给别人。已连接的设备可以在同一页撤销。

不在同一个网络时，可以用 Tailscale 等方式，见[远程访问](./docs/user/remote-access.md)。本仓库暂未发布手机 App 安装包，需要的话可以[自行构建](./apps/mobile/README.md)。

### 管理多台电脑

<p align="center"><img src="./.github/readme/connections.webp" alt="环境地图，显示当前设备与各台电脑的连接" /></p>

在 **设置 → 环境** 里可以添加其他运行 N9 的电脑或服务器，在一个窗口里管理它们的会话。

## 安全须知

- **默认不询问。** 新会话默认是“完全访问”，智能体可以直接执行命令和改文件。想改默认值，到 **设置 → 会话** 调整新会话的权限。
- **电脑操作默认开启。** 在 macOS 上还要你在系统里授权才会生效。开启后，智能体在任何权限模式下都能读取和操作这台电脑上的应用，包括 N9 自己和已登录的账号。不需要就到 **设置 → 设备** 关掉。
- **智能体能看到的内容会发给模型服务商**，包括它读取的文件和截图。
- **先提交再放手。** 让智能体做大改动前先提交一次代码，或使用新工作树，出问题容易还原。

## 更新

N9 会自动检查新版本，也可以到 **设置 → 关于** 手动检查。

- **Windows、Linux（AppImage）**：在后台下载，退出 N9 时安装，不会打断正在运行的任务。想马上更新，点侧边栏底部的更新按钮。不想自动下载，可以在 **设置 → 关于** 关闭 **自动更新**。
- **macOS**：安装包还没有 Apple 开发者签名，系统不允许自动替换。请从 [Releases](../../releases/latest) 下载新的 dmg 覆盖安装。

你的会话和设置保存在 `~/.n9/userdata`。大版本更新前，建议先退出 N9，再备份这个文件夹。

## 常见问题

**N9 收费吗？**
N9 本身不收费。模型费用由你使用的订阅或服务商收取。

**智能体显示“未找到”？**
先在终端确认对应的命令能运行，例如 `claude --version`。能运行但 N9 仍找不到时，到 **设置 → 智能体提供方** 填写它的完整路径。

**关掉 N9 后任务还会继续吗？**
退出 N9 后不会继续。Windows 和 Linux 上关掉最后一个窗口就会退出；macOS 上只关窗口不算退出，任务照常运行，按 `⌘Q` 才会停。需要长期运行，请使用[后台服务](./docs/user/background-service.md)。

**出问题了怎么反馈？**
点左上角的 **报错上传到 GitHub**，或到 [Issues](../../issues) 提交。提交前请删掉密钥和私人信息。

更多问题见 [FAQ](./docs/user/faq.md)。

## 从源码构建

需要 Node.js 26.14.0 和 pnpm。

```bash
pnpm install
pnpm run dev                # 启动本地服务和网页版
pnpm run dist:desktop:win   # 打包 Windows 安装包
pnpm run dist:desktop:dmg   # 打包 macOS 安装包（需在 Mac 上执行）
pnpm run dist:desktop:linux # 打包 Linux AppImage
```

打包桌面端还需要 Rust 等工具，见[开发指南](./docs/operations/00_development.md)。

| 目录           | 内容                                 |
| -------------- | ------------------------------------ |
| `apps/server`  | 本地服务：运行智能体、保存会话       |
| `apps/web`     | 网页界面，桌面端也使用它             |
| `apps/desktop` | Electron 桌面端                      |
| `apps/mobile`  | iOS 和 Android App                   |
| `packages/`    | 各端共用的协议、状态和智能体适配代码 |

## 更多文档

[全部文档](./docs/README.md) · [安装与首次运行](./docs/user/install.md) · [会话与工作树](./docs/user/thread-sidebar.md) · [输入框](./docs/user/composer.md) · [参与贡献](./CONTRIBUTING.md) · [安全政策](./SECURITY.md)

## 致谢

N9 基于 [T3 Code](https://github.com/pingdotgg/t3code)（MIT 许可）开发，第三方许可见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
