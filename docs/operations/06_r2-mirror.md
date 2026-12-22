# Cloudflare R2 下载镜像运维说明

本文说明如何配置和维护 N9 的 Cloudflare R2 下载镜像（GitHub Release 始终保留为备用源）。

## 目录结构与缓存策略

```text
/latest.yml              # Cache-Control: no-cache（绕过 Cloudflare 缓存）
/latest-mac.yml          # Cache-Control: no-cache（绕过 Cloudflare 缓存）
/latest-linux.yml        # Cache-Control: no-cache（绕过 Cloudflare 缓存）
/latest-release.json     # Cache-Control: no-cache（绕过 Cloudflare 缓存）
/v<版本>/                # Cache-Control: public, max-age=31536000, immutable
  ├── N9-<版本>-x64.exe (+ .blockmap)
  ├── N9-<版本>-arm64.dmg (+ .blockmap)
  ├── N9-<版本>-arm64.zip (+ .blockmap)
  ├── N9-x86_64.AppImage
  ├── n9-<版本>-linux-x64.tar.gz
  ├── n9-<版本>-darwin-arm64.tar.gz
  ├── n9-<版本>-win32-x64.zip
  └── SHA256SUMS
```

同步脚本会使用 YAML 解析器改写 `latest*.yml` 里的顶层 `path` 与 `files[].url` 为 `v<版本>/<文件名>`，保持 `sha512` 与 `size` 不变。这可避免不带版本号的 `N9-x86_64.AppImage` 在根目录被新版覆盖。

## Cloudflare 侧配置（一次性）

1. **创建 R2 存储桶**：例如 `n9-releases`。
2. **绑定自定义域名**：在存储桶 Settings → Custom Domains 绑定自有域名（例如 `https://download.example.com`），不要启用 `r2.dev`。
3. **缓存规则（Cache Rules）**：新增一条规则匹配根清单文件（`/latest.yml`、`/latest-mac.yml`、`/latest-linux.yml`、`/latest-release.json`），将 Cache Eligibility 设为 **Bypass cache**。脚本在回读根目录清单时若检测到 `cf-cache-status: HIT` 会直接报错。
4. **创建受限 API Token**：在 R2 → Manage R2 API Tokens 创建令牌，权限仅授予 **Object Read & Write**，范围仅限该存储桶。

## GitHub 仓库配置

请在你自己的终端通过 `gh` 输入密钥，不要将密钥发送到对话、写入文件或拼进命令行参数：

```bash
gh secret set R2_ACCOUNT_ID
gh secret set R2_ACCESS_KEY_ID
gh secret set R2_SECRET_ACCESS_KEY

gh variable set R2_BUCKET --body "n9-releases"
gh variable set N9_DOWNLOAD_BASE_URL --body "https://download.example.com"
```

- 5 项全部未设置时，`mirror-r2.yml` 会输出提示并正常跳过。
- 仅设置部分项时，workflow 会直接报错，避免误配置静默放过。

## 手动同步与重跑

```bash
gh workflow run mirror-r2.yml -f tag=v0.3.4 -f prune_dry_run=true
```

- **幂等重跑**：同名文件内容一致时跳过；内容不同时拒绝覆盖并报错。
- **版本保护**：旧版本不允许覆盖新版本的根目录清单；预发布版本只上传 `/v<版本>/`，不更新根目录 `latest`。
- **清理策略**：仅匹配严格 `v<X.Y.Z>/` 前缀，默认保留最近 5 个正式版且绝不删除当前 `latest` 指向的版本。默认只执行 `--prune-dry-run` 预览将删除的目录；确认无误后再人工执行删除。

## 在 `release-fork.yml` 中调用

```yaml
mirror-r2:
  name: Mirror release to Cloudflare R2
  needs: [validate, publish-feed]
  uses: ./.github/workflows/mirror-r2.yml
  with:
    tag: ${{ needs.validate.outputs.tag }}
    prune_dry_run: true
  secrets: inherit
```

## 中国大陆用户下载与边缘缓存优化

### 1. Cloudflare Edge Cache 与静态下载页 Rewrite（已上线）

