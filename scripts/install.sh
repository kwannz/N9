#!/bin/sh
# Installs the N9 CLI from N9's Cloudflare R2 mirror (with GitHub Releases fallback) or an
# explicit trusted HTTPS update feed. Needs only sh, tar, sha256sum or shasum, and curl or wget;
# no Node, npm, or compiler.
#
#   curl -fsSL https://raw.githubusercontent.com/kwannz/N9/main/scripts/install.sh | sh
#
# Environment (each N9_ name also accepts its N9CODE_ spelling):
#   N9_CHANNEL           release train to follow: stable, nightly, or preview
#                        (default: stable; preview is a maintainers' test train)
#   N9_VERSION           exact version to install (overrides N9_CHANNEL)
#   N9_HOME              N9 home directory (default: ~/.n9)
#   N9_INSTALL_BIN_DIR   where the `n9` command goes (default: ~/.local/bin)
#   N9_RELEASE_BASE_URL  explicit trusted update feed (disables automatic R2->GitHub fallback):
#                        N9's GitHub releases, download.berserkapi.com, or a Generic Feed with
#                        v<version>/ folders (default for stable: https://download.berserkapi.com
#                        with fallback to https://github.com/kwannz/N9/releases; loopback allowed
#                        for local tests)
#
# The archive is unpacked into $N9_HOME/runtime/versions/<version>, the
# same layout `n9 service install` uses, so the service reuses this download
# instead of fetching the release again.
set -eu

# N9_<X> wins over N9CODE_<X>; the rest of this script reads only the N9CODE_ names.
for n9_suffix in CHANNEL VERSION HOME INSTALL_BIN_DIR RELEASE_BASE_URL; do
  eval "if [ -n \"\${N9_${n9_suffix}+x}\" ]; then N9CODE_${n9_suffix}=\"\$N9_${n9_suffix}\"; fi"
done

nl='
'
cr="$(printf '\r')"
tab="$(printf '\t')"
trim_ws() {
  n9_ws="$1"
  while :; do
    case "$n9_ws" in
      " "* | "${tab}"* | "${cr}"* | "${nl}"*) n9_ws="${n9_ws#?}" ;;
      *) break ;;
    esac
  done
  while :; do
    case "$n9_ws" in
      *" " | *"${tab}" | *"${cr}" | *"${nl}") n9_ws="${n9_ws%?}" ;;
      *) break ;;
    esac
  done
  printf '%s' "$n9_ws"
}
to_lower() {
  printf '%s' "$1" | sed 'y/ABCDEFGHIJKLMNOPQRSTUVWXYZ/abcdefghijklmnopqrstuvwxyz/'
}
# Parses http(s) URL into pu_scheme, pu_host, pu_port (default stripped), pu_origin, pu_path, pu_query.
parse_http_url() {
  pu_raw="$1"
  case "$pu_raw" in
    "" | *#* | *" "* | *"${tab}"* | *"${cr}"* | *"${nl}"*) return 1 ;;
    *://*) ;;
    *) return 1 ;;
  esac
  pu_scheme="$(to_lower "${pu_raw%%://*}")"
  case "$pu_scheme" in
    http | https) ;;
    *) return 1 ;;
  esac
  pu_rest="${pu_raw#*://}"
  pu_auth="${pu_rest%%/*}"
  pu_auth="${pu_auth%%\?*}"
  pu_auth="${pu_auth%%\\*}"
  case "$pu_auth" in
    "" | *@* | *\\*) return 1 ;;
  esac
  pu_auth_lower="$(to_lower "$pu_auth")"
  case "$pu_auth_lower" in
    "["*"]")
      pu_host="$pu_auth_lower"
      pu_port=""
      ;;
    "["*"]:"*)
      pu_host="${pu_auth_lower%%]:*}]"
      pu_port="${pu_auth_lower#*]:}"
      case "$pu_port" in
        "" | *[!0-9]*) return 1 ;;
      esac
      ;;
    *:*)
      pu_host="${pu_auth_lower%%:*}"
      pu_port="${pu_auth_lower#*:}"
      case "$pu_port" in
        "" | *[!0-9]*) return 1 ;;
      esac
      ;;
    *)
      pu_host="$pu_auth_lower"
      pu_port=""
      ;;
  esac
  [ -n "$pu_host" ] || return 1
  if { [ "$pu_scheme" = "http" ] && [ "$pu_port" = "80" ]; } ||
    { [ "$pu_scheme" = "https" ] && [ "$pu_port" = "443" ]; }; then
    pu_port=""
  fi
  pu_origin="${pu_scheme}://${pu_host}"
  [ -z "$pu_port" ] || pu_origin="${pu_origin}:${pu_port}"
  pu_tail="${pu_rest#"$pu_auth"}"
  case "$pu_tail" in
    "") pu_path=""; pu_query="" ;;
    \\*) return 1 ;;
    \?*) pu_path=""; pu_query="$pu_tail" ;;
    *\?*) pu_path="${pu_tail%%\?*}"; pu_query="?${pu_tail#*\?}" ;;
    *) pu_path="$pu_tail"; pu_query="" ;;
  esac
  return 0
}
resolve_redirect_url() {
  rr_base="$1"
  rr_loc="$2"
  parse_http_url "$rr_base" || return 1
  case "$rr_loc" in
    "" | *#* | *" "* | *"${tab}"* | *"${cr}"* | *"${nl}"*) return 1 ;;
    *://*) printf '%s' "$rr_loc" ;;
    //*) printf '%s:%s' "$pu_scheme" "$rr_loc" ;;
    /*) printf '%s%s' "$pu_origin" "$rr_loc" ;;
    *)
      rr_dir="$pu_path"
      case "$rr_dir" in
        */*) rr_dir="${rr_dir%/*}/" ;;
        *) rr_dir="/" ;;
      esac
      printf '%s%s%s' "$pu_origin" "$rr_dir" "$rr_loc"
      ;;
  esac
}

