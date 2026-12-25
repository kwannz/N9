// 职责：SSH 远程环境隧道与远端 n9 运行时分发，默认优先 R2 镜像并自动回退 GitHub Releases。
// 边界：只处理 SSH/隧道与远端脚本生成；复用共享 cliRelease 校验，不访问托管服务。
// 不变量：远端归档只来自受信 HTTPS Feed；逐候选校验 SHA256SUMS，跨域重定向劫持立即 fail-closed 不回退。
import {
  DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  DESKTOP_UPDATE_IN_PROGRESS_TTL_MS,
} from "@n9tools/contracts";
import type {
  DesktopSshEnvironmentBootstrap,
  DesktopSshEnvironmentEnsureOptions,
  DesktopSshEnvironmentTarget,
} from "@n9tools/contracts";
import { waitForHttpReady as waitForHttpReadyShared } from "@n9tools/shared/httpReadiness";
import {
  CLI_ARCHIVE_PLATFORM_KEYS,
  type CliArchivePlatformKey,
  cliReleaseVersionBaseUrl,
  resolveTrustedReleaseFeedCandidates,
} from "@n9tools/shared/cliRelease";
import {
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
} from "@n9tools/shared/databaseMigrationLog";
import { redactConfiguredUrl } from "@n9tools/shared/httpObservability";
import * as KeyedLock from "@n9tools/shared/KeyedLock";
import * as NetService from "@n9tools/shared/Net";
import { extractJsonObject, fromLenientJson } from "@n9tools/shared/schemaJson";
import { satisfiesSemverRange } from "@n9tools/shared/semver";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as SshAuth from "./auth.ts";
import {
  baseSshArgs,
  buildSshHostSpecEffect,
  controlMasterArgs,
  findLiveControlPath,
  getLastNonEmptyOutputLine,
  remoteStateKey,
  resolveSshCommand,
  resolveSshTarget,
  runSshCommand,
  shellSingleQuote,
  sshTargetLogFields,
  targetConnectionKey,
} from "./command.ts";
import {
  SshCommandError,
  SshHttpBridgeError,
  SshInvalidTargetError,
  SshLaunchError,
  SshPairingError,
  SshPasswordPromptError,
  SshReadinessError,
} from "./errors.ts";
import { ensureReleaseArchiveFromCandidates, uploadReleaseArchive } from "./releaseArchive.ts";

const DEFAULT_REMOTE_PORT = 3773;
const REMOTE_PORT_SCAN_WINDOW = 200;
const SSH_READY_TIMEOUT_MS = 20_000;
const SSH_READY_PROBE_TIMEOUT_MS = 1_000;
// Probes through the forward pay several link round trips, about 4s at a 1s RTT.
const SSH_TUNNEL_READY_PROBE_TIMEOUT_MS = 5_000;
const TUNNEL_SHUTDOWN_TIMEOUT_MS = 2_000;
const TUNNEL_STDERR_TAIL_CHARS = 16_384;
// sshd refuses each forwarded channel this way; ExitOnForwardFailure does not catch it.
const FORWARD_REFUSED_PATTERN = /channel \d+: open failed: administratively prohibited/;
const REMOTE_READY_TIMEOUT_MS = 60_000;
const REMOTE_MIGRATION_GRACE_MS = 120_000;
const REMOTE_LAUNCH_BASE_TIMEOUT_MS = 90_000;
// Matches the node-script launch command's ssh run without the launch lock wait.
const SSH_TUNNEL_CONNECT_TIMEOUT_MS = REMOTE_LAUNCH_BASE_TIMEOUT_MS;
const SSH_TUNNEL_FORWARD_PROBE_INTERVAL_MS = 100;
// A download may run as long as it keeps moving. One that stalls, crawls, or outlives its ceiling
// fails here and the desktop uploads the archive instead, so waiting longer gains nothing.
const REMOTE_DOWNLOAD_CONNECT_SECONDS = 30;
const REMOTE_DOWNLOAD_STALL_SECONDS = 20;
const REMOTE_DOWNLOAD_MIN_BYTES_PER_SECOND = 50 * 1024;
const REMOTE_ARCHIVE_CHECKSUMS_SECONDS = 180;
const REMOTE_ARCHIVE_DOWNLOAD_SECONDS = 1_800;
// Verification and extraction have no timeout of their own; the slack covers them on slow disks.
const remoteArchiveInstallSeconds = (candidateCount: number) =>
  candidateCount * (REMOTE_ARCHIVE_CHECKSUMS_SECONDS + REMOTE_ARCHIVE_DOWNLOAD_SECONDS) + 300;
// Exit status of a runner that could not download the archive, with a stderr line naming the
// platform it needs.
const REMOTE_DOWNLOAD_FAILED_EXIT_CODE = 76;
const REMOTE_DOWNLOAD_FAILED_MARKER = "n9-archive-download-failed";
const REMOTE_REUSE_READY_TIMEOUT_MS = 2_000;
const REMOTE_PID_EXIT_WAIT_MS = 2_000;
// The server answers HTTP before it writes server-runtime.json, which is how
// a launch for another alias finds it.
const REMOTE_RUNTIME_RECORD_WAIT_SECONDS = 10;
// The desktop update wait runs under the home lock. Its last poll and the
// adoption after it each add a reuse probe, and the poll adds one sleep.
const REMOTE_UPDATE_WAIT_MS =
  DESKTOP_UPDATE_IN_PROGRESS_TTL_MS +
  2 * (REMOTE_REUSE_READY_TIMEOUT_MS + SSH_READY_PROBE_TIMEOUT_MS) +
  1_000;
// A launch waits this long for a server that holds the home to answer; its
// last poll adds a reuse probe.
const REMOTE_OWNER_WAIT_MS =
  REMOTE_READY_TIMEOUT_MS + REMOTE_REUSE_READY_TIMEOUT_MS + SSH_READY_PROBE_TIMEOUT_MS;
// The lock covers two reuse probes, readiness, migration grace, three server exit waits,
// the runtime record wait, the update wait and the owner wait. Each probe can overrun
// its deadline by one request.
const REMOTE_LAUNCH_LOCK_WAIT_SECONDS = Math.ceil(
  (REMOTE_READY_TIMEOUT_MS +
    REMOTE_MIGRATION_GRACE_MS +
    2 * REMOTE_REUSE_READY_TIMEOUT_MS +
    3 * REMOTE_PID_EXIT_WAIT_MS +
    REMOTE_RUNTIME_RECORD_WAIT_SECONDS * 1000 +
    5 * SSH_READY_PROBE_TIMEOUT_MS +
    REMOTE_UPDATE_WAIT_MS +
    REMOTE_OWNER_WAIT_MS) /
    1000,
);
const REMOTE_LAUNCH_TIMEOUT_MS =
  REMOTE_LAUNCH_LOCK_WAIT_SECONDS * 1000 +
  REMOTE_UPDATE_WAIT_MS +
  REMOTE_OWNER_WAIT_MS +
  REMOTE_MIGRATION_GRACE_MS +
  REMOTE_LAUNCH_BASE_TIMEOUT_MS;
// A launch may wait out another installation that then fails, install the archive itself, and
// still has to launch.
const remoteArchiveLaunchTimeoutMs = (candidateCount: number) =>
  2 * remoteArchiveInstallSeconds(candidateCount) * 1000 + REMOTE_LAUNCH_TIMEOUT_MS;

export interface RemoteN9RunnerOptions {
  readonly nodeScriptPath?: string | null;
  readonly nodeEngineRange?: string | null;
  readonly archiveVersion?: string | null;
  readonly releaseBaseUrl?: string | null;
  /** Where this machine keeps archives it uploads to hosts that cannot download them. */
  readonly archiveCacheDir?: string | null;
}

/** An archive this machine verified and uploaded for one runner to install. */
interface UploadedArchive {
  readonly uploadId: string;
  readonly sha256: string;
}

export interface SshEnvironmentManagerOptions {
  readonly resolveCliRunner?: Effect.Effect<RemoteN9RunnerOptions>;
  // Identifies this install to the remote across edits of a connection; null when unknown.
  readonly resolveLauncherId?: Effect.Effect<string | null>;
  /** Downloads release archives; defaults to the client that also probes the tunnels. */
  readonly archiveHttpClient?: Layer.Layer<HttpClient.HttpClient>;
}

interface SshTunnelEntry {
  readonly key: string;
  readonly target: DesktopSshEnvironmentTarget;
  readonly remotePort: number;
  readonly remoteServerKind: "external" | "managed" | null;
  readonly updateWaiting: "busy" | "unknown" | null;
  readonly localPort: number;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly process: ChildProcessSpawner.ChildProcessHandle;
  readonly scope: Scope.Closeable;
}

type SshEnvironmentEffectContext =
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | NetService.NetService
  | SshAuth.SshPasswordPrompt;

type SshEnvironmentEffectError =
  | SshCommandError
  | SshInvalidTargetError
  | SshLaunchError
  | SshPairingError
  | SshReadinessError
  | SshPasswordPromptError
  | NetService.NetError;

function isNodeScriptRunner(runner: RemoteN9RunnerOptions | undefined): boolean {
  return Boolean(runner?.nodeScriptPath?.trim());
}

function sshRunnerLogFields(runner: RemoteN9RunnerOptions | undefined) {
  if (runner?.nodeScriptPath?.trim()) {
    return { runner: "node-script", nodeScriptPath: runner.nodeScriptPath.trim() };
  }
  if (runner?.archiveVersion?.trim()) {
    return { runner: "archive", archiveVersion: runner.archiveVersion.trim() };
  }
  return { runner: "archive" };
}

interface SshAuthOperationInput<T> {
  readonly key: string;
  readonly target: DesktopSshEnvironmentTarget;
  readonly operation: (
    authOptions: SshAuth.SshAuthOptions,
  ) => Effect.Effect<T, SshEnvironmentEffectError, SshEnvironmentEffectContext>;
}

interface SshAuthAttemptInput<T> extends SshAuthOperationInput<T> {
  readonly promptCount: number;
  readonly authSecret: string | null;
}

export interface SshEnvironmentManagerShape {
  readonly ensureEnvironment: (
    target: DesktopSshEnvironmentTarget,
    options?: DesktopSshEnvironmentEnsureOptions,
  ) => Effect.Effect<
    DesktopSshEnvironmentBootstrap,
    SshEnvironmentEffectError,
    SshEnvironmentEffectContext
  >;
  readonly finishTunnelClaim: (claim: string, retain: boolean) => Effect.Effect<void>;
  readonly disconnectEnvironment: (
    target: DesktopSshEnvironmentTarget,
  ) => Effect.Effect<void, SshEnvironmentEffectError, SshEnvironmentEffectContext>;
  /** Closes every tunnel, as the manager's scope finalizer does. */
  readonly closeAllTunnels: Effect.Effect<void>;
  /**
   * After a system sleep, an open tunnel's ssh may hold a dead connection it has not noticed
   * yet. Until each open tunnel answers a probe again, one that does not is replaced.
   */
  readonly markTunnelsUnverified: Effect.Effect<void>;
}

const RemoteLaunchResult = Schema.Struct({
  remotePort: Schema.Number,
  remoteHost: Schema.optional(Schema.Literals(["127.0.0.1", "::1"])),
  serverKind: Schema.optional(Schema.Literals(["external", "managed"])),
  updateWaiting: Schema.optional(Schema.Literals(["busy", "unknown"])),
});

const RemotePairingResult = Schema.Struct({
  credential: Schema.String,
});

const decodeRemoteLaunchResult = Schema.decodeEffect(fromLenientJson(RemoteLaunchResult));
const decodeRemotePairingResult = Schema.decodeEffect(fromLenientJson(RemotePairingResult));

const decodeRemoteJsonOutput = <A, E>(
  stdout: string,
  decode: (input: string) => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  decode(stdout).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        const jsonObject = extractJsonObject(stdout);
        if (jsonObject === stdout.trim()) {
          return yield* Effect.fail(error);
        }
        const exit = yield* Effect.exit(decode(jsonObject));
        if (Exit.isSuccess(exit)) {
          return exit.value;
        }
        return yield* Effect.fail(error);
      }),
    ),
  );

const decodeRemoteLaunchOutput = (stdout: string) =>
  decodeRemoteJsonOutput(stdout, decodeRemoteLaunchResult);

const decodeRemotePairingOutput = (stdout: string) =>
  decodeRemoteJsonOutput(stdout, decodeRemotePairingResult);

const remoteNodeEngineCheckMain = function remoteNodeEngineCheckMain() {
  const range = process.argv[2] || "";
  const rawVersion =
    process.versions && process.versions.node ? process.versions.node : process.version;

  if (!satisfiesSemverRange(rawVersion, range)) {
    process.stderr.write(
      "Remote node " + rawVersion + " does not satisfy required range " + range + ".\n",
    );
    process.exit(1);
  }
};

function buildRemoteNodeEngineCheckScript(): string {
  return `${satisfiesSemverRange.toString()}
(${remoteNodeEngineCheckMain.toString()})();`;
}

function normalizeSshErrorMessage(stderr: string, fallbackMessage: string): string {
  const cleaned = stderr.trim();
  return cleaned.length > 0 ? cleaned : fallbackMessage;
}

function stripTrailingNewlines(value: string): string {
  return value.replace(/\n+$/u, "");
}

function applyScriptPlaceholders(
  template: string,
  replacements: Readonly<Record<string, string>>,
): string {
  let result = template;
  for (const [token, value] of Object.entries(replacements)) {
    // A replacer function keeps `$$` and other `$` patterns in the value literal.
    result = result.replaceAll(`@@${token}@@`, () => value);
  }
  return result;
}

const REMOTE_PICK_PORT_SCRIPT = `const fs = require("node:fs");
const net = require("node:net");
const filePath = process.argv[2] ?? "";
const defaultPort = Number.parseInt(process.argv[3] ?? "", 10);
const scanWindow = Number.parseInt(process.argv[4] ?? "", 10);
const raw = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8").trim() : "";
const preferred = Number.parseInt(raw, 10);
const start = Number.isInteger(preferred) ? preferred : defaultPort;
const end = start + scanWindow;

function canBind(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close((error) => resolve(!error));
    });
  });
}

// macOS lets the bind above succeed while another process listens on
// *:<port>, so also skip any port that already answers on loopback.
function answersOnLoopback(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    socket.setTimeout(1000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

(async () => {
  for (let port = start; port < end; port += 1) {
    const available = (await canBind(port)) && !(await answersOnLoopback(port));
    if (available) {
      process.stdout.write(String(port));
      return;
    }
  }
  process.exit(1);
})().catch(() => process.exit(1));
`;

const REMOTE_WAIT_READY_SCRIPT = `const http = require("node:http");
const port = Number.parseInt(process.argv[2] ?? "", 10);
const timeoutMs = Number.parseInt(process.argv[3] ?? "", 10);
const probeTimeoutMs = Number.parseInt(process.argv[4] ?? "", 10);
const host = process.argv[5] || "127.0.0.1";
if (!Number.isInteger(port) || !Number.isInteger(timeoutMs) || !Number.isInteger(probeTimeoutMs)) {
  process.exit(1);
}
const deadline = Date.now() + timeoutMs;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function probe() {
  return new Promise((resolve) => {
    const request = http.get(
      {
        hostname: host,
        port,
        path: "/",
        timeout: probeTimeoutMs,
      },
      (response) => {
        response.resume();
        response.once("end", () => {
          resolve(response.statusCode >= 200 && response.statusCode < 300 ? "ready" : "not-ready");
        });
        response.once("close", () => resolve("not-ready"));
      },
    );
    request.once("timeout", () => {
      request.destroy();
      resolve("not-ready");
    });
    request.once("error", (error) => resolve(error?.code === "ECONNREFUSED" ? "refused" : "not-ready"));
  });
}

(async () => {
  let refusedOnly = true;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result === "ready") {
      process.exit(0);
    }
    refusedOnly &&= result === "refused";
    await sleep(100);
  }
  process.exit(refusedOnly ? 2 : 1);
})().catch(() => process.exit(1));
`;

