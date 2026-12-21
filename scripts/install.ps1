# Installs the N9 CLI from N9's Cloudflare R2 mirror (with GitHub Releases fallback) or an
# explicit trusted HTTPS update feed on Windows. Needs only PowerShell 5.1+; no Node, npm, or compiler.
#
#   irm https://n9.codes/install.ps1 | iex
#
# Environment (each N9_ name also accepts its N9CODE_ spelling):
#   N9_CHANNEL           release train to follow: stable, nightly, or preview
#                        (default: stable; preview is a maintainers' test train)
#   N9_VERSION           exact version to install (overrides N9_CHANNEL)
#   N9_HOME              N9 home directory (default: ~\.n9)
#   N9_INSTALL_BIN_DIR   where n9.cmd goes (default: ~\.local\bin)
#   N9_RELEASE_BASE_URL  explicit trusted update feed (disables automatic R2->GitHub fallback):
#                        N9's GitHub releases, download.berserkapi.com, or a Generic Feed with
#                        v<version>/ folders (default for stable: https://download.berserkapi.com
#                        with fallback to https://github.com/kwannz/N9/releases; loopback allowed
#                        for local tests)
#
# The archive is unpacked into $N9_HOME\runtime\versions\<version>, the
# same layout `n9 service install` uses, so the service reuses this download.
$ErrorActionPreference = "Stop"

# N9_<X> wins over N9CODE_<X>; the rest of this script reads only the N9CODE_ names.
foreach ($suffix in "CHANNEL", "VERSION", "HOME", "INSTALL_BIN_DIR", "RELEASE_BASE_URL") {
  $value = [Environment]::GetEnvironmentVariable("N9_$suffix")
  if ($null -ne $value) { Set-Item -Path "Env:N9CODE_$suffix" -Value $value }
}
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$repo = "kwannz/N9"
$mirrorFeed = "https://download.berserkapi.com"
$githubFeed = "https://github.com/$repo/releases"
$explicitBaseUrl = [bool]$env:N9CODE_RELEASE_BASE_URL
$baseUrl = if ($explicitBaseUrl) { $env:N9CODE_RELEASE_BASE_URL.TrimEnd("/") } else { $githubFeed }
# A GitHub feed keeps each release's files on its tag; a Generic Feed has v<version>/ folders.
$githubLayout = $baseUrl -ceq $githubFeed
$latestUrl = if ($githubLayout) { "$baseUrl/latest/download" } else { $baseUrl }
$latestReleaseUrl = if ($githubLayout) { "$baseUrl/latest" } else { "$baseUrl/$repo/releases/latest" }
$apiUrl = if ($githubLayout) { "https://api.github.com" } else { $baseUrl }
function Test-TrustedFeedUrl([string] $candidate) {
  if ($candidate -ceq $githubFeed) { return $true }
  $parsed = $null
  if (-not [Uri]::TryCreate($candidate, [UriKind]::Absolute, [ref]$parsed)) { return $false }
  if ($parsed.UserInfo -ne "") { return $false }
  $hostName = $parsed.Host.ToLowerInvariant()
  if ($parsed.Scheme -eq "https" -and ($hostName -eq "n9.codes" -or $hostName -eq "releases.n9.codes" -or $hostName -eq "download.berserkapi.com")) { return $true }
  if (($parsed.Scheme -eq "http" -or $parsed.Scheme -eq "https") -and ($hostName -eq "127.0.0.1" -or $hostName -eq "localhost" -or $hostName -eq "::1")) { return $true }
  return $false
}
$n9Home = if ($env:N9CODE_HOME) { $env:N9CODE_HOME } else { Join-Path $HOME ".n9" }
$binDir = if ($env:N9CODE_INSTALL_BIN_DIR) { $env:N9CODE_INSTALL_BIN_DIR } else { Join-Path $HOME ".local\bin" }
# Absolute, so PATH never gets a folder that changes with the working directory.
$binDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($binDir)

function Fail([string] $message) {
  Write-Error "n9 install: $message"
  exit 1
}
if (-not (Test-TrustedFeedUrl $baseUrl)) {
  Fail "N9CODE_RELEASE_BASE_URL must be a trusted HTTPS update feed (loopback http/https is allowed for local tests)"
}