repo="kwannz/N9"
mirror_feed="https://download.berserkapi.com"
github_feed="https://github.com/${repo}/releases"
github_feed_lower="$(to_lower "$github_feed")"
api_feed_origin="https://api.github.com"
api_feed_origin_lower="$(to_lower "$api_feed_origin")"
raw_base_url="$(trim_ws "${N9CODE_RELEASE_BASE_URL:-}")"
explicit_base_url=false
if [ -n "$raw_base_url" ]; then
  explicit_base_url=true
fi
base_url="${raw_base_url:-$github_feed}"
while [ "${base_url%/}" != "$base_url" ] && [ "$base_url" != / ]; do base_url="${base_url%/}"; done
trusted_feed_url() {
  case "$1" in *\\*) return 1 ;; esac
  parse_http_url "$1" || return 1
  tf_path="$pu_path"
  while [ "${tf_path%/}" != "$tf_path" ] && [ "$tf_path" != / ]; do tf_path="${tf_path%/}"; done
  tf_path_lower="$(to_lower "$tf_path")"
  if [ -z "$pu_query" ] && { [ "${pu_origin}${tf_path_lower}" = "$github_feed_lower" ] || [ "${pu_origin}${tf_path_lower}" = "${github_feed_lower}/latest/download" ]; }; then
    return 0
  fi
  if [ "$pu_scheme" = "https" ] && [ -z "$pu_port" ]; then
    case "$pu_host" in
      download.berserkapi.com) return 0 ;;
    esac
  fi
  case "$pu_host" in
    127.0.0.1 | localhost | "[::1]") return 0 ;;
  esac
  return 1
}
if parse_http_url "$base_url"; then
  bu_path="$pu_path"
  while [ "${bu_path%/}" != "$bu_path" ] && [ "$bu_path" != / ]; do bu_path="${bu_path%/}"; done
  bu_path_lower="$(to_lower "$bu_path")"
  if [ -z "$pu_query" ] && { [ "${pu_origin}${bu_path_lower}" = "$github_feed_lower" ] || [ "${pu_origin}${bu_path_lower}" = "${github_feed_lower}/latest/download" ]; }; then
    base_url="$github_feed"
  fi
fi
# A GitHub feed keeps each release's files on its tag; a Generic Feed has v<version>/ folders.
if [ "$base_url" = "$github_feed" ]; then
  latest_url="${base_url}/latest/download"
  latest_release_url="${base_url}/latest"
  api_url="$api_feed_origin"
  release_dir() { printf '%s/download/v%s' "$base_url" "$1"; }
else
  latest_url="$base_url"
  latest_release_url="${base_url}/${repo}/releases/latest"
  api_url="$base_url"
  release_dir() { printf '%s/v%s' "$base_url" "$1"; }