const REMOTE_NODE_ENV_SCRIPT = `prepend_path_if_dir() {
  if [ -d "$1" ]; then
    case ":$PATH:" in
      *":$1:"*) ;;
      *) PATH="$1:$PATH" ;;
    esac
  fi
}

remote_node_satisfies_engine() {
  N9_NODE_ENGINE_RANGE=@@N9_NODE_ENGINE_RANGE@@
  if [ -z "$N9_NODE_ENGINE_RANGE" ]; then
    return 0
  fi
  node - "$N9_NODE_ENGINE_RANGE" <<'NODE'
@@N9_NODE_ENGINE_CHECK_SCRIPT@@
NODE
}

ensure_remote_node_path() {
  if command -v node >/dev/null 2>&1 && remote_node_satisfies_engine >/dev/null 2>&1; then
    return 0
  fi

  prepend_path_if_dir "$HOME/.local/bin"
  prepend_path_if_dir "$HOME/bin"
  prepend_path_if_dir "/opt/homebrew/bin"
  prepend_path_if_dir "/home/linuxbrew/.linuxbrew/bin"
  prepend_path_if_dir "/usr/local/bin"
  prepend_path_if_dir "/usr/bin"
  prepend_path_if_dir "/bin"

  if [ -z "\${VOLTA_HOME:-}" ]; then
    VOLTA_HOME="$HOME/.volta"
  fi
  export VOLTA_HOME
  prepend_path_if_dir "$VOLTA_HOME/bin"

  prepend_path_if_dir "$HOME/.asdf/shims"
  prepend_path_if_dir "$HOME/.asdf/bin"
  if [ ! -x "$HOME/.asdf/shims/node" ] && [ -s "$HOME/.asdf/asdf.sh" ]; then
    # shellcheck disable=SC1090
    . "$HOME/.asdf/asdf.sh"
  fi

  prepend_path_if_dir "$HOME/.local/share/mise/shims"
  prepend_path_if_dir "$HOME/.mise/shims"
  if ! command -v node >/dev/null 2>&1 && command -v mise >/dev/null 2>&1; then
    eval "$(mise activate sh)" >/dev/null 2>&1 || true
  fi

  if [ -z "\${FNM_DIR:-}" ]; then
    FNM_DIR="$HOME/.local/share/fnm"
  fi
  export FNM_DIR
  prepend_path_if_dir "$FNM_DIR"
  prepend_path_if_dir "$HOME/.fnm"
  if ! command -v node >/dev/null 2>&1 && command -v fnm >/dev/null 2>&1; then
    eval "$(fnm env --shell bash)" >/dev/null 2>&1 || true
    fnm use --silent-if-unchanged >/dev/null 2>&1 || fnm use default >/dev/null 2>&1 || true
  fi

  prepend_path_if_dir "$HOME/.nodenv/bin"
  prepend_path_if_dir "$HOME/.nodenv/shims"
  if ! command -v node >/dev/null 2>&1 && command -v nodenv >/dev/null 2>&1; then
    eval "$(nodenv init -)" >/dev/null 2>&1 || true
  fi

  if [ -z "\${NVM_DIR:-}" ]; then
    NVM_DIR="$HOME/.nvm"
  fi
  export NVM_DIR

  if [ -s "$NVM_DIR/nvm.sh" ]; then
    # shellcheck disable=SC1090
    . "$NVM_DIR/nvm.sh"
    if ! command -v node >/dev/null 2>&1 && command -v nvm >/dev/null 2>&1; then
      nvm use --silent default >/dev/null 2>&1 || nvm use --silent node >/dev/null 2>&1 || nvm use --silent --lts >/dev/null 2>&1 || true
    fi
  fi

  if ! command -v node >/dev/null 2>&1 && [ -d "$NVM_DIR/versions/node" ]; then
    for N9_NODE_BIN in "$NVM_DIR"/versions/node/*/bin; do
      if [ -x "$N9_NODE_BIN/node" ]; then
        PATH="$N9_NODE_BIN:$PATH"
        export PATH
      fi
    done
  fi

  command -v node >/dev/null 2>&1 && remote_node_satisfies_engine
}
`;

const REMOTE_RUNNER_SCRIPT = `#!/bin/sh
set -eu
@@N9_NODE_ENV_SCRIPT@@
N9_NODE_SCRIPT_PATH=@@N9_NODE_SCRIPT_PATH@@
if [ -n "$N9_NODE_SCRIPT_PATH" ]; then
  # Dev mode: a source checkout on the remote. This is the only path that
  # needs Node, so Node discovery runs here and nowhere else.
  ensure_remote_node_path || true
  if ! command -v node >/dev/null 2>&1; then
    printf 'Remote host is missing node on PATH. Install Node or configure a supported version manager for non-interactive shells.\\n' >&2
    exit 1
  fi
  exec node "$N9_NODE_SCRIPT_PATH" "$@"
fi
N9_ARCHIVE_VERSION=@@N9_ARCHIVE_VERSION@@
if [ -z "$N9_ARCHIVE_VERSION" ]; then
  printf 'No N9 release version was provided for the remote runtime.\\n' >&2
  exit 1
fi
N9_SYSTEM_EXECUTABLE="$(command -v n9 2>/dev/null || true)"
if [ -n "$N9_SYSTEM_EXECUTABLE" ] && N9_SYSTEM_VERSION="$("$N9_SYSTEM_EXECUTABLE" --version 2>/dev/null)" && [ "$N9_SYSTEM_VERSION" = "n9 v$N9_ARCHIVE_VERSION" ]; then
  # A matching host-provided runtime supports platforms such as musl Linux,
  # where the portable release archive cannot run.
  exec "$N9_SYSTEM_EXECUTABLE" "$@"
fi
# Self-contained release archive: no Node, npm, or compiler on the remote.
# Unpacked into the pinned-runtime layout so \`n9 service install\` reuses it.
N9_RELEASE_DIR_URL=@@N9_RELEASE_DIR_URL@@
N9_RELEASE_BASE_URL_SHOWN=@@N9_RELEASE_BASE_URL_SHOWN@@
N9_RUNTIME_DIR="$HOME/.n9/runtime/versions/$N9_ARCHIVE_VERSION"
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) N9_EXE_NAME="n9.exe" ;;
  *) N9_EXE_NAME="n9" ;;
esac
n9_runtime_ready() {
  [ -x "$N9_RUNTIME_DIR/$N9_EXE_NAME" ] && [ "$(cat "$N9_RUNTIME_DIR/.install-complete" 2>/dev/null)" = "$N9_ARCHIVE_VERSION" ]
}
# The desktop names an archive it uploaded for this runner after a download failed here.
N9_UPLOAD=""
if [ -n "\${N9_UPLOADED_ARCHIVE:-}" ]; then
  N9_UPLOAD="$HOME/.n9/runtime/uploads/$N9_UPLOADED_ARCHIVE"
  trap 'rm -f "$N9_UPLOAD"' EXIT
fi
if ! n9_runtime_ready; then
  mkdir -p "$HOME/.n9/runtime/versions"
  N9_LOCK="$HOME/.n9/runtime/versions/.$N9_ARCHIVE_VERSION.install.lock"
  # uutils mkdir can report success on EEXIST, so use shell noclobber.
  # An empty lock gets a short grace period for its owner to publish a PID.
  N9_LOCK_WAITED=0
  N9_LOCK_UNOWNED=0
  while ! (set -C; printf '%s\\n' "$$" > "$N9_LOCK") 2>/dev/null; do
    N9_LOCK_OWNER="$(cat "$N9_LOCK" 2>/dev/null || true)"
    if [ -n "$N9_LOCK_OWNER" ]; then
      N9_LOCK_UNOWNED=0
      if ! kill -0 "$N9_LOCK_OWNER" 2>/dev/null; then
        rm -rf "$N9_LOCK"
        continue
      fi
    else
      N9_LOCK_UNOWNED=$((N9_LOCK_UNOWNED + 1))
      if [ "$N9_LOCK_UNOWNED" -ge 5 ]; then
        rm -rf "$N9_LOCK"
        continue
      fi
    fi
    if [ "$N9_LOCK_WAITED" -ge @@N9_ARCHIVE_LOCK_WAIT_SECONDS@@ ]; then
      printf 'Another N9 %s installation has held %s for too long.\\n' "$N9_ARCHIVE_VERSION" "$N9_LOCK" >&2
      exit 1
    fi
    sleep 1
    N9_LOCK_WAITED=$((N9_LOCK_WAITED + 1))
  done
  trap 'rm -rf "$N9_LOCK" "$N9_UPLOAD"' EXIT
fi
if ! n9_runtime_ready; then
  # Keep aligned with CLI_ARCHIVE_PLATFORM_KEYS in packages/shared/src/cliRelease.ts.
  case "$(uname -s)" in
    Darwin)
      case "$(uname -m)" in arm64) N9_PLATFORM_KEY="darwin-arm64" ;; esac ;;
    Linux)
      case "$(uname -m)" in x86_64|amd64) N9_PLATFORM_KEY="linux-x64" ;; esac ;;
    MINGW*|MSYS*|CYGWIN*)
      case "$(uname -m)" in x86_64|amd64) N9_PLATFORM_KEY="win32-x64" ;; esac ;;
  esac
  if [ -z "\${N9_PLATFORM_KEY:-}" ]; then
    printf 'Remote host %s has no N9 release archive.\\n' "$(uname -s) $(uname -m)" >&2; exit 1
  fi
  if [ "$N9_PLATFORM_KEY" = "win32-x64" ]; then
    N9_ARCHIVE="n9-$N9_ARCHIVE_VERSION-$N9_PLATFORM_KEY.zip"
    N9_EXE_NAME="n9.exe"
  else
    N9_ARCHIVE="n9-$N9_ARCHIVE_VERSION-$N9_PLATFORM_KEY.tar.gz"
    N9_EXE_NAME="n9"
  fi
  if [ "$N9_PLATFORM_KEY" != "win32-x64" ] && ! command -v tar >/dev/null 2>&1; then
    printf 'Remote host needs tar to unpack %s. Install tar on it and try again.\\n' "$N9_ARCHIVE" >&2
    exit 1
  fi
  N9_STAGING="$(mktemp -d "$HOME/.n9/runtime/versions/.staging-XXXXXX")"
  trap 'rm -rf "$N9_STAGING" "$N9_LOCK" "$N9_UPLOAD"' EXIT
  n9_download_failed() {
    printf '%s %s\\n' '@@N9_DOWNLOAD_FAILED_MARKER@@' "$N9_PLATFORM_KEY" >&2
    exit @@N9_DOWNLOAD_FAILED_EXIT_CODE@@
  }
  n9_url_trusted_redirect() {
    N9_CANDIDATE_URL="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
    N9_ALLOWED_PREFIX="$(printf '%s' "$2" | tr '[:upper:]' '[:lower:]')"
    case "$N9_CANDIDATE_URL" in
      ""|"$N9_ALLOWED_PREFIX"|"$N9_ALLOWED_PREFIX"/*) return 0 ;;
    esac
    if [ "$3" = "1" ]; then
      case "$N9_CANDIDATE_URL" in
        "https://release-assets.githubusercontent.com/"*|"https://objects.githubusercontent.com/"*) return 0 ;;
      esac
    fi
    return 1
  }
  n9_sha256() {
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum < "$1" | cut -d' ' -f1
    else
      shasum -a 256 < "$1" | cut -d' ' -f1
    fi
  }
  n9_fetch() {
    if command -v curl >/dev/null 2>&1; then
      N9_CURL_STATUS=0
      N9_EFFECTIVE_URL="$(curl -fsSL -w '%{url_effective}' --connect-timeout @@N9_DOWNLOAD_CONNECT_SECONDS@@ --speed-limit @@N9_DOWNLOAD_MIN_BYTES_PER_SECOND@@ --speed-time @@N9_DOWNLOAD_STALL_SECONDS@@ --max-time "$3" "$1" -o "$2")" || N9_CURL_STATUS=$?
      if ! n9_url_trusted_redirect "$N9_EFFECTIVE_URL" "$5" "$6"; then
        rm -f "$2"
        printf 'The download from %s was redirected to an untrusted host.\\n' "$4" >&2
        exit 1
      fi
      if [ "$N9_CURL_STATUS" -eq 0 ]; then
        return 0
      fi
    elif command -v wget >/dev/null 2>&1; then
      # wget's timeout covers DNS, connecting, and each idle read, but not the whole transfer.
      N9_WGET_STATUS=0
      if command -v timeout >/dev/null 2>&1; then
        timeout "$3" wget -S --timeout=@@N9_DOWNLOAD_STALL_SECONDS@@ --tries=1 "$1" -O "$2" 2>"$2.hdrs" || N9_WGET_STATUS=$?
      else
        wget -S --timeout=@@N9_DOWNLOAD_STALL_SECONDS@@ --tries=1 "$1" -O "$2" 2>"$2.hdrs" || N9_WGET_STATUS=$?
      fi
      if [ -f "$2.hdrs" ]; then
        N9_CR="$(printf '\\r')"
        while IFS= read -r N9_HDR_LINE || [ -n "$N9_HDR_LINE" ]; do
          N9_HDR_LINE="\${N9_HDR_LINE%"$N9_CR"}"
          N9_HDR_TRIMMED="\${N9_HDR_LINE#"\${N9_HDR_LINE%%[![:space:]]*}"}"
          case "$N9_HDR_TRIMMED" in
            [Ll][Oo][Cc][Aa][Tt][Ii][Oo][Nn]:*)
              N9_LOC="\${N9_HDR_TRIMMED#*:}"
              N9_LOC="\${N9_LOC#"\${N9_LOC%%[![:space:]]*}"}"
              N9_LOC_LOWER="$(printf '%s' "$N9_LOC" | tr '[:upper:]' '[:lower:]')"
              case "$N9_LOC_LOWER" in
                http://*|https://*)
                  if ! n9_url_trusted_redirect "$N9_LOC" "$5" "$6"; then
                    rm -f "$2" "$2.hdrs"
                    printf 'The download from %s was redirected to an untrusted host.\\n' "$4" >&2
                    exit 1
                  fi ;;
                //*)
                  rm -f "$2" "$2.hdrs"
                  printf 'The download from %s was redirected to an untrusted host.\\n' "$4" >&2
                  exit 1 ;;
              esac ;;
          esac
        done < "$2.hdrs"
        rm -f "$2.hdrs"
      fi
      if [ "$N9_WGET_STATUS" -eq 0 ]; then
        return 0
      fi
    else
      printf 'It has neither curl nor wget to download %s.\\n' "$N9_ARCHIVE" >&2
      n9_download_failed
    fi
    printf 'Could not download n9 %s from %s.\\n' "$N9_ARCHIVE_VERSION" "$4" >&2
    return 1
  }
  n9_download_and_verify() {
    N9_CANDIDATE_DIR_URL="$1"
    N9_CANDIDATE_SHOWN="$2"
    N9_CANDIDATE_ORIGIN="$3"
    N9_CANDIDATE_IS_GITHUB="$4"
    rm -f "$N9_STAGING/SHA256SUMS" "$N9_STAGING/$N9_ARCHIVE"
    n9_fetch "$N9_CANDIDATE_DIR_URL/SHA256SUMS" "$N9_STAGING/SHA256SUMS" @@N9_ARCHIVE_CHECKSUMS_SECONDS@@ "$N9_CANDIDATE_SHOWN" "$N9_CANDIDATE_ORIGIN" "$N9_CANDIDATE_IS_GITHUB" || return 1
    n9_fetch "$N9_CANDIDATE_DIR_URL/$N9_ARCHIVE" "$N9_STAGING/$N9_ARCHIVE" @@N9_ARCHIVE_DOWNLOAD_SECONDS@@ "$N9_CANDIDATE_SHOWN" "$N9_CANDIDATE_ORIGIN" "$N9_CANDIDATE_IS_GITHUB" || return 1
    N9_EXPECTED="$(grep " \\*\\{0,1\\}$N9_ARCHIVE$" "$N9_STAGING/SHA256SUMS" | cut -d' ' -f1 || true)"
    N9_ACTUAL="$(n9_sha256 "$N9_STAGING/$N9_ARCHIVE")"
    if [ -z "$N9_EXPECTED" ] || [ "$N9_ACTUAL" != "$N9_EXPECTED" ]; then
      printf 'Checksum mismatch for %s from %s.\\n' "$N9_ARCHIVE" "$N9_CANDIDATE_SHOWN" >&2
      rm -f "$N9_STAGING/SHA256SUMS" "$N9_STAGING/$N9_ARCHIVE"
      return 1
    fi
  }
  if [ -n "$N9_UPLOAD" ] && [ -f "$N9_UPLOAD" ]; then
    mv "$N9_UPLOAD" "$N9_STAGING/$N9_ARCHIVE"
    N9_EXPECTED="\${N9_UPLOADED_ARCHIVE_SHA256:-}"
    N9_ACTUAL="$(n9_sha256 "$N9_STAGING/$N9_ARCHIVE")"
    if [ -z "$N9_EXPECTED" ] || [ "$N9_ACTUAL" != "$N9_EXPECTED" ]; then
      printf 'Checksum mismatch for %s.\\n' "$N9_ARCHIVE" >&2
      exit 1
    fi
  else
    # A proxy's block page downloads with HTTP 200, so wrong bytes fall through to the next feed.
    @@N9_DOWNLOAD_ATTEMPTS@@ || n9_download_failed
  fi
  if [ "$N9_PLATFORM_KEY" = "win32-x64" ]; then
    if command -v unzip >/dev/null 2>&1; then
      N9_UNZIP_DIR="$N9_STAGING/.unzip"
      mkdir -p "$N9_UNZIP_DIR"
      if ! N9_TAR_ERROR="$(unzip -q "$N9_STAGING/$N9_ARCHIVE" -d "$N9_UNZIP_DIR" 2>&1)"; then
        printf '%s\\n' "$N9_TAR_ERROR" >&2; exit 1
      fi
      N9_UNZIP_ROOT="$N9_UNZIP_DIR/n9-$N9_ARCHIVE_VERSION-$N9_PLATFORM_KEY"
      if [ -d "$N9_UNZIP_ROOT" ]; then
        mv "$N9_UNZIP_ROOT"/* "$N9_STAGING"/ 2>/dev/null || true
      else
        mv "$N9_UNZIP_DIR"/* "$N9_STAGING"/ 2>/dev/null || true
      fi
      rm -rf "$N9_UNZIP_DIR"
    elif ! N9_TAR_ERROR="$(tar -xf "$N9_STAGING/$N9_ARCHIVE" -C "$N9_STAGING" --strip-components=1 2>&1)"; then
      printf '%s\\n' "$N9_TAR_ERROR" >&2; exit 1
    fi
  elif ! N9_TAR_ERROR="$(tar -xzf "$N9_STAGING/$N9_ARCHIVE" -C "$N9_STAGING" --strip-components=1 2>&1)"; then
    # Some tars (BusyBox) gunzip internally, so gzip is only blamed once extraction fails.
    if command -v gzip >/dev/null 2>&1; then printf '%s\\n' "$N9_TAR_ERROR" >&2
    else printf 'Remote host needs gzip to unpack %s. Install gzip on it and try again.\\n' "$N9_ARCHIVE" >&2
    fi
    exit 1
  fi
  rm -f "$N9_STAGING/$N9_ARCHIVE" "$N9_STAGING/SHA256SUMS"
  # Prove the binary runs here (libc, arch) before marking it ready, or every
  # later launch would exec a broken install instead of retrying.
  if ! "$N9_STAGING/$N9_EXE_NAME" --version >/dev/null 2>&1; then
    printf 'The N9 %s executable does not run on this host.\\n' "$N9_ARCHIVE_VERSION" >&2; exit 1
  fi
  printf '%s\\n' "$N9_ARCHIVE_VERSION" > "$N9_STAGING/.install-complete"
  rm -rf "$N9_RUNTIME_DIR"
  mv "$N9_STAGING" "$N9_RUNTIME_DIR"
fi
if [ -n "\${N9_LOCK:-}" ]; then
  rm -rf "$N9_LOCK"
  trap - EXIT
fi
[ -z "$N9_UPLOAD" ] || rm -f "$N9_UPLOAD"
exec "$N9_RUNTIME_DIR/$N9_EXE_NAME" "$@"
`;

