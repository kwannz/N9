#!/bin/sh
# Installs the N9 CLI from the trusted Generic HTTPS update feed. Needs only sh,
# tar, sha256sum or shasum, and curl or wget; no Node, npm, or compiler.
#
#   curl -fsSL https://t4.codes/install.sh | sh
#
# Environment (each N9_ name also accepts its legacy T4CODE_ spelling):
#   N9_CHANNEL           release train to follow: stable, nightly, or preview
#                        (default: stable; preview is a maintainers' test train)
#   N9_VERSION           exact version to install (overrides N9_CHANNEL)
#   N9_HOME              N9 home directory (default: ~/.n9, or an existing pre-rename
#                        ~/.t4, used in place while ~/.n9 is absent)
#   N9_INSTALL_BIN_DIR   where the `n9` command and its legacy `t4` name go (default: ~/.local/bin)
#   N9_RELEASE_BASE_URL  trusted Generic Feed base URL
#                        (default: https://t4.codes/t4; loopback allowed for local tests)
#
# The archive is unpacked into $N9_HOME/runtime/versions/<version>, the
# same layout `n9 service install` uses, so the service reuses this download
# instead of fetching the release again.
set -eu

# N9_<X> wins over the legacy T4CODE_<X>; the rest of this script reads only the legacy names.
for t4_suffix in CHANNEL VERSION HOME INSTALL_BIN_DIR RELEASE_BASE_URL; do
  eval "if [ -n \"\${N9_${t4_suffix}+x}\" ]; then T4CODE_${t4_suffix}=\"\$N9_${t4_suffix}\"; fi"
done

repo="pingdotgg/t4code"
base_url="${T4CODE_RELEASE_BASE_URL:-https://t4.codes/t4}"
while [ "${base_url%/}" != "$base_url" ] && [ "$base_url" != / ]; do base_url="${base_url%/}"; done
trusted_feed_url() {
  case "$1" in
    https://t4.codes|https://t4.codes/*|https://releases.t4.codes|https://releases.t4.codes/*) return 0 ;;
    http://127.0.0.1|http://127.0.0.1:*|http://127.0.0.1/*|http://localhost|http://localhost:*|http://localhost/*|http://\[::1\]|http://\[::1\]:*|http://\[::1\]/*) return 0 ;;
    https://127.0.0.1|https://127.0.0.1:*|https://127.0.0.1/*|https://localhost|https://localhost:*|https://localhost/*|https://\[::1\]|https://\[::1\]:*|https://\[::1\]/*) return 0 ;;
  esac
  return 1
}
# Never create ~/.n9 beside a pre-rename ~/.t4: N9 keeps using ~/.t4 in place while ~/.n9 is absent.
if [ -z "${T4CODE_HOME:-}" ] && [ ! -e "$HOME/.n9" ] && [ -d "$HOME/.t4" ]; then
  t4_home="$HOME/.t4"
else
  t4_home="${T4CODE_HOME:-$HOME/.n9}"
fi
case "$t4_home" in
  /*) ;;
  *)
    # Preserve cwd's trailing newlines; trim only pwd's newline and the sentinel.
    t4_cwd="$(pwd -P && printf .)"
    t4_home="${t4_cwd%??}/$t4_home"
    ;;
esac
bin_dir="${T4CODE_INSTALL_BIN_DIR:-$HOME/.local/bin}"
# Trailing slashes would put `//` in the paths the t4 command guard compares.
while [ "${t4_home%/}" != "$t4_home" ] && [ "$t4_home" != / ]; do t4_home="${t4_home%/}"; done
while [ "${bin_dir%/}" != "$bin_dir" ] && [ "$bin_dir" != / ]; do bin_dir="${bin_dir%/}"; done
# Absolute, so the PATH hint never adds a folder that changes with the working directory.
case "$bin_dir" in /*) ;; *) bin_dir="$PWD/$bin_dir" ;; esac

fail() {
  printf '\nn9 install: %s\n' "$1" >&2
  exit 1
}
trusted_feed_url "$base_url" || fail "T4CODE_RELEASE_BASE_URL must be a trusted HTTPS update feed (loopback http/https is allowed for local tests)"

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

# Exit 44 on a 404 so callers can tell "no such asset" from a network failure.
fetch() {
  if command -v curl >/dev/null 2>&1; then
    attempt=1
    while :; do
      code=0; status="$(curl -sSL -H "Accept: ${3:-*/*}" -w '%{http_code}' "$1" -o "$2")" || code=$?
      case "$code:$status" in 0:2??) break ;; esac
      backoff "$status" "$attempt" || break
      attempt=$((attempt + 1))
    done
    [ "$code" -eq 0 ] || return 1
    case "$status" in
      2??) return 0 ;;
      404) return 44 ;;
      *) printf 'GET %s returned HTTP %s\n' "$1" "$status" >&2; return 1 ;;
    esac
  elif command -v wget >/dev/null 2>&1; then
    wget -q --server-response --header="Accept: ${3:-*/*}" "$1" -O "$2" 2>"$2.headers" && rm -f "$2.headers" && return 0
    if grep -q ' 404 ' "$2.headers" 2>/dev/null; then rm -f "$2.headers"; return 44; fi
    cat "$2.headers" >&2; rm -f "$2.headers"; return 1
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
    curl -fsSL -w '%{http_code}' -D "$2.headers" "$1" -o "$2" >"$2.status" 2>"$2.errors" &
  else
    wget -q --server-response "$1" -O "$2" 2>"$2.headers" &
  fi
  download_pid=$!
}
# Reaps the finished download, then restarts it if curl hit a transient error.
download_retry() {
  result=0; wait "$download_pid" || result=$?
  download_pid=
  [ "$result" -ne 0 ] && [ -f "$2.status" ] && backoff "$(cat "$2.status")" "$attempt" || return 1
  attempt=$((attempt + 1))
  download_start "$1" "$2"
}
# Poll the file written by the downloader; no progress-output parsing or extra request.
download() {
  if ! "$interactive"; then fetch "$1" "$2"; return; fi
  attempt=1
  download_start "$1" "$2"
  previous=-1
  cr="$(printf '\r')"
  while kill -0 "$download_pid" 2>/dev/null || download_retry "$1" "$2"; do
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
  *) fail "unsupported operating system $(uname -s); use the desktop app or npm" ;;