fi
trusted_redirect_url() {
  parse_http_url "$1" || return 1
  tr_init_origin="$pu_origin"
  tr_init_path_lower="$(to_lower "$pu_path")"
  case "$2" in *\\*) return 1 ;; esac
  parse_http_url "$2" || return 1
  tr_cand_origin="$pu_origin"
  tr_cand_path_lower="$(to_lower "$pu_path")"
  tr_cand_scheme="$pu_scheme"
  tr_cand_host="$pu_host"
  tr_cand_port="$pu_port"
  case "${tr_init_origin}${tr_init_path_lower}" in
    "${github_feed_lower}"/*)
      if [ "$tr_cand_scheme" = "https" ] && [ -z "$tr_cand_port" ]; then
        case "$tr_cand_host" in
          release-assets.githubusercontent.com | objects.githubusercontent.com) return 0 ;;
        esac
        case "${tr_cand_origin}${tr_cand_path_lower}" in
          "${github_feed_lower}"/*) return 0 ;;
        esac
        return 1
      fi
      # Allow same-origin loopback rewrite during local tests only (prod github_feed is https).
      case "$tr_init_origin" in
        http://127.0.0.1:* | http://localhost:* | http://\[::1\]:* | http://127.0.0.1 | http://localhost | http://\[::1\])
          [ "$tr_cand_origin" = "$tr_init_origin" ] && return 0
          ;;
      esac
      return 1
      ;;
    "${api_feed_origin_lower}"/*)
      [ "$tr_cand_scheme" = "https" ] && [ -z "$tr_cand_port" ] && [ "$tr_cand_origin" = "$api_feed_origin_lower" ]
      return
      ;;
    *)
      [ "$tr_cand_origin" = "$tr_init_origin" ]
      return
      ;;
  esac
}
n9_home="${N9CODE_HOME:-$HOME/.n9}"
case "$n9_home" in
  /*) ;;
  *)
    # Preserve cwd's trailing newlines; trim only pwd's newline and the sentinel.
    n9_cwd="$(pwd -P && printf .)"
    n9_home="${n9_cwd%??}/$n9_home"
    ;;
esac
bin_dir="${N9CODE_INSTALL_BIN_DIR:-$HOME/.local/bin}"
# Trailing slashes would put `//` in the paths the n9 command guard compares.
while [ "${n9_home%/}" != "$n9_home" ] && [ "$n9_home" != / ]; do n9_home="${n9_home%/}"; done
while [ "${bin_dir%/}" != "$bin_dir" ] && [ "$bin_dir" != / ]; do bin_dir="${bin_dir%/}"; done
# Absolute, so the PATH hint never adds a folder that changes with the working directory.
case "$bin_dir" in /*) ;; *) bin_dir="$PWD/$bin_dir" ;; esac

fail() {
  printf '\nn9 install: %s\n' "$1" >&2
  exit 1
}
trusted_feed_url "$base_url" || fail "N9_RELEASE_BASE_URL must be a trusted HTTPS update feed (loopback http/https is allowed for local tests)"

# ANSI stays on stderr, so `curl ... | sh` still gets progress.
interactive=false
if [ -t 2 ] && [ "${TERM:-}" != dumb ]; then interactive=true; fi
reset= bold= muted= accent= green=
if "$interactive" && [ -z "${NO_COLOR:-}" ]; then
  reset="$(printf '\033[0m')"; bold="$(printf '\033[1m')"
  muted="$(printf '\033[2m')"; accent="$(printf '\033[94m')"; green="$(printf '\033[32m')"
fi
step() {
  if "$interactive"; then printf '\r\033[2K  %s%s%s' "$muted" "$1" "$reset" >&2
  else printf '  %s\n' "$1" >&2; fi
}
if "$interactive"; then
  printf '\n%s' "$bold" >&2
  printf '  %s\n' ' ██              ██ ' >&2
  printf '  %s\n' ' ████▄▄▄▄▄▄▄▄▄▄████      N9' >&2
  printf '  %s%s     %sCLI installer%s\n' '████████████████████' "$reset" "$muted" "$reset$bold" >&2
  printf '  %s\n' '███   ██    ██   ███' >&2
  printf '  %s\n' ' ▀████████████████▀ ' >&2
  printf '%s\n' "$reset" >&2
fi
step "Finding your release..."

# Sleeps 1, 2, then 4 s before retrying a 408, 429, 5xx, or network error. Not curl
# --retry: older curl waits out any Retry-After, however long.
backoff() {
  case "$1" in 408 | 429) ;; 4??) return 1 ;; esac
  [ "$2" -lt 4 ] && sleep "$((1 << ($2 - 1)))"
}

header_location() {
  hl_loc=
  if [ -f "$1" ]; then
    while IFS= read -r hl_line || [ -n "$hl_line" ]; do
      hl_line="$(trim_ws "$hl_line")"
      case "$hl_line" in
        HTTP/*) hl_loc= ;;
        [Ll][Oo][Cc][Aa][Tt][Ii][Oo][Nn]:*)
          hl_loc="$(trim_ws "${hl_line#*:}")"
          ;;
      esac
    done < "$1"
  fi
  printf '%s' "$hl_loc"
}
header_status() {
  hs_code=
  if [ -f "$1" ]; then
    while IFS= read -r hs_line || [ -n "$hs_line" ]; do
      hs_line="$(trim_ws "$hs_line")"
      case "$hs_line" in
        "HTTP/"*" "[0-9][0-9][0-9]*)
          hs_rest="${hs_line#*HTTP/}"
          hs_rest="${hs_rest#* }"
          hs_code="${hs_rest%% *}"
          ;;
      esac
    done < "$1"
  fi
  printf '%s' "$hs_code"
}
# Exit 44 on a 404 so callers can tell "no such asset" from a network failure.
# Redirects are validated hop-by-hop before following so an untrusted redirect fails closed immediately.
fetch() {
  init_url="$1"
  current_url="$1"
  accept="${3:-*/*}"
  hops=0
  if command -v curl >/dev/null 2>&1; then
    while :; do
      attempt=1
      while :; do
        code=0; status="$(curl -sS -D "$2.headers" -H "Accept: ${accept}" -w '%{http_code}' "$current_url" -o "$2")" || code=$?
        case "$code:$status" in 0:2?? | 0:301 | 0:302 | 0:303 | 0:307 | 0:308) break ;; esac
        backoff "$status" "$attempt" || break
        attempt=$((attempt + 1))
      done
      if [ "$code" -ne 0 ]; then rm -f "$2.headers"; return 1; fi
      case "$status" in
        2??) rm -f "$2.headers"; return 0 ;;
        301 | 302 | 303 | 307 | 308)
          hops=$((hops + 1))
          [ "$hops" -le 10 ] || { rm -f "$2" "$2.headers"; fail "too many redirects from the update feed"; }
          location="$(header_location "$2.headers")"
          rm -f "$2" "$2.headers"
          [ -n "$location" ] || return 1
          next_url="$(resolve_redirect_url "$current_url" "$location")" || fail "the update feed redirected to an untrusted host"
          trusted_redirect_url "$init_url" "$next_url" || fail "the update feed redirected to an untrusted host"
          current_url="$next_url"
          ;;
        404) rm -f "$2.headers"; return 44 ;;
        *) rm -f "$2.headers"; printf 'GET %s returned HTTP %s\n' "$current_url" "$status" >&2; return 1 ;;
      esac
    done
  elif command -v wget >/dev/null 2>&1; then
    while :; do
      code=0
      wget -q --max-redirect=0 --server-response --header="Accept: ${accept}" "$current_url" -O "$2" 2>"$2.headers" || code=$?
      if [ "$code" -eq 0 ]; then rm -f "$2.headers"; return 0; fi
      status="$(header_status "$2.headers")"
      case "$status" in
        301 | 302 | 303 | 307 | 308)
          hops=$((hops + 1))
          [ "$hops" -le 10 ] || { rm -f "$2" "$2.headers"; fail "too many redirects from the update feed"; }
          location="$(header_location "$2.headers")"
          rm -f "$2" "$2.headers"
          [ -n "$location" ] || return 1
          next_url="$(resolve_redirect_url "$current_url" "$location")" || fail "the update feed redirected to an untrusted host"
          trusted_redirect_url "$init_url" "$next_url" || fail "the update feed redirected to an untrusted host"
          current_url="$next_url"
          ;;
        404) rm -f "$2.headers"; return 44 ;;
        *) cat "$2.headers" >&2; rm -f "$2.headers"; return 1 ;;
      esac
    done
  else
    fail "curl or wget is required"
  fi
}