// kill -0 also passes for a zombie, a thread ID, and for root any account's process, so a PID
// counts only while both its real and effective uid are this account's: ps, else /proc
// (BusyBox ps has no -p), else not at all. A managed server must also run the serve command.
const REMOTE_MANAGED_SERVER_RUNNING_SCRIPT = `pid_ours() {
  [ -n "$1" ] && kill -0 "$1" 2>/dev/null || return 1
  OWN_UID="$(id -u 2>/dev/null || true)"
  [ -n "$OWN_UID" ] || return 1
  if OWNER_STAT="$(ps -o stat= -p "$1" 2>/dev/null)" &&
    OWNER_UID="$(ps -o ruid= -o uid= -p "$1" 2>/dev/null)"; then
    case "$OWNER_STAT" in
      "" | *Z*) return 1 ;;
    esac
  elif [ -r "/proc/$1/status" ]; then
    OWNER_STAT="$(sed -n 's/^State:[[:space:]]*\\([A-Za-z]\\).*/\\1/p' "/proc/$1/status" 2>/dev/null || true)"
    OWNER_UID="$(sed -n 's/^Uid:[[:space:]]*\\([0-9]*\\)[[:space:]]*\\([0-9]*\\).*/\\1 \\2/p' "/proc/$1/status" 2>/dev/null || true)"
    # A thread has a status file too, under its process's Tgid.
    [ "$(sed -n 's/^Tgid:[[:space:]]*//p' "/proc/$1/status" 2>/dev/null || true)" = "$1" ] || return 1
    case "$OWNER_STAT" in
      "" | Z | X) return 1 ;;
    esac
  else
    return 1
  fi
  [ "$(printf '%s' "$OWNER_UID" | tr -s '[:space:]' ' ' | sed 's/^ //; s/ $//')" = "$OWN_UID $OWN_UID" ]
}
managed_server_running() {
  pid_ours "$1" || return 1
  if MANAGED_ARGS="$(ps -ww -o args= -p "$1" 2>/dev/null)"; then
    case "$MANAGED_ARGS" in
      *" serve --host 127.0.0.1 --port "[0-9]*) return 0 ;;
    esac
    return 1
  fi
  ! ps -ww -o args= -p "$$" >/dev/null 2>&1
}`;

// NFS-shared homes can link ~/.n9 to a directory that does not exist yet, and
// mkdir -p fails with EEXIST on a dangling symlink, so create its target first.
const REMOTE_ENSURE_N9_HOME_SCRIPT = `if [ -L "$HOME/.n9" ] && [ ! -e "$HOME/.n9" ]; then
  (cd "$HOME" && mkdir -p "$(readlink .n9)")
fi`;

