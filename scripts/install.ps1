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
$rawBaseUrl = if ($null -ne $env:N9CODE_RELEASE_BASE_URL) { $env:N9CODE_RELEASE_BASE_URL.Trim() } else { "" }
$explicitBaseUrl = $rawBaseUrl -ne ""
$baseUrl = if ($explicitBaseUrl) { $rawBaseUrl.TrimEnd("/") } else { $githubFeed }
function Get-NormalizedGitHubFeed([string] $candidate) {
  if ($candidate.Contains("#") -or $candidate -match '^[a-zA-Z][a-zA-Z0-9+.-]*://[^/?#\\]*@') { return $null }
  $parsed = $null
  if (-not [Uri]::TryCreate($candidate, [UriKind]::Absolute, [ref]$parsed)) { return $null }
  if ($parsed.UserInfo -ne "" -or $parsed.Fragment -ne "" -or $parsed.Query -ne "") { return $null }
  if ($parsed.Scheme.ToLowerInvariant() -ne "https" -or -not $parsed.IsDefaultPort) { return $null }
  if ($parsed.Host.ToLowerInvariant() -ne "github.com") { return $null }
  $path = $parsed.AbsolutePath.TrimEnd("/").ToLowerInvariant()
  if ($path -eq "/kwannz/n9/releases" -or $path -eq "/kwannz/n9/releases/latest/download") {
    return $githubFeed
  }
  return $null
}
$normalizedGitHub = Get-NormalizedGitHubFeed $baseUrl
if ($null -ne $normalizedGitHub) { $baseUrl = $normalizedGitHub }
# A GitHub feed keeps each release's files on its tag; a Generic Feed has v<version>/ folders.
$githubLayout = $baseUrl -ceq $githubFeed
$latestUrl = if ($githubLayout) { "$baseUrl/latest/download" } else { $baseUrl }
$latestReleaseUrl = if ($githubLayout) { "$baseUrl/latest" } else { "$baseUrl/$repo/releases/latest" }
$apiUrl = if ($githubLayout) { "https://api.github.com" } else { $baseUrl }
function Test-TrustedFeedUrl([string] $candidate) {
  if ($null -ne (Get-NormalizedGitHubFeed $candidate)) { return $true }
  if ($candidate.Contains("#") -or $candidate -match '^[a-zA-Z][a-zA-Z0-9+.-]*://[^/?#\\]*@') { return $false }
  $parsed = $null
  if (-not [Uri]::TryCreate($candidate, [UriKind]::Absolute, [ref]$parsed)) { return $false }
  if ($parsed.UserInfo -ne "" -or $parsed.Fragment -ne "") { return $false }
  $scheme = $parsed.Scheme.ToLowerInvariant()
  $hostName = $parsed.Host.ToLowerInvariant()
  if ($scheme -eq "https" -and $parsed.IsDefaultPort -and ($hostName -eq "n9.codes" -or $hostName -eq "releases.n9.codes" -or $hostName -eq "download.berserkapi.com")) { return $true }
  if (($scheme -eq "http" -or $scheme -eq "https") -and ($hostName -eq "127.0.0.1" -or $hostName -eq "localhost" -or $hostName -eq "::1" -or $hostName -eq "[::1]")) { return $true }
  return $false
}
function Get-NormalizedUrlOrigin([Uri] $uri) {
  $scheme = $uri.Scheme.ToLowerInvariant()
  $hostName = $uri.Host.ToLowerInvariant()
  if ($hostName -eq "::1") { $hostName = "[::1]" }
  if ($uri.IsDefaultPort) { return "${scheme}://${hostName}" }
  return "${scheme}://${hostName}:$($uri.Port)"
}
function Test-TrustedRedirectUri([Uri] $initialUri, [Uri] $candidateUri) {
  if ($candidateUri.UserInfo -ne "" -or $candidateUri.Fragment -ne "" -or $candidateUri.OriginalString.Contains("#")) { return $false }
  $candScheme = $candidateUri.Scheme.ToLowerInvariant()
  if ($candScheme -ne "http" -and $candScheme -ne "https") { return $false }
  $initScheme = $initialUri.Scheme.ToLowerInvariant()
  $initHost = $initialUri.Host.ToLowerInvariant()
  $initPath = $initialUri.AbsolutePath.ToLowerInvariant()
  $candHost = $candidateUri.Host.ToLowerInvariant()
  $candPath = $candidateUri.AbsolutePath.ToLowerInvariant()
  if ($initScheme -eq "https" -and $initialUri.IsDefaultPort -and $initHost -eq "github.com" -and $initPath.StartsWith("/kwannz/n9/releases/")) {
    if ($candScheme -ne "https" -or -not $candidateUri.IsDefaultPort) { return $false }
    if ($candHost -eq "release-assets.githubusercontent.com" -or $candHost -eq "objects.githubusercontent.com") { return $true }
    return ($candHost -eq "github.com" -and $candPath.StartsWith("/kwannz/n9/releases/"))
  }
  if ($initScheme -eq "https" -and $initialUri.IsDefaultPort -and $initHost -eq "api.github.com") {
    return ($candScheme -eq "https" -and $candidateUri.IsDefaultPort -and $candHost -eq "api.github.com")
  }
  return ((Get-NormalizedUrlOrigin $candidateUri) -ceq (Get-NormalizedUrlOrigin $initialUri))
}
function New-FatalRedirectException([string] $message) {
  $exception = New-Object System.InvalidOperationException($message)
  $exception.Data["n9Fatal"] = $true
  return $exception
}
function Get-HttpStatusCode($exception) {
  if ($null -eq $exception) { return 0 }
  if ($null -ne $exception.Data -and $exception.Data.Contains("n9StatusCode")) {
    return [int]$exception.Data["n9StatusCode"]
  }
  $respProp = $exception.PSObject.Properties["Response"]
  $resp = if ($null -ne $respProp) { $respProp.Value } else { $null }
  if ($null -eq $resp) { return 0 }
  $statusProp = $resp.PSObject.Properties["StatusCode"]
  if ($null -ne $statusProp -and $null -ne $statusProp.Value) { return [int]$statusProp.Value }
  return 0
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
  Fail "N9_RELEASE_BASE_URL must be a trusted HTTPS update feed (loopback http/https is allowed for local tests)"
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
function Invoke-HttpRequest([string] $uri, [string] $destination, [string] $accept, [switch] $progress) {
  Add-Type -AssemblyName System.Net.Http
  $handler = New-Object System.Net.Http.HttpClientHandler
  $handler.AllowAutoRedirect = $false
  $client = New-Object System.Net.Http.HttpClient($handler)
  $initialUri = New-Object System.Uri($uri)
  $currentUri = $initialUri
  $hops = 0
  $response = $source = $file = $null
  try {
    while ($true) {
      for ($attempt = 1; ; $attempt++) {
        try {
          $request = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Get, $currentUri)
          $request.Headers.TryAddWithoutValidation("User-Agent", "n9-install") | Out-Null
          if ($accept) { $request.Headers.TryAddWithoutValidation("Accept", $accept) | Out-Null }
          $response = $client.SendAsync($request, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
          $request.Dispose()
        } catch {
          if (Wait-Retry 0 $attempt) { continue }
          throw
        }
        $status = [int]$response.StatusCode
        if ($response.IsSuccessStatusCode -or $status -in 301, 302, 303, 307, 308 -or -not (Wait-Retry $status $attempt)) { break }
        $response.Dispose()
        $response = $null
      }
      if ($null -ne $response.RequestMessage -and $null -ne $response.RequestMessage.RequestUri -and -not (Test-TrustedRedirectUri $initialUri $response.RequestMessage.RequestUri)) {
        throw (New-FatalRedirectException "the update feed redirected to an untrusted host")
      }
      $status = [int]$response.StatusCode
      if ($status -in 301, 302, 303, 307, 308) {
        $hops++
        if ($hops -gt 10) {
          throw (New-FatalRedirectException "too many redirects from the update feed")
        }
        $location = $response.Headers.Location
        $response.Dispose()
        $response = $null
        if ($null -eq $location) {
          throw (New-FatalRedirectException "the update feed redirected to an untrusted host")
        }
        $nextUri = if ($location.IsAbsoluteUri) { $location } else { New-Object System.Uri($currentUri, $location) }
        if (-not (Test-TrustedRedirectUri $initialUri $nextUri)) {
          throw (New-FatalRedirectException "the update feed redirected to an untrusted host")
        }
        $currentUri = $nextUri
        continue
      }
      if (-not $response.IsSuccessStatusCode) {
        $httpError = New-Object System.Net.Http.HttpRequestException("GET $currentUri returned HTTP $status")
        $httpError.Data["n9StatusCode"] = $status
        throw $httpError
      }
      if (-not $destination) {
        return $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
      }
      $source = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
      $file = [IO.File]::Create($destination)
      $buffer = New-Object byte[] 65536
      $bytes = 0L
      $showProgress = $progress -and $interactive
      $total = if ($null -ne $response.Content.Headers.ContentLength) { [long]$response.Content.Headers.ContentLength } else { 0L }
      $clock = [Diagnostics.Stopwatch]::StartNew()
      if ($showProgress) { Draw-Download 0 $total }
      while (($count = $source.Read($buffer, 0, $buffer.Length)) -gt 0) {
        $file.Write($buffer, 0, $count)
        $bytes += $count
        if ($showProgress -and $clock.ElapsedMilliseconds -ge 100) {
          Draw-Download $bytes $total
          $clock.Restart()
        }
      }
      if ($showProgress) {
        Draw-Download $bytes $bytes
        [Console]::Error.WriteLine()
      }
      return
    }
  } finally {
    if ($file) { $file.Dispose() }
    if ($source) { $source.Dispose() }
    if ($response) { $response.Dispose() }
    $client.Dispose()
    $handler.Dispose()
  }
}
function Fetch([string] $uri, [string] $destination, [switch] $progress) {
  Invoke-HttpRequest -Uri $uri -Destination $destination -Accept "*/*" -Progress:$progress | Out-Null
}
function Fetch-Json([string] $uri, [string] $accept) {
  $body = Invoke-HttpRequest -Uri $uri -Destination "" -Accept $accept
  return ($body | ConvertFrom-Json)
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
$mirrorFailed = $false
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
        $manifest = Fetch-Json "$mirrorFeed/latest-release.json" "application/json"
        if ($null -ne $manifest -and $manifest.PSObject.Properties["version"] -and $manifest.version -match '^\d+\.\d+\.\d+$') { $tag = "v$($manifest.version)" }
      } catch {
        if ($null -ne $_.Exception.Data -and $_.Exception.Data.Contains("n9Fatal")) { Fail $_.Exception.Message }
      }
      if (-not $tag) {
        $mirrorFailed = $true
        Step "Mirror unavailable; falling back to GitHub Releases..."
      }
    }
    if (-not $tag) {
      # Unified Generic Feed manifest is authoritative; legacy release metadata on
      # the same trusted origin remains only as a compatibility fallback.
      try {
        $manifest = Fetch-Json "$latestUrl/latest-release.json" "application/json"
        if ($null -ne $manifest -and $manifest.PSObject.Properties["version"] -and $manifest.version -match '^\d+\.\d+\.\d+$') { $tag = "v$($manifest.version)" }
      } catch {
        if ($null -ne $_.Exception.Data -and $_.Exception.Data.Contains("n9Fatal")) { Fail $_.Exception.Message }
      }
    }
    if (-not $tag) {
      try {
        $release = Fetch-Json $latestReleaseUrl "application/json"
      } catch {
        if ($null -ne $_.Exception.Data -and $_.Exception.Data.Contains("n9Fatal")) { Fail $_.Exception.Message }
        throw
      }
      $tag = ($release | Where-Object { $_.tag_name -match $tagPattern }).tag_name
    }
  } else {
    $tag = $null
    for ($page = 1; -not $tag -and $page -le 10; $page++) {
      try {
        $releases = Fetch-Json "$apiUrl/repos/$repo/releases?per_page=100&page=$page" ""
      } catch {
        if ($null -ne $_.Exception.Data -and $_.Exception.Data.Contains("n9Fatal")) { Fail $_.Exception.Message }
        throw
      }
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
        if ($null -ne $_.Exception.Data -and $_.Exception.Data.Contains("n9Fatal")) { throw }
        $status = Get-HttpStatusCode $_.Exception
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
        if ($null -ne $_.Exception.Data -and $_.Exception.Data.Contains("n9Fatal")) { throw }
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
    $downloadResult = if (-not $explicitBaseUrl -and -not $mirrorFailed -and $isStrictStable) {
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
