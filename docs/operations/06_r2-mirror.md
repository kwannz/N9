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

### 1. 必配：Cloudflare Edge Cache 规则（消灭 `DYNAMIC` 直连北美源站）

实测 R2 自定义域名默认对 `.exe`、`.dmg`、`.zip`、`.AppImage`、`.tar.gz`、`SHA256SUMS` 均返回 `cf-cache-status: DYNAMIC`（即使对象已带 `Cache-Control: public, max-age=31536000, immutable`），每次下载都会穿透回 R2 WNAM 源站。

在 `berserkapi.com` 新增一条 Cache Rule（所有安装包均 ≤ 272 MB，低于 Free 计划 512 MB 单文件缓存上限）：

- **表达式**：`(http.host eq "download.berserkapi.com" and starts_with(http.request.uri.path, "/v"))`
- **Cache Eligibility**：**Eligible for cache**
- **Edge TTL**：**Use cache-control header if present, bypass cache if not**（遵守 1 年 immutable）
- 同时在 **Caching → Tiered Cache** 开启 **Smart Tiered Cache**，让亚太节点（香港/新加坡/东京/台北）命中边缘缓存。

### 2. 静态下载页 Rewrite（可选）

镜像会为每个版本生成无 JS 静态页 `/v<版本>/index.html`。若希望访问 `/v0.3.4/` 直接打开下载页，可在 Cloudflare **Rules → Transform Rules → Rewrite URL** 添加：

- **匹配**：`http.host eq "download.berserkapi.com" and starts_with(http.request.uri.path, "/v") and ends_with(http.request.uri.path, "/")`
- **重写路径（Dynamic）**：`concat(http.request.uri.path, "index.html")`

### 3. 中国大陆服务器安装与更新命令

`download.berserkapi.com` 已加入客户端与安装脚本的受信白名单：

```bash
# Linux / macOS
curl -fsSL https://raw.githubusercontent.com/kwannz/N9/main/scripts/install.sh \
  | N9_RELEASE_BASE_URL=https://download.berserkapi.com sh

# CLI 自更新
N9_RELEASE_BASE_URL=https://download.berserkapi.com n9 update
```

```powershell
# Windows
$env:N9_RELEASE_BASE_URL='https://download.berserkapi.com'
irm https://raw.githubusercontent.com/kwannz/N9/main/scripts/install.ps1 | iex
```

### 4. 关于境内节点与合规边界

- 无 ICP 备案域名无法使用 Cloudflare China Network 或大陆境内 CDN（腾讯云/阿里云境内加速）。
- 当前最优零备案方案为 **R2 + Cloudflare Edge Cache（亚太边缘命中）+ GitHub Release 备用源**。
- 若后续完成备案，可将已有 `cdn.berserkapi.com`（腾讯云 CDN / EdgeOne）回源至 `https://download.berserkapi.com` 作为中国大陆优选加速域名，无需重复上传产物。