// The desktop app on the host also takes .launch.lock while it takes the home back from a managed server (DesktopHomeOwner.ts).
const REMOTE_LAUNCH_SCRIPT = `set -eu
# sh -s executes complete commands as they arrive. Parse the entire launch before
# taking the lock, then exit without waiting for SSH to deliver EOF.
{
@@N9_NODE_ENV_SCRIPT@@
STATE_KEY="$1"
LAUNCHER_ID="\${2:-}"
STATE_DIR="$HOME/.n9/ssh-launch/$STATE_KEY"
DEFAULT_SERVER_HOME="$HOME/.n9"
DEFAULT_RUNTIME_FILE="$DEFAULT_SERVER_HOME/userdata/server-runtime.json"
PORT_FILE="$STATE_DIR/port"
PID_FILE="$STATE_DIR/pid"
MANAGED_FILE="$STATE_DIR/managed"
LOG_FILE="$STATE_DIR/server.log"
RUNNER_FILE="$STATE_DIR/run-n9.sh"
RUNNER_NEXT="$STATE_DIR/run-n9.next.$$"
LAUNCH_LOCK="$DEFAULT_SERVER_HOME/ssh-launch/.launch.lock"
LAUNCH_BREAK_LOCK="$LAUNCH_LOCK.break"
@@N9_ENSURE_N9_HOME_SCRIPT@@
mkdir -p "$STATE_DIR"
# The state directory and log are for their owner only. A umask set here would reach the server.
chmod 700 "$STATE_DIR"
cleanup_launch() {
  rm -f "$RUNNER_NEXT" "$RUNNER_NEXT.install"
  for OWNED_LOCK in "$LAUNCH_LOCK" "$LAUNCH_BREAK_LOCK"; do
    if [ "$(cat "$OWNED_LOCK" 2>/dev/null || true)" = "$$" ]; then
      rm -f "$OWNED_LOCK"
    fi
  done
}
trap cleanup_launch EXIT
# A dropped SSH session signals the launch (PIPE on its next write); exit so
# the lock is released.
trap 'exit 1' HUP INT PIPE TERM
cat >"$RUNNER_NEXT" <<'SH'
@@N9_RUNNER_SCRIPT@@
SH
chmod 700 "$RUNNER_NEXT"
N9_ARCHIVE_MODE=@@N9_ARCHIVE_MODE@@
if [ "$N9_ARCHIVE_MODE" = "1" ]; then
  # The archive ships the helpers below inside the executable; the remote
  # needs no Node at all. Resolving the runner once here also downloads the
  # archive before the port and readiness probes rely on it.
  @@N9_UPLOADED_ARCHIVE_ENV@@"$RUNNER_NEXT" --version >/dev/null
elif ! ensure_remote_node_path; then
  if ! command -v node >/dev/null 2>&1; then
    printf 'Remote host is missing node on PATH. Install Node or configure a supported version manager for non-interactive shells.\\n' >&2
  fi
  exit 1
fi
# Writing the owner runs only once noclobber has created the file, so a failed
# write (a full disk) removes this launch's own empty lock and never another's.
claim_launch_lock() {
  (set -C; { printf '%s\\n' "$$" || { rm -f "$1"; exit 1; }; } >"$1") 2>/dev/null
}
# Recovery runs under its own lock and re-reads the owner there, so a waiter
# that judged an earlier lock stale cannot remove its successor's lock. No
# launch removes another's recovery lock: only SIGKILL inside these lines
# leaves one behind, and the wait below then fails naming it.
discard_stale_launch_lock() {
  claim_launch_lock "$LAUNCH_BREAK_LOCK" || return 1
  if [ "$(cat "$LAUNCH_LOCK" 2>/dev/null || true)" = "$1" ]; then
    rm -f "$LAUNCH_LOCK"
  fi
  rm -f "$LAUNCH_BREAK_LOCK"
}
launch_pid_alive() {
  case "$1" in "" | 0* | *[!0-9]*) return 1 ;; esac
  kill -0 "$1" 2>/dev/null
}
# Concurrent launches share this home's owner lock and may share this record.
# Hold the lock from comparing the runner until the server is recorded and
# ready, so a waiting launch reuses that server instead of starting or
# replacing one.
LAUNCH_BREAK_UNOWNED=0
LAUNCH_LOCK_WAITED=0
LAUNCH_LOCK_UNOWNED=0
while ! claim_launch_lock "$LAUNCH_LOCK"; do
  LAUNCH_LOCK_OWNER="$(cat "$LAUNCH_LOCK" 2>/dev/null || true)"
  if [ -n "$LAUNCH_LOCK_OWNER" ]; then
    LAUNCH_LOCK_UNOWNED=0
  else
    LAUNCH_LOCK_UNOWNED=$((LAUNCH_LOCK_UNOWNED + 1))
  fi
  LAUNCH_BREAK_ABANDONED=0
  if { [ -n "$LAUNCH_LOCK_OWNER" ] && ! launch_pid_alive "$LAUNCH_LOCK_OWNER"; } || [ "$LAUNCH_LOCK_UNOWNED" -ge 5 ]; then
    if discard_stale_launch_lock "$LAUNCH_LOCK_OWNER"; then
      LAUNCH_LOCK_UNOWNED=0
      LAUNCH_BREAK_UNOWNED=0
      continue
    fi
    if LAUNCH_BREAK_OWNER="$(cat "$LAUNCH_BREAK_LOCK" 2>/dev/null)"; then
      if [ -n "$LAUNCH_BREAK_OWNER" ]; then
        LAUNCH_BREAK_UNOWNED=0
        if ! launch_pid_alive "$LAUNCH_BREAK_OWNER" && [ "$(cat "$LAUNCH_BREAK_LOCK" 2>/dev/null || true)" = "$LAUNCH_BREAK_OWNER" ]; then
          LAUNCH_BREAK_ABANDONED=1
        fi
      else
        LAUNCH_BREAK_UNOWNED=$((LAUNCH_BREAK_UNOWNED + 1))
        if [ "$LAUNCH_BREAK_UNOWNED" -ge 5 ]; then
          LAUNCH_BREAK_ABANDONED=1
        fi
      fi
    else
      LAUNCH_BREAK_UNOWNED=0
    fi
  else
    LAUNCH_BREAK_UNOWNED=0
  fi
  if [ "$LAUNCH_BREAK_ABANDONED" = "1" ] || [ "$LAUNCH_LOCK_WAITED" -ge @@N9_LAUNCH_LOCK_WAIT_SECONDS@@ ]; then
    if [ "$LAUNCH_BREAK_ABANDONED" = "1" ] || [ -e "$LAUNCH_BREAK_LOCK" ]; then
      printf 'An N9 server launch stopped while recovering %s. If no launch is running, delete %s.\\n' "$LAUNCH_LOCK" "$LAUNCH_BREAK_LOCK" >&2
    else
      printf 'Another N9 server launch has held %s for too long.\\n' "$LAUNCH_LOCK" >&2
    fi
    exit 1
  fi
  sleep 1
  LAUNCH_LOCK_WAITED=$((LAUNCH_LOCK_WAITED + 1))
done
RUNNER_CHANGED=0
if [ ! -f "$RUNNER_FILE" ] || ! cmp -s "$RUNNER_NEXT" "$RUNNER_FILE"; then
  RUNNER_CHANGED=1
fi
# RUNNER_FILE stays the runner of the managed server that is running, so a
# later connect still sees an update that had to wait, and pairing uses that
# server's own version. This launch's helpers run from RUNNER_NEXT.
install_runner() {
  cp "$1" "$RUNNER_NEXT.install"
  mv -f "$RUNNER_NEXT.install" "$RUNNER_FILE"
}
# Desktops with the same connection details share this record. A server
# another desktop launched is only borrowed: it is neither replaced nor
# claimed here, and that desktop's ID stays on record.
RECORDED_LAUNCHER="$(cat "$STATE_DIR/launcher" 2>/dev/null || true)"
FOREIGN_LAUNCHER=0
if [ -n "$LAUNCHER_ID" ] && [ -n "$RECORDED_LAUNCHER" ] && [ "$RECORDED_LAUNCHER" != "$LAUNCHER_ID" ]; then
  FOREIGN_LAUNCHER=1
elif [ -n "$LAUNCHER_ID" ]; then
  printf '%s\\n' "$LAUNCHER_ID" >"$STATE_DIR/launcher"
fi
pick_port() {
  if [ "$N9_ARCHIVE_MODE" = "1" ]; then
    "$RUNNER_NEXT" __ssh-helper pick-port "$PORT_FILE" "@@N9_DEFAULT_REMOTE_PORT@@" "@@N9_REMOTE_PORT_SCAN_WINDOW@@"
    return
  fi
  node - "$PORT_FILE" "@@N9_DEFAULT_REMOTE_PORT@@" "@@N9_REMOTE_PORT_SCAN_WINDOW@@" <<'NODE'
@@N9_PICK_PORT_SCRIPT@@
NODE
}
wait_ready() {
  if [ "$N9_ARCHIVE_MODE" = "1" ]; then
    "$RUNNER_NEXT" __ssh-helper wait-ready "$REMOTE_PORT" "$1" "@@N9_READY_PROBE_TIMEOUT_MS@@" "$REMOTE_HOST"
    return
  fi
  node - "$REMOTE_PORT" "$1" "@@N9_READY_PROBE_TIMEOUT_MS@@" "$REMOTE_HOST" <<'NODE'
@@N9_WAIT_READY_SCRIPT@@
NODE
}
wait_for_pid_exit() {
  PID_TO_WAIT="$1"
  WAIT_COUNT=0
  while kill -0 "$PID_TO_WAIT" 2>/dev/null && [ "$WAIT_COUNT" -lt @@N9_PID_EXIT_WAIT_TICKS@@ ]; do
    WAIT_COUNT=$((WAIT_COUNT + 1))
    sleep 0.1
  done
}
# kill -0 also succeeds for a server that exited but was not reaped yet, so
# a zombie does not count as running. Without ps to tell, trust kill -0.
server_running() {
  [ -n "$1" ] && kill -0 "$1" 2>/dev/null || return 1
  case "$(ps -o stat= -p "$1" 2>/dev/null || true)" in
    *Z*) return 1 ;;
  esac
}
# Only a fresh launch owns this log. A migration can take minutes before HTTP starts.
server_migrating() {
  server_running "$REMOTE_PID" &&
    grep -Fq -e ${shellSingleQuote(DATABASE_MIGRATIONS_STARTED_MESSAGE)} -e ${shellSingleQuote(DATABASE_MIGRATION_PROGRESS_MESSAGE)} "$LOG_FILE" &&
    ! grep -Fq ${shellSingleQuote(DATABASE_MIGRATIONS_FINISHED_MESSAGE)} "$LOG_FILE"
}
wait_for_new_server() {
  wait_ready "@@N9_READY_TIMEOUT_MS@@" && return 0
  server_migrating && wait_ready "@@N9_MIGRATION_GRACE_MS@@"
}
# An older client replacing a same-or-newer server would run below the database's migrations.
KEPT_VERSION=""
keeps_running_server() {
  [ "$N9_ARCHIVE_MODE" = "1" ] &&
    KEPT_VERSION="$("$RUNNER_NEXT" __ssh-helper keep-server "$DEFAULT_RUNTIME_FILE" "$REMOTE_PID" 2>/dev/null)"
}
# Replacing a server ends its turns and terminal commands, so an update waits
# for a later connect unless the server is known to be idle. The new version's
# helper answers, so the running server can be too old to know the question.
UPDATE_WAITING=""
update_must_wait() {
  IDLE_STATUS=0
  "$RUNNER_NEXT" __ssh-helper server-idle "$DEFAULT_SERVER_HOME" "$REMOTE_PID" >/dev/null 2>&1 || IDLE_STATUS=$?
  case "$IDLE_STATUS" in
    0) return 1 ;;
    3) UPDATE_WAITING="busy" ;;
    *) UPDATE_WAITING="unknown" ;;
  esac
}
@@N9_MANAGED_SERVER_RUNNING_SCRIPT@@
# The server publishes its runtime record only after it answers, so one that
# has published and now refuses every connection has closed its listener to
# shut down; a starting server has not published yet. Exit 2 means refused.
# READY_STATUS 0 means it just answered, so reuse need not wait again.
managed_server_stopping() {
  READY_STATUS=1
  [ "$DEFAULT_RUNTIME_PID" = "$REMOTE_PID" ] || return 1
  READY_STATUS=0
  wait_ready "@@N9_REUSE_READY_TIMEOUT_MS@@" || READY_STATUS=$?
  [ "$READY_STATUS" -eq 2 ]
}
# Both are SQLite locks the OS drops with their holder: a server holds
# server-owner.sqlite, and a boot service holds service-serving.lock from
# before it starts a server, between two of them during its own update, until
# it stops or idles behind another server.
home_owned() {
  if [ "$N9_ARCHIVE_MODE" = "1" ]; then
    "$RUNNER_NEXT" __ssh-helper home-owned "$DEFAULT_SERVER_HOME" 2>/dev/null
    return
  fi
  node - "$DEFAULT_SERVER_HOME" 2>/dev/null <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const held = (file) => {
  if (!fs.existsSync(file)) return false;
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
    return false;
  } catch (error) {
    return error?.errcode === 5;
  } finally {
    db.close();
  }
};
const home = process.argv[2];
process.exitCode =
  held(path.join(home, "runtime", "service-serving.lock")) ||
  held(path.join(home, "userdata", "server-owner.sqlite"))
    ? 0
    : 1;
NODE
}
resolve_default_runtime_port() {
  if [ "$N9_ARCHIVE_MODE" = "1" ]; then
    "$RUNNER_NEXT" __ssh-helper runtime-port "$DEFAULT_RUNTIME_FILE"
    return
  fi
  node - "$DEFAULT_RUNTIME_FILE" <<'NODE'
const fs = require("node:fs");
const runtimePath = process.argv[2] ?? "";
try {
	  const runtime = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
	  const pid = Number(runtime.pid);
	  const port = Number(runtime.port);
	  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port)) {
	    process.exit(1);
	  }
  const origin = new URL(String(runtime.origin ?? ""));
  const host =
    origin.hostname === "[::1]"
      ? "::1"
      : ["127.0.0.1", "localhost"].includes(origin.hostname)
        ? "127.0.0.1"
        : "";
  if (origin.protocol !== "http:" || !host) {
    process.exit(1);
  }
  process.kill(pid, 0);
  process.stdout.write(\`\${pid} \${port} \${host}\`);
} catch {
  process.exit(1);
}
NODE
}
# This script ships with the SSH client; older clients do not honor this marker.
update_remaining() {
  if [ "$N9_ARCHIVE_MODE" = "1" ]; then
    "$RUNNER_NEXT" __ssh-helper update-remaining "$DEFAULT_SERVER_HOME/runtime/@@N9_UPDATE_MARKER_FILE@@"
    return
  fi
  node - "$DEFAULT_SERVER_HOME/runtime/@@N9_UPDATE_MARKER_FILE@@" <<'NODE'
const fs = require("node:fs");
const path = process.argv[2];
try {
  const { startedAt, expiresAt } = JSON.parse(fs.readFileSync(path, "utf8"));
  const now = Date.now();
  if (Number.isFinite(startedAt) && Number.isFinite(expiresAt) &&
      startedAt <= now && expiresAt > now && expiresAt > startedAt) {
    process.stdout.write(String(Math.min(expiresAt - now, @@N9_UPDATE_TTL_MS@@)));
  }
} catch {}
NODE
}
REMOTE_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
REMOTE_PORT="$(cat "$PORT_FILE" 2>/dev/null || true)"
REMOTE_MANAGED="$(cat "$MANAGED_FILE" 2>/dev/null || true)"
# The loopback address the server listens on: 127.0.0.1, or ::1 for an adopted server.
REMOTE_HOST="127.0.0.1"
adopt_default_server() {
DEFAULT_RUNTIME_INFO="$(resolve_default_runtime_port 2>/dev/null || true)"
DEFAULT_RUNTIME_PID=""
DEFAULT_REMOTE_PORT=""
DEFAULT_REMOTE_HOST="127.0.0.1"
ADOPTED_PID=""
REMOTE_HOST="127.0.0.1"
if [ -n "$DEFAULT_RUNTIME_INFO" ] && pid_ours "\${DEFAULT_RUNTIME_INFO%% *}"; then
  DEFAULT_RUNTIME_PID="\${DEFAULT_RUNTIME_INFO%% *}"
  DEFAULT_REMOTE_PORT="\${DEFAULT_RUNTIME_INFO#* }"
  case "$DEFAULT_REMOTE_PORT" in
    *" "*)
      DEFAULT_REMOTE_HOST="\${DEFAULT_REMOTE_PORT#* }"
      DEFAULT_REMOTE_PORT="\${DEFAULT_REMOTE_PORT%% *}"
      ;;
  esac
  REMOTE_HOST="$DEFAULT_REMOTE_HOST"
else
  # Once its server is gone, another OS account can listen on the recorded port.
  DEFAULT_RUNTIME_INFO=""
fi
# The managed server runs on the default home, so it writes the default
# runtime file too. When that file names the PID this launcher recorded as
# managed, it describes our own server and its real port, not one to adopt.
if [ -n "$DEFAULT_REMOTE_PORT" ] && [ "$REMOTE_MANAGED" = "managed" ] && [ "$DEFAULT_RUNTIME_PID" = "$REMOTE_PID" ]; then
  REMOTE_PORT="$DEFAULT_REMOTE_PORT"
  printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
  return 0
elif [ -n "$DEFAULT_REMOTE_PORT" ]; then
  REMOTE_PORT="$DEFAULT_REMOTE_PORT"
  if wait_ready "@@N9_REUSE_READY_TIMEOUT_MS@@"; then
    ADOPTED_PID="$DEFAULT_RUNTIME_PID"
    if [ "$REMOTE_MANAGED" = "managed" ]; then
      if managed_server_running "$REMOTE_PID"; then
        kill "$REMOTE_PID" 2>/dev/null || true
        wait_for_pid_exit "$REMOTE_PID"
      fi
      REMOTE_PID=""
      REMOTE_PORT="$DEFAULT_REMOTE_PORT"
      REMOTE_MANAGED="external"
      rm -f "$PID_FILE"
      printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
      printf 'external\\n' >"$MANAGED_FILE"
    else
      printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
      printf 'external\\n' >"$MANAGED_FILE"
      REMOTE_PID=""
      REMOTE_MANAGED="external"
    fi
    return 0
  else
    REMOTE_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
    REMOTE_PORT="$(cat "$PORT_FILE" 2>/dev/null || true)"
    REMOTE_MANAGED="$(cat "$MANAGED_FILE" 2>/dev/null || true)"
    REMOTE_HOST="127.0.0.1"
  fi
fi
return 1
}
# Editing a connection's alias, host, user or port changes its key, so the
# adopted server may be one this desktop started under another key. Ownership
# then moves here, leaving one managed record, so updates keep replacing it.
# Another desktop's server stays external. Only this first adoption runs
# before the replace decision, which the previous key's runner settles.
if adopt_default_server && [ -n "$ADOPTED_PID" ] && [ -n "$LAUNCHER_ID" ]; then
  for SIBLING_DIR in "$DEFAULT_SERVER_HOME"/ssh-launch/*; do
    [ "$SIBLING_DIR" != "$STATE_DIR" ] && [ "$(cat "$SIBLING_DIR/managed" 2>/dev/null || true)" = "managed" ] || continue
    [ "$(cat "$SIBLING_DIR/pid" 2>/dev/null || true)" = "$ADOPTED_PID" ] && managed_server_running "$ADOPTED_PID" || continue
    [ "$(cat "$SIBLING_DIR/launcher" 2>/dev/null || true)" = "$LAUNCHER_ID" ] || break
    REMOTE_PID="$ADOPTED_PID"
    REMOTE_MANAGED="managed"
    printf '%s\\n' "$REMOTE_PID" >"$PID_FILE"
    printf 'managed\\n' >"$MANAGED_FILE"
    printf 'external\\n' >"$SIBLING_DIR/managed"
    rm -f "$SIBLING_DIR/pid"
    printf '%s\\n' "$LAUNCHER_ID" >"$STATE_DIR/launcher"
    FOREIGN_LAUNCHER=0
    RUNNER_CHANGED=1
    if [ -f "$SIBLING_DIR/run-n9.sh" ]; then
      install_runner "$SIBLING_DIR/run-n9.sh"
      if cmp -s "$RUNNER_NEXT" "$RUNNER_FILE"; then
        RUNNER_CHANGED=0
      fi
    fi
    break
  done
fi
KEPT_MANAGED_SERVER=0
if [ "$REMOTE_MANAGED" = "external" ]; then
  # A server adopted above has just answered. While it is still alive, probing
  # it again could catch a momentary stall and launch a second server beside it.
  if server_running "$ADOPTED_PID"; then
    :
  else
    # Only a live runtime record, adopted above, shows this account's server still owns the
    # recorded port. Once that server is gone, another OS account can listen there.
    REMOTE_PID=""
    REMOTE_PORT=""
    REMOTE_MANAGED=""
  fi
elif [ -n "$REMOTE_PORT" ] && managed_server_running "$REMOTE_PID"; then
  # Reconnect owns the local tunnel, not the lifetime of an already running
  # server. A changed runner is the update path and replaces an older server.
  if [ "$RUNNER_CHANGED" -eq 1 ] && ! keeps_running_server && [ "$FOREIGN_LAUNCHER" -eq 0 ] && ! update_must_wait; then
    kill "$REMOTE_PID" 2>/dev/null || true
    wait_for_pid_exit "$REMOTE_PID"
    REMOTE_PID=""
    REMOTE_PORT=""
    REMOTE_MANAGED=""
  elif managed_server_stopping; then
    wait_for_pid_exit "$REMOTE_PID"
    # A server already in its teardown ignores another SIGTERM and has no exit deadline.
    if managed_server_running "$REMOTE_PID"; then
      kill -9 "$REMOTE_PID" 2>/dev/null || true
      wait_for_pid_exit "$REMOTE_PID"
    fi
    if managed_server_running "$REMOTE_PID"; then
      printf 'The previous remote N9 server (PID %s) is still shutting down. Retry once it has exited.\\n' "$REMOTE_PID" >&2
      exit 1
    fi
    UPDATE_WAITING=""
    REMOTE_PID=""
    REMOTE_PORT=""
    REMOTE_MANAGED=""
  elif [ "$READY_STATUS" -ne 0 ] && ! wait_ready "@@N9_READY_TIMEOUT_MS@@"; then
    printf 'Remote N9 server is still running but did not become ready. Retry the connection; the server was left running.\\n' >&2
    if [ -n "$UPDATE_WAITING" ]; then
      printf 'It may still be running work, so the update did not replace it. To replace it anyway, switch this environment off and on again.\\n' >&2
    fi
    exit 1
  else
    KEPT_MANAGED_SERVER=1
    if [ "$FOREIGN_LAUNCHER" -eq 1 ]; then
      REMOTE_MANAGED="external"
    fi
  fi
else
  REMOTE_PID=""
  REMOTE_PORT=""
  REMOTE_MANAGED=""
fi
# Clients up to 0.5.3 record their own runner even beside a newer server, so a
# server of this version gets this runner back.
if [ "$RUNNER_CHANGED" -eq 1 ] && { [ "$KEPT_MANAGED_SERVER" -eq 0 ] || [ "$KEPT_VERSION" = "same" ]; }; then
  install_runner "$RUNNER_NEXT"
fi
# The server may answer long before it publishes its runtime record, or never
# publish one; another alias's launch record still names it. Only one server
# owns the home, so the first live one decides.
if [ -z "$REMOTE_PORT" ] && [ -z "$DEFAULT_RUNTIME_INFO" ]; then
  for SIBLING_DIR in "$DEFAULT_SERVER_HOME"/ssh-launch/*; do
    [ "$SIBLING_DIR" != "$STATE_DIR" ] && [ "$(cat "$SIBLING_DIR/managed" 2>/dev/null || true)" = "managed" ] || continue
    managed_server_running "$(cat "$SIBLING_DIR/pid" 2>/dev/null || true)" || continue
    REMOTE_PORT="$(cat "$SIBLING_DIR/port" 2>/dev/null || true)"
    REMOTE_HOST="127.0.0.1"
    if [ -n "$REMOTE_PORT" ] && wait_ready "@@N9_REUSE_READY_TIMEOUT_MS@@"; then
      REMOTE_MANAGED="external"
      rm -f "$PID_FILE"
      printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
      printf 'external\\n' >"$MANAGED_FILE"
    else
      REMOTE_PORT=""
    fi
    break
  done
fi
if [ -z "$REMOTE_PORT" ]; then
  # The sleep count bounds a host clock that stops advancing.
  UPDATE_WAITED=0
  UPDATE_SAW_MARKER=0
  while [ "$UPDATE_WAITED" -le @@N9_UPDATE_TTL_SECONDS@@ ]; do
    UPDATE_REMAINING="$(update_remaining 2>/dev/null || true)"
    [ -n "$UPDATE_REMAINING" ] || break
    UPDATE_SAW_MARKER=1
    [ "$UPDATE_WAITED" -lt @@N9_UPDATE_TTL_SECONDS@@ ] || break
    if adopt_default_server; then break; fi
    REMOTE_PID=""
    REMOTE_PORT=""
    REMOTE_MANAGED=""
    sleep 1
    UPDATE_WAITED=$((UPDATE_WAITED + 1))
  done
  # The desktop clears the marker after publishing runtime, possibly before the first marker read,
  # so refresh once more before falling back. A cleanly stopped server leaves no runtime file.
  if { [ "$UPDATE_SAW_MARKER" -eq 1 ] || [ -f "$DEFAULT_RUNTIME_FILE" ]; } && [ -z "$REMOTE_PORT" ] && ! adopt_default_server; then
    REMOTE_PID=""
    REMOTE_PORT=""
    REMOTE_MANAGED=""
  fi
fi
# A server that holds the home without answering yet is still starting, and a
# boot service holds it between two servers while it updates. A second server
# would lose the home to it or take the home from it, so wait while the home is
# held and start one only once it is free. The managed server an update just
# stopped may still be exiting. The sleep count bounds a host clock that stops.
OWNER_WAITED=0
OWNER_DEADLINE=$(($(date +%s) + @@N9_READY_TIMEOUT_SECONDS@@))
while [ -z "$REMOTE_PORT" ] && ! managed_server_running "$(cat "$PID_FILE" 2>/dev/null || true)" && home_owned; do
  if adopt_default_server; then break; fi
  REMOTE_PID=""
  REMOTE_PORT=""
  REMOTE_MANAGED=""
  if [ "$OWNER_WAITED" -ge @@N9_READY_TIMEOUT_SECONDS@@ ] || [ "$(date +%s)" -ge "$OWNER_DEADLINE" ]; then
    printf 'An N9 server or boot service holds %s but did not become ready, so no second server was started. Retry once it has started.\\n' "$DEFAULT_SERVER_HOME" >&2
    exit 1
  fi
  sleep 1
  OWNER_WAITED=$((OWNER_WAITED + 1))
done
if [ -z "$REMOTE_PORT" ]; then
  REMOTE_HOST="127.0.0.1"
  REMOTE_PORT="$(pick_port)" || true
  if [ -z "$REMOTE_PORT" ]; then
    if [ "$N9_ARCHIVE_MODE" = "1" ]; then
      printf 'Failed to find an available port on the remote host.\\n' >&2
    else
      printf 'Failed to find an available port on the remote host. Ensure node is available on PATH.\\n' >&2
    fi
    exit 1
  fi
  # Start this launch's log empty. Unlink rather than truncate: a process from an
  # earlier launch can still hold the old log open and keep writing to it.
  rm -f "$LOG_FILE"
  (umask 077 && : >"$LOG_FILE")
  nohup env N9CODE_NO_BROWSER=1 "$RUNNER_FILE" serve --host 127.0.0.1 --port "$REMOTE_PORT" --base-dir "$DEFAULT_SERVER_HOME" >>"$LOG_FILE" 2>&1 < /dev/null &
  REMOTE_PID="$!"
  printf '%s\\n' "$REMOTE_PID" >"$PID_FILE"
  printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
  printf 'managed\\n' >"$MANAGED_FILE"
  # A stop keeps the launcher file; it must name this server's owner.
  if [ -n "$LAUNCHER_ID" ]; then
    printf '%s\\n' "$LAUNCHER_ID" >"$STATE_DIR/launcher"
  else
    rm -f "$STATE_DIR/launcher"
  fi
  if ! wait_for_new_server; then
    if server_migrating; then
      printf 'The remote N9 server is still upgrading its database. It was left running. Retry the connection later.\\n' >&2
      exit 1
    fi
    printf 'Remote N9 server did not become ready on 127.0.0.1:%s.\\n' "$REMOTE_PORT" >&2
    if [ -s "$LOG_FILE" ]; then
      tail -n 80 "$LOG_FILE" >&2 2>/dev/null || true
    else
      printf 'It wrote nothing to %s, so it exited before producing any output.\\n' "$LOG_FILE" >&2
    fi
    kill "$REMOTE_PID" 2>/dev/null || true
    wait_for_pid_exit "$REMOTE_PID"
    rm -f "$PID_FILE" "$PORT_FILE" "$MANAGED_FILE"
    exit 1
  fi
  # Keep the lock until another alias's launch can find this server, or it
  # would start a second one that loses the home's owner lock.
  RECORD_DEADLINE=$(($(date +%s) + @@N9_RUNTIME_RECORD_WAIT_SECONDS@@))
  while [ "$(date +%s)" -lt "$RECORD_DEADLINE" ]; do
    DEFAULT_RUNTIME_INFO="$(resolve_default_runtime_port 2>/dev/null || true)"
    [ "\${DEFAULT_RUNTIME_INFO%% *}" = "$REMOTE_PID" ] && break
    # A host wrapper can spawn the server instead of replacing itself.
    RUNTIME_PID="\${DEFAULT_RUNTIME_INFO%% *}"
    RUNTIME_PORT="\${DEFAULT_RUNTIME_INFO#* }"
    if [ "\${RUNTIME_PORT%% *}" = "$REMOTE_PORT" ] && managed_server_running "$RUNTIME_PID"; then
      RUNTIME_ANCESTOR="$RUNTIME_PID"
      while [ -n "$RUNTIME_ANCESTOR" ] && [ "$RUNTIME_ANCESTOR" != "1" ] && [ "$RUNTIME_ANCESTOR" != "$REMOTE_PID" ]; do
        RUNTIME_ANCESTOR="$(ps -o ppid= -p "$RUNTIME_ANCESTOR" 2>/dev/null | tr -d '[:space:]')"
      done
      if [ "$RUNTIME_ANCESTOR" = "$REMOTE_PID" ]; then
        REMOTE_PID="$RUNTIME_PID"
        printf '%s\\n' "$REMOTE_PID" >"$PID_FILE"
        break
      fi
    fi
    sleep 0.1
  done
fi
REMOTE_HOST_FIELD=""
if [ "$REMOTE_HOST" = "::1" ]; then
  REMOTE_HOST_FIELD='"remoteHost":"::1",'
fi
UPDATE_WAITING_FIELD=""
if [ -n "$UPDATE_WAITING" ]; then
  UPDATE_WAITING_FIELD='"updateWaiting":"'"$UPDATE_WAITING"'",'
fi
printf '{"remotePort":%s,%s%s"serverKind":"%s"}\\n' "$REMOTE_PORT" "$REMOTE_HOST_FIELD" "$UPDATE_WAITING_FIELD" "\${REMOTE_MANAGED:-managed}"
exit 0
}
`;