esac
case "$(uname -m)" in
  arm64 | aarch64) arch="arm64" ;;
  x86_64 | amd64) arch="x64" ;;
  *) fail "unsupported architecture $(uname -m)" ;;
esac
case "${platform}-${arch}" in
  darwin-arm64 | linux-x64) ;;
  darwin-x64)
    fail "there is no t4 CLI for Intel Macs. Install the desktop app from https://t4.codes/download, or run a server from source docs."
    ;;
  *)
    fail "unsupported architecture $(uname -m); t4 release archives support darwin-arm64, linux-x64, and win32-x64"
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

channel="${T4CODE_CHANNEL:-stable}"
version="${T4CODE_VERSION:-}"
if [ -z "$version" ]; then
  case "$channel" in
    stable) tag_pattern='v\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)' ;;
    nightly | preview) tag_pattern="v\([0-9][^\"]*-${channel}\.[0-9]*\.[0-9]*\)" ;;
    *) fail "T4CODE_CHANNEL must be stable, nightly, or preview" ;;
  esac
  tmp_index="$(mktemp)"
  if [ "$channel" = stable ]; then
    # Unified Generic Feed manifest is authoritative; legacy release metadata on
    # the same trusted origin remains only as a compatibility fallback.
    if fetch "${base_url}/latest-release.json" "$tmp_index" application/json; then
      version="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$tmp_index" | head -n 1)"
      case "$version" in
        ""|*[!0-9A-Za-z.+-]*) version="" ;;
      esac
    fi
    if [ -z "$version" ]; then
      fetch "${base_url}/${repo}/releases/latest" "$tmp_index" application/json
      version="$(sed -n "s/.*\"tag_name\": *\"${tag_pattern}\".*/\1/p" "$tmp_index" | head -n 1)"
    fi
  else
    page=1
    while [ -z "$version" ] && [ "$page" -le 10 ]; do
      fetch "${base_url}/repos/${repo}/releases?per_page=100&page=${page}" "$tmp_index"
      version="$(sed -n "s/.*\"tag_name\": *\"${tag_pattern}\".*/\1/p" "$tmp_index" | head -n 1)"
      grep -q '"tag_name"' "$tmp_index" || break
      page=$((page + 1))
    done
  fi
  rm -f "$tmp_index"
  [ -n "$version" ] || fail "could not find a ${channel} release; set T4CODE_VERSION"
fi
case "$version" in
  *-preview.*)
    printf '%s\n' \
      "N9 ${version} is a preview build." \
      "  Preview builds are cut by maintainers from unreleased branches to exercise the release" \
      "  pipeline. They can be broken, receive no fixes, and are never offered as updates." \
      "  Set T4CODE_CHANNEL=stable (the default) for a supported build." >&2
    if [ "$channel" != "preview" ] && [ -z "${T4CODE_VERSION:-}" ]; then
      fail "refusing a preview build that was not explicitly requested"
    fi
    ;;
esac