$terminal = -not [Console]::IsErrorRedirected -and $env:TERM -ne "dumb"
$interactive = $terminal -and $Host.UI.SupportsVirtualTerminal
if ($interactive) {
  # Legacy code pages may support ANSI escapes but not the logo or bar glyphs.
  $glyphs = -join [char[]](0x2588, 0x2580, 0x2584, 0x25A0, 0x00B7)
  $encoding = [Console]::Error.Encoding
  $interactive = $encoding.GetString($encoding.GetBytes($glyphs)) -eq $glyphs
}
$esc = [char]27
$reset = $bold = $muted = $accent = $green = ""
if ($interactive -and -not $env:NO_COLOR) {
  $reset = "$esc[0m"; $bold = "$esc[1m"; $muted = "$esc[2m"
  $accent = "$esc[94m"; $green = "$esc[32m"
}
function Step([string] $message) {
  if ($interactive) { [Console]::Error.Write("`r$esc[2K  $muted$message$reset") }
  else { [Console]::Error.WriteLine("  $message") }
}
function Draw-Download([long] $bytes, [long] $total) {
  if (-not $interactive) { return }
  $columns = [Console]::WindowWidth
  if ($columns -le 0) { $columns = 80 }
  if ($total -gt 0 -and $columns -ge 9) {
    $percent = [Math]::Min(100, [Math]::Floor($bytes * 100.0 / $total))
    $width = [Math]::Min(32, $columns - 8)
    $filled = [int][Math]::Floor($percent * $width / 100)
    $bar = ([string][char]0x25A0) * $filled
    $rest = ([string][char]0x00B7) * ($width - $filled)
    $sizes = ("  {0:F1} / {1:F1} MB" -f ($bytes / 1MB), ($total / 1MB))
    if ($width + 7 + $sizes.Length -ge $columns) { $sizes = "" }
    [Console]::Error.Write(("`r$esc[2K  $accent$bar$reset$muted$rest$reset {0,3}%" -f $percent) + "$muted$sizes$reset")
  } else {
    $line = if ($columns -ge 32) { "  Downloading  {0:F1} MB" -f ($bytes / 1MB) } else { "  {0:F1} MB" -f ($bytes / 1MB) }
    [Console]::Error.Write("`r$esc[2K" + $line.Substring(0, [Math]::Min($line.Length, $columns - 1)))
  }
}
# Waits 1, 2, then 4 s before retrying a 408, 429, 5xx, or network error (status 0).
# Retry-After is ignored so a throttled GitHub cannot stall the install for minutes.
function Wait-Retry([int] $status, [int] $attempt) {
  if ($attempt -ge 4 -or ($status -ge 400 -and $status -lt 500 -and $status -ne 408 -and $status -ne 429)) { return $false }
  Start-Sleep -Seconds ([Math]::Pow(2, $attempt - 1))
  return $true
}
function Invoke-Retrying([scriptblock] $request) {
  for ($attempt = 1; ; $attempt++) {
    try { return & $request }
    catch { if (-not (Wait-Retry ([int]$_.Exception.Response.StatusCode) $attempt)) { throw } }
  }
}
function Fetch([string] $uri, [string] $destination, [switch] $progress) {
  if (-not $progress -or -not $interactive) {
    $ProgressPreference = if ($progress -and $terminal) { "Continue" } else { "SilentlyContinue" }
    Invoke-Retrying { Invoke-WebRequest -Uri $uri -OutFile $destination -UseBasicParsing }
    return
  }
  Add-Type -AssemblyName System.Net.Http
  $client = New-Object System.Net.Http.HttpClient
  $response = $source = $file = $null
  try {
    for ($attempt = 1; ; $attempt++) {
      try { $response = $client.GetAsync($uri, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult() }
      catch { if (Wait-Retry 0 $attempt) { continue } throw }
      if ($response.IsSuccessStatusCode -or -not (Wait-Retry ([int]$response.StatusCode) $attempt)) { break }
      $response.Dispose()
    }
    $response.EnsureSuccessStatusCode() | Out-Null
    $source = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
    $file = [IO.File]::Create($destination)
    $buffer = New-Object byte[] 65536
    $bytes = 0L
    $clock = [Diagnostics.Stopwatch]::StartNew()
    Draw-Download 0 $response.Content.Headers.ContentLength
    while (($count = $source.Read($buffer, 0, $buffer.Length)) -gt 0) {
      $file.Write($buffer, 0, $count)
      $bytes += $count
      if ($clock.ElapsedMilliseconds -ge 100) {
        Draw-Download $bytes $response.Content.Headers.ContentLength
        $clock.Restart()
      }
    }
    Draw-Download $bytes $bytes
    [Console]::Error.WriteLine()
  } finally {
    if ($file) { $file.Dispose() }
    if ($source) { $source.Dispose() }
    if ($response) { $response.Dispose() }
    $client.Dispose()
  }
}
if ($interactive) {
  # Block characters are constructed so this file also loads correctly in PowerShell 5.1.
  $mark = @(
    " ##              ## ",
    " ####__________#### ",
    "####################",
    "###   ##    ##   ###",
    " ^################^ "
  )
  [Console]::Error.WriteLine()
  for ($i = 0; $i -lt $mark.Length; $i++) {
    $row = $mark[$i].Replace('#', [char]0x2588).Replace('^', [char]0x2580).Replace('_', [char]0x2584)
    $label = if ($i -eq 1) { "     ${bold}N9$reset" } elseif ($i -eq 2) { "     ${muted}CLI installer$reset" } else { "" }
    [Console]::Error.WriteLine("  $bold$row$reset$label")
  }
  [Console]::Error.WriteLine()
}
Step "Finding your release..."

# PROCESSOR_ARCHITEW6432 bypasses WOW64 emulation; 5.1 hosts can lack RuntimeInformation's required .NET version.
$rawArch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$arch = switch ($rawArch) {
  "AMD64" { "x64" }
  default { Fail "unsupported architecture $rawArch; n9 release archives support darwin-arm64, linux-x64, and win32-x64" }
}

$channel = if ($env:N9CODE_CHANNEL) { $env:N9CODE_CHANNEL } else { "stable" }
$version = $env:N9CODE_VERSION
if (-not $version) {
  $tagPattern = switch ($channel) {
    "stable" { '^v\d+\.\d+\.\d+$' }
    "nightly" { '^v\d+\.\d+\.\d+-nightly\.\d+\.\d+$' }
    "preview" { '^v\d+\.\d+\.\d+-preview\.\d+\.\d+$' }
    default { Fail "N9CODE_CHANNEL must be stable, nightly, or preview" }
  }
  if ($channel -eq "stable") {
    $tag = $null
    if (-not $explicitBaseUrl) {
      # Default stable installs try the R2 mirror first and fall back to GitHub Releases on failure.
      try {
        $manifest = Invoke-Retrying { Invoke-RestMethod -Uri "$mirrorFeed/latest-release.json" -Headers @{ "User-Agent" = "n9-install"; "Accept" = "application/json" } }
        if ($manifest.version -match '^\d+\.\d+\.\d+$') { $tag = "v$($manifest.version)" }
      } catch {}
      if (-not $tag) { Step "Mirror unavailable; falling back to GitHub Releases..." }
    }
    if (-not $tag) {
      # Unified Generic Feed manifest is authoritative; legacy release metadata on
      # the same trusted origin remains only as a compatibility fallback.
      try {
        $manifest = Invoke-Retrying { Invoke-RestMethod -Uri "$latestUrl/latest-release.json" -Headers @{ "User-Agent" = "n9-install"; "Accept" = "application/json" } }
        if ($manifest.version -match '^\d+\.\d+\.\d+$') { $tag = "v$($manifest.version)" }
      } catch {}
    }
    if (-not $tag) {
      $release = Invoke-Retrying { Invoke-RestMethod -Uri $latestReleaseUrl -Headers @{ "User-Agent" = "n9-install"; "Accept" = "application/json" } }
      $tag = ($release | Where-Object { $_.tag_name -match $tagPattern }).tag_name
    }
  } else {
    $tag = $null
    for ($page = 1; -not $tag -and $page -le 10; $page++) {
      $releases = Invoke-Retrying { Invoke-RestMethod -Uri "$apiUrl/repos/$repo/releases?per_page=100&page=$page" -Headers @{ "User-Agent" = "n9-install" } }
      $tag = ($releases | Where-Object { -not $_.draft -and $_.tag_name -match $tagPattern } | Select-Object -First 1).tag_name
      if (-not $releases) { break }
    }
  }
  if (-not $tag) { Fail "could not find a $channel release; set N9CODE_VERSION" }
  $version = $tag.Substring(1)
}
if ($version -match '-preview\.') {
  Write-Warning "N9 $version is a preview build. Preview builds are cut by maintainers from unreleased branches to exercise the release pipeline. They can be broken, receive no fixes, and are never offered as updates. Set N9CODE_CHANNEL=stable (the default) for a supported build."
  if ($channel -ne "preview" -and -not $env:N9CODE_VERSION) {
    Fail "refusing a preview build that was not explicitly requested"
  }
}

$stem = "n9-$version-win32-$arch"
$archive = "$stem.zip"
$versionsDir = Join-Path $n9Home "runtime\versions"
$targetDir = Join-Path $versionsDir $version
$marker = Join-Path $targetDir ".install-complete"

if ((Test-Path $marker) -and ((Get-Content $marker -Raw).Trim() -eq $version)) {
  Step "Version $version is already downloaded."
} else {
  New-Item -ItemType Directory -Force -Path $versionsDir | Out-Null
  $staging = Join-Path $versionsDir (".staging-" + [System.IO.Path]::GetRandomFileName())
  New-Item -ItemType Directory -Path $staging | Out-Null
  try {
    function Install-ArchiveFromFeed([string] $candidateUrl) {
      $checksumsPath = Join-Path $staging "SHA256SUMS"
      $archivePath = Join-Path $staging $archive
      Remove-Item $checksumsPath, $archivePath -Force -ErrorAction SilentlyContinue
      try {
        Fetch "$candidateUrl/SHA256SUMS" $checksumsPath
      } catch {
        $status = $_.Exception.Response.StatusCode.value__
        if ($status -eq 404) {
          return @{
            Ok = $false
            Error = "N9 $version has no release archive for win32-$arch; releases before the self-contained CLI can only be installed with 'npm install -g n9@$version'"
            Exception = $null
          }
        }
        return @{ Ok = $false; Error = $null; Exception = $_.Exception }
      }
      $expectedLine = (Get-Content $checksumsPath | Where-Object { $_ -match "\s\*?$([regex]::Escape($archive))$" } | Select-Object -First 1)
      if (-not $expectedLine) {
        return @{ Ok = $false; Error = "$archive is not listed in SHA256SUMS"; Exception = $null }
      }
      try {
        Fetch "$candidateUrl/$archive" $archivePath -progress
      } catch {
        return @{ Ok = $false; Error = $null; Exception = $_.Exception }
      }
      Step "Verifying the download..."
      $expected = ($expectedLine -split "\s+")[0].ToLowerInvariant()
      $actual = (Get-FileHash -Algorithm SHA256 $archivePath).Hash.ToLowerInvariant()
      if ($actual -ne $expected) {
        return @{ Ok = $false; Error = "checksum mismatch for $archive"; Exception = $null }
      }
      return @{ Ok = $true; Error = $null; Exception = $null }
    }

    if ($interactive) { [Console]::Error.Write("`r$esc[2K") }
    [Console]::Error.WriteLine("  ${muted}Installing$reset N9 $bold$version$reset`n")
    Step "Downloading..."
    $versionUrl = if ($githubLayout) { "$baseUrl/download/v$version" } else { "$baseUrl/v$version" }
    $isStrictStable = $version -match '^\d+\.\d+\.\d+$'
    $downloadResult = if (-not $explicitBaseUrl -and $isStrictStable) {
      $mirrorResult = Install-ArchiveFromFeed "$mirrorFeed/v$version"
      if ($mirrorResult.Ok) {
        $mirrorResult
      } else {
        Step "Mirror unavailable; falling back to GitHub Releases..."
        Install-ArchiveFromFeed $versionUrl
      }
    } else {
      Install-ArchiveFromFeed $versionUrl
    }
    if (-not $downloadResult.Ok) {
      if ($downloadResult.Error) { Fail $downloadResult.Error }
      throw $downloadResult.Exception
    }

    Step "Extracting N9..."
    # The archive module reads the global preference, not the caller's local scope.
    $savedProgress = $global:ProgressPreference
    try {
      $global:ProgressPreference = "SilentlyContinue"
      Expand-Archive -Path (Join-Path $staging $archive) -DestinationPath $staging -Force
    } finally { $global:ProgressPreference = $savedProgress }
    Get-ChildItem (Join-Path $staging $stem) | Move-Item -Destination $staging
    Remove-Item (Join-Path $staging $stem), (Join-Path $staging $archive), (Join-Path $staging "SHA256SUMS") -Recurse -Force

    & (Join-Path $staging "n9.exe") --version | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail "the downloaded executable does not run" }
    Set-Content -Path (Join-Path $staging ".install-complete") -Value $version -NoNewline

    if (Test-Path $targetDir) { Remove-Item $targetDir -Recurse -Force }
    Move-Item $staging $targetDir
  } catch {
    if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
    throw
  }
}