const REMOTE_PAIRING_SCRIPT = `set -eu
STATE_DIR="$HOME/.n9/ssh-launch/@@N9_STATE_KEY@@"
DEFAULT_SERVER_HOME="$HOME/.n9"
RUNNER_FILE="$STATE_DIR/run-n9.sh"
RUNNER_NEXT="$STATE_DIR/run-n9.pair.$$"
@@N9_ENSURE_N9_HOME_SCRIPT@@
mkdir -p "$STATE_DIR"
trap 'rm -f "$RUNNER_NEXT"' EXIT
cat >"$RUNNER_NEXT" <<'SH'
@@N9_RUNNER_SCRIPT@@
SH
chmod 700 "$RUNNER_NEXT"
PAIRING_BASE_DIR="$DEFAULT_SERVER_HOME"
# The launch leaves another runner here only while a server of that version
# keeps running. This version's CLI would refuse that server's database when it
# has migrations to add. An uploaded archive is this version's.
if [ -f "$RUNNER_FILE" ] && ! cmp -s "$RUNNER_NEXT" "$RUNNER_FILE"; then
  "$RUNNER_FILE" auth pairing create --base-dir "$PAIRING_BASE_DIR" --json
else
  @@N9_UPLOADED_ARCHIVE_ENV@@"$RUNNER_NEXT" auth pairing create --base-dir "$PAIRING_BASE_DIR" --json
fi
`;

const REMOTE_STOP_SCRIPT = `set -eu
STATE_DIR="$HOME/.n9/ssh-launch/@@N9_STATE_KEY@@"
PID_FILE="$STATE_DIR/pid"
PORT_FILE="$STATE_DIR/port"
MANAGED_FILE="$STATE_DIR/managed"
LAUNCHER_ID="@@N9_LAUNCHER_ID@@"
RECORDED_LAUNCHER="$(cat "$STATE_DIR/launcher" 2>/dev/null || true)"
# Another desktop with the same connection details launched this server.
if [ -n "$LAUNCHER_ID" ] && [ -n "$RECORDED_LAUNCHER" ] && [ "$RECORDED_LAUNCHER" != "$LAUNCHER_ID" ]; then
  printf '{"stopped":false}\\n'
  exit 0
fi
REMOTE_MANAGED="$(cat "$MANAGED_FILE" 2>/dev/null || true)"
REMOTE_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
@@N9_MANAGED_SERVER_RUNNING_SCRIPT@@
# A quit, which can be installing an app update, leaves running work alone.
if [ "@@N9_STOP_ONLY_IDLE@@" = "1" ] && [ "$REMOTE_MANAGED" != "external" ] && managed_server_running "$REMOTE_PID" &&
  ! "$STATE_DIR/run-n9.sh" __ssh-helper server-idle "$HOME/.n9" "$REMOTE_PID" </dev/null >/dev/null 2>&1; then
  printf '{"stopped":false}\\n'
  exit 0
fi
if [ "$REMOTE_MANAGED" != "external" ] && managed_server_running "$REMOTE_PID"; then
  kill "$REMOTE_PID" 2>/dev/null || true
  WAIT_COUNT=0
  # An exited server that nobody reaps still passes kill -0.
  while managed_server_running "$REMOTE_PID" && [ "$WAIT_COUNT" -lt 20 ]; do
    WAIT_COUNT=$((WAIT_COUNT + 1))
    sleep 0.1
  done
  if managed_server_running "$REMOTE_PID"; then
    printf 'Remote N9 server with PID %s did not stop within 2 seconds. Its ownership files were kept.\\n' "$REMOTE_PID" >&2
    exit 1
  fi
fi
rm -f "$PID_FILE" "$PORT_FILE" "$MANAGED_FILE"
printf '{"stopped":true}\\n'
`;

const REMOTE_LOG_TAIL_SCRIPT = `set -eu
STATE_DIR="$HOME/.n9/ssh-launch/@@N9_STATE_KEY@@"
LOG_FILE="$STATE_DIR/server.log"
if [ -f "$LOG_FILE" ]; then
  tail -n 80 "$LOG_FILE" 2>/dev/null || true
fi
`;

export class SshInvalidArchiveVersionError extends Schema.TaggedError<SshInvalidArchiveVersionError>()(
  "SshInvalidArchiveVersionError",
  { archiveVersion: Schema.String },
) {
  override get message(): string {
    return `'${this.archiveVersion}' is not an exact N9 version and cannot name a runtime directory.`;
  }
}

// The version becomes a directory name the runner removes and recreates, so
// it must be one exact SemVer segment: no separators, no `..`, no shell
// metacharacters beyond what SemVer allows.
const EXACT_ARCHIVE_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

export class SshUntrustedReleaseBaseUrlError extends Schema.TaggedError<SshUntrustedReleaseBaseUrlError>()(
  "SshUntrustedReleaseBaseUrlError",
  { releaseBaseUrl: Schema.String },
) {
  override get message(): string {
    return "The SSH release base URL is not a trusted HTTPS source.";
  }
}

export class SshMissingRunnerError extends Schema.TaggedError<SshMissingRunnerError>()(
  "SshMissingRunnerError",
  {},
) {
  override get message(): string {
    return "A remote N9 runner needs an archive version or a node script path.";
  }
}

function resolveRunnerReleaseBaseUrls(
  input: RemoteN9RunnerOptions | undefined,
): ReadonlyArray<string> {
  const configured = input?.releaseBaseUrl?.trim();
  const candidates = resolveTrustedReleaseFeedCandidates(configured);
  if (candidates === undefined) {
    throw new SshUntrustedReleaseBaseUrlError({ releaseBaseUrl: configured ?? "" });
  }
  return candidates;
}

function buildRunnerCandidateSpecs(releaseBaseUrls: ReadonlyArray<string>, archiveVersion: string) {
  return releaseBaseUrls.map((baseUrl) => {
    const parsed = new URL(baseUrl);
    const isGithub =
      parsed.protocol === "https:" &&
      parsed.hostname.toLowerCase() === "github.com" &&
      /^\/kwannz\/n9\/releases(?:\/latest\/download)?\/*$/iu.test(parsed.pathname);
    return {
      dirUrl: archiveVersion === "" ? "" : cliReleaseVersionBaseUrl(archiveVersion, baseUrl),
      // The download error reaches the desktop's error and trace, so it names the mirror
      // without its credentials.
      shownUrl: redactConfiguredUrl(baseUrl),
      redirectPrefix: isGithub ? baseUrl : parsed.origin,
      isGithub: isGithub ? "1" : "0",
    };
  });
}

// Passed beside the runner, not inside it: a runner whose text changed replaces the running server.
const uploadedArchiveEnv = (upload: UploadedArchive | undefined) =>
  upload === undefined
    ? ""
    : `N9_UPLOADED_ARCHIVE=${shellSingleQuote(upload.uploadId)} N9_UPLOADED_ARCHIVE_SHA256=${shellSingleQuote(upload.sha256)} `;

export function buildRemoteN9RunnerScript(input?: RemoteN9RunnerOptions): string {
  const nodeScriptPath = input?.nodeScriptPath?.trim() || "";
  const archiveVersion = input?.archiveVersion?.trim() || "";
  if (nodeScriptPath === "" && archiveVersion === "") {
    throw new SshMissingRunnerError();
  }
  if (archiveVersion !== "" && !EXACT_ARCHIVE_VERSION.test(archiveVersion)) {
    throw new SshInvalidArchiveVersionError({ archiveVersion });
  }
  const releaseBaseUrls = resolveRunnerReleaseBaseUrls(input);
  const candidateSpecs = buildRunnerCandidateSpecs(releaseBaseUrls, archiveVersion);
  const primary = candidateSpecs[0]!;
  const downloadAttempts = candidateSpecs
    .map((candidate, index) => {
      const dirExpr = index === 0 ? '"$N9_RELEASE_DIR_URL"' : shellSingleQuote(candidate.dirUrl);
      const shownExpr =
        index === 0 ? '"$N9_RELEASE_BASE_URL_SHOWN"' : shellSingleQuote(candidate.shownUrl);
      return `n9_download_and_verify ${dirExpr} ${shownExpr} ${shellSingleQuote(candidate.redirectPrefix)} ${shellSingleQuote(candidate.isGithub)}`;
    })
    .join(" ||\n    ");
  return stripTrailingNewlines(
    applyScriptPlaceholders(REMOTE_RUNNER_SCRIPT, {
      N9_NODE_SCRIPT_PATH: shellSingleQuote(nodeScriptPath),
      N9_ARCHIVE_VERSION: shellSingleQuote(archiveVersion),
      N9_RELEASE_DIR_URL: shellSingleQuote(primary.dirUrl),
      N9_RELEASE_BASE_URL_SHOWN: shellSingleQuote(primary.shownUrl),
      N9_DOWNLOAD_ATTEMPTS: downloadAttempts,
      N9_ARCHIVE_LOCK_WAIT_SECONDS: String(remoteArchiveInstallSeconds(candidateSpecs.length)),
      N9_DOWNLOAD_FAILED_MARKER: REMOTE_DOWNLOAD_FAILED_MARKER,
      N9_DOWNLOAD_FAILED_EXIT_CODE: String(REMOTE_DOWNLOAD_FAILED_EXIT_CODE),
      N9_DOWNLOAD_CONNECT_SECONDS: String(REMOTE_DOWNLOAD_CONNECT_SECONDS),
      N9_DOWNLOAD_STALL_SECONDS: String(REMOTE_DOWNLOAD_STALL_SECONDS),
      N9_DOWNLOAD_MIN_BYTES_PER_SECOND: String(REMOTE_DOWNLOAD_MIN_BYTES_PER_SECOND),
      N9_ARCHIVE_DOWNLOAD_SECONDS: String(REMOTE_ARCHIVE_DOWNLOAD_SECONDS),
      N9_ARCHIVE_CHECKSUMS_SECONDS: String(REMOTE_ARCHIVE_CHECKSUMS_SECONDS),
      N9_NODE_ENV_SCRIPT: buildRemoteNodeEnvScript(input),
    }),
  );
}

export function buildRemoteNodeEnvScript(input?: RemoteN9RunnerOptions): string {
  return stripTrailingNewlines(
    applyScriptPlaceholders(REMOTE_NODE_ENV_SCRIPT, {
      N9_NODE_ENGINE_RANGE: shellSingleQuote(input?.nodeEngineRange?.trim() || ""),
      N9_NODE_ENGINE_CHECK_SCRIPT: stripTrailingNewlines(buildRemoteNodeEngineCheckScript()),
    }),
  );
}

export function buildRemoteLaunchScript(
  input?: RemoteN9RunnerOptions,
  upload?: UploadedArchive,
): string {
  return applyScriptPlaceholders(REMOTE_LAUNCH_SCRIPT, {
    N9_UPLOADED_ARCHIVE_ENV: uploadedArchiveEnv(upload),
    N9_UPDATE_MARKER_FILE: DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
    N9_UPDATE_TTL_MS: String(DESKTOP_UPDATE_IN_PROGRESS_TTL_MS),
    N9_UPDATE_TTL_SECONDS: String(DESKTOP_UPDATE_IN_PROGRESS_TTL_MS / 1000),
    N9_ARCHIVE_MODE: isNodeScriptRunner(input) ? "0" : "1",
    N9_NODE_ENV_SCRIPT: buildRemoteNodeEnvScript(input),
    N9_RUNNER_SCRIPT: stripTrailingNewlines(buildRemoteN9RunnerScript(input)),
    N9_PICK_PORT_SCRIPT: stripTrailingNewlines(REMOTE_PICK_PORT_SCRIPT),
    N9_WAIT_READY_SCRIPT: stripTrailingNewlines(REMOTE_WAIT_READY_SCRIPT),
    N9_MANAGED_SERVER_RUNNING_SCRIPT: REMOTE_MANAGED_SERVER_RUNNING_SCRIPT,
    N9_ENSURE_N9_HOME_SCRIPT: REMOTE_ENSURE_N9_HOME_SCRIPT,
    N9_DEFAULT_REMOTE_PORT: String(DEFAULT_REMOTE_PORT),
    N9_REMOTE_PORT_SCAN_WINDOW: String(REMOTE_PORT_SCAN_WINDOW),
    N9_READY_TIMEOUT_MS: String(REMOTE_READY_TIMEOUT_MS),
    N9_MIGRATION_GRACE_MS: String(REMOTE_MIGRATION_GRACE_MS),
    N9_READY_TIMEOUT_SECONDS: String(REMOTE_READY_TIMEOUT_MS / 1000),
    N9_REUSE_READY_TIMEOUT_MS: String(REMOTE_REUSE_READY_TIMEOUT_MS),
    N9_READY_PROBE_TIMEOUT_MS: String(SSH_READY_PROBE_TIMEOUT_MS),
    N9_PID_EXIT_WAIT_TICKS: String(REMOTE_PID_EXIT_WAIT_MS / 100),
    N9_LAUNCH_LOCK_WAIT_SECONDS: String(REMOTE_LAUNCH_LOCK_WAIT_SECONDS),
    N9_RUNTIME_RECORD_WAIT_SECONDS: String(REMOTE_RUNTIME_RECORD_WAIT_SECONDS),
  });
}

function buildRemotePairingScript(
  stateKey: string,
  input?: RemoteN9RunnerOptions,
  upload?: UploadedArchive,
): string {
  return applyScriptPlaceholders(REMOTE_PAIRING_SCRIPT, {
    N9_UPLOADED_ARCHIVE_ENV: uploadedArchiveEnv(upload),
    N9_STATE_KEY: stateKey,
    N9_ENSURE_N9_HOME_SCRIPT: REMOTE_ENSURE_N9_HOME_SCRIPT,
    N9_RUNNER_SCRIPT: stripTrailingNewlines(buildRemoteN9RunnerScript(input)),
  });
}

// Launcher IDs are interpolated into remote shell commands, so only hex passes.
const validLauncherId = (launcherId: string | null | undefined) =>
  typeof launcherId === "string" && /^[0-9a-f]{32}$/u.test(launcherId) ? launcherId : null;

function buildRemoteStopScript(
  stateKey: string,
  launcherId: string | null,
  onlyIfIdle: boolean,
): string {
  return applyScriptPlaceholders(REMOTE_STOP_SCRIPT, {
    N9_STATE_KEY: stateKey,
    N9_LAUNCHER_ID: launcherId ?? "",
    N9_STOP_ONLY_IDLE: onlyIfIdle ? "1" : "0",
    N9_MANAGED_SERVER_RUNNING_SCRIPT: REMOTE_MANAGED_SERVER_RUNNING_SCRIPT,
  });
}

function buildRemoteLogTailScript(stateKey: string): string {
  return applyScriptPlaceholders(REMOTE_LOG_TAIL_SCRIPT, {
    N9_STATE_KEY: stateKey,
  });
}

// Shells known to take `-l -c` with a POSIX-style `exec` read their own login
// profiles first; any other shell (csh, pwsh, ...) keeps the plain `sh -l` launch.
const remoteLoginShellArgs = (args = "") => [
  "sh",
  "-c",
  shellSingleQuote(
    `case "\${SHELL##*/}" in bash|zsh|ksh|fish|nu) exec "$SHELL" -l -c "exec sh -s${args ? ` -- ${args}` : ""}" ;; *) exec sh -l -s${args ? ` -- ${args}` : ""} ;; esac`,
  ),
];