mb() {
  tenths=$((($1 * 10 + 524288) / 1048576))
  printf '%s.%s' "$((tenths / 10))" "$((tenths % 10))"
}
download_start() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS -w '%{http_code}' -D "$2.headers" "$1" -o "$2" >"$2.status" 2>"$2.errors" &
  else
    wget -q --max-redirect=0 --server-response "$1" -O "$2" 2>"$2.headers" &
  fi
  download_pid=$!
}
# Reaps the finished download, then restarts it if curl hit a transient error.
download_retry() {
  result=0; wait "$download_pid" || result=$?
  download_pid=
  status=
  if [ -f "$2.status" ]; then status="$(cat "$2.status")"; fi
  if [ -z "$status" ]; then status="$(header_status "$2.headers")"; fi
  case "$status" in 301 | 302 | 303 | 307 | 308) return 1 ;; esac
  [ "$result" -ne 0 ] && [ -f "$2.status" ] && backoff "$status" "$attempt" || return 1
  attempt=$((attempt + 1))
  download_start "$dl_current_url" "$2"
}
# Poll the file written by the downloader; no progress-output parsing or extra request.
download() {
  if ! "$interactive"; then fetch "$1" "$2"; return; fi
  dl_init_url="$1"
  dl_current_url="$1"
  dl_hops=0
  while :; do
    attempt=1
    download_start "$dl_current_url" "$2"
    previous=-1
    while kill -0 "$download_pid" 2>/dev/null || download_retry "$dl_current_url" "$2"; do
      bytes=0; total=0
      if [ -f "$2" ]; then bytes="$(wc -c < "$2")"; fi
      if [ -f "$2.headers" ]; then
        while read -r key value; do
          case "$key" in
            HTTP/*) total=0 ;;
            [Cc]ontent-[Ll]ength:) total="${value%"$cr"}" ;;
          esac
        done < "$2.headers"
      fi
      case "$total" in ''|*[!0-9]*) total=0 ;; esac
      if [ "$bytes" -ne "$previous" ]; then
        if [ "$total" -gt 0 ]; then
          percent=$((bytes * 100 / total)); [ "$percent" -le 100 ] || percent=100
          filled=$((percent * 32 / 100)); bar=; rest=; n=0
          while [ "$n" -lt 32 ]; do
            if [ "$n" -lt "$filled" ]; then bar="${bar}■"; else rest="${rest}·"; fi
            n=$((n + 1))
          done
          printf '\r\033[2K  %s%s%s%s%s %3d%%  %s%s / %s MB%s' "$accent" "$bar" "$reset$muted" "$rest" "$reset" "$percent" "$muted" "$(mb "$bytes")" "$(mb "$total")" "$reset" >&2
        else
          printf '\r\033[2K  %sDownloading%s  %s MB' "$muted" "$reset" "$(mb "$bytes")" >&2
        fi
        previous="$bytes"
      fi
      sleep 0.1
    done
    dl_status=
    if [ -f "$2.status" ]; then dl_status="$(cat "$2.status")"; fi
    if [ -z "$dl_status" ]; then dl_status="$(header_status "$2.headers")"; fi
    case "$dl_status" in
      301 | 302 | 303 | 307 | 308)
        dl_hops=$((dl_hops + 1))
        [ "$dl_hops" -le 10 ] || { rm -f "$2" "$2.headers" "$2.errors" "$2.status"; fail "too many redirects from the update feed"; }
        dl_location="$(header_location "$2.headers")"
        rm -f "$2" "$2.headers" "$2.errors" "$2.status"
        [ -n "$dl_location" ] || return 1
        dl_next_url="$(resolve_redirect_url "$dl_current_url" "$dl_location")" || fail "the update feed redirected to an untrusted host"
        trusted_redirect_url "$dl_init_url" "$dl_next_url" || fail "the update feed redirected to an untrusted host"
        dl_current_url="$dl_next_url"
        continue
        ;;
    esac
    break
  done
  if [ "$result" -ne 0 ]; then
    printf '\n' >&2
    if [ -f "$2.errors" ]; then cat "$2.errors" >&2; else cat "$2.headers" >&2; fi
    return "$result"
  fi
  size="$(mb "$(wc -c < "$2")")"
  printf '\r\033[2K  %s■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■%s 100%%  %s%s / %s MB%s\n' "$accent" "$reset" "$muted" "$size" "$size" "$reset" >&2
  rm -f "$2.headers" "$2.errors" "$2.status"
}

case "$(uname -s)" in
  Darwin) platform="darwin" ;;
  Linux) platform="linux" ;;
  *) fail "unsupported operating system $(uname -s); n9 release archives support darwin-arm64, linux-x64, and win32-x64" ;;
esac
case "$(uname -m)" in
  arm64 | aarch64) arch="arm64" ;;
  x86_64 | amd64) arch="x64" ;;
  *) fail "unsupported architecture $(uname -m)" ;;
esac
case "${platform}-${arch}" in
  darwin-arm64 | linux-x64) ;;
  darwin-x64)
    fail "there is no n9 CLI or desktop app for Intel Macs; the Mac builds at ${github_feed} are for Apple silicon only. Run a server from source instead: https://github.com/${repo}/blob/main/docs/user/install.md#intel-macs"
    ;;
  *)
    fail "unsupported architecture $(uname -m); n9 release archives support darwin-arm64, linux-x64, and win32-x64"
    ;;
esac
command -v tar >/dev/null 2>&1 || fail "tar is required"
if command -v sha256sum >/dev/null 2>&1; then
  checksum() { sha256sum < "$1" | cut -d' ' -f1; }
elif command -v shasum >/dev/null 2>&1; then
  checksum() { shasum -a 256 < "$1" | cut -d' ' -f1; }
else
  fail "sha256sum or shasum is required"
fi

is_strict_stable_version() {
  printf '%s\n' "$1" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'
}

channel="${N9CODE_CHANNEL:-stable}"
version="${N9CODE_VERSION:-}"
mirror_failed=false
if [ -z "$version" ]; then
  case "$channel" in
    stable) tag_pattern='v\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)' ;;
    nightly | preview) tag_pattern="v\([0-9][^\"]*-${channel}\.[0-9]*\.[0-9]*\)" ;;
    *) fail "N9CODE_CHANNEL must be stable, nightly, or preview" ;;
  esac
  tmp_index="$(mktemp)"
  if [ "$channel" = stable ]; then
    if ! "$explicit_base_url"; then
      # Default stable installs try the R2 mirror first and fall back to GitHub Releases on failure.
      if fetch "${mirror_feed}/latest-release.json" "$tmp_index" application/json; then
        candidate="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$tmp_index" | head -n 1)"
        if is_strict_stable_version "$candidate"; then
          version="$candidate"
        fi
      fi
      if [ -z "$version" ]; then
        mirror_failed=true
        step "Mirror unavailable; falling back to GitHub Releases..."
      fi
    fi
    if [ -z "$version" ]; then
      # Unified Generic Feed manifest is authoritative; legacy release metadata on
      # the same trusted origin remains only as a compatibility fallback.
      if fetch "${latest_url}/latest-release.json" "$tmp_index" application/json; then
        candidate="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$tmp_index" | head -n 1)"
        if is_strict_stable_version "$candidate"; then
          version="$candidate"
        fi
      fi
    fi
    if [ -z "$version" ]; then
      fetch "$latest_release_url" "$tmp_index" application/json
      version="$(sed -n "s/.*\"tag_name\": *\"${tag_pattern}\".*/\1/p" "$tmp_index" | head -n 1)"
    fi
  else
    page=1
    while [ -z "$version" ] && [ "$page" -le 10 ]; do
      fetch "${api_url}/repos/${repo}/releases?per_page=100&page=${page}" "$tmp_index"
      version="$(sed -n "s/.*\"tag_name\": *\"${tag_pattern}\".*/\1/p" "$tmp_index" | head -n 1)"
      grep -q '"tag_name"' "$tmp_index" || break
      page=$((page + 1))
    done
  fi
  rm -f "$tmp_index"
  [ -n "$version" ] || fail "could not find a ${channel} release; set N9CODE_VERSION"