stem="t4-${version}-${platform}-${arch}"
archive="${stem}.tar.gz"
versions_dir="${t4_home}/runtime/versions"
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

  if "$interactive"; then printf '\r\033[2K' >&2; fi
  printf '  %sInstalling%s N9 %s%s%s\n\n' "$muted" "$reset" "$bold" "$version" "$reset" >&2
  step "Downloading..."
  fetch_status=0
  fetch "${base_url}/v${version}/SHA256SUMS" "${staging}/SHA256SUMS" || fetch_status=$?
  if [ "$fetch_status" -eq 44 ]; then
    fail "N9 ${version} has no release archive for ${platform}-${arch}; releases before the self-contained CLI can only be installed with \`npm install -g t4@${version}\`"
  elif [ "$fetch_status" -ne 0 ]; then
    fail "could not download the release checksums"
  fi
  expected="$(grep " \*\{0,1\}${archive}\$" "${staging}/SHA256SUMS" | cut -d' ' -f1)"
  [ -n "$expected" ] || fail "N9 ${version} has no release archive for ${platform}-${arch}"
  download "${base_url}/v${version}/${archive}" "${staging}/${archive}" || fail "could not download ${archive}"

  step "Verifying the download..."
  actual="$(checksum "${staging}/${archive}")"
  [ "$actual" = "$expected" ] || fail "checksum mismatch for ${archive}"

  step "Extracting N9..."
  tar -xzf "${staging}/${archive}" -C "$staging" --strip-components=1
  rm -f "${staging}/${archive}" "${staging}/SHA256SUMS"
  "${staging}/t4" --version >/dev/null || fail "the downloaded executable does not run"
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
script_t4() {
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
# Exactly <versions>/<version>/t4 ($1 under $2), never another program inside a version.
version_t4() {
  case "$1" in "$2"/*) ;; *) return 1 ;; esac
  case "${1#"$2"/}" in */*/*) return 1 ;; */t4) return 0 ;; *) return 1 ;; esac
}
real_versions_dir="$(CDPATH='' cd -P -- "$versions_dir" && pwd)"
# What is at $1: empty, ours, forward (`n9` and `t4` linking to each other), or foreign.
slot_kind() {
  if [ ! -e "$1" ] && [ ! -L "$1" ]; then echo empty; return 0; fi
  if [ -L "$1" ]; then
    existing="$(readlink "$1" 2>/dev/null || true)"
    case "$existing" in n9 | t4) echo forward; return 0 ;; esac
    case "$existing" in /*) ;; *) existing="${bin_dir}/${existing}" ;; esac
  else
    existing="$(script_t4 "$1")"
  fi
  if [ -n "$existing" ]; then
    # Through a symlinked N9 home the path names the alias; resolve its folder to compare.
    existing_dir="$(CDPATH='' cd -P -- "$(dirname -- "$existing")" 2>/dev/null && pwd || true)"
    # The text alone counts only without . or .. segments (a pruned version leaves a dangling path).
    case "$existing" in
      */./* | */../* | */. | */..) ;;
      *)
        if version_t4 "$existing" "$versions_dir" || version_t4 "$existing" "$real_versions_dir" ||
          [ "$existing" = "${t4_home}/bin/t4" ] || [ "$existing" = "${t4_home}/bin/n9" ]; then
          echo ours
          return 0
        fi
        ;;
    esac
    if [ -n "$existing_dir" ] && version_t4 "${existing_dir}/${existing##*/}" "$real_versions_dir"; then
      echo ours
      return 0
    fi
  fi
  echo foreign
}
# `n9` is the launcher; `t4` links to it, so scripts from before the rename keep working and an
# older release that repoints `t4` rewrites `n9` through the link. Something else at `n9` keeps
# `t4` as the launcher; something else at `t4` is left alone.
n9_kind="$(slot_kind "${bin_dir}/n9")"
t4_kind="$(slot_kind "${bin_dir}/t4")"
if [ "$n9_kind" = foreign ]; then
  [ "$t4_kind" != foreign ] ||
    fail "another n9 and t4 are already at ${bin_dir}. Remove one and run this again, or run ${target_dir}/t4 directly."
  command_name=t4
  slot_empty=false
  [ "$t4_kind" != empty ] || slot_empty=true
else
  command_name=n9
  slot_empty=false
  [ "$n9_kind" != empty ] || slot_empty=true
fi
launcher_tmp="$(mktemp "${bin_dir}/.t4.XXXXXX")"
trap 'rm -f "$launcher_tmp"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
launcher_script "${target_dir}/t4" > "$launcher_tmp"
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
if [ "$command_name" = n9 ] && [ "$t4_kind" != foreign ]; then
  link_tmp="${bin_dir}/.t4-link.$$"
  rm -f "$link_tmp"
  ln -s n9 "$link_tmp" && mv -f "$link_tmp" "${bin_dir}/t4" || rm -f "$link_tmp"
fi
# Pruning keeps what this launcher points at; a background service cannot see bin_dir otherwise.
launcher="$(CDPATH='' cd -P -- "$bin_dir" && pwd)/${command_name}"
launchers="${t4_home}/runtime/launchers"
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