export const launchOrReuseRemoteServer = Effect.fn("ssh/tunnel.launchOrReuseRemoteServer")(
  function* (
    target: DesktopSshEnvironmentTarget,
    input?: SshAuth.SshAuthOptions,
    runner?: RemoteN9RunnerOptions,
    launcherId?: string | null,
    upload?: UploadedArchive,
  ): Effect.fn.Return<
    {
      readonly remotePort: number;
      readonly remoteHost: "127.0.0.1" | "::1";
      readonly remoteServerKind: "external" | "managed" | null;
      readonly updateWaiting: "busy" | "unknown" | null;
    },
    SshCommandError | SshInvalidTargetError | SshLaunchError,
    ChildProcessSpawner.ChildProcessSpawner | Digest.Digest | FileSystem.FileSystem | Path.Path
  > {
    const stateKey = yield* remoteStateKey(target);
    const validId = validLauncherId(launcherId);
    const launchArgs = validId === null ? stateKey : `${stateKey} ${validId}`;
    yield* Effect.logInfo("ssh.remoteServer.launch.start", {
      ...sshTargetLogFields(target),
      ...sshRunnerLogFields(runner),
      stateKey,
    });
    const result = yield* runSshCommand(target, {
      remoteCommandArgs: remoteLoginShellArgs(launchArgs),
      stdin: buildRemoteLaunchScript(runner, upload),
      timeoutMs: isNodeScriptRunner(runner)
        ? REMOTE_LAUNCH_TIMEOUT_MS
        : remoteArchiveLaunchTimeoutMs(resolveRunnerReleaseBaseUrls(runner).length),
      ...(input?.authSecret === undefined ? {} : { authSecret: input.authSecret }),
      ...(input?.batchMode === undefined ? {} : { batchMode: input.batchMode }),
      ...(input?.interactiveAuth === undefined ? {} : { interactiveAuth: input.interactiveAuth }),
    });
    if (!getLastNonEmptyOutputLine(result.stdout)) {
      return yield* new SshLaunchError({
        message: "SSH launch did not return a remote port.",
        stdout: result.stdout,
      });
    }
    const parsed = yield* decodeRemoteLaunchOutput(result.stdout).pipe(
      Effect.mapError(
        (cause) =>
          new SshLaunchError({
            message: "SSH launch returned unparseable output.",
            stdout: result.stdout,
            cause,
          }),
      ),
    );
    if (!Number.isInteger(parsed.remotePort)) {
      return yield* new SshLaunchError({
        message: `SSH launch returned an invalid remote port: ${String(parsed.remotePort)}.`,
        stdout: result.stdout,
      });
    }
    yield* Effect.logInfo("ssh.remoteServer.launch.ready", {
      ...sshTargetLogFields(target),
      remotePort: parsed.remotePort,
      remoteServerKind: parsed.serverKind ?? null,
      updateWaiting: parsed.updateWaiting ?? null,
      stateKey,
    });
    return {
      remotePort: parsed.remotePort,
      remoteHost: parsed.remoteHost ?? "127.0.0.1",
      remoteServerKind: parsed.serverKind ?? null,
      updateWaiting: parsed.updateWaiting ?? null,
    };
  },
);

export const issueRemotePairingToken = Effect.fn("ssh/tunnel.issueRemotePairingToken")(function* (
  target: DesktopSshEnvironmentTarget,
  input?: SshAuth.SshAuthOptions,
  runner?: RemoteN9RunnerOptions,
  upload?: UploadedArchive,
): Effect.fn.Return<
  {
    readonly credential: string;
  },
  SshCommandError | SshInvalidTargetError | SshPairingError,
  ChildProcessSpawner.ChildProcessSpawner | Digest.Digest | FileSystem.FileSystem | Path.Path
> {
  const stateKey = yield* remoteStateKey(target);
  yield* Effect.logDebug("ssh.remoteServer.pairingToken.start", {
    ...sshTargetLogFields(target),
    stateKey,
  });
  const result = yield* runSshCommand(target, {
    remoteCommandArgs: remoteLoginShellArgs(),
    stdin: buildRemotePairingScript(stateKey, runner, upload),
    ...(isNodeScriptRunner(runner)
      ? {}
      : { timeoutMs: remoteArchiveLaunchTimeoutMs(resolveRunnerReleaseBaseUrls(runner).length) }),
    ...(input?.authSecret === undefined ? {} : { authSecret: input.authSecret }),
    ...(input?.batchMode === undefined ? {} : { batchMode: input.batchMode }),
    ...(input?.interactiveAuth === undefined ? {} : { interactiveAuth: input.interactiveAuth }),
  });
  if (!getLastNonEmptyOutputLine(result.stdout)) {
    return yield* new SshPairingError({
      message: "SSH pairing did not return a credential.",
      stdout: result.stdout,
    });
  }
  const parsed = yield* decodeRemotePairingOutput(result.stdout).pipe(
    Effect.mapError(
      (cause) =>
        new SshPairingError({
          message: "SSH pairing returned unparseable output.",
          stdout: result.stdout,
          cause,
        }),
    ),
  );
  if (parsed.credential.trim().length === 0) {
    return yield* new SshPairingError({
      message: "SSH pairing command returned an invalid credential.",
      stdout: result.stdout,
    });
  }
  yield* Effect.logDebug("ssh.remoteServer.pairingToken.created", {
    ...sshTargetLogFields(target),
    stateKey,
  });
  return {
    credential: parsed.credential,
  };
});

const isSshCommandError = Schema.is(SshCommandError);

const REMOTE_DOWNLOAD_FAILED_LINE = new RegExp(
  `^${REMOTE_DOWNLOAD_FAILED_MARKER} (${CLI_ARCHIVE_PLATFORM_KEYS.join("|")})$`,
  "mu",
);

/** The platform a runner could not download its archive for, and why; null for any other failure. */
function parseRemoteDownloadFailure(
  error: unknown,
): { readonly platformKey: CliArchivePlatformKey; readonly detail: string } | null {
  if (!isSshCommandError(error) || error.exitCode !== REMOTE_DOWNLOAD_FAILED_EXIT_CODE) return null;
  const match = REMOTE_DOWNLOAD_FAILED_LINE.exec(error.stderr.replaceAll("\r", ""));
  const platformKey = CLI_ARCHIVE_PLATFORM_KEYS.find((key) => key === match?.[1]);
  if (platformKey === undefined) return null;
  // A login profile may print before the runner does; its cause is on the last lines.
  const detail = error.stderr
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith(REMOTE_DOWNLOAD_FAILED_MARKER))
    .slice(-3)
    .join(" ");
  return { platformKey, detail };
}

const stopRemoteServer = Effect.fn("ssh/tunnel.stopRemoteServer")(function* (
  target: DesktopSshEnvironmentTarget,
  input?: SshAuth.SshAuthOptions,
  launcherId?: string | null,
  options?: { readonly onlyIfIdle?: boolean },
): Effect.fn.Return<
  void,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | Digest.Digest | FileSystem.FileSystem | Path.Path
> {
  const stateKey = yield* remoteStateKey(target);
  yield* Effect.logInfo("ssh.remoteServer.stop.start", {
    ...sshTargetLogFields(target),
    stateKey,
  });
  yield* runSshCommand(target, {
    remoteCommandArgs: ["sh", "-s"],
    stdin: buildRemoteStopScript(
      stateKey,
      validLauncherId(launcherId),
      options?.onlyIfIdle === true,
    ),
    ...(input?.authSecret === undefined ? {} : { authSecret: input.authSecret }),
    ...(input?.batchMode === undefined ? {} : { batchMode: input.batchMode }),
    ...(input?.interactiveAuth === undefined ? {} : { interactiveAuth: input.interactiveAuth }),
  });
  yield* Effect.logInfo("ssh.remoteServer.stop.succeeded", {
    ...sshTargetLogFields(target),
    stateKey,
  });
});

const readRemoteServerLogTail = Effect.fn("ssh/tunnel.readRemoteServerLogTail")(function* (
  target: DesktopSshEnvironmentTarget,
  input?: SshAuth.SshAuthOptions,
): Effect.fn.Return<
  string,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | Digest.Digest | FileSystem.FileSystem | Path.Path
> {
  const result = yield* runSshCommand(target, {
    remoteCommandArgs: ["sh", "-s"],
    stdin: buildRemoteLogTailScript(yield* remoteStateKey(target)),
    timeoutMs: 10_000,
    ...(input?.authSecret === undefined ? {} : { authSecret: input.authSecret }),
    ...(input?.batchMode === undefined ? {} : { batchMode: input.batchMode }),
    ...(input?.interactiveAuth === undefined ? {} : { interactiveAuth: input.interactiveAuth }),
  });
  return result.stdout.trim();
});

const waitForHttpReady = (input: {
  readonly baseUrl: string;
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  readonly probeTimeoutMs?: number;
  readonly path?: string;
}): Effect.Effect<void, SshReadinessError, HttpClient.HttpClient> =>
  waitForHttpReadyShared({
    baseUrl: input.baseUrl,
    ...(input.path === undefined ? {} : { path: input.path }),
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    ...(input.intervalMs === undefined ? {} : { intervalMs: input.intervalMs }),
    probeTimeoutMs: input.probeTimeoutMs ?? SSH_TUNNEL_READY_PROBE_TIMEOUT_MS,
    makeError: ({ requestUrl, probeTimeoutMs, cause }) => {
      if (typeof cause === "object" && cause !== null && "kind" in cause) {
        const kind = (cause as { readonly kind?: unknown }).kind;
        if (kind === "probe-timeout") {
          return new SshReadinessError({
            message: `Backend readiness probe exceeded ${probeTimeoutMs}ms at ${requestUrl}.`,
            cause,
          });
        }
        if (kind === "overall-timeout") {
          const overall = cause as unknown as {
            readonly baseUrl: string;
            readonly timeoutMs: number;
            readonly lastFailure: unknown;
          };
          return new SshReadinessError({
            message: `Timed out waiting ${overall.timeoutMs}ms for backend readiness at ${overall.baseUrl}.`,
            cause: overall.lastFailure,
          });
        }
      }
      return new SshReadinessError({
        message: `Backend readiness probe failed at ${requestUrl}.`,
        cause,
      });
    },
  });

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1");
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

export const resolveLoopbackSshHttpBaseUrl = Effect.fn("ssh/tunnel.resolveLoopbackSshHttpBaseUrl")(
  function* (rawHttpBaseUrl: unknown): Effect.fn.Return<string, SshHttpBridgeError> {
    return yield* Effect.try({
      try: () => {
        if (typeof rawHttpBaseUrl !== "string" || rawHttpBaseUrl.trim().length === 0) {
          throw new Error("Invalid SSH forwarded http base URL.");
        }
        const baseUrl = new URL(rawHttpBaseUrl);
        if (!isLoopbackHostname(baseUrl.hostname)) {
          throw new Error("SSH desktop bridge only supports loopback forwarded URLs.");
        }
        return baseUrl.toString();
      },
      catch: (cause) =>
        new SshHttpBridgeError({
          message: cause instanceof Error ? cause.message : "Invalid SSH forwarded http base URL.",
          cause,
        }),
    });
  },
);

const reserveLocalTunnelPort = Effect.fn("ssh/tunnel.reserveLocalTunnelPort")(function* (
  preferred?: number,
) {
  const net = yield* NetService.NetService;
  if (
    preferred !== undefined &&
    (yield* net.canListenOnHost(preferred, "127.0.0.1").pipe(Effect.orElseSucceed(() => false)))
  ) {
    return preferred;
  }
  return yield* net.reserveLoopbackPort();
});

// ssh only binds the forward after it connects, which can take ConnectTimeout per dead address.
const waitForTunnelForward = Effect.fn("ssh/tunnel.waitForTunnelForward")(function* (input: {
  readonly target: DesktopSshEnvironmentTarget;
  readonly localPort: number;
}) {
  const net = yield* NetService.NetService;
  yield* net.hasListenerOnHost(input.localPort, "127.0.0.1").pipe(
    Effect.repeat({
      schedule: Schedule.spaced(Duration.millis(SSH_TUNNEL_FORWARD_PROBE_INTERVAL_MS)),
      until: (listening) => listening,
    }),
    Effect.timeoutOrElse({
      duration: Duration.millis(SSH_TUNNEL_CONNECT_TIMEOUT_MS),
      orElse: () =>
        Effect.fail(
          new SshReadinessError({
            message: `SSH connection to ${input.target.alias} did not come up within ${SSH_TUNNEL_CONNECT_TIMEOUT_MS}ms.`,
          }),
        ),
    }),
  );
});

export type TunnelStderrClass = "forwardingRefused" | null;

export function classifyTunnelStderr(stderr: string): TunnelStderrClass {
  return FORWARD_REFUSED_PATTERN.test(stderr) ? "forwardingRefused" : null;
}