Step "Setting up the n9 command..."
New-Item -ItemType Directory -Force -Path $binDir | Out-Null
$utf8 = New-Object System.Text.UTF8Encoding $false
# Full paths, so a target like versions\..\other cannot pass as ours.
$ownedPrefix = [System.IO.Path]::GetFullPath($versionsDir).TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
# What is at $path: empty, ours (runs a version in this home), or foreign. Never the desktop
# app's shim or someone else's command.
function Get-SlotKind([string] $path) {
  if (-not (Test-Path -LiteralPath $path)) { return "empty" }
  # The shim is UTF-8 without a BOM; Windows PowerShell 5.1 reads files as ANSI by default.
  $existing = [System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8)
  # Only a shim exactly as written here counts; a user's wrapper that also runs n9.exe does not.
  if (-not ($existing -match '^@echo off\r?\n"([^"]+)" %\*\s*$')) { return "foreign" }
  $existingTarget = [System.IO.Path]::GetFullPath($Matches[1])
  # Exactly <version>\n9.exe, never another program inside a version.
  if ($existingTarget.StartsWith($ownedPrefix, [System.StringComparison]::OrdinalIgnoreCase) -and
    ($existingTarget.Substring($ownedPrefix.Length) -match '^[^\\/]+\\n9\.exe$')) { return "ours" }
  return "foreign"
}
# Something else at `n9.cmd` is left alone.
$command = "n9"
$shim = Join-Path $binDir "n9.cmd"
if ((Get-SlotKind $shim) -eq "foreign") {
  Fail "another n9.cmd is already in $binDir. Remove it and run this again, or run $(Join-Path $targetDir 'n9.exe') directly."
}
# UTF-8 without a BOM: cmd.exe reads the shim as-is, and ASCII would corrupt
# non-ASCII characters in the user's home path.
[System.IO.File]::WriteAllText($shim, "@echo off`r`n`"$(Join-Path $targetDir 'n9.exe')`" %*", $utf8)
# Pruning keeps what this shim points at; a background service cannot see $binDir otherwise.
$launchers = Join-Path $n9Home "runtime\launchers"
$shimPath = (Resolve-Path -LiteralPath $shim).Path
if (-not ((Test-Path $launchers) -and ((Get-Content $launchers) -contains $shimPath))) {
  [System.IO.File]::AppendAllText($launchers, "$shimPath`r`n", (New-Object System.Text.UTF8Encoding $false))
}
if ($interactive) { [Console]::Error.Write("`r$esc[2K") }
[Console]::Error.WriteLine("  ${green}Installed N9 $version$reset`n")
if ($binDir.Contains(";")) {
  # PATH would split the folder at the `;`, so name the command in full instead.
  Write-Host "  Run ${bold}& '$($shim.Replace("'", "''"))'$reset to get started.`n"
} else {
  # Either side may end in a separator. Trim only here: a drive root keeps its `\` for Join-Path.
  $added = ($env:PATH -split ";" | ForEach-Object { $_.TrimEnd('\', '/') }) -notcontains $binDir.TrimEnd('\', '/')
  # `irm | iex` runs in the user's own session, so n9 works in this window right away.
  # Last, so it never shadows another n9.
  if ($added) { $env:Path = "$env:Path;$binDir" }
  # Another command of that name earlier on PATH runs instead, so name this one in full.
  $first = Get-Command $command -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($first -and [System.IO.Path]::GetFullPath($first.Source) -ne [System.IO.Path]::GetFullPath($shimPath)) {
    Write-Host "  Another $command at $($first.Source) runs first, so run ${bold}& '$($shim.Replace("'", "''"))'$reset to use this one.`n"
  } elseif ($added) {
    Write-Host "  Run ${bold}$command$reset to get started. For new windows, add $binDir to your PATH.`n"
  } else {
    Write-Host "  Run ${bold}$command$reset to use N9 here, or ${bold}$command up$reset to use it from your other devices.`n"
  }
}