fi
case "$version" in
  *-preview.*)
    printf '%s\n' \
      "N9 ${version} is a preview build." \
      "  Preview builds are cut by maintainers from unreleased branches to exercise the release" \
      "  pipeline. They can be broken, receive no fixes, and are never offered as updates." \
      "  Set N9CODE_CHANNEL=stable (the default) for a supported build." >&2
    if [ "$channel" != "preview" ] && [ -z "${N9CODE_VERSION:-}" ]; then
      fail "refusing a preview build that was not explicitly requested"
    fi
    ;;
esac

stem="n9-${version}-${platform}-${arch}"
archive="${stem}.tar.gz"
versions_dir="${n9_home}/runtime/versions"
target_dir="${versions_dir}/${version}"

if [ -f "${target_dir}/.install-complete" ] && [ "$(cat "${target_dir}/.install-complete")" = "$version" ]; then
  step "Version ${version} is already downloaded."
else
  mkdir -p "$versions_dir"
  staging="$(mktemp -d "${versions_dir}/.staging-XXXXXX")"
  download_pid=
  trap '[ -z "$download_pid" ] || { kill "$download_pid" 2>/dev/null || true; wait "$download_pid" 2>/dev/null || true; }; rm -rf "$staging"' EXIT
  trap 'printf "\n" >&2; exit 130' INT
  trap 'printf "\n" >&2; exit 143' TERM

  download_and_verify() {
    candidate_url="$1"
    rm -f "${staging}/SHA256SUMS" "${staging}/${archive}" "${staging}/${archive}.headers" "${staging}/${archive}.errors" "${staging}/${archive}.status"
    dl_status=0
    fetch "${candidate_url}/SHA256SUMS" "${staging}/SHA256SUMS" || dl_status=$?
    if [ "$dl_status" -eq 44 ]; then
      dl_error="N9 ${version} has no release archive for ${platform}-${arch}; see ${github_feed} for the versions that do"
      return 44
    elif [ "$dl_status" -ne 0 ]; then
      dl_error="could not download the release checksums"
      return 1
    fi
    expected="$(grep " \*\{0,1\}${archive}\$" "${staging}/SHA256SUMS" | cut -d' ' -f1 || true)"
    if [ -z "$expected" ]; then
      dl_error="N9 ${version} has no release archive for ${platform}-${arch}"
      return 44
    fi
    if ! download "${candidate_url}/${archive}" "${staging}/${archive}"; then
      dl_error="could not download ${archive}"
      return 1
    fi
    step "Verifying the download..."
    actual="$(checksum "${staging}/${archive}")"
    if [ "$actual" != "$expected" ]; then
      dl_error="checksum mismatch for ${archive}"
      return 55
    fi
    return 0
  }

  if "$interactive"; then printf '\r\033[2K' >&2; fi
  printf '  %sInstalling%s N9 %s%s%s\n\n' "$muted" "$reset" "$bold" "$version" "$reset" >&2
  step "Downloading..."
  dl_error=
  version_url="$(release_dir "$version")"
  if ! "$explicit_base_url" && ! "$mirror_failed" && is_strict_stable_version "$version"; then
    if ! download_and_verify "${mirror_feed}/v${version}"; then
      step "Mirror unavailable; falling back to GitHub Releases..."
      download_and_verify "$version_url" || fail "$dl_error"
    fi
  else
    download_and_verify "$version_url" || fail "$dl_error"
  fi

  step "Extracting N9..."
  tar -xzf "${staging}/${archive}" -C "$staging" --strip-components=1
  rm -f "${staging}/${archive}" "${staging}/SHA256SUMS"
  "${staging}/n9" --version >/dev/null || fail "the downloaded executable does not run"
  printf '%s\n' "$version" > "${staging}/.install-complete"

  rm -rf "$target_dir"
  mv "$staging" "$target_dir"
  # When a concurrent install published first, mv moved this copy inside it; keep only theirs.
  rm -rf "${target_dir}/${staging##*/}"
  trap - EXIT