const startSshTunnel = Effect.fn("ssh/tunnel.startSshTunnel")(function* (input: {
  readonly key: string;
  readonly resolvedTarget: DesktopSshEnvironmentTarget;
  readonly remotePort: number;
  readonly remoteHost: "127.0.0.1" | "::1";
  readonly localPort: number;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly authOptions: SshAuth.SshAuthOptions;
  /** Forward through this live ControlMaster instead of signing in again. */
  readonly controlPath: string | null;
  readonly remoteServerKind: "external" | "managed" | null;
  readonly updateWaiting: "busy" | "unknown" | null;
  readonly scope: Scope.Closeable;
}): Effect.fn.Return<
  SshTunnelEntry,
  SshCommandError | SshInvalidTargetError | SshReadinessError,
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | NetService.NetService
> {
  const hostSpec = yield* buildSshHostSpecEffect(input.resolvedTarget);
  const childEnvironment = yield* SshAuth.buildSshChildEnvironment({
    ...(input.authOptions.authSecret === undefined
      ? {}
      : { authSecret: input.authOptions.authSecret }),
    ...(input.authOptions.interactiveAuth === undefined
      ? {}
      : { interactiveAuth: input.authOptions.interactiveAuth }),
  }).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["ssh"],
          exitCode: null,
          stderr: "",
          message: "Failed to prepare SSH authentication helpers.",
          cause,
        }),
    ),
  );
  const remoteForwardTarget = `${input.remoteHost === "::1" ? "[::1]" : input.remoteHost}:${input.remotePort}`;
  const directArgs = [
    ...baseSshArgs(input.resolvedTarget, {
      batchMode: input.authOptions.batchMode ?? "no",
    }),
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    "ControlPersist=no",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "-n",
    "-N",
    "-L",
    `${input.localPort}:${remoteForwardTarget}`,
    "--",
    hostSpec,
  ];
  const { controlPath, scope } = input;
  // The master's own GatewayPorts would otherwise decide the bind address.
  const controlMasterForward = `127.0.0.1:${input.localPort}:${remoteForwardTarget}`;
  const { args, stdin } =
    controlPath === null
      ? { args: directArgs, stdin: { stream: Stream.empty, endOnDone: true } }
      : {
          // A mux client with -N exits once the master takes the forward, so hold a session
          // open on stdin to keep a process whose exit means the tunnel is gone.
          args: [
            ...baseSshArgs(input.resolvedTarget, { batchMode: "yes" }),
            ...controlMasterArgs(controlPath),
            "-o",
            "ExitOnForwardFailure=yes",
            "-o",
            "ControlMaster=no",
            "-T",
            "-L",
            controlMasterForward,
            "--",
            hostSpec,
            "sh -c 'exec cat >/dev/null'",
          ],
          stdin: "pipe" as const,
        };
  const sshCommand = yield* resolveSshCommand;
  const tunnelCommand = [sshCommand, ...args];
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  if (controlPath !== null) {
    const fileSystemService = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    // The master keeps a forward after the mux client that asked for it exits.
    yield* Scope.addFinalizer(
      scope,
      runSshCommand(input.resolvedTarget, {
        preHostArgs: [
          ...controlMasterArgs(controlPath),
          "-O",
          "cancel",
          "-L",
          controlMasterForward,
        ],
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystemService),
        Effect.provideService(Path.Path, pathService),
        Effect.ignore,
      ),
    );
  }
  yield* Effect.logDebug("ssh.tunnel.spawn.start", {
    ...sshTargetLogFields(input.resolvedTarget),
    command: tunnelCommand,
    localPort: input.localPort,
    remotePort: input.remotePort,
    remoteServerKind: input.remoteServerKind,
    updateWaiting: input.updateWaiting,
    httpBaseUrl: input.httpBaseUrl,
  });
  const child = yield* spawner
    .spawn(
      ChildProcess.make(sshCommand, args, {
        env: childEnvironment,
        extendEnv: true,
        stdin,
      }),
    )
    .pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.mapError(
        (cause) =>
          new SshCommandError({
            command: tunnelCommand,
            exitCode: null,
            stderr: "",
            message:
              cause instanceof Error
                ? cause.message
                : `Failed to spawn SSH tunnel for ${input.resolvedTarget.alias}.`,
            cause,
          }),
      ),
    );
  yield* Effect.logDebug("ssh.tunnel.spawn.succeeded", {
    ...sshTargetLogFields(input.resolvedTarget),
    command: tunnelCommand,
    pid: child.pid,
    localPort: input.localPort,
    remotePort: input.remotePort,
    httpBaseUrl: input.httpBaseUrl,
  });
  const tunnelEntry: SshTunnelEntry = {
    key: input.key,
    target: input.resolvedTarget,
    remotePort: input.remotePort,
    remoteServerKind: input.remoteServerKind,
    updateWaiting: input.updateWaiting,
    localPort: input.localPort,
    httpBaseUrl: input.httpBaseUrl,
    wsBaseUrl: input.wsBaseUrl,
    process: child,
    scope,
  };
  // Readiness cancels the exit waiter, but diagnostics must drain until the tunnel closes.
  let stderrTail = "";
  const forwardRefused = yield* Deferred.make<void>();
  const stderrDrain = yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Effect.suspend(() => {
        stderrTail = (stderrTail + chunk).slice(-TUNNEL_STDERR_TAIL_CHARS);
        return classifyTunnelStderr(stderrTail) === "forwardingRefused"
          ? Deferred.succeed(forwardRefused, undefined)
          : Effect.void;
      }),
    ),
    // Diagnostics are best-effort: a failed read must not hide the real exit.
    Effect.ignore,
    Effect.forkIn(scope),
  );
  const exitFailure = Effect.all(
    [Fiber.join(stderrDrain), child.exitCode.pipe(Effect.map(Number))],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: tunnelCommand,
          exitCode: null,
          stderr: "",
          message:
            cause instanceof Error
              ? cause.message
              : `Failed to monitor SSH tunnel for ${input.resolvedTarget.alias}.`,
          cause,
        }),
    ),
    Effect.flatMap(([, exitCode]) => {
      const stderr = stderrTail;
      const error = new SshCommandError({
        command: tunnelCommand,
        exitCode,
        stderr,
        message: normalizeSshErrorMessage(
          stderr,
          `SSH tunnel exited unexpectedly for ${input.resolvedTarget.alias} (exit ${exitCode}).`,
        ),
      });
      return Effect.logWarning("ssh.tunnel.process.exited", {
        ...sshTargetLogFields(input.resolvedTarget),
        command: tunnelCommand,
        pid: child.pid,
        localPort: input.localPort,
        remotePort: input.remotePort,
        httpBaseUrl: input.httpBaseUrl,
        exitCode,
        stderr,
      }).pipe(Effect.andThen(Effect.fail(error)));
    }),
  );
  // Each forwarded connection is refused while ssh keeps running, so fail now, not at the readiness timeout.
  const forwardRefusedFailure = Deferred.await(forwardRefused).pipe(
    Effect.andThen(() =>
      Effect.fail(
        new SshCommandError({
          command: tunnelCommand,
          exitCode: null,
          stderr: stderrTail,
          message: `${input.resolvedTarget.alias} refuses SSH port forwarding (sshd AllowTcpForwarding). N9 reaches its remote server through a local forward: set \`AllowTcpForwarding local\` in sshd_config and reload sshd.`,
        }),
      ),
    ),
  );
  yield* Effect.raceAllFirst([
    waitForTunnelForward({ target: input.resolvedTarget, localPort: input.localPort }).pipe(
      Effect.andThen(
        waitForHttpReady({
          baseUrl: input.httpBaseUrl,
          timeoutMs: SSH_READY_TIMEOUT_MS,
        }),
      ),
    ),
    exitFailure,
    forwardRefusedFailure,
  ]).pipe(
    Effect.tap(() =>
      Effect.logInfo("ssh.tunnel.ready", {
        ...sshTargetLogFields(input.resolvedTarget),
        command: tunnelCommand,
        pid: child.pid,
        localPort: input.localPort,
        remotePort: input.remotePort,
        httpBaseUrl: input.httpBaseUrl,
      }),
    ),
    Effect.tapError((cause) =>
      Effect.gen(function* () {
        const net = yield* NetService.NetService;
        const processRunningExit = yield* Effect.exit(child.isRunning);
        const localPortAvailableExit = yield* Effect.exit(
          net.canListenOnHost(input.localPort, "127.0.0.1"),
        );
        const remoteLogTailExit = yield* Effect.exit(
          readRemoteServerLogTail(input.resolvedTarget, input.authOptions),
        );
        const processRunning = Exit.isSuccess(processRunningExit) ? processRunningExit.value : null;
        const localPortAvailable = Exit.isSuccess(localPortAvailableExit)
          ? localPortAvailableExit.value
          : null;
        const remoteLogTail = Exit.isSuccess(remoteLogTailExit)
          ? remoteLogTailExit.value || null
          : null;
        yield* Effect.logWarning("ssh.tunnel.ready.failed", {
          ...sshTargetLogFields(input.resolvedTarget),
          command: tunnelCommand,
          pid: child.pid,
          processRunning,
          ...(Exit.isSuccess(processRunningExit)
            ? {}
            : { processRunningError: processRunningExit.cause }),
          localPort: input.localPort,
          localPortListening: localPortAvailable === null ? null : !localPortAvailable,
          remotePort: input.remotePort,
          httpBaseUrl: input.httpBaseUrl,
          ...(Exit.isSuccess(localPortAvailableExit)
            ? {}
            : { localPortProbeError: localPortAvailableExit.cause }),
          ...(remoteLogTail === null ? {} : { remoteLogTail }),
          ...(Exit.isSuccess(remoteLogTailExit)
            ? {}
            : { remoteLogTailError: remoteLogTailExit.cause }),
          cause,
        });
      }),
    ),
    Effect.onError(() =>
      child
        .kill({
          killSignal: "SIGTERM",
          forceKillAfter: TUNNEL_SHUTDOWN_TIMEOUT_MS,
        })
        .pipe(Effect.ignore),
    ),
  );
  return tunnelEntry;
});

