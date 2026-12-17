# pstack 一键安装器 (Windows)。无参数运行时打开图形窗口。
# 命令行用法: pstack-setup.ps1 -Action install|update|status|auto-on|auto-off
param(
    [ValidateSet('gui', 'install', 'update', 'status', 'auto-on', 'auto-off')]
    [string]$Action = 'gui',
    [switch]$Pause
)

$Market = 'cursor-plugins'
$Repo = 'cursor/plugins'
$Plugin = "pstack@$Market"
$Tools = @(
    @{ Name = 'Git'; Cmd = 'git'; Winget = 'Git.Git' },
    @{ Name = 'GitHub CLI'; Cmd = 'gh'; Winget = 'GitHub.cli' },
    @{ Name = 'Bun'; Cmd = 'bun'; Winget = 'Oven-sh.Bun' }
)
$AutoJs = Join-Path $PSScriptRoot 'autoupdate.js'
$Settings = Join-Path $env:USERPROFILE '.claude\settings.json'

# 返回 on / off / unset；缺 bun 或 autoupdate.js 时返回 $null
function Get-AutoUpdate {
    if (-not (Get-Command bun -ErrorAction SilentlyContinue) -or -not (Test-Path $AutoJs)) { return $null }
    return (& bun $AutoJs $Settings get 2>$null | Select-Object -First 1)
}

function Set-AutoUpdate([string]$mode) {
    if ($null -eq (Get-AutoUpdate)) { return $false }
    & bun $AutoJs $Settings $mode | Out-Null
    return $LASTEXITCODE -eq 0
}

function Update-PathEnv {
    # 注册表里的 PATH 可能带未展开的 %USERPROFILE%，winget 就在这样的目录里
    $fresh = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
    $all = ([Environment]::ExpandEnvironmentVariables($fresh) + ';' + $env:Path) -split ';' | Where-Object { $_ }
    $env:Path = ($all | Select-Object -Unique) -join ';'
}

function Find-Claude {
    $c = Get-Command claude -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
    $local = Join-Path $env:USERPROFILE '.local\bin\claude.exe'
    if (Test-Path $local) { return $local }
    # Claude 桌面版自带的 CLI，不在 PATH 里
    $bundled = Get-ChildItem "$env:LOCALAPPDATA\Claude-Data\*\claude-code\*\*\claude.exe" -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($bundled) { return $bundled.FullName }
    return $null
}

function Get-ClaudeJson($claude, [string[]]$cliArgs) {
    $raw = & $claude @cliArgs 2>$null | Out-String
    if ($LASTEXITCODE -ne 0 -or -not $raw.Trim()) { return @() }
    $parsed = $raw | ConvertFrom-Json
    return @($parsed)
}

function Get-PluginInfo($claude) {
    $list = Get-ClaudeJson $claude @('plugin', 'list', '--json')
    return $list | Where-Object { $_.id -eq $Plugin } | Select-Object -First 1
}

function Test-Marketplace($claude) {
    $list = Get-ClaudeJson $claude @('plugin', 'marketplace', 'list', '--json')
    return [bool]($list | Where-Object { $_.name -eq $Market })
}

function Test-GhLoggedIn {
    if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { return $false }
    & gh auth status *> $null
    return $LASTEXITCODE -eq 0
}

# gh 的令牌会过期并自动刷新，Git 只有把 gh 当凭据助手才能拿到新令牌
function Test-GhGitHelper {
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) { return $false }
    $helpers = & git config --global --get-all credential.https://github.com.helper 2>$null
    return [bool]($helpers | Where-Object { $_ -like '*gh*auth git-credential*' })
}

