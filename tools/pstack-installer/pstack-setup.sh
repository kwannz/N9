#!/usr/bin/env bash
# pstack 一键安装器 (macOS / Linux)
# 用法: ./pstack-setup.sh [install|update|status|auto-on|auto-off]   不带参数时显示菜单
set -u

MARKET="cursor-plugins"
REPO="cursor/plugins"
PLUGIN="pstack@$MARKET"
FAILED=()
AUTO_JS="$(cd "$(dirname "$0")" && pwd)/autoupdate.js"
SETTINGS="$HOME/.claude/settings.json"

export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"

step() { printf '\n\033[36m==> %s\033[0m\n' "$*"; }
has() { command -v "$1" >/dev/null 2>&1; }

SUDO=""
if [ "$(id -u)" -ne 0 ] && has sudo; then SUDO="sudo"; fi

PM=""
if has brew; then PM=brew
elif has apt-get; then PM=apt
elif has dnf; then PM=dnf
elif has pacman; then PM=pacman
fi

pkg_name() { # $1 = 命令名
  case "$1:$PM" in
    gh:pacman) echo github-cli ;;
    *) echo "$1" ;;
  esac
}

pkg_install() {
  case "$PM" in
    brew) brew install "$@" ;;
    apt) $SUDO apt-get update -qq && $SUDO apt-get install -y "$@" ;;
    dnf) $SUDO dnf install -y "$@" ;;
    pacman) $SUDO pacman -S --needed --noconfirm "$@" ;;
    *) return 1 ;;
  esac
}

pkg_upgrade() {
  case "$PM" in
    brew) brew upgrade "$@" || true ;;
    apt) $SUDO apt-get install -y --only-upgrade "$@" ;;
    dnf) $SUDO dnf upgrade -y "$@" ;;
    pacman) $SUDO pacman -S --needed --noconfirm "$@" ;;
  esac
}

need_curl() { has curl || pkg_install curl; }

ensure_tool() { # $1 = 命令名, $2 = 显示名, $3 = 是否更新
  local cmd=$1 name=$2 upgrade=$3
  if has "$cmd"; then
    if [ "$upgrade" = 1 ]; then
      step "更新 $name"
      if [ "$cmd" = bun ] && [ "$PM" != brew ]; then bun upgrade; else pkg_upgrade "$(pkg_name "$cmd")"; fi
    else
      step "$name 已安装"
    fi
    return
  fi
  step "安装 $name"
  if [ "$cmd" = bun ]; then
    if [ "$PM" = brew ]; then brew install oven-sh/bun/bun
    else has unzip || pkg_install unzip; need_curl; curl -fsSL https://bun.sh/install | bash
    fi
  elif [ -z "$PM" ]; then
    FAILED+=("$name: 找不到包管理器 (brew/apt/dnf/pacman)，请手动安装")
    return
  else
    pkg_install "$(pkg_name "$cmd")"
  fi
  hash -r
  has "$cmd" || FAILED+=("$name 安装失败")
}