const makeSshEnvironmentManager = Effect.fn("ssh/tunnel.SshEnvironmentManager.make")(function* (
  options: SshEnvironmentManagerOptions = {},
): Effect.fn.Return<SshEnvironmentManagerShape, never, Scope.Scope> {
  const managerScope = yield* Scope.Scope;
  const tunnels = new Map<string, SshTunnelEntry>();
  const preferredPorts = new Map<string, number>();
  const tunnelClaims = new Map<string, SshTunnelEntry>();
  const pendingClaims = new Map<SshTunnelEntry, { claims: Set<string>; retained: boolean }>();
  const targetLocks = yield* KeyedLock.make<string>();
  const authSecrets = new Map<string, string>();
  const resolveLauncherId = options.resolveLauncherId ?? Effect.succeed(null);
  const archiveLocks = yield* KeyedLock.make<CliArchivePlatformKey>();

  // Keep one lock per target so reconnect cannot reuse a server while stop is pending.
  const withTargetLock = Effect.fn("ssh/tunnel.withTargetLock")(function* <A, E, R>(
    key: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.fn.Return<A, E, R> {
    return yield* targetLocks.withLock(key, effect);
  });

  const closeTunnelEntry = Effect.fn("ssh/tunnel.closeTunnelEntry")(function* (
    entry: SshTunnelEntry,
  ) {
    yield* Effect.logDebug("ssh.tunnel.close.start", {
      ...sshTargetLogFields(entry.target),
      key: entry.key,
      localPort: entry.localPort,
      remotePort: entry.remotePort,
    });
    yield* Scope.close(entry.scope, Exit.void).pipe(Effect.ignore);
    yield* Effect.logInfo("ssh.tunnel.close.succeeded", {
      ...sshTargetLogFields(entry.target),
      key: entry.key,
      localPort: entry.localPort,
      remotePort: entry.remotePort,
    });
  });

  const settleTunnelClaim = Effect.fn("ssh/tunnel.settleTunnelClaim")(function* (
    entry: SshTunnelEntry,
    claim: string,
    retain: boolean,
  ) {
    const pending = pendingClaims.get(entry);
    if (!pending?.claims.delete(claim)) return;
    tunnelClaims.delete(claim);
    pending.retained ||= retain;
    if (pending.claims.size > 0) return;
    pendingClaims.delete(entry);
    if (!pending.retained && tunnels.get(entry.key) === entry) {
      // An alias can move during onboarding. Close this forward without dialing the alias again.
      tunnels.delete(entry.key);
      preferredPorts.delete(entry.key);
      yield* closeTunnelEntry(entry);
    }
  });

  const finishTunnelClaim = Effect.fn("ssh/tunnel.finishTunnelClaim")(function* (
    claim: string,
    retain: boolean,
  ) {
    const entry = tunnelClaims.get(claim);
    if (entry === undefined) return;
    yield* withTargetLock(
      entry.key,
      settleTunnelClaim(entry, claim, retain).pipe(Effect.uninterruptible),
    );
  });

  const closeAllTunnels = Effect.sync(() => [...tunnels.values()]).pipe(
    Effect.flatMap((entries) =>
      Effect.forEach(entries, closeTunnelEntry, { concurrency: "unbounded" }),
    ),
    Effect.ignore,
  );

  yield* Scope.addFinalizer(managerScope, closeAllTunnels);

  const unverifiedTunnels = new WeakSet<SshTunnelEntry>();
  const markTunnelsUnverified = Effect.sync(() => {
    for (const entry of tunnels.values()) unverifiedTunnels.add(entry);
  });

  const promptForPassword = Effect.fn("ssh/tunnel.promptForPassword")(function* (
    target: DesktopSshEnvironmentTarget,
    attempt: number,
  ): Effect.fn.Return<
    string,
    SshInvalidTargetError | SshPasswordPromptError,
    SshAuth.SshPasswordPrompt
  > {
    const promptService = yield* SshAuth.SshPasswordPrompt;
    const hostSpec = yield* buildSshHostSpecEffect(target);
    if (!promptService.isAvailable) {
      yield* Effect.logWarning("ssh.auth.passwordPrompt.unavailable", {
        ...sshTargetLogFields(target),
        attempt,
      });
      return yield* new SshPasswordPromptError({
        message: `SSH authentication failed for ${hostSpec}.`,
      });
    }

    yield* Effect.logInfo("ssh.auth.passwordPrompt.request", {
      ...sshTargetLogFields(target),
      attempt,
    });
    const password = yield* promptService.request({
      attempt,
      destination: target.alias.trim() || target.hostname.trim(),
      username: target.username,
      prompt: `Enter the SSH password or verification code for ${hostSpec}.`,
    });
    if (password === null) {
      yield* Effect.logWarning("ssh.auth.passwordPrompt.cancelled", {
        ...sshTargetLogFields(target),
        attempt,
      });
      return yield* new SshPasswordPromptError({
        message: `SSH authentication cancelled for ${hostSpec}.`,
      });
    }
    yield* Effect.logInfo("ssh.auth.passwordPrompt.received", {
      ...sshTargetLogFields(target),
      attempt,
    });
    return password;
  });

  const handleSshAuthFailure = Effect.fn("ssh/tunnel.runWithSshAuthAttempt.handleFailure")(
    function* <T>(
      input: SshAuthAttemptInput<T> & {
        readonly error: SshEnvironmentEffectError;
      },
    ): Effect.fn.Return<T, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
      if (!SshAuth.isSshAuthFailure(input.error)) {
        return yield* input.error;
      }

      yield* Effect.logWarning("ssh.auth.failed", {
        ...sshTargetLogFields(input.target),
        key: input.key,
        promptCount: input.promptCount,
        cause: input.error,
      });
      const promptService = yield* SshAuth.SshPasswordPrompt;
      if (!promptService.isAvailable) {
        return yield* input.error;
      }
      if (input.authSecret !== null) {
        authSecrets.delete(input.key);
      }
      if (input.promptCount >= 2 || SshAuth.isSshAgentSigningFailure(input.error)) {
        return yield* input.error;
      }

      const nextPromptCount = input.promptCount + 1;
      const nextAuthSecret = yield* promptForPassword(input.target, nextPromptCount);
      authSecrets.set(input.key, nextAuthSecret);
      return yield* runWithSshAuthAttempt({
        ...input,
        promptCount: nextPromptCount,
        authSecret: nextAuthSecret,
      });
    },
  );

  const runWithSshAuthAttempt = Effect.fn("ssh/tunnel.runWithSshAuthAttempt")(function* <T>(
    input: SshAuthAttemptInput<T>,
  ): Effect.fn.Return<T, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    const promptService = yield* SshAuth.SshPasswordPrompt;
    const authOptions =
      input.authSecret === null
        ? {
            batchMode: promptService.isAvailable ? ("yes" as const) : ("no" as const),
            interactiveAuth: !promptService.isAvailable,
          }
        : {
            authSecret: input.authSecret,
            batchMode: "no" as const,
            interactiveAuth: true,
          };

    return yield* input
      .operation(authOptions)
      .pipe(Effect.catch((error) => handleSshAuthFailure({ ...input, error })));
  });

  const runWithSshAuth = Effect.fn("ssh/tunnel.runWithSshAuth")(function* <T>(
    input: SshAuthOperationInput<T>,
  ): Effect.fn.Return<T, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    return yield* runWithSshAuthAttempt({
      ...input,
      promptCount: 0,
      authSecret: authSecrets.get(input.key) ?? null,
    });
  });

  // A remote that cannot download the release gets it from this machine, once per operation. The
  // upload and the second attempt reuse the sign-in the first attempt ended with.
  const runInstallingRunner = Effect.fn("ssh/tunnel.runInstallingRunner")(function* <T>(input: {
    readonly key: string;
    readonly target: DesktopSshEnvironmentTarget;
    readonly runner: RemoteN9RunnerOptions | undefined;
    readonly operation: (
      authOptions: SshAuth.SshAuthOptions,
      upload?: UploadedArchive,
    ) => Effect.Effect<T, SshEnvironmentEffectError, SshEnvironmentEffectContext>;
  }): Effect.fn.Return<T, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    const { key, target, runner } = input;
    return yield* runWithSshAuth({
      key,
      target,
      operation: (authOptions) => input.operation(authOptions),
    }).pipe(
      Effect.catch(
        Effect.fnUntraced(function* (error): Effect.fn.Return<
          T,
          SshEnvironmentEffectError,
          SshEnvironmentEffectContext
        > {
          const failure = parseRemoteDownloadFailure(error);
          const version = runner?.archiveVersion?.trim();
          if (failure === null || !version) return yield* error;
          const host = target.alias.trim() || target.hostname.trim();
          const remoteDetail = `${host}: ${failure.detail}`;
          const installFailed = (message: string, cause: unknown) =>
            new SshLaunchError({
              message: `N9 ${version} could not be installed on ${host}. ${message}`,
              stdout: "",
              cause,
            });
          const cacheDir = runner?.archiveCacheDir?.trim();
          if (!cacheDir) {
            return yield* installFailed(
              `Check that ${host} can reach the download site, then try again. ${remoteDetail}`,
              error,
            );
          }
          yield* Effect.logWarning("ssh.remoteServer.archive.remoteDownloadFailed", {
            ...sshTargetLogFields(target),
            platformKey: failure.platformKey,
            cause: error,
          });
          const releaseBaseUrls = resolveRunnerReleaseBaseUrls(runner);
          const ensureArchive = ensureReleaseArchiveFromCandidates({
            version,
            platformKey: failure.platformKey,
            releaseBaseUrls,
            cacheDir,
          });
          const shownSources = releaseBaseUrls.map(redactConfiguredUrl).join(" or ");
          const archive = yield* archiveLocks
            .withLock(
              failure.platformKey,
              options.archiveHttpClient === undefined
                ? ensureArchive
                : ensureArchive.pipe(Effect.provide(options.archiveHttpClient)),
            )
            .pipe(
              Effect.mapError((cause) =>
                installFailed(
                  `Neither ${host} nor this computer could download it from ${shownSources}. Check this computer's internet connection or proxy, then try again. This computer: ${cause.message}. ${remoteDetail}`,
                  cause,
                ),
              ),
            );
          const uploadId = yield* (yield* SecureRandom.SecureRandom).uuidV4();
          yield* runWithSshAuth({
            key,
            target,
            operation: (authOptions) =>
              uploadReleaseArchive(target, authOptions, archive, uploadId),
          }).pipe(
            Effect.catchTags({
              SshCommandError: (cause) =>
                Effect.fail(
                  installFailed(
                    `${host} could not download it, and copying it there from this computer failed. Check the connection to ${host} and its free disk space, then try again. ${cause.message}`,
                    cause,
                  ),
                ),
            }),
          );
          yield* Effect.logInfo("ssh.remoteServer.archive.uploaded", {
            ...sshTargetLogFields(target),
            platformKey: failure.platformKey,
            size: archive.size,
          });
          return yield* runWithSshAuth({
            key,
            target,
            operation: (authOptions) =>
              input.operation(authOptions, { uploadId, sha256: archive.sha256 }),
          });
        }),
      ),
    );
  });

  const createTunnelEntry = Effect.fn("ssh/tunnel.ensureTunnelEntry.create")(function* (input: {
    readonly key: string;
    readonly resolvedTarget: DesktopSshEnvironmentTarget;
    readonly runner?: RemoteN9RunnerOptions;
  }): Effect.fn.Return<SshTunnelEntry, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    yield* Effect.logDebug("ssh.environment.tunnel.create.start", {
      ...sshTargetLogFields(input.resolvedTarget),
      ...sshRunnerLogFields(input.runner),
      key: input.key,
    });
    const launcherId = yield* resolveLauncherId;
    const remoteLaunch = yield* runInstallingRunner({
      key: input.key,
      target: input.resolvedTarget,
      runner: input.runner,
      operation: (authOptions, upload) =>
        launchOrReuseRemoteServer(
          input.resolvedTarget,
          authOptions,
          input.runner,
          launcherId,
          upload,
        ),
    });
    const remotePort = remoteLaunch.remotePort;
    yield* Effect.logDebug("ssh.environment.remotePort.ready", {
      ...sshTargetLogFields(input.resolvedTarget),
      key: input.key,
      remotePort,
      remoteServerKind: remoteLaunch.remoteServerKind,
      updateWaiting: remoteLaunch.updateWaiting,
    });
    const localPort = yield* reserveLocalTunnelPort(preferredPorts.get(input.key));
    const httpBaseUrl = `http://127.0.0.1:${localPort}/`;
    const wsBaseUrl = `ws://127.0.0.1:${localPort}/`;
    yield* Effect.logDebug("ssh.environment.localPort.reserved", {
      ...sshTargetLogFields(input.resolvedTarget),
      key: input.key,
      localPort,
      remotePort,
    });
    const entryScope = yield* Scope.make("sequential");
    const tunnelEntry = yield* runWithSshAuth({
      key: input.key,
      target: input.resolvedTarget,
      operation: (authOptions) => {
        const start = (controlPath: string | null) =>
          startSshTunnel({
            key: input.key,
            resolvedTarget: input.resolvedTarget,
            remotePort,
            remoteHost: remoteLaunch.remoteHost,
            localPort,
            httpBaseUrl,
            wsBaseUrl,
            authOptions,
            controlPath,
            remoteServerKind: remoteLaunch.remoteServerKind,
            updateWaiting: remoteLaunch.updateWaiting,
            scope: entryScope,
          });
        // A fresh login cannot answer a second factor such as Duo, but the user's signed-in
        // ControlMaster already has. Without one, the auth failure goes on to the password prompt.
        return start(null).pipe(
          Effect.catchIf(SshAuth.isSshAuthFailure, (error) =>
            findLiveControlPath(input.resolvedTarget).pipe(
              Effect.flatMap((controlPath) =>
                controlPath === null ? Effect.fail(error) : start(controlPath),
              ),
            ),
          ),
        );
      },
    }).pipe(Effect.onError(() => Scope.close(entryScope, Exit.void).pipe(Effect.ignore)));
    tunnels.set(input.key, tunnelEntry);
    preferredPorts.set(input.key, localPort);
    const spawnerService = yield* ChildProcessSpawner.ChildProcessSpawner;
    const digestService = yield* Digest.Digest;
    const fileSystemService = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    yield* Scope.addFinalizer(
      entryScope,
      Effect.gen(function* () {
        const pending = pendingClaims.get(tunnelEntry);
        if (pending !== undefined) {
          for (const claim of pending.claims) tunnelClaims.delete(claim);
          pendingClaims.delete(tunnelEntry);
        }
        const stopRemote = tunnels.get(tunnelEntry.key) === tunnelEntry;
        if (stopRemote) {
          tunnels.delete(tunnelEntry.key);
        }
        yield* tunnelEntry.process
          .kill({
            killSignal: "SIGTERM",
            forceKillAfter: TUNNEL_SHUTDOWN_TIMEOUT_MS,
          })
          .pipe(Effect.ignore);
        if (!stopRemote) {
          return;
        }
        yield* Effect.logDebug("ssh.environment.tunnel.finalizer.start", {
          ...sshTargetLogFields(tunnelEntry.target),
          key: tunnelEntry.key,
          localPort: tunnelEntry.localPort,
          remotePort: tunnelEntry.remotePort,
        });
        const authSecret = authSecrets.get(tunnelEntry.key) ?? null;
        const launcherId = yield* resolveLauncherId;
        yield* stopRemoteServer(
          tunnelEntry.target,
          authSecret === null
            ? {
                batchMode: "yes",
                interactiveAuth: false,
              }
            : {
                authSecret,
                batchMode: "no",
                interactiveAuth: true,
              },
          launcherId,
          // Only a quit gets here; a disconnect stops the server itself.
          { onlyIfIdle: true },
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawnerService),
          Effect.provideService(Digest.Digest, digestService),
          Effect.provideService(FileSystem.FileSystem, fileSystemService),
          Effect.provideService(Path.Path, pathService),
        );
        yield* Effect.logDebug("ssh.environment.tunnel.finalizer.succeeded", {
          ...sshTargetLogFields(tunnelEntry.target),
          key: tunnelEntry.key,
          localPort: tunnelEntry.localPort,
          remotePort: tunnelEntry.remotePort,
        });
      }).pipe(Effect.ignore),
    );
    yield* Effect.logDebug("ssh.environment.tunnel.create.succeeded", {
      ...sshTargetLogFields(input.resolvedTarget),
      key: input.key,
      localPort,
      remotePort,
    });
    return tunnelEntry;
  });

  const ensureTunnelEntry = Effect.fn("ssh/tunnel.ensureTunnelEntry")(function* (
    key: string,
    resolvedTarget: DesktopSshEnvironmentTarget,
    runner?: RemoteN9RunnerOptions,
  ): Effect.fn.Return<SshTunnelEntry, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    const entry = tunnels.get(key) ?? null;

    if (entry !== null) {
      yield* Effect.logDebug("ssh.environment.tunnel.existing.check", {
        ...sshTargetLogFields(resolvedTarget),
        key,
        localPort: entry.localPort,
        remotePort: entry.remotePort,
      });
      let answered = false;
      const markAnswered = Effect.sync(() => {
        answered = true;
      });
      const client = yield* HttpClient.HttpClient;
      // Once ssh exits, its local port is free and another OS account may listen there, so
      // whatever answers on a forward whose ssh is gone is never probed or reused.
      const sshRunning = yield* entry.process.isRunning.pipe(Effect.orElseSucceed(() => false));
      const readinessExit = sshRunning
        ? yield* Effect.exit(
            waitForHttpReady({
              baseUrl: entry.httpBaseUrl,
              timeoutMs: SSH_TUNNEL_READY_PROBE_TIMEOUT_MS,
            }).pipe(
              Effect.provideService(
                HttpClient.HttpClient,
                client.pipe(
                  HttpClient.transform((request) =>
                    request.pipe(
                      Effect.tap(() => markAnswered),
                      Effect.tapError(() => markAnswered),
                    ),
                  ),
                ),
              ),
            ),
          )
        : Exit.fail(new SshReadinessError({ message: "The SSH tunnel process exited." }));
      // ssh closes the channel when nothing listens remotely, so a forward that
      // is up but got no answer leads to a live server that is only slow.
      const keepSlowForward =
        Exit.isFailure(readinessExit) &&
        !answered &&
        sshRunning &&
        !unverifiedTunnels.has(entry) &&
        (yield* (yield* NetService.NetService).hasListenerOnHost(entry.localPort, "127.0.0.1"));
      if (keepSlowForward) {
        yield* Effect.logWarning("ssh.environment.tunnel.existing.slow", {
          ...sshTargetLogFields(resolvedTarget),
          key,
          localPort: entry.localPort,
          remotePort: entry.remotePort,
        });
        return entry;
      }
      if (Exit.isSuccess(readinessExit)) {
        unverifiedTunnels.delete(entry);
        yield* Effect.logDebug("ssh.environment.tunnel.reused", {
          ...sshTargetLogFields(resolvedTarget),
          key,
          localPort: entry.localPort,
          remotePort: entry.remotePort,
        });
        return entry;
      }
      yield* Effect.logWarning("ssh.environment.tunnel.existing.stale", {
        ...sshTargetLogFields(resolvedTarget),
        key,
        localPort: entry.localPort,
        remotePort: entry.remotePort,
        cause: readinessExit.cause,
      });
      // Closing a stale forward must not run the manager-owned remote stop.
      tunnels.delete(key);
      yield* closeTunnelEntry(entry);
    }

    return yield* createTunnelEntry({
      key,
      resolvedTarget,
      ...(runner === undefined ? {} : { runner }),
    }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("ssh.environment.tunnel.create.failed", {
          ...sshTargetLogFields(resolvedTarget),
          key,
          cause,
        }),
      ),
    );
  });

  const ensureEnvironment = Effect.fn("ssh/tunnel.ensureEnvironment")(function* (
    target: DesktopSshEnvironmentTarget,
    requestOptions?: DesktopSshEnvironmentEnsureOptions,
  ): Effect.fn.Return<
    DesktopSshEnvironmentBootstrap,
    SshEnvironmentEffectError,
    SshEnvironmentEffectContext
  > {
    yield* Effect.logInfo("ssh.environment.ensure.start", {
      ...sshTargetLogFields(target),
      issuePairingToken: requestOptions?.issuePairingToken === true,
    });
    const baseResolved = yield* resolveSshTarget(target.alias || target.hostname);
    const resolvedTarget: DesktopSshEnvironmentTarget = {
      ...baseResolved,
      ...(target.username !== null ? { username: target.username } : {}),
      ...(target.port !== null ? { port: target.port } : {}),
    };
    const key = targetConnectionKey(resolvedTarget);
    yield* Effect.logDebug("ssh.environment.target.resolved", {
      ...sshTargetLogFields(resolvedTarget),
      key,
    });
    const runner =
      options.resolveCliRunner === undefined ? undefined : yield* options.resolveCliRunner;
    yield* Effect.logDebug("ssh.environment.runner.resolved", {
      ...sshTargetLogFields(resolvedTarget),
      ...sshRunnerLogFields(runner),
      key,
    });
    return yield* withTargetLock(
      key,
      Effect.gen(function* () {
        const claim =
          requestOptions?.claimTunnel === true
            ? yield* (yield* SecureRandom.SecureRandom).uuidV4()
            : undefined;
        const previous = tunnels.get(key);
        const entry = yield* ensureTunnelEntry(key, resolvedTarget, runner);
        let pending = pendingClaims.get(entry);
        if (claim !== undefined) {
          if (pending === undefined) {
            pending = { claims: new Set(), retained: previous === entry };
            pendingClaims.set(entry, pending);
          }
          pending.claims.add(claim);
          tunnelClaims.set(claim, entry);
        } else if (pending !== undefined) {
          pending.retained = true;
        }

        const pairingResult = requestOptions?.issuePairingToken
          ? yield* runInstallingRunner({
              key,
              target: entry.target,
              runner,
              operation: (authOptions, upload) =>
                issueRemotePairingToken(entry.target, authOptions, runner, upload),
            }).pipe(
              Effect.onExit((exit) =>
                Exit.isFailure(exit) && claim !== undefined
                  ? settleTunnelClaim(entry, claim, false)
                  : Effect.void,
              ),
            )
          : null;
        const pairingToken = pairingResult?.credential ?? null;

        yield* Effect.logInfo("ssh.environment.ensure.succeeded", {
          ...sshTargetLogFields(entry.target),
          key,
          localPort: entry.localPort,
          remotePort: entry.remotePort,
          remoteServerKind: entry.remoteServerKind,
          issuedPairingToken: pairingToken !== null,
        });
        return {
          // Callers save this target; a port ssh -G resolved would pin the alias's current Port.
          target: { ...entry.target, port: target.port },
          httpBaseUrl: entry.httpBaseUrl,
          wsBaseUrl: entry.wsBaseUrl,
          pairingToken,
          ...(claim === undefined ? {} : { tunnelClaim: claim }),
          remotePort: entry.remotePort,
          ...(entry.remoteServerKind ? { remoteServerKind: entry.remoteServerKind } : {}),
          ...(entry.updateWaiting ? { serverUpdateWaiting: entry.updateWaiting } : {}),
        };
      }),
    );
  });

  const disconnectEnvironment = Effect.fn("ssh/tunnel.disconnectEnvironment")(function* (
    target: DesktopSshEnvironmentTarget,
  ): Effect.fn.Return<void, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    yield* Effect.logInfo("ssh.environment.disconnect.start", sshTargetLogFields(target));
    const baseResolved = yield* resolveSshTarget(target.alias || target.hostname);
    const resolvedTarget: DesktopSshEnvironmentTarget = {
      ...baseResolved,
      ...(target.username !== null ? { username: target.username } : {}),
      ...(target.port !== null ? { port: target.port } : {}),
    };
    const key = targetConnectionKey(resolvedTarget);
    yield* withTargetLock(
      key,
      Effect.gen(function* () {
        const entry = tunnels.get(key) ?? null;
        yield* Effect.logDebug("ssh.environment.disconnect.targetResolved", {
          ...sshTargetLogFields(resolvedTarget),
          key,
          hasTunnel: entry !== null,
        });
        if (entry !== null) {
          // Explicit disconnect owns the remote stop so its failure reaches the caller.
          yield* Effect.gen(function* () {
            tunnels.delete(key);
            yield* closeTunnelEntry(entry);
          }).pipe(Effect.uninterruptible);
        }
        preferredPorts.delete(key);
        const launcherId = yield* resolveLauncherId;
        yield* runWithSshAuth({
          key,
          target: resolvedTarget,
          operation: (authOptions) => stopRemoteServer(resolvedTarget, authOptions, launcherId),
        });
        yield* Effect.logInfo("ssh.environment.disconnect.succeeded", {
          ...sshTargetLogFields(resolvedTarget),
          key,
        });
      }),
    );
  });

  return SshEnvironmentManager.of({
    ensureEnvironment,
    finishTunnelClaim,
    disconnectEnvironment,
    closeAllTunnels,
    markTunnelsUnverified,
  });
});

/**
 * @effect-expect-leaking ChildProcessSpawner | Digest | FileSystem | HttpClient | NetService | Path | SecureRandom | SshPasswordPrompt
 */
export class SshEnvironmentManager extends Context.Service<
  SshEnvironmentManager,
  SshEnvironmentManagerShape
>()("@n9tools/ssh/tunnel/SshEnvironmentManager") {
  static readonly layer = (options: SshEnvironmentManagerOptions = {}) =>
    Layer.effect(SshEnvironmentManager, makeSshEnvironmentManager(options));
}