fi

step "Setting up the n9 command..."
mkdir -p "$bin_dir"
# Exec by absolute path: through a symlink, argv0 is the link, and the Cursor SDK looks for its
# helpers beside it. n9 update and n9 install write the same script.
nl='
'
launcher_head="#!/bin/sh${nl}exec '"
launcher_tail="' \"\$@\"${nl}"
# The x keeps a trailing newline in the path through command substitution.
launcher_script() {
  quoted="$(printf '%sx' "$1" | sed "s/'/'\\\\''/g")"
  printf '%s%s%s' "$launcher_head" "${quoted%x}" "$launcher_tail"
}
# The executable an unedited launcher script at $1 runs; a user's own wrapper prints nothing.
script_n9() {
  [ -f "$1" ] && [ ! -L "$1" ] && [ "$(wc -c < "$1")" -le 4096 ] || return 0
  contents="$(cat "$1"; printf x)"
  contents="${contents%x}"
  case "$contents" in "$launcher_head"*"$launcher_tail") ;; *) return 0 ;; esac
  quoted="${contents#"$launcher_head"}"
  unquoted="$(printf '%sx' "${quoted%"$launcher_tail"}" | sed "s/'\\\\''/'/g")"
  unquoted="${unquoted%x}"
  [ -n "$unquoted" ] && [ "$(launcher_script "$unquoted"; printf x)" = "${contents}x" ] && printf '%s' "$unquoted"
  return 0
}
# Replace only this home's own launchers: into its versions, or the desktop app's launcher.
# Anything else (a user's script, a copied binary) belongs to someone else.
# Exactly <versions>/<version>/n9 ($1 under $2), never another program inside a version.
version_n9() {
  case "$1" in "$2"/*) ;; *) return 1 ;; esac
  case "${1#"$2"/}" in */*/*) return 1 ;; */n9) return 0 ;; *) return 1 ;; esac
}
real_versions_dir="$(CDPATH='' cd -P -- "$versions_dir" && pwd)"
# What is at $1: empty, ours, or foreign.
slot_kind() {
  if [ ! -e "$1" ] && [ ! -L "$1" ]; then echo empty; return 0; fi
  if [ -L "$1" ]; then
    existing="$(readlink "$1" 2>/dev/null || true)"
    case "$existing" in /*) ;; *) existing="${bin_dir}/${existing}" ;; esac
  else
    existing="$(script_n9 "$1")"
  fi
  if [ -n "$existing" ]; then
    # Through a symlinked N9 home the path names the alias; resolve its folder to compare.
    existing_dir="$(CDPATH='' cd -P -- "$(dirname -- "$existing")" 2>/dev/null && pwd || true)"
    # The text alone counts only without . or .. segments (a pruned version leaves a dangling path).
    case "$existing" in
      */./* | */../* | */. | */..) ;;
      *)
        if version_n9 "$existing" "$versions_dir" || version_n9 "$existing" "$real_versions_dir" ||
          [ "$existing" = "${n9_home}/bin/n9" ]; then
          echo ours
          return 0
        fi
        ;;
    esac
    if [ -n "$existing_dir" ] && version_n9 "${existing_dir}/${existing##*/}" "$real_versions_dir"; then
      echo ours
      return 0
    fi
  fi
  echo foreign
}
# Something else at `n9` is left alone.
command_name=n9
n9_kind="$(slot_kind "${bin_dir}/n9")"
[ "$n9_kind" != foreign ] ||
  fail "another n9 is already at ${bin_dir}. Remove it and run this again, or run ${target_dir}/n9 directly."
