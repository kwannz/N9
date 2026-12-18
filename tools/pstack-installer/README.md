# pstack 一键安装器

一次装好 [pstack](https://github.com/cursor/plugins/tree/main/pstack)（含 `/pstack:poteto-mode`）以及它需要的工具：Git、GitHub CLI、Bun、Claude Code CLI、`cursor/plugins` 插件市场。

## Windows

双击 `pstack-setup.cmd`，打开图形窗口：

- **安装全部**：只装缺少的部分，已装好的不动。
- **更新并修复**：补装缺少的，升级已有的工具，刷新插件市场，更新 pstack，并重新启用被停用的 pstack。
- **刷新状态**：重新检查每一项。
- **自动更新 pstack** 勾选框：见下面「自动更新」。

点按钮后会弹出命令行窗口，显示详细过程（安装 Git 等可能会弹出管理员授权）。命令行用法：

```powershell
.\pstack-setup.ps1 -Action install   # 或 update / status / auto-on / auto-off
```

需要 winget（Windows 10/11 自带「应用安装程序」）。

## macOS / Linux

```bash
chmod +x pstack-setup.sh
./pstack-setup.sh            # 菜单
./pstack-setup.sh update     # 或 install / status / auto-on / auto-off
```

使用 brew、apt、dnf 或 pacman 安装工具；Bun 和 Claude Code CLI 用官方安装脚本。菜单第 4 项开关自动更新。

## 自动更新

开启后，Claude Code 每次启动时自动更新 cursor-plugins 插件市场和 pstack。这是 Claude Code 自带的功能，安装器只是在 `~/.claude/settings.json` 里替你打开它（`extraKnownMarketplaces.cursor-plugins.autoUpdate`）。

- 首次「安装全部」会默认开启；你关掉以后，安装和更新都不会再改回来。
- 改动在下次启动 Claude 时生效。
- 只管 pstack。Git、GitHub CLI、Bun 等工具仍然通过「更新并修复」更新，因为它们可能需要管理员权限或 sudo。
- 开关需要 Bun 和同目录下的 `autoupdate.js`，复制安装器时请带上整个文件夹。

## 装完以后

- 重新打开 Claude Code 会话，插件才会加载。然后运行 `/pstack:poteto-mode`，可选先运行 `/pstack:setup-pstack`。
- 状态里「GitHub 登录」显示需处理时，运行 `gh auth login`。PR 相关的流程（Babysit、Shipping、Opening a PR）需要登录。
- Windows 上 pstack 自带的 `.sh` 脚本需要用 Git Bash 运行（安装 Git 时已一起装好）。