gh_logged_in() { has gh && gh auth status >/dev/null 2>&1; }
# gh 的令牌会过期并自动刷新，Git 只有把 gh 当凭据助手才能拿到新令牌
gh_git_helper() { has git && git config --global --get-all credential.https://github.com.helper 2>/dev/null | grep -q 'gh.*auth git-credential'; }

# 输出 on / off / unset；缺 bun 或 autoupdate.js 时输出空
auto_get() { has bun && [ -f "$AUTO_JS" ] && bun "$AUTO_JS" "$SETTINGS" get 2>/dev/null; }
auto_set() { [ -n "$(auto_get)" ] && bun "$AUTO_JS" "$SETTINGS" "$1" >/dev/null; }

has_market() { claude plugin marketplace list --json 2>/dev/null | grep -Eq "\"name\": *\"$MARKET\""; }
plugin_block() { claude plugin list --json 2>/dev/null | grep -A4 "\"id\": *\"$PLUGIN\""; }
has_plugin() { plugin_block | grep -q "$PLUGIN"; }
plugin_enabled() { plugin_block | grep -Eq '"enabled": *true'; }

ensure_all() { # $1 = 是否更新
  local upgrade=$1
  ensure_tool git Git "$upgrade"
  ensure_tool gh "GitHub CLI" "$upgrade"
  ensure_tool bun Bun "$upgrade"

  if gh_logged_in && ! gh_git_helper; then
    step "设置 gh 为 Git 凭据助手"
    gh auth setup-git
    gh_git_helper || FAILED+=("设置 Git 凭据助手失败")
  fi

  if ! has claude; then
    step "安装 Claude Code CLI"
    need_curl
    curl -fsSL https://claude.ai/install.sh | bash
    hash -r
    if ! has claude; then FAILED+=("Claude Code CLI 安装失败"); return; fi
  elif [ "$upgrade" = 1 ]; then
    step "更新 Claude Code CLI"
    claude update
  fi

  if ! has_market; then
    step "添加插件市场 $REPO"
    claude plugin marketplace add "$REPO" || { FAILED+=("添加插件市场失败"); return; }
  elif [ "$upgrade" = 1 ]; then
    step "刷新插件市场 $MARKET"
    claude plugin marketplace update "$MARKET" || FAILED+=("刷新插件市场失败")
  fi

  if ! has_plugin; then
    step "安装 $PLUGIN"
    claude plugin install "$PLUGIN" || FAILED+=("pstack 安装失败")
  else
    if [ "$upgrade" = 1 ]; then
      step "更新 $PLUGIN"
      claude plugin update "$PLUGIN" || FAILED+=("pstack 更新失败")
    fi
    if ! plugin_enabled; then
      step "启用 $PLUGIN"
      claude plugin enable "$PLUGIN" || FAILED+=("pstack 启用失败")
    fi
  fi

  # 只在用户从没设过时默认开启，不覆盖用户关掉的选择
  if [ "$(auto_get)" = unset ]; then
    step "开启 pstack 自动更新"
    auto_set on || FAILED+=("开启自动更新失败")
  fi
}

row() { # $1 = 是否正常, $2 = 名称, $3 = 详情
  if [ "$1" = 1 ]; then printf '\033[32m[OK]\033[0m %-22s %s\n' "$2" "$3"
  else printf '\033[33m[!!]\033[0m %-22s %s\n' "$2" "$3"; fi
}

status() {
  local cmd name
  for pair in "git:Git" "gh:GitHub CLI" "bun:Bun"; do
    cmd=${pair%%:*}; name=${pair#*:}
    if has "$cmd"; then row 1 "$name" "$("$cmd" --version 2>/dev/null | head -n1)"
    else row 0 "$name" "未安装"; fi
  done
  if has gh; then
    if gh_logged_in; then
      row 1 "GitHub 登录" "已登录"
      if gh_git_helper; then row 1 "Git 凭据助手" "gh 已接管 github.com"
      else row 0 "Git 凭据助手" "未设置，令牌刷新后 Git 推送会失败。运行: $0 update"; fi
    else row 0 "GitHub 登录" "未登录，PR 相关流程需要: gh auth login"; fi
  fi
  if ! has claude; then row 0 "Claude Code CLI" "未找到"; return; fi
  row 1 "Claude Code CLI" "$(claude --version 2>/dev/null | head -n1)"
  if has_market; then row 1 "插件市场 $MARKET" "已添加 ($REPO)"; else row 0 "插件市场 $MARKET" "未添加"; fi
  if ! has_plugin; then row 0 "pstack" "未安装"
  elif plugin_enabled; then row 1 "pstack" "$(plugin_block | grep -Eo '"version": *"[^"]*"' | grep -Eo '[0-9][^"]*') 已启用"
  else row 0 "pstack" "已安装但被停用"; fi
  case "$(auto_get)" in
    on) row 1 "自动更新" "开启，每次启动 Claude 时更新 pstack" ;;
    off|unset) row 1 "自动更新" "关闭，只在运行 update 时更新" ;;
    *) row 0 "自动更新" "无法读取（需要 Bun 和 autoupdate.js）" ;;
  esac
}

run() { # $1 = 是否更新
  ensure_all "$1"
  step "当前状态"
  status
  if [ ${#FAILED[@]} -gt 0 ]; then
    printf '\n\033[31m有问题:\033[0m\n'
    printf ' - %s\n' "${FAILED[@]}"
    exit 1
  fi
  printf '\n\033[32m完成。重新打开 Claude Code 会话后生效，然后运行 /pstack:poteto-mode\033[0m\n'
}

action=${1:-}
if [ -z "$action" ]; then
  echo "pstack 安装器"
  echo "  1) 安装全部"
  echo "  2) 更新并修复"
  echo "  3) 查看状态"
  if [ "$(auto_get)" = on ]; then echo "  4) 关闭自动更新"; else echo "  4) 开启自动更新"; fi
  read -r -p "选择 [1-4]: " choice
  case "$choice" in
    1) action=install ;; 2) action=update ;; 3) action=status ;;
    4) if [ "$(auto_get)" = on ]; then action=auto-off; else action=auto-on; fi ;;
    *) exit 0 ;;
  esac
fi

case "$action" in
  install) run 0 ;;
  update) run 1 ;;
  status) status ;;
  auto-on|auto-off)
    if auto_set "${action#auto-}"; then echo "自动更新: ${action#auto-}。下次启动 Claude 时生效。"
    else echo "设置失败：需要 Bun 和同目录下的 autoupdate.js"; exit 1; fi ;;
  *) echo "用法: $0 [install|update|status|auto-on|auto-off]"; exit 2 ;;
esac