slot_empty=false
[ "$n9_kind" != empty ] || slot_empty=true
launcher_tmp="$(mktemp "${bin_dir}/.n9.XXXXXX")"
trap 'rm -f "$launcher_tmp"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
launcher_script "${target_dir}/n9" > "$launcher_tmp"
chmod 755 "$launcher_tmp"
# An empty spot is hard-linked without -f, so a file that appears after the check above is kept.
if "$slot_empty"; then
  ln "$launcher_tmp" "${bin_dir}/${command_name}" || fail "could not write ${bin_dir}/${command_name}; something else was created there."
else
  # Known race, accepted: a file written here after the ownership check above is overwritten.
  # mv replaces a legacy symlink rather than writing through it.
  mv -f "$launcher_tmp" "${bin_dir}/${command_name}"
fi
rm -f "$launcher_tmp"
trap - EXIT
# Pruning keeps what this launcher points at; a background service cannot see bin_dir otherwise.
launcher="$(CDPATH='' cd -P -- "$bin_dir" && pwd)/${command_name}"
launchers="${n9_home}/runtime/launchers"
grep -qxF "$launcher" "$launchers" 2>/dev/null || printf '%s\n' "$launcher" >> "$launchers"
if "$interactive"; then printf '\r\033[2K' >&2; fi
printf '  %sInstalled N9 %s%s\n\n' "$green" "$version" "$reset" >&2
# The folder a shell reads its startup file from: $1 when set and safe to paste, else $2 when
# unset. A set but unsafe folder prints nothing, since the default would never be read.
read_from() {
  case "$1" in
    "") printf '%s' "$2" ;;
    /*) case "$1" in *[!A-Za-z0-9_./-]*) ;; *) printf '%s' "$1" ;; esac ;;
  esac
}
# A command to paste for zsh, Linux bash, or fish, like `n9 install` prints. macOS bash reads only
# one of several startup files, so no single file is safe to change there.
path_command=
path_rest="$bin_dir"
path_prefix=
case "$bin_dir" in "$HOME"/*) path_rest="${bin_dir#"$HOME"}" path_prefix='$HOME' ;; esac
case "$path_rest" in *[!A-Za-z0-9_./-]*) path_rest= ;; esac
if [ -n "$path_rest" ]; then
  # Last on PATH, so it never shadows another n9.
  path_line="export PATH=\"\$PATH:${path_prefix}${path_rest}\""
  shell_name="${SHELL:-}"
  case "${shell_name##*/}" in
    zsh)
      # zsh reads .zshrc from ZDOTDIR when it is set; ~/.zshrc would never be read then.
      zsh_dir="$(read_from "${ZDOTDIR:-}" '~')"
      [ -z "$zsh_dir" ] || path_command="printf '\\n%s\\n' '${path_line}' >> ${zsh_dir}/.zshrc" ;;
    bash) [ "$platform" = darwin ] || path_command="printf '\\n%s\\n' '${path_line}' >> ~/.bashrc" ;;
    fish)
      # --path changes $PATH itself; fish_user_paths would go ahead of the system folders.
      config_dir="$(read_from "${XDG_CONFIG_HOME:-}" '~/.config')"
      fish_dir="${config_dir}/fish"
      [ -z "$config_dir" ] || path_command="mkdir -p ${fish_dir} && printf '\\n%s\\n' 'fish_add_path --append --path ${path_prefix}${path_rest}' >> ${fish_dir}/config.fish" ;;
  esac
