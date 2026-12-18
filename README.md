<p align="center"><img src="./assets/prod/logo.svg" width="96" height="96" alt="N9" /></p>

<h1 align="center">N9</h1>

<p align="center">一个界面，驱动你电脑上所有的编程 Agent。</p>

<p align="center">
  <a href="#下载安装">Windows</a> ·
  <a href="#下载安装">macOS</a> ·
  <a href="#下载安装">Linux</a> ·
  <a href="./docs/user/remote-access.md">手机远程</a>
</p>

<p align="center"><img src="./.github/readme/hero.webp" alt="N9 桌面端与手机端界面" /></p>

## N9 是什么

N9 把 Claude Code、Codex、Cursor、OpenCode 等编程 Agent 放进同一个又快又简洁的界面。Agent 在你自己的电脑上运行，用的是你自己的订阅，N9 不转卖 token。

- **多个 Agent，一个界面**：不同项目、不同 Agent 的对话都在左侧列表里，随时切换。
- **改动看得见**：每轮对话改了哪些文件、增删多少行一目了然，可以直接提交、推送、开 PR。
- **需要你点头时才动手**：执行命令前可以要求审批，允许一次或整个会话。
- **手机也能管**：电脑上的 N9 可以作为服务端，用手机或另一台电脑远程查看和审批。
- **开源**：全部代码公开，可以自己构建和修改。

## 下载安装

| 系统                       | 安装包          | 安装方法                                     |
| -------------------------- | --------------- | -------------------------------------------- |
| Windows 10/11（x64）       | `N9-*.exe`      | 双击安装，装好后从开始菜单打开 N9            |
| macOS（Apple 芯片 M 系列） | `N9-*.dmg`      | 打开 dmg，把 N9 拖进“应用程序”               |
| Linux（x64）               | `N9-*.AppImage` | `chmod +x N9-*.AppImage`，然后双击或直接运行 |

**在哪里下载**：打开本仓库的 [Actions → Release fork update feed](../../actions/workflows/release-fork.yml)，点最新一次成功的运行，在页面底部的 **Artifacts** 里下载对应系统的安装包（需登录 GitHub）。每次推送 `v*.*.*` 标签都会自动构建一次。

**第一次打开时的提示**：安装包还没有商业签名，系统会提醒一次，按下面操作即可。

- **Windows**：出现“Windows 已保护你的电脑”时，点 **更多信息 → 仍要运行**。
- **macOS**：提示“无法打开”时，到 **系统设置 → 隐私与安全性**，在底部点 **仍要打开**。如果提示“已损坏”，在终端运行 `xattr -cr /Applications/N9.app` 后再打开。
- **Linux**：AppImage 需要 FUSE。Ubuntu 22.04 及以上如果打不开，先运行 `sudo apt install libfuse2`。

## 第一次使用

1. 先装好至少一个 Agent 并登录，例如：
   - Claude Code：安装后运行 `claude auth login`
   - Codex：安装后运行 `codex login`
2. 打开 N9，选择一个项目文件夹。
3. 在输入框里描述你要做的事，选择 Agent 和模型，发送即可。

## 从源码构建

需要 Node.js 和 pnpm。

```bash
pnpm install
pnpm run dev                # 启动本地服务和网页版
pnpm run dist:desktop:win   # 打包 Windows 安装包
pnpm run dist:desktop:dmg   # 打包 macOS 安装包（需在 Mac 上执行）
pnpm run dist:desktop:linux # 打包 Linux AppImage
```

## 更多文档

- [安装与首次运行](./docs/user/install.md)
- [手机或其他电脑远程访问](./docs/user/remote-access.md)
- [常见问题](./docs/user/faq.md)
- [全部文档](./docs/README.md)
