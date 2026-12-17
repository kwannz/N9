<p align="center"><img src="./assets/prod/logo.svg" width="96" height="96" alt="N9" /></p>

<h1 align="center">N9</h1>

<p align="center">一个界面，驱动你电脑上所有的编程 Agent。</p>

N9 在你自己的电脑上运行 Claude Code、Codex、OpenCode 等编程 Agent，把它们放进同一个又快又简洁的界面里。用的是你自己的订阅，N9 不转卖 token。

## 下载安装

| 系统               | 安装包          | 安装方法                                          |
| ------------------ | --------------- | ------------------------------------------------- |
| Windows (x64)      | `N9-*.exe`      | 双击运行安装程序                                  |
| macOS (Apple 芯片) | `N9-*.dmg`      | 打开后把 N9 拖进“应用程序”。首次打开请右键 → 打开 |
| Linux (x64)        | `N9-*.AppImage` | `chmod +x N9-*.AppImage`，然后直接运行            |

推送 `v*.*.*` 标签后，GitHub Actions 的 “Release fork update feed” 会自动构建这三个安装包，在该次运行页面的 Artifacts 里下载。

## 第一次使用

N9 需要至少一个已安装并已登录的 Agent，例如：

- Claude Code：安装后运行 `claude auth login`
- Codex：安装后运行 `codex login`

打开 N9，选一个项目文件夹，就可以开始对话了。

## 从源码构建

```bash
pnpm install
pnpm run dev              # 启动本地服务和网页版
pnpm run dist:desktop:win # 打包 Windows 安装包
pnpm run dist:desktop:dmg # 打包 macOS 安装包（需在 Mac 上执行）
pnpm run dist:desktop:linux # 打包 Linux AppImage
```

## 更多文档

- [安装与首次运行](./docs/user/install.md)
- [手机或其他电脑远程访问](./docs/user/remote-access.md)
- [常见问题](./docs/user/faq.md)
- [全部文档](./docs/README.md)