fi
# Another command of that name earlier on PATH runs instead; the PATH command adds this folder last.
# A PATH entry with a trailing slash gives `dir//n9`.
first_other="$(command -v "$command_name" 2>/dev/null | tr -s / || true)"
case "$first_other" in "" | "${bin_dir}/${command_name}") first_other= ;; esac
if [ -n "$first_other" ]; then
  shown="$(printf '%sx' "${bin_dir}/${command_name}" | sed "s/'/'\\\\''/g")"
  printf "  Another %s at %s runs first, so run %s'%s'%s to use this one.\\n\\n" "$command_name" "$first_other" "$bold" "${shown%x}" "$reset"
else
  case ":${PATH}:" in
    *":${bin_dir}:"* | *":${bin_dir}/:"*) printf '  Run %s%s%s to use N9 here.\n\n' "$bold" "$command_name" "$reset" ;;
    *)
      if [ -n "$path_command" ]; then
        printf '  %s is not on your PATH yet. Add it with:\n\n    %s\n\n  Then open a new terminal and run %s%s%s.\n\n' "$bin_dir" "$path_command" "$bold" "$command_name" "$reset"
      else
        printf '  Add %s to your PATH, then run %s%s%s.\n\n' "$bin_dir" "$bold" "$command_name" "$reset"
      fi
      ;;
  esac
fi