实测 R2 自定义域名默认对 `.exe`、`.dmg`、`.zip`、`.AppImage`、`.tar.gz`、`SHA256SUMS` 返回 `cf-cache-status: DYNAMIC`。当前已在 `berserkapi.com` 上线以下规则（`cf-cache-status: HIT` 已验证，所有安装包均 ≤ 272 MB，低于 Free 计划 512 MB 单文件缓存上限）：

- **Cache Rule 表达式**：`(http.host eq "download.berserkapi.com" and starts_with(http.request.uri.path, "/v"))`
- **Cache Eligibility**：**Eligible for cache**
- **Edge TTL**：**Use cache-control header if present, bypass cache if not**（遵守 1 年 immutable）
- **Tiered Cache**：已开启 **Smart Tiered Cache**，亚太节点（香港/新加坡/东京/台北）命中边缘缓存。
- **静态下载页 Rewrite（已上线）**：镜像为每个版本生成无 JS 静态页 `/v<版本>/index.html`，通过 Rewrite Rule 将 `http.host eq "download.berserkapi.com" and starts_with(http.request.uri.path, "/v") and ends_with(http.request.uri.path, "/")` 动态重写为 `concat(http.request.uri.path, "index.html")`。

### 2. 默认 R2 优先与 GitHub 回退行为

- **`release-fork.yml`**：在 `kwannz/N9` 下默认将 `https://download.berserkapi.com` 写入 `app-update.yml`；未配置 R2 变量的第三方 fork 自动使用自身 `https://github.com/<owner>/<repo>/releases/latest/download`。当 `mirror-r2` 成功且配置了 R2 Feed 变量时，`verify-live-feed` 会同时校验 GitHub Release 与 R2 镜像的线上清单。
- **桌面端稳定版更新**：当 `app-update.yml` 指向内置默认源（`download.berserkapi.com` 或 `github.com/kwannz/N9/releases`）且通道为 `latest` 时，优先走 R2 镜像，检查或下载失败时切换并回退至 GitHub Releases 重试一次；`nightly` 与自定义 Feed 保持单源。
- **macOS `manualInstall` 下载页**：未签名构建无法自替换时，菜单对话框提示手动打开下载页；默认稳定版优先打开 `https://download.berserkapi.com/v<版本>/`。
- **CLI 安装脚本**：默认安装稳定版时先尝试 `https://download.berserkapi.com`，元数据、下载或 SHA256 校验失败自动回退至 `https://github.com/kwannz/N9/releases`；显式设置 `N9_RELEASE_BASE_URL` 或 `N9CODE_RELEASE_BASE_URL` 时保持严格单源（禁用自动回退，非受信 URL 直接 fail-closed）。

```bash
# 默认（R2 镜像优先，失败自动回退 GitHub Releases）
curl -fsSL https://raw.githubusercontent.com/kwannz/N9/main/scripts/install.sh | sh

# 显式指定单一来源（禁用自动回退）
curl -fsSL https://raw.githubusercontent.com/kwannz/N9/main/scripts/install.sh \
  | N9_RELEASE_BASE_URL=https://download.berserkapi.com sh

# CLI 自更新
N9_RELEASE_BASE_URL=https://download.berserkapi.com n9 update
```

```powershell
# 默认（R2 镜像优先，失败自动回退 GitHub Releases）
irm https://raw.githubusercontent.com/kwannz/N9/main/scripts/install.ps1 | iex

# 显式指定单一来源（禁用自动回退）
$env:N9_RELEASE_BASE_URL='https://download.berserkapi.com'
irm https://raw.githubusercontent.com/kwannz/N9/main/scripts/install.ps1 | iex
```

### 3. 关于境内节点与合规边界

- 无 ICP 备案域名无法使用 Cloudflare China Network 或大陆境内 CDN（腾讯云/阿里云境内加速）。
- 当前最优零备案方案为 **R2 + Cloudflare Edge Cache（亚太边缘命中）+ GitHub Release 备用源**。
- 若后续完成备案，可将已有 `cdn.berserkapi.com`（腾讯云 CDN / EdgeOne）回源至 `https://download.berserkapi.com` 作为中国大陆优选加速域名，无需重复上传产物。