function Get-Status {
    Update-PathEnv
    $rows = @()
    foreach ($t in $Tools) {
        $ok = [bool](Get-Command $t.Cmd -ErrorAction SilentlyContinue)
        $detail = if ($ok) { (& $t.Cmd --version 2>$null | Select-Object -First 1) } else { '未安装' }
        $rows += [pscustomobject]@{ Name = $t.Name; Ok = $ok; Detail = "$detail" }
    }
    if (Get-Command gh -ErrorAction SilentlyContinue) {
        $ok = Test-GhLoggedIn
        $rows += [pscustomobject]@{ Name = 'GitHub 登录'; Ok = $ok; Detail = $(if ($ok) { '已登录' } else { '未登录，PR 相关流程需要: gh auth login' }) }
        if ($ok) {
            $helper = Test-GhGitHelper
            $rows += [pscustomobject]@{ Name = 'Git 凭据助手'; Ok = $helper; Detail = $(if ($helper) { 'gh 已接管 github.com' } else { '未设置，令牌刷新后 Git 推送会失败。点「更新并修复」' }) }
        }
    }
    $claude = Find-Claude
    if (-not $claude) {
        $rows += [pscustomobject]@{ Name = 'Claude Code CLI'; Ok = $false; Detail = '未找到' }
        return $rows
    }
    $ver = & $claude --version 2>$null | Select-Object -First 1
    $rows += [pscustomobject]@{ Name = 'Claude Code CLI'; Ok = $true; Detail = "$ver" }
    $hasMarket = Test-Marketplace $claude
    $rows += [pscustomobject]@{ Name = "插件市场 $Market"; Ok = $hasMarket; Detail = $(if ($hasMarket) { "已添加 ($Repo)" } else { '未添加' }) }
    $p = Get-PluginInfo $claude
    if (-not $p) {
        $rows += [pscustomobject]@{ Name = 'pstack'; Ok = $false; Detail = '未安装' }
    } else {
        $rows += [pscustomobject]@{ Name = 'pstack'; Ok = [bool]$p.enabled; Detail = "v$($p.version) " + $(if ($p.enabled) { '已启用' } else { '已安装但被停用' }) }
    }
    $auto = Get-AutoUpdate
    $autoText = switch ($auto) { 'on' { '开启，每次启动 Claude 时更新 pstack' } $null { '无法读取（需要 Bun 和 autoupdate.js）' } default { '关闭，只在点「更新并修复」时更新' } }
    $rows += [pscustomobject]@{ Name = '自动更新'; Ok = ($null -ne $auto); Detail = $autoText }
    return $rows
}

function Write-Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }

function Invoke-Ensure([bool]$upgrade) {
    $failed = @()
    Update-PathEnv
    $hasWinget = [bool](Get-Command winget -ErrorAction SilentlyContinue)
    foreach ($t in $Tools) {
        $present = [bool](Get-Command $t.Cmd -ErrorAction SilentlyContinue)
        if ($present -and -not $upgrade) { Write-Step "$($t.Name) 已安装"; continue }
        if (-not $hasWinget) {
            if (-not $present) { $failed += "$($t.Name): 没有 winget，请先从 Microsoft Store 安装「应用安装程序」" }
            continue
        }
        if ($present) {
            Write-Step "更新 $($t.Name)"
            # 已是最新时 winget 返回非零，不算失败
            winget upgrade --id $t.Winget -e --source winget --silent --accept-package-agreements --accept-source-agreements | Out-Host
        } else {
            Write-Step "安装 $($t.Name)"
            winget install --id $t.Winget -e --source winget --silent --accept-package-agreements --accept-source-agreements | Out-Host
            Update-PathEnv
            if (-not (Get-Command $t.Cmd -ErrorAction SilentlyContinue)) { $failed += "$($t.Name) 安装失败" }
        }
    }
    Update-PathEnv

    if ((Test-GhLoggedIn) -and -not (Test-GhGitHelper)) {
        Write-Step '设置 gh 为 Git 凭据助手'
        & gh auth setup-git | Out-Host
        if (-not (Test-GhGitHelper)) { $failed += '设置 Git 凭据助手失败' }
    }

    $claude = Find-Claude
    if (-not $claude) {
        Write-Step '安装 Claude Code CLI'
        Invoke-RestMethod https://claude.ai/install.ps1 | Invoke-Expression | Out-Host
        Update-PathEnv
        $claude = Find-Claude
        if (-not $claude) { $failed += 'Claude Code CLI 安装失败'; return $failed }
    } elseif ($upgrade -and $claude -notlike "*\Claude-Data\*") {
        Write-Step '更新 Claude Code CLI'
        & $claude update | Out-Host
    }
    Write-Step "使用 Claude CLI: $claude"

    if (-not (Test-Marketplace $claude)) {
        Write-Step "添加插件市场 $Repo"
        & $claude plugin marketplace add $Repo | Out-Host
        if ($LASTEXITCODE -ne 0) { $failed += '添加插件市场失败'; return $failed }
    } elseif ($upgrade) {
        Write-Step "刷新插件市场 $Market"
        & $claude plugin marketplace update $Market | Out-Host
        if ($LASTEXITCODE -ne 0) { $failed += '刷新插件市场失败' }
    }

    $p = Get-PluginInfo $claude
    if (-not $p) {
        Write-Step "安装 $Plugin"
        & $claude plugin install $Plugin | Out-Host
        if ($LASTEXITCODE -ne 0) { $failed += 'pstack 安装失败' }
    } else {
        if ($upgrade) {
            Write-Step "更新 $Plugin"
            & $claude plugin update $Plugin | Out-Host
            if ($LASTEXITCODE -ne 0) { $failed += 'pstack 更新失败' }
        }
        if (-not $p.enabled) {
            Write-Step "启用 $Plugin"
            & $claude plugin enable $Plugin | Out-Host
            if ($LASTEXITCODE -ne 0) { $failed += 'pstack 启用失败' }
        }
    }

    # 只在用户从没设过时默认开启，不覆盖用户关掉的选择
    if ((Get-AutoUpdate) -eq 'unset') {
        Write-Step '开启 pstack 自动更新'
        if (-not (Set-AutoUpdate 'on')) { $failed += '开启自动更新失败' }
    }
    return $failed
}

function Show-Status {
    Get-Status | ForEach-Object {
        $mark = if ($_.Ok) { '[OK]' } else { '[!!]' }
        $color = if ($_.Ok) { 'Green' } else { 'Yellow' }
        Write-Host ("{0} {1,-22} {2}" -f $mark, $_.Name, $_.Detail) -ForegroundColor $color
    }
}

function Invoke-Console([bool]$upgrade) {
    $failed = Invoke-Ensure $upgrade
    Write-Step '当前状态'
    Show-Status
    if ($failed.Count) {
        Write-Host "`n有问题:" -ForegroundColor Red
        $failed | ForEach-Object { Write-Host " - $_" -ForegroundColor Red }
    } else {
        Write-Host "`n完成。重新打开 Claude Code 会话后生效，然后运行 /pstack:poteto-mode" -ForegroundColor Green
    }
    if ($Pause) { Read-Host "`n按回车关闭" | Out-Null }
    if ($failed.Count) { exit 1 }
}

function Show-Gui {
    Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    [System.Windows.Forms.Application]::EnableVisualStyles()

    $form = New-Object System.Windows.Forms.Form
    $form.Text = 'pstack 安装器'
    $form.Size = New-Object System.Drawing.Size(640, 400)
    $form.StartPosition = 'CenterScreen'
    $form.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 9)

    $list = New-Object System.Windows.Forms.ListView
    $list.View = 'Details'
    $list.FullRowSelect = $true
    $list.Dock = 'Fill'
    [void]$list.Columns.Add('组件', 170)
    [void]$list.Columns.Add('状态', 70)
    [void]$list.Columns.Add('详情', 370)

    $hint = New-Object System.Windows.Forms.Label
    $hint.Dock = 'Top'
    $hint.Height = 28
    $hint.TextAlign = 'MiddleLeft'
    $hint.Text = '  安装 Git、GitHub CLI、Bun、Claude Code CLI 和 pstack 插件。'

    $bar = New-Object System.Windows.Forms.FlowLayoutPanel
    $bar.Dock = 'Bottom'
    $bar.Height = 44
    $bar.Padding = New-Object System.Windows.Forms.Padding(6)

    $btnInstall = New-Object System.Windows.Forms.Button
    $btnInstall.Text = '安装全部'
    $btnInstall.AutoSize = $true
    $btnUpdate = New-Object System.Windows.Forms.Button
    $btnUpdate.Text = '更新并修复'
    $btnUpdate.AutoSize = $true
    $btnRefresh = New-Object System.Windows.Forms.Button
    $btnRefresh.Text = '刷新状态'
    $btnRefresh.AutoSize = $true
    $chkAuto = New-Object System.Windows.Forms.CheckBox
    $chkAuto.Text = '自动更新 pstack（每次启动 Claude 时）'
    $chkAuto.AutoSize = $true
    $chkAuto.Margin = New-Object System.Windows.Forms.Padding(12, 7, 3, 3)
    $bar.Controls.AddRange(@($btnInstall, $btnUpdate, $btnRefresh, $chkAuto))

    $form.Controls.Add($list)
    $form.Controls.Add($hint)
    $form.Controls.Add($bar)

    $script:ui = @{ Form = $form; List = $list; Hint = $hint; Auto = $chkAuto; Syncing = $false; Buttons = @($btnInstall, $btnUpdate, $btnRefresh, $chkAuto); Proc = $null }

    $refresh = {
        $script:ui.Hint.Text = '  正在检查…'
        $script:ui.Form.Refresh()
        $script:ui.List.Items.Clear()
        $auto = Get-AutoUpdate
        $script:ui.Syncing = $true
        $script:ui.Auto.Checked = ($auto -eq 'on')
        $script:ui.Auto.Enabled = ($null -ne $auto)
        $script:ui.Syncing = $false
        $rows = Get-Status
        foreach ($r in $rows) {
            $item = New-Object System.Windows.Forms.ListViewItem($r.Name)
            [void]$item.SubItems.Add($(if ($r.Ok) { '正常' } else { '需处理' }))
            [void]$item.SubItems.Add($r.Detail)
            $item.ForeColor = if ($r.Ok) { [System.Drawing.Color]::DarkGreen } else { [System.Drawing.Color]::DarkOrange }
            [void]$script:ui.List.Items.Add($item)
        }
        $bad = @($rows | Where-Object { -not $_.Ok }).Count
        $script:ui.Hint.Text = if ($bad) { "  有 $bad 项需要处理。点「安装全部」或「更新并修复」。" } else { '  全部正常。点「更新并修复」可获取新版本。' }
    }
    $script:ui.Refresh = $refresh

    $timer = New-Object System.Windows.Forms.Timer
    $timer.Interval = 1000
    $timer.Add_Tick({
        if ($script:ui.Proc -and $script:ui.Proc.HasExited) {
            $this.Stop()
            $script:ui.Proc = $null
            $script:ui.Buttons | ForEach-Object { $_.Enabled = $true }
            & $script:ui.Refresh
        }
    })
    $script:ui.Timer = $timer

    $run = {
        param($act)
        $script:ui.Buttons | ForEach-Object { $_.Enabled = $false }
        $script:ui.Hint.Text = '  正在运行，请看弹出的命令行窗口…'
        $script:ui.Proc = Start-Process powershell.exe -PassThru -ArgumentList @(
            '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-Action', $act, '-Pause')
        $script:ui.Timer.Start()
    }
    $script:ui.Run = $run

    $btnInstall.Add_Click({ & $script:ui.Run 'install' })
    $btnUpdate.Add_Click({ & $script:ui.Run 'update' })
    $btnRefresh.Add_Click({ & $script:ui.Refresh })
    $chkAuto.Add_CheckedChanged({
        if ($script:ui.Syncing) { return }
        [void](Set-AutoUpdate $(if ($script:ui.Auto.Checked) { 'on' } else { 'off' }))
        & $script:ui.Refresh
    })
    $form.Add_Shown({ & $script:ui.Refresh })
    [void]$form.ShowDialog()
}

switch ($Action) {
    'gui' { Show-Gui }
    'install' { Invoke-Console $false }
    'update' { Invoke-Console $true }
    'status' { Show-Status }
    { $_ -in 'auto-on', 'auto-off' } {
        if (Set-AutoUpdate $Action.Substring(5)) { Write-Host "自动更新: $($Action.Substring(5))。下次启动 Claude 时生效。" }
        else { Write-Host '设置失败：需要 Bun 和同目录下的 autoupdate.js' -ForegroundColor Red; exit 1 }
    }
}
