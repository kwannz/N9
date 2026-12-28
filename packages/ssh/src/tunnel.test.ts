// oxlint-disable effecttsgo/node-builtin-import -- Runs the generated runner in a real shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as fc from "fast-check";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { DATABASE_MIGRATION_PROGRESS_MESSAGE } from "@n9tools/shared/databaseMigrationLog";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as NetService from "@n9tools/shared/Net";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { captureLauncher, captureLauncherFor, runLauncher } from "./launcherTestHarness.ts";
import * as SshAuth from "./auth.ts";
import { remoteStateKey } from "./command.ts";
import { SshCommandError, SshPasswordPromptError, SshReadinessError } from "./errors.ts";
import * as ReleaseArchive from "./releaseArchive.ts";
import * as SshTunnel from "./tunnel.ts";

const isSshCommandError = Schema.is(SshCommandError);

const makeSuccessfulProcess = (stdout: string) => {
  const stdoutStream = Stream.make(new TextEncoder().encode(stdout));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: stdoutStream,
    stderr: Stream.empty,
    all: stdoutStream,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

const makeRunningProcess = (onKill: () => void, command?: ChildProcess.Command) => {
  let finish: ((exitCode: ChildProcessSpawner.ExitCode) => void) | null = null;
  const exitCode = Effect.callback<ChildProcessSpawner.ExitCode>((resume) => {
    finish = (code) => resume(Effect.succeed(code));
    return Effect.sync(() => {
      finish = null;
    });
  });
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: command === undefined ? Stream.empty : stdinOf(command),
    stderr: Stream.empty,
    all: Stream.empty,
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(true),
    kill: () =>
      Effect.sync(() => {
        onKill();
        finish?.(ChildProcessSpawner.ExitCode(143));
      }),
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

// What a tunnel's remote `cat` sends back.
const stdinOf = (command: ChildProcess.Command) => {
  const stdin = command._tag === "StandardCommand" ? command.options.stdin : undefined;
  return typeof stdin === "object" && "stream" in stdin && Stream.isStream(stdin.stream)
    ? stdin.stream
    : Stream.empty;
};

const testHttpClient = HttpClient.make((request) =>
  Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 200 }))),
);

const hangingHttpClient = HttpClient.make(() => Effect.never);

const testNetService = NetService.NetService.of({
  canListenOnHost: () => Effect.succeed(true),
  probeListenOnHost: () => Effect.succeed(true),
  isPortAvailableOnLoopback: () => Effect.succeed(true),
  hasListenerOnHost: () => Effect.succeed(true),
  reserveLoopbackPort: () => Effect.succeed(41_773),
  findAvailablePort: (preferred) => Effect.succeed(preferred),
});

function commandArgs(command: ChildProcess.Command): ReadonlyArray<string> {
  return command._tag === "StandardCommand" ? command.args.map(String) : [];
}

const isTunnel = (args: ReadonlyArray<string>) => args.includes("-L") && !args.includes("-O");

const isSharedConnection = (args: ReadonlyArray<string>) => args.includes("ControlMaster=yes");

const makeFailedProcess = (stderr: string) => ({
  ...makeSuccessfulProcess(""),
  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
  stderr: Stream.make(new TextEncoder().encode(stderr)),
});

const ARCHIVE = { archiveVersion: "1.2.3-preview.20260911.4" } as const;

// The launch's POSIX bootstrap without the account login shell around it, so the
// test machine's login profile cannot move HOME.
const launchStateKey = (command: ChildProcess.Command) =>
  /exec sh -s -- n9-script-started ([^"]+)"/u.exec(commandArgs(command).join(" "))?.[1];

describe("ssh tunnel scripts", () => {
  it("rejects archive versions that are not a single exact version segment", () => {
    for (const archiveVersion of [
      "../other",
      "1.2.3/evil",
      "1.2.3\\evil",
      "1.2.3-preview.1 x",
      "1.2.3-preview.1\nrm -rf /",
      "v1.2.3",
    ]) {
      assert.throws(
        () => SshTunnel.buildRemoteN9RunnerScript({ archiveVersion }),
        SshTunnel.SshInvalidArchiveVersionError,
        undefined,
        archiveVersion,
      );
    }
    assert.include(
      SshTunnel.buildRemoteN9RunnerScript(ARCHIVE),
      "N9_ARCHIVE_VERSION='1.2.3-preview.20260911.4'",
    );
  });

  it("names a mirror without its credentials when its download fails", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ssh-runner-"));
    try {
      const bin = NodePath.join(root, "bin");
      NodeFS.mkdirSync(bin);
      NodeFS.mkdirSync(NodePath.join(root, "home"));
      NodeFS.writeFileSync(
        NodePath.join(bin, "uname"),
        `#!/bin/sh\ncase "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac\n`,
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(NodePath.join(bin, "curl"), "#!/bin/sh\nexit 22\n", { mode: 0o755 });
      const runner = NodePath.join(root, "run-n9.sh");
      NodeFS.writeFileSync(
        runner,
        SshTunnel.buildRemoteN9RunnerScript({
          ...ARCHIVE,
          releaseBaseUrl: "http://127.0.0.1:4100/n9?token=mirror-secret",
        }),
      );
      const result = NodeChildProcess.spawnSync("sh", [runner, "--version"], {
        encoding: "utf8",
        env: { HOME: NodePath.join(root, "home"), PATH: `${bin}:${process.env.PATH ?? ""}` },
      });
      assert.notEqual(result.status, 0);
      assert.include(result.stderr, "127.0.0.1:4100/n9");
      assert.notInclude(result.stderr, "mirror-secret");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects untrusted SSH release mirrors and aligns script to three architectures", () => {
    assert.throws(
      () =>
        SshTunnel.buildRemoteN9RunnerScript({
          ...ARCHIVE,
          releaseBaseUrl: "https://evil.example/n9",
        }),
      SshTunnel.SshUntrustedReleaseBaseUrlError,
    );
    const script = SshTunnel.buildRemoteN9RunnerScript(ARCHIVE);
    assert.include(
      script,
      `N9_RELEASE_DIR_URL='https://download.berserkapi.com/v${ARCHIVE.archiveVersion}'`,
    );
    assert.include(
      script,
      `https://github.com/kwannz/N9/releases/download/v${ARCHIVE.archiveVersion}`,
    );
    assert.include(script, 'if [ "$N9_LOCK_WAITED" -ge 18660 ]; then');
    const explicitScript = SshTunnel.buildRemoteN9RunnerScript({
      ...ARCHIVE,
      releaseBaseUrl: "https://download.berserkapi.com/n9/",
    });
    assert.include(
      explicitScript,
      `N9_RELEASE_DIR_URL='https://download.berserkapi.com/n9/v${ARCHIVE.archiveVersion}'`,
    );
    assert.include(explicitScript, 'if [ "$N9_LOCK_WAITED" -ge 9480 ]; then');
    assert.notInclude(explicitScript, "https://github.com/kwannz/N9/releases");
    assert.include(script, "darwin-arm64");
    assert.include(script, "linux-x64");
    assert.include(script, "win32-x64");
    assert.notInclude(script, "linux-arm64");
  });

  it("prefers R2 mirror in remote runner, falls back to GitHub on failure, and fails closed on untrusted redirects", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ssh-mirror-"));
    try {
      const bin = NodePath.join(root, "bin");
      const stem = `n9-${ARCHIVE.archiveVersion}-linux-x64`;
      NodeFS.mkdirSync(bin);
      NodeFS.mkdirSync(NodePath.join(root, stem));
      NodeFS.writeFileSync(NodePath.join(root, stem, "n9"), "#!/bin/sh\necho ok\n", {
        mode: 0o755,
      });
      const tarball = NodePath.join(root, "ok.tar.gz");
      NodeChildProcess.execFileSync("tar", ["-czf", tarball, "-C", root, stem]);
      const validSha = NodeChildProcess.execFileSync("shasum", ["-a", "256", tarball], {
        encoding: "utf8",
      })
        .trim()
        .split(/\s+/)[0]!;
      NodeFS.writeFileSync(NodePath.join(root, "SHA256SUMS"), `${validSha}  ${stem}.tar.gz\n`);
      NodeFS.writeFileSync(
        NodePath.join(bin, "uname"),
        `#!/bin/sh\ncase "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac\n`,
        { mode: 0o755 },
      );
      const runner = NodePath.join(root, "run-n9.sh");
      NodeFS.writeFileSync(runner, SshTunnel.buildRemoteN9RunnerScript(ARCHIVE));
      NodeFS.writeFileSync(
        NodePath.join(bin, "curl"),
        `#!/bin/sh
out=""
url=""
write_url=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -w) write_url=1; shift 2 ;;
    --connect-timeout|--speed-limit|--speed-time|--max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s\\n' "$url" >> "$LOG_FILE"
case "$url" in
  https://download.berserkapi.com/*) mode="$R2_MODE" ;;
  https://github.com/kwannz/N9/releases/*) mode="$GH_MODE" ;;
  *) mode="404" ;;
esac
case "$mode" in
  ok)
    case "$url" in
      */SHA256SUMS) cp "$ROOT/SHA256SUMS" "$out" ;;
      *) cp "$ROOT/ok.tar.gz" "$out" ;;
    esac
    [ "$write_url" = "1" ] && printf '%s' "$url"
    exit 0 ;;
  asset-redirect)
    case "$url" in
      */SHA256SUMS) cp "$ROOT/SHA256SUMS" "$out"; [ "$write_url" = "1" ] && printf '%s' "$url" ;;
      *) cp "$ROOT/ok.tar.gz" "$out"; [ "$write_url" = "1" ] && printf '%s' 'https://release-assets.githubusercontent.com/asset/1' ;;
    esac
    exit 0 ;;
  redirect-gh-asset)
    printf 'evil' > "$out"
    [ "$write_url" = "1" ] && printf '%s' 'https://release-assets.githubusercontent.com/asset/1'
    exit 0 ;;
  redirect-evil)
    printf 'evil' > "$out"
    [ "$write_url" = "1" ] && printf '%s' 'https://evil.example/payload'
    exit 0 ;;
  block-page)
    printf '<html>Blocked</html>' > "$out"
    [ "$write_url" = "1" ] && printf '%s' "$url"
    exit 0 ;;
  bad-checksum)
    case "$url" in
      */SHA256SUMS) cp "$ROOT/SHA256SUMS" "$out" ;;
      *) printf 'corrupted' > "$out" ;;
    esac
    [ "$write_url" = "1" ] && printf '%s' "$url"
    exit 0 ;;
  stall)
    [ "$write_url" = "1" ] && printf '%s' "$url"
    exit 28 ;;
  *)
    [ "$write_url" = "1" ] && printf '%s' "$url"
    exit 22 ;;
esac
`,
        { mode: 0o755 },
      );

      type RemoteMode =
        | "ok"
        | "404"
        | "stall"
        | "block-page"
        | "bad-checksum"
        | "redirect-evil"
        | "redirect-gh-asset";
      type GhMode = "ok" | "asset-redirect" | "404" | "redirect-evil";
      const witnesses = {
        r2Only: 0,
        fallbackOk: 0,
        r2RedirectBlocked: 0,
        ghRedirectBlocked: 0,
        bothFailed: 0,
      };
      fc.assert(
        fc.property(
          fc.constantFrom<RemoteMode>(
            "ok",
            "404",
            "stall",
            "block-page",
            "bad-checksum",
            "redirect-evil",
            "redirect-gh-asset",
          ),
          fc.constantFrom<GhMode>("ok", "asset-redirect", "404", "redirect-evil"),
          (r2Mode, ghMode) => {
            const caseHome = NodeFS.mkdtempSync(NodePath.join(root, "home-"));
            const logFile = NodePath.join(caseHome, "requests.log");
            const result = NodeChildProcess.spawnSync("sh", [runner, "--version"], {
              encoding: "utf8",
              env: {
                HOME: caseHome,
                PATH: `${bin}:${process.env.PATH ?? ""}`,
                ROOT: root,
                LOG_FILE: logFile,
                R2_MODE: r2Mode,
                GH_MODE: ghMode,
              },
            });
            const lines = NodeFS.existsSync(logFile)
              ? NodeFS.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean)
              : [];
            const hitR2 = lines.some((l) => l.startsWith("https://download.berserkapi.com/"));
            const hitGh = lines.some((l) => l.startsWith("https://github.com/kwannz/N9/releases/"));
            assert.isTrue(hitR2);
            if (r2Mode === "ok") {
              assert.equal(result.status, 0);
              assert.isFalse(hitGh);
              witnesses.r2Only += 1;
            } else if (r2Mode === "redirect-evil" || r2Mode === "redirect-gh-asset") {
              assert.equal(result.status, 1);
              assert.notInclude(result.stderr, "n9-archive-download-failed");
              assert.include(result.stderr, "untrusted host");
              assert.isFalse(hitGh);
              witnesses.r2RedirectBlocked += 1;
            } else if (ghMode === "redirect-evil") {
              assert.equal(result.status, 1);
              assert.notInclude(result.stderr, "n9-archive-download-failed");
              assert.include(result.stderr, "untrusted host");
              assert.isTrue(hitGh);
              witnesses.ghRedirectBlocked += 1;
            } else if (ghMode === "ok" || ghMode === "asset-redirect") {
              assert.equal(result.status, 0);
              assert.isTrue(hitGh);
              witnesses.fallbackOk += 1;
            } else {
              assert.equal(result.status, 76);
              assert.include(result.stderr, "n9-archive-download-failed linux-x64");
              assert.include(result.stderr, "https://download.berserkapi.com");
              assert.include(result.stderr, "https://github.com/kwannz/N9/releases");
              assert.isTrue(hitGh);
              witnesses.bothFailed += 1;
            }
          },
        ),
        { numRuns: 60 },
      );
      assert.isAbove(witnesses.r2Only, 0);
      assert.isAbove(witnesses.fallbackOk, 0);
      assert.isAbove(witnesses.r2RedirectBlocked, 0);
      assert.isAbove(witnesses.ghRedirectBlocked, 0);
      assert.isAbove(witnesses.bothFailed, 0);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("validates redirects with wget (no curl) and handles bare-origin and uppercase GitHub URLs", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ssh-wget-"));
    try {
      const bin = NodePath.join(root, "bin");
      const stem = `n9-${ARCHIVE.archiveVersion}-linux-x64`;
      NodeFS.mkdirSync(bin);
      NodeFS.mkdirSync(NodePath.join(root, stem));
      NodeFS.writeFileSync(NodePath.join(root, stem, "n9"), "#!/bin/sh\necho ok\n", {
        mode: 0o755,
      });
      const tarball = NodePath.join(root, "ok.tar.gz");
      NodeChildProcess.execFileSync("tar", ["-czf", tarball, "-C", root, stem]);
      const validSha = NodeChildProcess.execFileSync("shasum", ["-a", "256", tarball], {
        encoding: "utf8",
      })
        .trim()
        .split(/\s+/)[0]!;
      NodeFS.writeFileSync(NodePath.join(root, "SHA256SUMS"), `${validSha}  ${stem}.tar.gz\n`);
      NodeFS.writeFileSync(
        NodePath.join(bin, "uname"),
        `#!/bin/sh\ncase "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac\n`,
        { mode: 0o755 },
      );
      // Symlink only non-curl utilities into a restricted bin dir so command -v curl misses.
      for (const tool of [
        "sh",
        "cp",
        "mkdir",
        "rm",
        "mv",
        "cat",
        "grep",
        "cut",
        "tr",
        "tar",
        "gzip",
        "mktemp",
        "printf",
        "shasum",
        "sha256sum",
        "chmod",
      ]) {
        const found = NodeChildProcess.spawnSync("/bin/sh", ["-c", `command -v ${tool}`], {
          encoding: "utf8",
        }).stdout.trim();
        if (found.startsWith("/")) {
          const target = NodePath.join(bin, tool);
          if (!NodeFS.existsSync(target)) NodeFS.symlinkSync(found, target);
        }
      }
      NodeFS.writeFileSync(
        NodePath.join(bin, "wget"),
        `#!/bin/sh
out=""
url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -O) out="$2"; shift 2 ;;
    --timeout=*|--tries=*|-S|-q) shift ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s\\n' "$url" >> "$LOG_FILE"
case "$url" in
  */SHA256SUMS) cp "$ROOT/SHA256SUMS" "$out" ;;
  *) cp "$ROOT/ok.tar.gz" "$out" ;;
esac
case "$WGET_MODE" in
  bare-origin) printf '  Location: https://download.berserkapi.com\\r\\n' >&2 ;;
  uppercase-gh) printf '  location: https://GITHUB.COM/KWANNZ/N9/RELEASES/download/v1.0.0/file\\r\\n' >&2 ;;
  relative) printf '  Location: /v1.0.0/redirected\\r\\n' >&2 ;;
  evil) printf '  Location: https://evil.example/payload\\r\\n' >&2 ;;
  protocol-relative) printf '  Location: //evil.example/payload\\r\\n' >&2 ;;
esac
exit 0
`,
        { mode: 0o755 },
      );
      const runner = NodePath.join(root, "run-n9.sh");
      NodeFS.writeFileSync(
        runner,
        SshTunnel.buildRemoteN9RunnerScript({
          ...ARCHIVE,
          releaseBaseUrl: "https://github.com/kwannz/N9/releases",
        }),
      );
      const runMode = (mode: string) => {
        const caseHome = NodeFS.mkdtempSync(NodePath.join(root, `home-${mode}-`));
        const logFile = NodePath.join(caseHome, "wget.log");
        const result = NodeChildProcess.spawnSync("/bin/sh", [runner, "--version"], {
          encoding: "utf8",
          env: {
            HOME: caseHome,
            PATH: bin,
            ROOT: root,
            LOG_FILE: logFile,
            WGET_MODE: mode,
          },
        });
        const stagingEntries = NodeFS.existsSync(NodePath.join(caseHome, ".n9/runtime/versions"))
          ? NodeFS.readdirSync(NodePath.join(caseHome, ".n9/runtime/versions"))
          : [];
        return { result, stagingEntries };
      };
      const ghRunner = NodePath.join(root, "run-r2.sh");
      NodeFS.writeFileSync(ghRunner, SshTunnel.buildRemoteN9RunnerScript(ARCHIVE));
      const bareOriginHome = NodeFS.mkdtempSync(NodePath.join(root, "home-bare-"));
      const bareOrigin = NodeChildProcess.spawnSync("/bin/sh", [ghRunner, "--version"], {
        encoding: "utf8",
        env: {
          HOME: bareOriginHome,
          PATH: bin,
          ROOT: root,
          LOG_FILE: NodePath.join(bareOriginHome, "wget.log"),
          WGET_MODE: "bare-origin",
        },
      });
      assert.equal(bareOrigin.status, 0, bareOrigin.stderr);
      assert.equal(runMode("uppercase-gh").result.status, 0);
      assert.equal(runMode("relative").result.status, 0);
      for (const badMode of ["evil", "protocol-relative"]) {
        const bad = runMode(badMode);
        assert.equal(bad.result.status, 1, badMode);
        assert.include(bad.result.stderr, "untrusted host", badMode);
        assert.deepEqual(bad.stagingEntries, [], badMode);
      }
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("cuts off slow remote downloads after 20 seconds so desktop fallback starts sooner", () => {
    const script = SshTunnel.buildRemoteN9RunnerScript(ARCHIVE);
    assert.include(script, "--connect-timeout 30");
    assert.include(script, "--speed-limit 51200");
    assert.include(script, "--speed-time 20");
    assert.include(script, "--timeout=20");
    assert.notInclude(script, "--speed-time 60");
    assert.notInclude(script, "--timeout=60");
  });

  it.each([
    { name: "n9", installed: ARCHIVE.archiveVersion, status: 0, reuses: true },
    { name: "n9", installed: ARCHIVE.archiveVersion, status: 0, reuses: true },
    { name: "n9", installed: "9.9.9", status: 0, reuses: false },
  ])(
    "reuses a host n9 only at exactly the requested version: $name v$installed, status $status",
    ({ name, installed, status, reuses }) => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ssh-runner-"));
      try {
        const bin = NodePath.join(root, "bin");
        NodeFS.mkdirSync(bin);
        NodeFS.mkdirSync(NodePath.join(root, "home"));
        // A host the release archive cannot run on, so only reuse can succeed.
        NodeFS.writeFileSync(
          NodePath.join(bin, "uname"),
          `#!/bin/sh\ncase "$1" in -s) echo Darwin ;; -m) echo x86_64 ;; esac\n`,
          { mode: 0o755 },
        );
        NodeFS.writeFileSync(
          NodePath.join(bin, "n9"),
          `#!/bin/sh\ncase "$1" in --version) echo "${name} v${installed}"; exit ${status} ;; *) echo "host n9 $*" ;; esac\n`,
          { mode: 0o755 },
        );
        const runner = NodePath.join(root, "run-n9.sh");
        NodeFS.writeFileSync(runner, SshTunnel.buildRemoteN9RunnerScript(ARCHIVE));
        const result = NodeChildProcess.spawnSync("sh", [runner, "serve"], {
          encoding: "utf8",
          env: { HOME: NodePath.join(root, "home"), PATH: `${bin}:${process.env.PATH ?? ""}` },
        });
        if (reuses) {
          assert.equal(result.status, 0);
          assert.equal(result.stdout, "host n9 serve\n");
        } else {
          assert.notEqual(result.status, 0);
          assert.include(result.stderr, "has no N9 release archive.");
        }
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("retries when a readiness reply is cut off mid-body", async () => {
    const launch = SshTunnel.buildRemoteLaunchScript({ nodeScriptPath: "/fake/server.ts" });
    const waitReady = /node - "\$REMOTE_PORT"[^\n]*<<'NODE'\n([\s\S]*?)\nNODE\n/.exec(launch)?.[1];
    assert.isDefined(waitReady);
    let requests = 0;
    const server = NodeHttp.createServer((_request, response) => {
      requests += 1;
      if (requests === 1) {
        response.writeHead(200);
        response.write("partial", () => response.socket?.destroy());
        return;
      }
      response.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as NodeNet.AddressInfo;
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const child = NodeChildProcess.spawn(
          process.execPath,
          ["-", String(port), "5000", "500", "127.0.0.1"],
          { stdio: ["pipe", "ignore", "ignore"] },
        );
        child.once("error", reject);
        child.once("exit", resolve);
        child.stdin.end(waitReady);
      });
      // Ready only after a second probe gets a complete reply.
      assert.strictEqual(exitCode, 0);
      assert.strictEqual(requests, 2);
    } finally {
      server.close();
    }
  });

  it.effect("accepts launch JSON after remote shell startup noise", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeSuccessfulProcess('loaded nvm default\n{"remotePort":3774}\n')),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.merge(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
      layerSpawner,
    );

    return Effect.gen(function* () {
      const result = yield* SshTunnel.launchOrReuseRemoteServer(target, undefined, ARCHIVE);
      assert.equal(result.remotePort, 3774);
    }).pipe(Effect.provide(layerProcess));
  });

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "loads login settings without changing the POSIX bootstrap or its state key",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "n9-ssh-login-" });
        const startupFile = `${directory}/bash-env`;
        const bash = `${directory}/bash`;
        // System profiles can reset HOME. Suppress profile reads while BASH_ENV
        // checks that the launcher still requests Bash login mode.
        yield* fs.writeFileString(bash, '#!/bin/sh\nexec /bin/bash --noprofile "$@"\n');
        yield* fs.chmod(bash, 0o755);
        yield* fs.writeFileString(
          startupFile,
          "if shopt -q login_shell; then export N9_SSH_LOGIN_ENV=loaded; fi\n",
        );
        const target = { alias: "login-test", hostname: "login-test", username: null, port: null };
        const remoteCommands: string[] = [];
        const capture = ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            const args = commandArgs(command);
            remoteCommands.push(args.slice(args.indexOf(target.alias) + 1).join(" "));
            return makeSuccessfulProcess('{"remotePort":3774,"credential":"test"}\n');
          }),
        );
        yield* SshTunnel.launchOrReuseRemoteServer(target, undefined, ARCHIVE).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, capture),
        );
        yield* SshTunnel.issueRemotePairingToken(target, undefined, ARCHIVE).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, capture),
        );
        yield* fs.writeFileString(
          `${directory}/.zprofile`,
          "if [[ -o login ]]; then export N9_SSH_LOGIN_ENV=loaded; fi\n",
        );
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const cases = [
          { shell: bash, outerShell: "/bin/sh", expected: "loaded" },
          { shell: "/bin/sh", outerShell: "/bin/sh", expected: "missing" },
          { shell: "", outerShell: "/bin/sh", expected: "missing" },
          { shell: "/unavailable/csh", outerShell: "/bin/sh", expected: "missing" },
          { shell: "/unavailable/tcsh", outerShell: "/bin/sh", expected: "missing" },
          { shell: "/unavailable/pwsh", outerShell: "/bin/sh", expected: "missing" },
        ];
        if (yield* fs.exists("/bin/zsh")) {
          cases.push({ shell: "/bin/zsh", outerShell: "/bin/zsh", expected: "loaded" });
        }
        if (yield* fs.exists("/bin/tcsh")) {
          cases.push({ shell: "/bin/tcsh", outerShell: "/bin/tcsh", expected: "missing" });
        }
        const environment = yield* HostProcess.Environment;
        for (const folder of (environment.PATH ?? "").split(":")) {
          const nu = `${folder}/nu`;
          if (folder && (yield* fs.exists(nu))) {
            cases.push({ shell: nu, outerShell: nu, expected: "missing" });
            break;
          }
        }
        for (const { shell, outerShell, expected, index, remoteCommand } of cases.flatMap((entry) =>
          remoteCommands.map((remoteCommand, index) => ({ ...entry, remoteCommand, index })),
        )) {
          const child = yield* spawner.spawn(
            ChildProcess.make(outerShell, ["-c", remoteCommand], {
              env: {
                PATH: environment.PATH ?? "/usr/bin:/bin",
                HOME: directory,
                XDG_CONFIG_HOME: directory,
                SHELL: shell,
                BASH_ENV: startupFile,
                ZDOTDIR: directory,
                N9_SSH_LOGIN_ENV: "",
              },
              stdin: {
                stream: Stream.make(
                  new TextEncoder().encode(
                    'printf "%s:%s" "${N9_SSH_LOGIN_ENV:-missing}" "${2:-}"',
                  ),
                ),
                endOnDone: true,
              },
            }),
          );
          const [stdout, stderr, exitCode] = yield* Effect.all(
            [
              child.stdout.pipe(
                Stream.decodeText(),
                Stream.runFold(
                  () => "",
                  (a, b) => a + b,
                ),
              ),
              child.stderr.pipe(
                Stream.decodeText(),
                Stream.runFold(
                  () => "",
                  (a, b) => a + b,
                ),
              ),
              child.exitCode,
            ],
            { concurrency: "unbounded" },
          );
          assert.equal(Number(exitCode), 0, stderr);
          // First-run shell messages can precede the bootstrap response.
          const response = stdout.trim().split(/\r?\n/u).at(-1) ?? "";
          assert.match(
            response,
            new RegExp(index === 0 ? `^${expected}:[a-f0-9]{16}$` : `^${expected}:$`),
            shell || "unset SHELL",
          );
        }
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("waits for a tunnel whose ssh connection outlasts the readiness timeout", () =>
    Effect.gen(function* () {
      const LOCAL_PORT = 41_773;
      // ssh spends ConnectTimeout on each unreachable address before the forward listens.
      const SSH_CONNECT_MS = 25_000;
      let forwardListensAt = Number.POSITIVE_INFINITY;
      const tunnelSpawned = yield* Deferred.make<void>();
      const forwardListening = (port: number) =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => port === LOCAL_PORT && now >= forwardListensAt),
        );
      const spawner = ChildProcessSpawner.make((command) =>
        isTunnel(commandArgs(command))
          ? Effect.gen(function* () {
              forwardListensAt = (yield* Clock.currentTimeMillis) + SSH_CONNECT_MS;
              yield* Deferred.succeed(tunnelSpawned, undefined);
              return {
                ...makeRunningProcess(() => undefined),
                stdout: Stream.fromEffectDrain(Effect.sleep(SSH_CONNECT_MS)).pipe(
                  Stream.concat(stdinOf(command)),
                ),
              };
            })
          : Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n')),
      );
      const httpClient = HttpClient.make((request) =>
        forwardListening(LOCAL_PORT).pipe(
          Effect.flatMap((listening) =>
            listening
              ? Effect.succeed(
                  HttpClientResponse.fromWeb(request, new Response("", { status: 200 })),
                )
              : Effect.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({
                      request,
                      description: `connect ECONNREFUSED 127.0.0.1:${LOCAL_PORT}`,
                    }),
                  }),
                ),
          ),
        ),
      );
      const net = NetService.NetService.of({
        ...testNetService,
        reserveLoopbackPort: () => Effect.succeed(LOCAL_PORT),
        canListenOnHost: (port) =>
          forwardListening(port).pipe(Effect.map((listening) => !listening)),
        isPortAvailableOnLoopback: (port) =>
          forwardListening(port).pipe(Effect.map((listening) => !listening)),
        hasListenerOnHost: (port) => forwardListening(port),
      });
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, httpClient),
        Layer.succeed(NetService.NetService, net),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const ensure = yield* Effect.forkChild(
          manager.ensureEnvironment({
            alias: "devbox",
            hostname: "devbox",
            username: null,
            port: null,
          }),
        );
        yield* Deferred.await(tunnelSpawned);
        yield* TestClock.adjust(Duration.seconds(60));
        const environment = yield* Fiber.join(ensure);
        assert.equal(environment.httpBaseUrl, `http://127.0.0.1:${LOCAL_PORT}/`);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect.each([
    // Over a ~1s RTT link each request through the forward takes a few round trips.
    { condition: "responses take over a second", reconnectResponseMs: 2_500 },
    // ssh closes the forwarded connection when nothing listens on the remote port.
    { condition: "server is gone", reconnectResponseMs: 0, serverGone: true },
    {
      condition: "server is gone and the former port is occupied",
      reconnectResponseMs: 0,
      serverGone: true,
      portTaken: true,
    },
    // A live ssh whose forward gets no answer is a server that is only slow...
    { condition: "server outlasts the probe", reconnectResponseMs: 60_000 },
    // ...unless the connection is dead and ssh has not noticed, as after a sleep or a new network.
    { condition: "ssh connection died", reconnectResponseMs: 60_000, connectionDead: true },
    // The app notices such a connection only after a while, and must not wait for proof again.
    {
      condition: "ssh connection died a while ago",
      reconnectResponseMs: 60_000,
      connectionDead: true,
      idleSeconds: 10,
    },
    {
      condition: "server outlasts the probe after an idle time",
      reconnectResponseMs: 60_000,
      idleSeconds: 60,
    },
  ])("reconnects to a tunnel whose $condition", (scenario) =>
    Effect.gen(function* () {
      const { reconnectResponseMs, serverGone, portTaken, connectionDead } = scenario;
      const idleSeconds = scenario.idleSeconds ?? 0;
      const RESPONSE_MS = 2_500;
      const tunnelSpawned = yield* Deferred.make<void>();
      const reconnectProbed = yield* Deferred.make<void>();
      const forwardReplaced = yield* Deferred.make<void>();
      let forwards = 0;
      let connected = false;
      let reservations = 0;
      const forwardPorts: string[] = [];
      const spawner = ChildProcessSpawner.make((command) =>
        isTunnel(commandArgs(command))
          ? Effect.sync(() => {
              const args = commandArgs(command);
              forwardPorts.push(args[args.indexOf("-L") + 1]!);
              return ++forwards;
            }).pipe(
              Effect.flatMap((count) =>
                Deferred.succeed(count === 1 ? tunnelSpawned : forwardReplaced, undefined),
              ),
              Effect.as({
                ...makeRunningProcess(() => undefined),
                // A dead connection still opened the tunnel, so only later pings go unanswered.
                stdout: connectionDead ? stdinOf(command).pipe(Stream.take(2)) : stdinOf(command),
              }),
            )
          : Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n')),
      );
      const httpClient = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (connected) yield* Deferred.succeed(reconnectProbed, undefined);
          yield* Effect.sleep(Duration.millis(connected ? reconnectResponseMs : RESPONSE_MS));
          if (connected && serverGone && forwards === 1) {
            return yield* new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                description: "socket hang up",
              }),
            });
          }
          return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
        }),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, httpClient),
        Layer.succeed(
          NetService.NetService,
          NetService.NetService.of({
            ...testNetService,
            reserveLoopbackPort: () => Effect.sync(() => 41_773 + reservations++),
            canListenOnHost: () => Effect.succeed(!portTaken),
          }),
        ),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const ensure = yield* Effect.forkChild(
          Effect.result(
            manager.ensureEnvironment({
              alias: "devbox",
              hostname: "devbox",
              username: null,
              port: null,
            }),
          ),
        );
        yield* Deferred.await(tunnelSpawned);
        yield* TestClock.adjust(Duration.seconds(60));
        const result = yield* Fiber.join(ensure);
        assert.isTrue(
          Result.isSuccess(result),
          Result.isFailure(result) ? result.failure.message : undefined,
        );
        if (Result.isFailure(result)) return;

        connected = true;
        yield* TestClock.adjust(Duration.seconds(idleSeconds));
        const reconnect = yield* Effect.forkChild(manager.ensureEnvironment(result.success.target));
        if (idleSeconds === 0 || !connectionDead) {
          yield* Deferred.await(reconnectProbed);
          yield* TestClock.adjust(Duration.seconds(60));
        }
        const outcome = yield* Effect.raceFirst(
          Fiber.join(reconnect).pipe(Effect.map((environment) => environment.httpBaseUrl)),
          Deferred.await(forwardReplaced).pipe(Effect.as("replaced the forward")),
        );
        const replaced = serverGone || connectionDead;
        assert.equal(outcome, replaced ? "replaced the forward" : result.success.httpBaseUrl);
        if (serverGone) {
          assert.deepEqual(forwardPorts, [
            "127.0.0.1:41773:127.0.0.1:3773",
            `127.0.0.1:${portTaken ? 41774 : 41773}:127.0.0.1:3773`,
          ]);
          yield* TestClock.adjust(Duration.seconds(60));
          const restored = yield* Fiber.join(reconnect);
          assert.equal(restored.httpBaseUrl, `http://127.0.0.1:${portTaken ? 41774 : 41773}/`);
        }
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect("replaces a forward whose ssh exited without probing its old port", () =>
    Effect.gen(function* () {
      let forwards = 0;
      let firstForwardAlive = true;
      // After ssh exits, its port is free; another OS account's listener answers there.
      let staleRequests = 0;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (!isTunnel(commandArgs(command)))
            return makeSuccessfulProcess('{"remotePort":3773}\n');
          const first = ++forwards === 1;
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(123),
            stdout: stdinOf(command),
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: Effect.never,
            exitStatus: Effect.never,
            isRunning: Effect.sync(() => !first || firstForwardAlive),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      );
      const httpClient = HttpClient.make((request) =>
        Effect.sync(() => {
          if (!firstForwardAlive && forwards === 1) staleRequests++;
          return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
        }),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, httpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const added = yield* manager.ensureEnvironment({
          alias: "devbox",
          hostname: "devbox",
          username: null,
          port: null,
        });
        firstForwardAlive = false;
        yield* manager.ensureEnvironment(added.target);
        assert.equal(forwards, 2);
        assert.equal(staleRequests, 0);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect.each([
    {
      name: "a different explicit port",
      secondPort: 2222,
      retainSecond: false,
      killed: [2222],
      // Each add also looks for a connection the user already has.
      resolves: 4,
    },
  ])(
    "releases the failed add's tunnel with $name",
    ({ secondPort, retainSecond, killed, resolves }) =>
      Effect.gen(function* () {
        let configPort = 22;
        let resolutions = 0;
        const killedPorts: number[] = [];
        const spawner = ChildProcessSpawner.make((command) => {
          const args = commandArgs(command);
          if (args.includes("-G")) {
            resolutions++;
            return Effect.succeed(
              makeSuccessfulProcess(`hostname 127.0.0.1\nuser developer\nport ${configPort}\n`),
            );
          }
          if (isTunnel(args)) {
            const port = Number(args[args.indexOf("-p") + 1]);
            return Effect.succeed(makeRunningProcess(() => killedPorts.push(port), command));
          }
          return Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n'));
        });
        const layer = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Layer.succeed(HttpClient.HttpClient, testHttpClient),
          Layer.succeed(NetService.NetService, testNetService),
          SshAuth.SshPasswordPrompt.disabledLayer,
          SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        );
        yield* Effect.gen(function* () {
          const manager = yield* SshTunnel.SshEnvironmentManager;
          const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
          const first = yield* manager.ensureEnvironment(target, { claimTunnel: true });
          assert(first.tunnelClaim !== undefined);
          if (secondPort === undefined) {
            configPort = 2222;
            yield* manager.finishTunnelClaim(first.tunnelClaim, false);
          } else {
            if (!retainSecond) yield* manager.finishTunnelClaim(first.tunnelClaim, true);
            const second = yield* manager.ensureEnvironment(
              { ...target, port: secondPort },
              { claimTunnel: true },
            );
            assert(second.tunnelClaim !== undefined);
            if (retainSecond) {
              assert.strictEqual(second.httpBaseUrl, first.httpBaseUrl);
              yield* manager.finishTunnelClaim(first.tunnelClaim, false);
              assert.deepStrictEqual(killedPorts, []);
            }
            yield* manager.finishTunnelClaim(second.tunnelClaim, retainSecond);
          }
          assert.deepStrictEqual(killedPorts, killed);
          assert.strictEqual(resolutions, resolves);
        }).pipe(Effect.provide(layer), Effect.scoped);
      }),
  );

  it.effect("fails with a readiness error when ssh never connects", () =>
    Effect.gen(function* () {
      const tunnelSpawned = yield* Deferred.make<void>();
      let tunnelKilled = false;
      const spawner = ChildProcessSpawner.make((command) =>
        isTunnel(commandArgs(command))
          ? Deferred.succeed(tunnelSpawned, undefined).pipe(
              Effect.as(
                makeRunningProcess(() => {
                  tunnelKilled = true;
                }),
              ),
            )
          : Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n')),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, hangingHttpClient),
        Layer.succeed(
          NetService.NetService,
          NetService.NetService.of({
            ...testNetService,
            hasListenerOnHost: () => Effect.succeed(false),
          }),
        ),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const ensure = yield* Effect.forkChild(
          Effect.result(
            manager.ensureEnvironment({
              alias: "devbox",
              hostname: "devbox",
              username: null,
              port: null,
            }),
          ),
        );
        yield* Deferred.await(tunnelSpawned);
        yield* TestClock.adjust(Duration.minutes(2));
        const result = yield* Fiber.join(ensure);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.instanceOf(result.failure, SshReadinessError);
          assert.include(result.failure.message, "SSH connection to devbox did not come up");
        }
        assert.isTrue(tunnelKilled);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect.each([
    { name: "a shared connection", shared: true },
    { name: "a sign-in of its own", shared: false },
  ])("never signs in through a port another program holds, over $name", ({ shared }) =>
    Effect.gen(function* () {
      let pairings = 0;
      const unbound =
        "bind [127.0.0.1]:41773: Address already in use\r\nchannel_setup_fwd_listener_tcpip: cannot listen to port: 41773\r\nCould not request local forwarding.\r\n";
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          const args = commandArgs(command);
          if (args.includes("-G")) return makeSuccessfulProcess("");
          if (isSharedConnection(args)) {
            return shared
              ? makeRunningProcess(() => undefined, command)
              : makeFailedProcess("unix_listener: cannot bind to path\r\n");
          }
          if (args.includes("forward")) {
            return makeFailedProcess("mux_client_forward: forwarding request failed\r\n");
          }
          if (isTunnel(args)) {
            return {
              ...makeRunningProcess(() => undefined, command),
              stderr: Stream.make(new TextEncoder().encode(unbound)),
            };
          }
          if (!launchStateKey(command)) pairings += 1;
          return makeSuccessfulProcess('{"remotePort":3773,"credential":"token"}\n');
        }),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        // The other program answers like a ready server.
        Layer.succeed(HttpClient.HttpClient, testHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const result = yield* Effect.result(
          manager.ensureEnvironment(
            { alias: "devbox", hostname: "devbox", username: null, port: null },
            { issuePairingToken: true },
          ),
        );
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) assert.include(result.failure.message, "took port 41773");
        assert.isAtMost(pairings, 1, "only the log tail may run after the failure");
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.scoped,
      );
    }),
  );

  it.effect("fails at once when sshd refuses port forwarding", () =>
    Effect.gen(function* () {
      const refusal = "channel 2: open failed: administratively prohibited: open failed\r\n";
      let tunnelKilled = false;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.succeed(
          isTunnel(commandArgs(command))
            ? {
                ...makeRunningProcess(() => {
                  tunnelKilled = true;
                }, command),
                stderr: Stream.make(new TextEncoder().encode(refusal)),
              }
            : makeSuccessfulProcess('{"remotePort":3773}\n'),
        ),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, hangingHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        // The TestClock never advances, so the 20s readiness timeout cannot fire here.
        const result = yield* Effect.result(
          manager.ensureEnvironment({
            alias: "devbox",
            hostname: "devbox",
            username: null,
            port: null,
          }),
        );
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.instanceOf(result.failure, SshCommandError);
          assert.include(result.failure.message, "devbox refuses SSH port forwarding");
          assert.include(result.failure.message, "AllowTcpForwarding local");
        }
        assert.isTrue(tunnelKilled);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  describe("classifyTunnelStderr", () => {
    const refusalLine = (channel: number) =>
      `channel ${channel}: open failed: administratively prohibited: open failed`;

    it("classifies the real sshd refusal line", () => {
      assert.equal(
        SshTunnel.classifyTunnelStderr(
          "channel 2: open failed: administratively prohibited: open failed\r\n",
        ),
        "forwardingRefused",
      );
      assert.isNull(SshTunnel.classifyTunnelStderr(""));
      assert.isNull(
        SshTunnel.classifyTunnelStderr(
          "channel 2: open failed: connect failed: Connection refused",
        ),
      );
    });

    it("classifies any stderr that contains a refusal line", () => {
      fc.assert(
        fc.property(fc.string(), fc.nat(), fc.string(), (before, channel, after) => {
          const stderr = `${before}\n${refusalLine(channel)}\r\n${after}`;
          return SshTunnel.classifyTunnelStderr(stderr) === "forwardingRefused";
        }),
      );
    });

    it("does not classify stderr without a refusal line", () => {
      fc.assert(
        fc.property(
          fc.string().filter((text) => !text.includes("administratively prohibited")),
          (stderr) => SshTunnel.classifyTunnelStderr(stderr) === null,
        ),
      );
    });
  });

  it.effect.each([
    {
      name: "does not ask for a password when the host key cannot be verified",
      stderr: "Host key verification failed.\r\n",
      expectedPromptAttempts: [],
    },
    {
      name: "asks for a password when the server rejects every key",
      stderr: "julius@devbox: Permission denied (publickey,password).\r\n",
      expectedPromptAttempts: [1],
    },
  ])("$name", ({ stderr, expectedPromptAttempts }) =>
    Effect.gen(function* () {
      const promptAttempts: Array<number> = [];
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.succeed(
          commandArgs(command).includes("-G")
            ? makeSuccessfulProcess("")
            : {
                ...makeSuccessfulProcess(""),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
                stderr: Stream.make(new TextEncoder().encode(stderr)),
              },
        ),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, testHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        Layer.succeed(
          SshAuth.SshPasswordPrompt,
          SshAuth.SshPasswordPrompt.of({
            isAvailable: true,
            request: (request) =>
              Effect.sync(() => {
                promptAttempts.push(request.attempt);
                return null;
              }),
          }),
        ),
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const result = yield* Effect.result(
          manager.ensureEnvironment({
            alias: "devbox",
            hostname: "devbox",
            username: null,
            port: null,
          }),
        );
        assert.isTrue(Result.isFailure(result));
        assert.deepEqual(promptAttempts, expectedPromptAttempts);
        if (Result.isFailure(result)) {
          if (expectedPromptAttempts.length === 0) {
            assert.instanceOf(result.failure, SshCommandError);
            if (isSshCommandError(result.failure)) {
              assert.equal(result.failure.stderr, stderr);
            }
          } else {
            assert.instanceOf(result.failure, SshPasswordPromptError);
          }
        }
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect.each(["local tunnel", "remote server"] as const)(
    "waits for %s shutdown before reconnecting the same target",
    (stalledStep) =>
      Effect.gen(function* () {
        const shutdownStarted = yield* Deferred.make<void>();
        const finishShutdown = yield* Deferred.make<void>();
        const reconnectsStarted = yield* Deferred.make<void>();
        const pauseShutdown = Deferred.succeed(shutdownStarted, undefined).pipe(
          Effect.andThen(Deferred.await(finishShutdown)),
        );
        let resolutions = 0;
        let launches = 0;
        let tunnels = 0;
        let stops = 0;
        let remoteRunning = false;
        const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const args = commandArgs(command);
            const isTarget = args.includes(target.alias);
            if (args.includes("-G")) {
              if (isTarget && ++resolutions === 5) {
                yield* Deferred.succeed(reconnectsStarted, undefined);
              }
              return makeSuccessfulProcess("");
            }
            if (args.includes("-O")) return makeSuccessfulProcess("");
            if (isSharedConnection(args)) {
              const tunnel = makeRunningProcess(() => undefined, command);
              if (isTarget && ++tunnels === 1 && stalledStep === "local tunnel") {
                return {
                  ...tunnel,
                  kill: (options?: ChildProcess.KillOptions) =>
                    pauseShutdown.pipe(Effect.andThen(tunnel.kill(options))),
                };
              }
              return tunnel;
            }
            if (args.includes("-c")) {
              if (isTarget) {
                launches += 1;
                remoteRunning = true;
              }
              return makeSuccessfulProcess('{"remotePort":3773}\n');
            }
            const stop = makeSuccessfulProcess('{"stopped":true}\n');
            if (!isTarget) return stop;
            const pause = ++stops === 1 && stalledStep === "remote server";
            return {
              ...stop,
              exitCode: (pause ? pauseShutdown : Effect.void).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    remoteRunning = false;
                    return ChildProcessSpawner.ExitCode(0);
                  }),
                ),
              ),
            };
          }),
        );
        const layer = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Layer.succeed(HttpClient.HttpClient, testHttpClient),
          Layer.succeed(NetService.NetService, testNetService),
          SshAuth.SshPasswordPrompt.disabledLayer,
          SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        );
        yield* Effect.gen(function* () {
          const manager = yield* SshTunnel.SshEnvironmentManager;
          yield* manager.ensureEnvironment(target);
          const disconnect = yield* Effect.forkChild(manager.disconnectEnvironment(target));
          yield* Deferred.await(shutdownStarted);
          const firstReconnect = yield* Effect.forkChild(manager.ensureEnvironment(target));
          const secondReconnect = yield* Effect.forkChild(manager.ensureEnvironment(target));
          yield* Deferred.await(reconnectsStarted);

          yield* manager.ensureEnvironment({
            alias: "other",
            hostname: "other",
            username: null,
            port: null,
          });
          yield* TestClock.adjust(Duration.zero);
          const launchesBeforeShutdown = launches;
          yield* Deferred.succeed(finishShutdown, undefined);
          yield* Fiber.join(disconnect);
          const first = yield* Fiber.join(firstReconnect);
          const second = yield* Fiber.join(secondReconnect);

          assert.equal(launchesBeforeShutdown, 1);
          assert.equal(launches, 2);
          assert.equal(tunnels, 2);
          assert.isTrue(remoteRunning);
          assert.equal(first.httpBaseUrl, second.httpBaseUrl);
        }).pipe(
          Effect.ensuring(Deferred.succeed(finishShutdown, undefined)),
          Effect.provide(layer),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.scoped,
        );
      }),
  );

  it.effect("a host with one-time codes asks once per connection", () =>
    Effect.gen(function* () {
      const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
      let sshConfig = "hostname devbox\n";
      let logins = 0;
      let prompts = 0;
      const live = new Set<string>();
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          const args = commandArgs(command);
          if (args.includes("-G")) return makeSuccessfulProcess(sshConfig);
          const controlPath = args.find((arg) => arg.startsWith("ControlPath=")) ?? "";
          if (!live.has(controlPath)) {
            const secret =
              command._tag === "StandardCommand"
                ? command.options.env?.N9_SSH_AUTH_SECRET
                : undefined;
            if (secret !== undefined) {
              // ssh would put the same wrong answer to every prompt, which can lock the account.
              assert.include(args, "NumberOfPasswordPrompts=1");
            }
            if (secret !== `code-${logins}`) {
              return makeFailedProcess("devbox: Permission denied (keyboard-interactive).\n");
            }
            logins += 1;
            if (isSharedConnection(args)) {
              live.add(controlPath);
              return makeRunningProcess(() => live.delete(controlPath), command);
            }
          }
          return makeSuccessfulProcess('{"remotePort":3773,"credential":"token"}\n');
        }),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, testHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        Layer.succeed(
          SshAuth.SshPasswordPrompt,
          SshAuth.SshPasswordPrompt.of({
            isAvailable: true,
            request: () =>
              Effect.sync(() => {
                prompts += 1;
                return `code-${logins}`;
              }),
          }),
        ),
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        yield* manager.ensureEnvironment(target, { issuePairingToken: true });
        yield* manager.ensureEnvironment(target, { issuePairingToken: true });
        assert.equal(prompts, 1);

        // Another route may reach another machine, which this connection never verified.
        sshConfig = "hostname devbox\nproxyjump other\n";
        yield* manager.ensureEnvironment(target, { issuePairingToken: true });
        assert.equal(prompts, 2);
        assert.equal(live.size, 1);

        yield* manager.disconnectEnvironment(target);
        assert.equal(prompts, 2);
        assert.equal(live.size, 0);
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.scoped,
      );
    }),
  );

  it.effect.each([{ name: "rides a live ControlMaster", masterLive: true }])(
    "when the tunnel cannot sign in again, $name",
    ({ masterLive }) =>
      Effect.gen(function* () {
        const denied = "julius@devbox: Permission denied (publickey,keyboard-interactive).\n";
        const openedForwards: Array<string | undefined> = [];
        const cancelledForwards: Array<string | undefined> = [];
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            const args = commandArgs(command);
            const forward = args.includes("-L") ? args[args.indexOf("-L") + 1] : undefined;
            const muxCommand = args.includes("-O") ? args[args.indexOf("-O") + 1] : undefined;
            const failed = (stderr: string) => ({
              ...makeSuccessfulProcess(""),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
              stderr: Stream.make(new TextEncoder().encode(stderr)),
            });
            if (args.includes("-G")) {
              return makeSuccessfulProcess("hostname devbox\ncontrolpath /tmp/n9-cm\n");
            }
            if (muxCommand === "check") {
              return masterLive
                ? makeSuccessfulProcess("")
                : failed("Control socket connect: ENOENT\n");
            }
            if (muxCommand === "cancel") {
              cancelledForwards.push(forward);
              return makeSuccessfulProcess("");
            }
            if (forward !== undefined) {
              // Only the signed-in master can pass the host's one-time-code prompt.
              if (!masterLive || args.includes("ControlPath=none")) return failed(denied);
              openedForwards.push(forward);
              return muxCommand === "forward"
                ? makeSuccessfulProcess("")
                : makeRunningProcess(() => undefined, command);
            }
            return makeSuccessfulProcess('{"remotePort":3773}\n');
          }),
        );
        const layer = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              openedForwards.length > 0 ? testHttpClient.execute(request) : Effect.never,
            ),
          ),
          Layer.succeed(NetService.NetService, testNetService),
          SshAuth.SshPasswordPrompt.disabledLayer,
          SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        );
        const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
        yield* Effect.gen(function* () {
          const manager = yield* SshTunnel.SshEnvironmentManager;
          const result = yield* Effect.result(manager.ensureEnvironment(target));
          if (!masterLive) {
            assert.isTrue(Result.isFailure(result));
            if (Result.isFailure(result)) {
              assert.instanceOf(result.failure, SshCommandError);
              assert.include(result.failure.message, "Permission denied");
            }
            assert.deepEqual(openedForwards, []);
            return;
          }
          assert.equal(
            Result.isFailure(result) ? result.failure.message : "connected",
            "connected",
          );
          assert.lengthOf(openedForwards, 1);
          yield* manager.disconnectEnvironment(target);
          // The master keeps a forward after the client that asked for it exits.
          assert.deepEqual(cancelledForwards, openedForwards);
        }).pipe(Effect.provide(layer), Effect.scoped);
      }),
  );
});

// On Linux kill -0 accepts a thread ID and kill <tid> signals its whole process,
// but ps lists only thread-group leaders. After a reboot the managed pid file can
// name a thread or a whole process that is not our server.
describe.runIf(HostProcess.Platform.defaultValue() === "linux")("stale managed pid file", () => {
  const FAKE_SERVER = `const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
const server = http.createServer((request, response) => {
  // Closes the listener but stays up, like a server stuck in its teardown.
  if (request.url === "/stop") {
    server.close();
    // A server in its teardown has already acted on SIGTERM; another one changes nothing.
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1 << 30);
    response.setHeader("connection", "close");
  }
  response.end("ok");
});
const host = args.includes("--host") ? flag("--host") : "127.0.0.1";
server.listen(Number(flag("--port") ?? 0), host, () => {
  const port = server.address().port;
  const base = flag("--base-dir");
  if (base) {
    const origin = "http://" + (host.includes(":") ? "[" + host + "]" : host) + ":" + port;
    fs.mkdirSync(path.join(base, "userdata"), { recursive: true });
    fs.writeFileSync(
      path.join(base, "userdata", "server-runtime.json"),
      JSON.stringify({ version: 1, pid: process.pid, port, origin }),
    );
  }
  console.log(port);
});
`;
  const target = { alias: "devbox", hostname: "devbox", username: null, port: null } as const;
  const staleIds = ["a thread of an unrelated process", "an unrelated process"] as const;

  const isRunning = (pid: number) =>
    Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(`/proc/${pid}/stat`)).pipe(
      Effect.map((stat) => !/^\d+ \(.*\) Z/u.test(stat)),
      Effect.orElseSucceed(() => false),
    );

  const prepare = (staleId: (typeof staleIds)[number]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "n9-stale-pid-" });
      const home = `${root}/home`;
      const fakeServer = `${root}/fake-n9.cjs`;
      yield* fs.makeDirectory(home, { recursive: true });
      yield* fs.writeFileString(fakeServer, FAKE_SERVER);
      // Runs the remote command locally under the temp HOME. setsid keeps a launched server alive
      // when the command's process group goes away, as sshd would.
      const sshAsLocalShell = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand" || command.command !== "ssh") {
          return realSpawner.spawn(command);
        }
        if (command.args.includes("-G")) return Effect.succeed(makeSuccessfulProcess(""));
        const stateKey = launchStateKey(command);
        const remoteArgs =
          stateKey === undefined
            ? command.args.slice(command.args.indexOf("--") + 2)
            : ["sh", "-s", "--", "n9-script-started", ...stateKey.split(" ")];
        return realSpawner.spawn(
          ChildProcess.make("setsid", ["-w", ...remoteArgs], {
            ...command.options,
            env: { PATH: process.env.PATH ?? "", HOME: home },
            extendEnv: false,
          }),
        );
      });
      const holder = yield* realSpawner.spawn(ChildProcess.make("node", [fakeServer]));
      const holderPort = Number(
        Option.getOrThrow(
          yield* holder.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead),
        ),
      );
      const tid = Number(
        (yield* fs.readDirectory(`/proc/${holder.pid}/task`)).find(
          (task) => task !== `${holder.pid}`,
        ),
      );
      assert.isTrue(Number.isInteger(tid));
      return {
        fs,
        home,
        fakeServer,
        holder,
        holderPort,
        sshAsLocalShell,
        staleId: staleId === "an unrelated process" ? holder.pid : tid,
        stateDir: `${home}/.n9/ssh-launch/${yield* remoteStateKey(target)}`,
      };
    });

  it.live("a reconnect replaces a previous server stuck shutting down", () =>
    Effect.gen(function* () {
      const { fs, fakeServer, sshAsLocalShell, stateDir } = yield* prepare("an unrelated process");
      const launch = SshTunnel.launchOrReuseRemoteServer(target, undefined, {
        nodeScriptPath: fakeServer,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, sshAsLocalShell));

      const first = yield* launch;
      const stuckPid = Number((yield* fs.readFileString(`${stateDir}/pid`)).trim());
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(stuckPid, "SIGKILL");
          } catch {}
        }),
      );
      yield* HttpClient.get(`http://127.0.0.1:${first.remotePort}/stop`).pipe(
        Effect.flatMap((response) => response.text),
        Effect.provide(FetchHttpClient.layer),
      );

      const second = yield* launch;
      const newPid = Number((yield* fs.readFileString(`${stateDir}/pid`)).trim());
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(newPid, "SIGKILL");
          } catch {}
        }),
      );
      assert.equal(second.remoteServerKind, "managed");
      assert.notEqual(newPid, stuckPid);
      assert.isFalse(yield* isRunning(stuckPid), "the stuck server was left running");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("adopts a running server bound to IPv6 loopback", () =>
    Effect.gen(function* () {
      const { home, fakeServer, sshAsLocalShell } = yield* prepare("an unrelated process");
      const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const external = yield* realSpawner.spawn(
        ChildProcess.make("node", [
          fakeServer,
          "--host",
          "::1",
          "--port",
          "0",
          "--base-dir",
          `${home}/.n9`,
        ]),
      );
      const externalPort = Number(
        Option.getOrThrow(
          yield* external.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead),
        ),
      );

      const result = yield* SshTunnel.launchOrReuseRemoteServer(target, undefined, {
        nodeScriptPath: fakeServer,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, sshAsLocalShell));
      if (result.remoteServerKind === "managed") {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            try {
              process.kill(
                Number(
                  JSON.parse(
                    NodeFS.readFileSync(`${home}/.n9/userdata/server-runtime.json`, "utf8"),
                  ).pid,
                ),
                "SIGKILL",
              );
            } catch {}
          }),
        );
      }

      assert.equal(result.remoteServerKind, "external");
      assert.equal(result.remotePort, externalPort);
      assert.equal(result.remoteHost, "::1");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live(
    "another desktop with the same connection details neither owns nor stops the server",
    () =>
      Effect.gen(function* () {
        const { fs, home, fakeServer, sshAsLocalShell, stateDir } =
          yield* prepare("an unrelated process");
        const launch = (launcherId: string) =>
          SshTunnel.launchOrReuseRemoteServer(
            target,
            undefined,
            { nodeScriptPath: fakeServer },
            launcherId,
          ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, sshAsLocalShell));
        const runtimePid = fs
          .readFileString(`${home}/.n9/userdata/server-runtime.json`)
          .pipe(Effect.map((runtime) => Number(JSON.parse(runtime).pid)));

        assert.equal((yield* launch("a".repeat(32))).remoteServerKind, "managed");
        const serverPid = yield* runtimePid;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            try {
              process.kill(serverPid, "SIGKILL");
            } catch {}
          }),
        );

        const otherDesktop = yield* launch("b".repeat(32));
        assert.equal(
          yield* fs.readFileString(`${stateDir}/launcher`),
          `${"a".repeat(32)}\n`,
          "the second desktop recorded itself as the server's launcher",
        );
        assert.equal(otherDesktop.remoteServerKind, "external");

        const layer = Layer.mergeAll(
          NodeServices.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, sshAsLocalShell),
          Layer.succeed(HttpClient.HttpClient, testHttpClient),
          Layer.succeed(NetService.NetService, testNetService),
          SshAuth.SshPasswordPrompt.disabledLayer,
          SshTunnel.SshEnvironmentManager.layer({
            resolveCliRunner: Effect.succeed(ARCHIVE),
            resolveLauncherId: Effect.succeed("b".repeat(32)),
          }),
        );
        yield* Effect.flatMap(SshTunnel.SshEnvironmentManager, (manager) =>
          manager.disconnectEnvironment(target),
        ).pipe(Effect.provide(layer));
        assert.isTrue(
          yield* isRunning(serverPid),
          "the second desktop's disconnect stopped the server the first desktop launched",
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live.each(staleIds)("disconnecting does not signal %s named by the managed pid file", (kind) =>
    Effect.gen(function* () {
      const { fs, holder, sshAsLocalShell, staleId, stateDir } = yield* prepare(kind);
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(`${stateDir}/pid`, `${staleId}\n`);
      yield* fs.writeFileString(`${stateDir}/managed`, "managed\n");
      const layer = Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, sshAsLocalShell),
        Layer.succeed(HttpClient.HttpClient, testHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );

      yield* Effect.flatMap(SshTunnel.SshEnvironmentManager, (manager) =>
        manager.disconnectEnvironment(target),
      ).pipe(Effect.provide(layer));
      assert.isTrue(yield* isRunning(holder.pid), `disconnecting signalled ${kind}`);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

// On macOS, Node can bind 127.0.0.1:<port> while another process (such as the
// desktop app with network access on) listens on *:<port>. Linux refuses that
// bind unless both sockets set SO_REUSEPORT, so on Linux the preload adds it to
// the picker's probe and the holder sets it too.

// Reuse decisions live in generated shell, so drive the real launch script in
// a temporary HOME. Each archive version gets a pre-installed fake runtime
// whose server writes the default runtime file the way `n9 serve` does.
describe("archive launch script", () => {
  const windowsHost = HostProcess.Platform.defaultValue() === "win32";
  const FAKE_N9 = `const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const [version, ...args] = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
const probe = (port) =>
  new Promise((resolve) => {
    http
      .get({ hostname: "127.0.0.1", port, path: "/", timeout: 1000 }, (response) => {
        response.resume();
        resolve(response.statusCode === 200);
      })
      .once("error", () => resolve(false));
  });
const canBind = (port) =>
  new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
(async () => {
  if (args[0] === "--version") return console.log(version);
  if (args[0] === "serve") {
    const server = http.createServer((_request, response) => response.end("ok"));
    server.listen(Number(flag("--port")), "127.0.0.1", () => {
      const port = server.address().port;
      const userdata = path.join(flag("--base-dir"), "userdata");
      fs.mkdirSync(userdata, { recursive: true });
      fs.writeFileSync(
        path.join(userdata, "server-runtime.json"),
        JSON.stringify({
          version: 1,
          pid: process.pid,
          port,
          origin: "http://127.0.0.1:" + port,
          startedAt: new Date().toISOString(),
          serverVersion: version,
        }),
      );
    });
    return;
  }
  const [helper, a, b, c] = args.slice(1);
  if (helper === "pick-port") {
    const start = Number(fs.existsSync(a) ? fs.readFileSync(a, "utf8") : b);
    for (let port = start; port < start + Number(c); port += 1) {
      if (await canBind(port)) return process.stdout.write(String(port));
    }
  } else if (helper === "wait-ready") {
    const timeout = path.join(process.env.HOME, "migration-timeouts");
    if (fs.existsSync(timeout)) {
      const log = path.join(process.env.HOME, ".n9/ssh-launch/test-state/server.log");
      fs.appendFileSync(log, "${DATABASE_MIGRATION_PROGRESS_MESSAGE} (4 of 14, long step)\\n");
      const remaining = Number(fs.readFileSync(timeout, "utf8")) - 1;
      if (remaining > 0) fs.writeFileSync(timeout, String(remaining));
      else fs.unlinkSync(timeout);
      process.exitCode = 2;
      return;
    }
    const deadline = Date.now() + Number(b);
    while (Date.now() < deadline) {
      if (await probe(Number(a))) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } else if (helper === "runtime-port") {
    try {
      const runtime = JSON.parse(fs.readFileSync(a, "utf8"));
      process.kill(runtime.pid, 0);
      return process.stdout.write(runtime.pid + " " + runtime.port);
    } catch {}
  } else if (helper === "keep-server") {
    try {
      const runtime = JSON.parse(fs.readFileSync(a, "utf8"));
      const order = runtime.serverVersion.localeCompare(version, "en", { numeric: true });
      if (String(runtime.pid) === b && order >= 0) {
        return process.stdout.write(order === 0 ? "same" : "newer");
      }
    } catch {}
  } else if (helper === "server-idle") {
    // Holds the helper's exit code; a missing file is an idle server.
    const work = path.join(process.env.HOME, "server-work");
    process.exitCode = fs.existsSync(work) ? Number(fs.readFileSync(work, "utf8")) : 0;
    return;
  } else if (args[0] === "auth") {
    return console.log(JSON.stringify({ credential: "paired-by-" + version }));
  }
  process.exitCode = 1;
})();
`;

  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  const freeLoopbackPort = Effect.callback<number>((resume) => {
    const server = NodeNet.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        resume(Effect.succeed(typeof address === "object" && address ? address.port : 0)),
      );
    });
  });

  const runScript = (home: string, args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      // Effect kills a detached command's process group on nonzero exit. A failed SSH
      // command cannot signal the server on the other machine.
      const child = yield* spawner.spawn(
        ChildProcess.make("sh", args, { env: { HOME: home }, detached: false }),
      );
      const collect = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
        stream.pipe(Stream.decodeText(), Stream.mkString);
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collect(child.stdout), collect(child.stderr), child.exitCode.pipe(Effect.map(Number))],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, exitCode };
    });

  // Installs a fake runtime per version so the runner never downloads. The
  // seeded remembered port keeps the test off the default 3773, which a live
  // N9 on this machine may own.
  const prepareLaunch = (versions: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "n9-archive-launch-" });
      const home = `${root}/home`;
      const stateDir = `${home}/.n9/ssh-launch/test-state`;
      const fakeN9 = `${root}/fake-n9.cjs`;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(`${stateDir}/port`, `${yield* freeLoopbackPort}\n`);
      yield* fs.writeFileString(fakeN9, FAKE_N9);
      for (const version of versions) {
        const runtimeDir = `${home}/.n9/runtime/versions/${version}`;
        yield* fs.makeDirectory(runtimeDir, { recursive: true });
        // The runner gets only HOME, so `node` would resolve on sh's default PATH, which may not have it.
        yield* fs.writeFileString(
          `${runtimeDir}/n9`,
          `#!/bin/sh\nexec '${process.execPath}' '${fakeN9}' '${version}' "$@"\n`,
        );
        yield* fs.chmod(`${runtimeDir}/n9`, 0o755);
        yield* fs.writeFileString(`${runtimeDir}/.install-complete`, `${version}\n`);
      }
      const readManagedPid = fs
        .readFileString(`${stateDir}/pid`)
        .pipe(Effect.map((pid) => Number(pid.trim())));
      const readServerVersion = fs
        .readFileString(`${home}/.n9/userdata/server-runtime.json`)
        .pipe(Effect.map((raw) => (JSON.parse(raw) as { serverVersion: string }).serverVersion));
      // Launched servers outlive the script, so stop each PID it recorded.
      const launchedPids = new Set<number>();
      yield* Effect.addFinalizer(() =>
        readManagedPid.pipe(
          Effect.map((pid) => [...launchedPids, pid]),
          Effect.orElseSucceed(() => [...launchedPids]),
          Effect.map((pids) => {
            for (const pid of pids) {
              if (isAlive(pid)) process.kill(pid, "SIGKILL");
            }
          }),
        ),
      );
      const tryConnect = (archiveVersion: string) =>
        Effect.gen(function* () {
          const launch = `${root}/launch-${archiveVersion}.sh`;
          yield* fs.writeFileString(launch, SshTunnel.buildRemoteLaunchScript({ archiveVersion }));
          return yield* runScript(home, [launch, "test-state"]);
        });
      const connect = (archiveVersion: string) =>
        Effect.gen(function* () {
          const result = yield* tryConnect(archiveVersion);
          assert.equal(result.exitCode, 0, result.stderr);
          const pid = yield* readManagedPid;
          launchedPids.add(pid);
          return pid;
        });
      const timeoutDuringMigration = (waits: number) =>
        fs.writeFileString(`${home}/migration-timeouts`, String(waits));
      const setServerWork = (exitCode: 0 | 1 | 3) =>
        fs.writeFileString(`${home}/server-work`, String(exitCode));
      return {
        home,
        launchedPids,
        tryConnect,
        connect,
        readManagedPid,
        readServerVersion,
        timeoutDuringMigration,
        setServerWork,
      };
    });

  it.live.skipIf(windowsHost)(
    "a reconnect from an older client keeps a newer managed server running",
    () =>
      Effect.gen(function* () {
        const { home, connect, readServerVersion } = yield* prepareLaunch(["0.1.5", "0.1.6"]);
        const newerPid = yield* connect("0.1.6");
        assert.equal(yield* readServerVersion, "0.1.6");

        const pidAfterOlderClient = yield* connect("0.1.5");
        assert.isTrue(
          isAlive(newerPid),
          "the 0.1.6 managed server was killed by a 0.1.5 reconnect",
        );
        assert.equal(pidAfterOlderClient, newerPid);
        assert.equal(yield* readServerVersion, "0.1.6");

        // Clients up to 0.5.3 leave their own runner here even when they keep the server.
        const fs = yield* FileSystem.FileSystem;
        const runnerFile = `${home}/.n9/ssh-launch/test-state/run-n9.sh`;
        yield* fs.writeFileString(runnerFile, "#!/bin/sh\necho 0.1.5\n");
        assert.equal(yield* connect("0.1.6"), newerPid);
        const recorded = yield* runScript(home, [runnerFile, "--version"]);
        assert.equal(recorded.stdout, "0.1.6\n", "pairing and quitting would use the 0.1.5 CLI");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(windowsHost)(
    "an update waits until the older server is known to run nothing, then replaces it",
    () =>
      Effect.gen(function* () {
        const launch = yield* prepareLaunch(["0.1.5", "0.1.6"]);
        const olderPid = yield* launch.connect("0.1.5");

        yield* launch.setServerWork(1);
        const result = yield* launch.tryConnect("0.1.6");
        assert.equal(result.exitCode, 0, result.stderr);
        assert.isTrue(isAlive(olderPid), "the update killed a server that may be working");
        assert.include(result.stdout, '"updateWaiting":"unknown"');

        yield* launch.setServerWork(0);
        const newerPid = yield* launch.connect("0.1.6");
        assert.notEqual(newerPid, olderPid);
        assert.isFalse(isAlive(olderPid));
        assert.equal(yield* launch.readServerVersion, "0.1.6");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(windowsHost)(
    "quitting to install an update leaves a working server, which the new version pairs with",
    () =>
      Effect.gen(function* () {
        const launch = yield* prepareLaunch(["0.1.5", "0.1.6"]);
        const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
        const fs = yield* FileSystem.FileSystem;
        const stateDir = `${launch.home}/.n9/ssh-launch/${yield* remoteStateKey(target)}`;
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.writeFileString(`${stateDir}/port`, `${yield* freeLoopbackPort}\n`);
        const testScope = yield* Scope.Scope;
        const real = yield* ChildProcessSpawner.ChildProcessSpawner;
        const ssh = ChildProcessSpawner.make((command) => {
          const args = commandArgs(command);
          if (args.includes("-G")) return Effect.succeed(makeSuccessfulProcess(""));
          if (isTunnel(args)) {
            return Effect.succeed(makeRunningProcess(() => undefined, command));
          }
          if (command._tag !== "StandardCommand") return Effect.die("unexpected pipeline");
          return real
            .spawn(
              ChildProcess.make("/bin/sh", ["-c", args.slice(args.indexOf("--") + 2).join(" ")], {
                env: { HOME: launch.home, SHELL: "/bin/unknown" },
                ...(command.options.stdin === undefined ? {} : { stdin: command.options.stdin }),
              }),
            )
            .pipe(Effect.provideService(Scope.Scope, testScope));
        });
        // One run of the app: connect, look at the host, quit.
        const runApp = (archiveVersion: string, workAtQuit: 0 | 3) =>
          Effect.gen(function* () {
            const manager = yield* SshTunnel.SshEnvironmentManager;
            const bootstrap = yield* manager.ensureEnvironment(target, { issuePairingToken: true });
            const pid = Number(yield* fs.readFileString(`${stateDir}/pid`));
            launch.launchedPids.add(pid);
            yield* launch.setServerWork(workAtQuit);
            return { bootstrap, pid };
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, ssh),
                Layer.succeed(HttpClient.HttpClient, testHttpClient),
                Layer.succeed(NetService.NetService, testNetService),
                SshAuth.SshPasswordPrompt.disabledLayer,
                SshTunnel.SshEnvironmentManager.layer({
                  resolveCliRunner: Effect.succeed({ archiveVersion }),
                }),
              ),
            ),
            Effect.scoped,
          );

        const older = yield* runApp("0.1.5", 3);
        assert.isTrue(isAlive(older.pid), "quitting stopped a server that was working");

        const updated = yield* runApp("0.1.6", 0);
        assert.equal(updated.pid, older.pid);
        assert.equal(updated.bootstrap.serverUpdateWaiting, "busy");
        assert.equal(updated.bootstrap.pairingToken, "paired-by-0.1.5");
        assert.isFalse(isAlive(older.pid), "quitting left an idle server running");
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live.skipIf(windowsHost)("a newer client waits for the replacement server to migrate", () =>
    Effect.gen(function* () {
      const launch = yield* prepareLaunch(["0.1.5", "0.1.6"]);
      const olderPid = yield* launch.connect("0.1.5");

      yield* launch.timeoutDuringMigration(1);
      const newerPid = yield* launch.connect("0.1.6");
      assert.notEqual(newerPid, olderPid);
      assert.isFalse(isAlive(olderPid));
      assert.equal(yield* launch.readServerVersion, "0.1.6");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(windowsHost)(
    "reconnects to the same server after migration outlasts both waits",
    () =>
      Effect.gen(function* () {
        const launch = yield* prepareLaunch(["0.1.6"]);
        yield* launch.timeoutDuringMigration(2);
        const result = yield* launch.tryConnect("0.1.6");
        assert.equal(result.exitCode, 1);
        assert.include(result.stderr, "still upgrading");

        const pid = yield* launch.readManagedPid;
        assert.isTrue(isAlive(pid));
        assert.equal(yield* launch.connect("0.1.6"), pid);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  // A release feed, a remote home, and an ssh that runs remote commands in a local shell. The
  // remote's curl and this machine's download are told apart by user agent.
  const prepareInstall = (options: {
    readonly remote: "serves" | "stalls" | "refuses" | "block-page";
    readonly desktop?: "refuses" | "corrupts" | "drops-once";
    readonly password?: string;
    readonly cutUploadAt?: number;
  }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "n9-archive-install-" });
      const [home, bin, cacheDir] = [`${root}/home`, `${root}/bin`, `${root}/cache`];
      const stem = "n9-1.2.3-linux-x64";
      for (const directory of [home, bin, `${root}/${stem}`]) yield* fs.makeDirectory(directory);
      const executable = (path: string, body: string) =>
        fs
          .writeFileString(path, `#!/bin/sh\n${body}\n`)
          .pipe(Effect.andThen(fs.chmod(path, 0o755)));
      yield* executable(`${bin}/uname`, 'case "$1" in -s) echo Linux ;; *) echo x86_64 ;; esac');
      // curl keeps the last value of a repeated option, so the stall is noticed in a second.
      yield* executable(`${bin}/curl`, 'exec /usr/bin/curl "$@" --speed-time 1');
      yield* executable(`${bin}/bash`, 'exec /bin/bash --noprofile "$@"');
      yield* fs.writeFileString(`${root}/fake-n9.cjs`, FAKE_N9);
      yield* executable(
        `${root}/${stem}/n9`,
        `exec '${process.execPath}' '${root}/fake-n9.cjs' 1.2.3 "$@"`,
      );
      NodeChildProcess.execFileSync("tar", ["-czf", `${root}/${stem}.tar.gz`, "-C", root, stem]);
      const archive = NodeFS.readFileSync(`${root}/${stem}.tar.gz`);
      const sha256 = yield* (yield* Digest.Digest).digestHex(Digest.sha256, archive);

      const desktopRequests: string[] = [];
      let dropped = false;
      const server = NodeHttp.createServer((request, response) => {
        const file = request.url?.split("/").at(-1) ?? "";
        const body = file === "SHA256SUMS" ? Buffer.from(`${sha256}  ${stem}.tar.gz\n`) : archive;
        if (request.headers["user-agent"]?.startsWith("curl/")) {
          if (options.remote === "refuses") return void request.socket.destroy();
          if (options.remote === "block-page") return void response.end("<html>Blocked</html>");
          response.setHeader("content-length", body.length);
          if (options.remote === "serves") return void response.end(body);
          return void response.write(body.subarray(0, 1));
        }
        desktopRequests.push(`${file} ${request.headers.range ?? "whole"}`);
        if (options.desktop === "refuses") return void response.writeHead(404).end();
        if (file === "SHA256SUMS") return void response.end(body);
        if (options.desktop === "corrupts") {
          return void response.end(Buffer.alloc(archive.length));
        }
        if (options.desktop === "drops-once" && !dropped) {
          dropped = true;
          response.setHeader("content-length", body.length);
          return void response.write(body.subarray(0, 100), () => request.socket.destroy());
        }
        const start = Number(/^bytes=(\d+)-$/u.exec(request.headers.range ?? "")?.[1] ?? 0);
        if (start > 0) {
          response.writeHead(206, {
            "content-range": `bytes ${start}-${body.length - 1}/${body.length}`,
          });
        }
        response.end(body.subarray(start));
      });
      yield* Effect.acquireRelease(
        Effect.callback<void>((resume) => {
          server.listen(0, "127.0.0.1", () => resume(Effect.void));
        }),
        () =>
          Effect.sync(() => {
            server.closeAllConnections();
            server.close();
          }),
      );
      const { port } = server.address() as NodeNet.AddressInfo;
      const runner = {
        archiveVersion: "1.2.3",
        archiveCacheDir: cacheDir,
        releaseBaseUrl: `http://127.0.0.1:${port}/n9`,
      };

      // A remote server outlives the ssh that launched it, so its process group ends with the test.
      const testScope = yield* Scope.Scope;
      const real = yield* ChildProcessSpawner.ChildProcessSpawner;
      let uploads = 0;
      const sharedConnections = new Set<string>();
      const ssh = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand") return yield* Effect.die("unexpected pipeline");
          const args = commandArgs(command);
          if (args.includes("-G")) return makeSuccessfulProcess("");
          const controlPath = args.find((arg) => arg.startsWith("ControlPath=")) ?? "";
          const authenticated =
            sharedConnections.has(controlPath) ||
            options.password === undefined ||
            command.options.env?.N9_SSH_AUTH_SECRET === options.password;
          if (!authenticated) {
            return yield* real.spawn(
              ChildProcess.make("sh", [
                "-c",
                "echo 'devbox: Permission denied (publickey,password).' >&2; exit 255",
              ]),
            );
          }
          if (isSharedConnection(args)) sharedConnections.add(controlPath);
          const forward = args[args.indexOf("-L") + 1]?.split(":") ?? [];
          if (args.includes("forward")) {
            yield* real
              .spawn(
                ChildProcess.make(process.execPath, [
                  "-e",
                  "const net=require('node:net');const [l,r]=process.argv.slice(1).map(Number);net.createServer((s)=>{const c=net.connect(r,'127.0.0.1');s.pipe(c).pipe(s);s.on('error',()=>c.destroy());c.on('error',()=>s.destroy())}).listen(l,'127.0.0.1')",
                  forward.at(-3) ?? "",
                  forward.at(-1) ?? "",
                ]),
              )
              .pipe(Effect.provideService(Scope.Scope, testScope));
            return makeSuccessfulProcess("");
          }
          const remoteCommand = args.slice(args.indexOf("--") + 2).join(" ");
          const uploading = remoteCommand.includes("/runtime/uploads");
          if (uploading) uploads += 1;
          const stdin = command.options.stdin;
          const input =
            typeof stdin === "object" && "stream" in stdin && Stream.isStream(stdin.stream)
              ? stdin.stream
              : Stream.empty;
          const cutAt = options.cutUploadAt;
          return yield* real
            .spawn(
              ChildProcess.make("/bin/sh", ["-c", remoteCommand], {
                env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, SHELL: `${bin}/bash` },
                stdin: {
                  stream:
                    uploading && cutAt !== undefined
                      ? input.pipe(
                          Stream.take(1),
                          Stream.map((chunk) => chunk.subarray(0, cutAt)),
                        )
                      : input,
                  endOnDone: true,
                },
              }),
            )
            .pipe(Effect.provideService(Scope.Scope, testScope));
        }),
      );
      let prompts = 0;
      const prompt = SshAuth.SshPasswordPrompt.of({
        isAvailable: true,
        request: () =>
          Effect.sync(() => {
            prompts += 1;
            return options.password ?? null;
          }),
      });
      const manager = yield* SshTunnel.SshEnvironmentManager.pipe(
        Effect.provide(
          yield* Layer.build(
            SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(runner) }),
          ),
        ),
      );
      const connect = (alias: string) =>
        Effect.gen(function* () {
          const target = { alias, hostname: alias, username: null, port: null };
          const stateDir = `${home}/.n9/ssh-launch/${yield* remoteStateKey(target)}`;
          yield* fs.makeDirectory(stateDir, { recursive: true });
          yield* fs.writeFileString(`${stateDir}/port`, `${yield* freeLoopbackPort}\n`);
          return yield* manager.ensureEnvironment(target);
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, ssh),
          Effect.provideService(SshAuth.SshPasswordPrompt, prompt),
        );
      const list = (path: string) => (NodeFS.existsSync(path) ? NodeFS.readdirSync(path) : []);
      return {
        connect,
        home,
        desktopRequests,
        uploads: () => uploads,
        prompts: () => prompts,
        installed: () => NodeFS.existsSync(`${home}/.n9/runtime/versions/1.2.3/.install-complete`),
        // Everything an install may leave behind besides the runtime itself.
        leftovers: () => [
          ...list(`${home}/.n9/runtime/uploads`),
          ...list(`${home}/.n9/runtime/versions`).filter((name) => name !== "1.2.3"),
        ],
        cached: () => list(cacheDir),
      };
    });

  const layerInstall = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    NetService.layer,
    FetchHttpClient.layer,
  );

  it.live.skipIf(windowsHost)("a host that can download the release installs it by itself", () =>
    Effect.gen(function* () {
      const install = yield* prepareInstall({ remote: "serves" });
      yield* install.connect("devbox");
      assert.isTrue(install.installed());
      assert.deepEqual(install.desktopRequests, []);
      assert.equal(install.uploads(), 0);
      assert.deepEqual(install.leftovers(), []);
    }).pipe(Effect.scoped, Effect.provide(layerInstall)),
  );

  it.live.skipIf(windowsHost)(
    "a host whose download stalls gets the archive from this machine with one password",
    () =>
      Effect.gen(function* () {
        const install = yield* prepareInstall({
          remote: "stalls",
          desktop: "drops-once",
          password: "hunter2",
        });
        yield* install.connect("devbox");
        assert.isTrue(install.installed());
        assert.equal(install.prompts(), 1);
        assert.deepEqual(install.desktopRequests, [
          "SHA256SUMS whole",
          "n9-1.2.3-linux-x64.tar.gz whole",
          "n9-1.2.3-linux-x64.tar.gz bytes=100-",
        ]);
        assert.deepEqual(install.leftovers(), []);
        assert.deepEqual(install.cached(), ["n9-1.2.3-linux-x64.tar.gz"]);
      }).pipe(Effect.scoped, Effect.provide(layerInstall)),
  );

  it.live.skipIf(windowsHost)(
    "a host behind a proxy block page gets the archive from this machine",
    () =>
      Effect.gen(function* () {
        const install = yield* prepareInstall({ remote: "block-page" });
        yield* install.connect("devbox");
        assert.isTrue(install.installed());
        assert.equal(install.uploads(), 1);
        assert.deepEqual(install.leftovers(), []);
      }).pipe(Effect.scoped, Effect.provide(layerInstall)),
  );

  it.live.skipIf(windowsHost)("two connections installing at once share one archive", () =>
    Effect.gen(function* () {
      const install = yield* prepareInstall({ remote: "refuses" });
      yield* Effect.all([install.connect("devbox"), install.connect("devbox-alias")], {
        concurrency: "unbounded",
      });
      assert.isTrue(install.installed());
      assert.equal(
        install.desktopRequests.filter((entry) => entry.startsWith("n9-1.2.3")).length,
        1,
      );
      assert.deepEqual(install.leftovers(), []);
    }).pipe(Effect.scoped, Effect.provide(layerInstall)),
  );

  for (const { name, options, message, uploads } of [
    {
      name: "neither side can download the release",
      options: { remote: "refuses", desktop: "refuses" },
      message: "Neither devbox nor this computer could download it from http://127.0.0.1:",
      uploads: 0,
    },
    {
      name: "the archive this machine downloaded fails its checksum",
      options: { remote: "refuses", desktop: "corrupts" },
      message: "does not match its published checksum",
      uploads: 0,
    },
    {
      name: "the upload is cut short",
      options: { remote: "refuses", cutUploadAt: 100 },
      message: "copying it there from this computer failed",
      uploads: 1,
    },
  ] as const) {
    it.live.skipIf(windowsHost)(`installs nothing and says why when ${name}`, () =>
      Effect.gen(function* () {
        const install = yield* prepareInstall(options);
        const error = yield* install.connect("devbox").pipe(Effect.flip);
        assert.include(error.message, "N9 1.2.3 could not be installed on devbox.");
        assert.include(error.message, message);
        assert.notInclude(error.message, "n9-archive-download-failed");
        assert.isFalse(install.installed());
        assert.equal(install.uploads(), uploads);
        assert.deepEqual(install.leftovers(), []);
        assert.isTrue(uploads > 0 || install.cached().length === 0);
      }).pipe(Effect.scoped, Effect.provide(layerInstall)),
    );
  }

  it.effect.skipIf(windowsHost)(
    "installs an uploaded archive only when its bytes match the digest",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "n9-upload-digest-" });
        const stem = "n9-1.2.3-linux-x64";
        const bin = NodePath.join(root, "bin");
        const uploads = NodePath.join(root, ".n9/runtime/uploads");
        for (const directory of [bin, uploads, NodePath.join(root, stem)]) {
          NodeFS.mkdirSync(directory, { recursive: true });
        }
        const executable = (path: string, body: string) =>
          NodeFS.writeFileSync(NodePath.join(root, path), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
        executable("bin/uname", 'case "$1" in -s) echo Linux ;; *) echo x86_64 ;; esac');
        executable(`${stem}/n9`, "echo installed");
        executable("run-n9.sh", SshTunnel.buildRemoteN9RunnerScript({ archiveVersion: "1.2.3" }));
        const tarball = NodePath.join(root, "archive.tar.gz");
        NodeChildProcess.execFileSync("tar", ["-czf", tarball, "-C", root, stem]);
        const archive = NodeFS.readFileSync(tarball);
        const sha256 = yield* (yield* Digest.Digest).digestHex(Digest.sha256, archive);
        const versions = NodePath.join(root, ".n9/runtime/versions");
        const run = (bytes: Uint8Array) => {
          NodeFS.rmSync(versions, { recursive: true, force: true });
          NodeFS.writeFileSync(NodePath.join(uploads, "upload-1"), bytes);
          const result = NodeChildProcess.spawnSync("sh", [NodePath.join(root, "run-n9.sh")], {
            encoding: "utf8",
            env: {
              HOME: root,
              PATH: `${bin}:/usr/bin:/bin`,
              N9_UPLOADED_ARCHIVE: "upload-1",
              N9_UPLOADED_ARCHIVE_SHA256: sha256,
            },
          });
          assert.deepEqual(NodeFS.readdirSync(uploads), []);
          return result;
        };
        assert.equal(run(archive).stdout, "installed\n");
        fc.assert(
          fc.property(
            fc.oneof(
              fc.nat(archive.length - 1).map((length) => archive.subarray(0, length)),
              fc.nat(archive.length - 1).map((index) => {
                const flipped = Uint8Array.from(archive);
                flipped[index] = (flipped[index] ?? 0) ^ 1;
                return flipped;
              }),
            ),
            (bytes) => {
              const result = run(bytes);
              assert.notEqual(result.status, 0);
              assert.include(result.stderr, "Checksum mismatch");
              assert.deepEqual(NodeFS.readdirSync(versions), []);
            },
          ),
          { numRuns: 15 },
        );
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("login profiles that take over the shell", () => {
  it.effect("run the script exactly once whatever the profile does", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "n9-ssh-profile-" });
      const runs = `${home}/runs`;
      yield* fs.writeFileString(
        `${home}/n9`,
        `#!/bin/sh\nif [ "$1" = --version ]; then echo 'n9 v${ARCHIVE.archiveVersion}'; exit 0; fi\necho run >>'${runs}'\necho '{"credential":"token"}'\n`,
      );
      yield* fs.chmod(`${home}/n9`, 0o755);
      const sshAsLoginShell = ChildProcessSpawner.make((command) => {
        const args = commandArgs(command);
        return spawner.spawn(
          ChildProcess.make("/bin/bash", ["-c", args.slice(args.indexOf("--") + 2).join(" ")], {
            stdin: command._tag === "StandardCommand" ? command.options.stdin : undefined,
            env: { HOME: home, SHELL: "/bin/bash", PATH: `${home}:/usr/bin:/bin` },
          }),
        );
      });
      for (const profile of [
        "",
        "echo 'Welcome {to: my} box'",
        "return 3",
        "exit 3",
        "exit 0",
        "exec /bin/sh",
        "exec /bin/cat >/dev/null",
        "read -r line",
      ]) {
        yield* fs.writeFileString(runs, "");
        yield* fs.writeFileString(`${home}/.bash_profile`, `PATH="${home}:$PATH"\n${profile}\n`);
        const { credential } = yield* SshTunnel.issueRemotePairingToken(
          { alias: "devbox", hostname: "devbox", username: null, port: null },
          undefined,
          ARCHIVE,
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, sshAsLoginShell));
        assert.equal(credential, "token", profile);
        assert.equal(yield* fs.readFileString(runs), "run\n", profile);
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("SSH launch during desktop update", () => {
  it.effect("archive launcher reuses the replacement without host Node", () =>
    Effect.gen(function* () {
      const script = yield* captureLauncherFor({ archiveVersion: "1.2.3" });
      const result = runLauncher(script, {
        archive: true,
        marker: { startedAt: 0, expiresAt: 60_000 },
        readyAt: 2_000,
      });
      assert.deepEqual(result.output, { remotePort: 4888, serverKind: "external" });
      assert.equal(result.now, 2_000);
      assert.isFalse(result.events.some((event) => event.startsWith("start ")));
    }),
  );

  it.effect("reuses a recorded managed server without runtime metadata or an update wait", () =>
    Effect.gen(function* () {
      const result = runLauncher(yield* captureLauncher, {
        marker: { startedAt: 0, expiresAt: 60_000 },
        recordedKind: "managed",
      });
      assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
      assert.equal(result.now, 0);
      assert.isFalse(result.events.some((event) => event.startsWith("kill ")));
      assert.isFalse(result.events.some((event) => event.startsWith("start ")));
    }),
  );

  it.effect("probes a managed server its runtime record names only once on reconnect", () =>
    Effect.gen(function* () {
      const result = runLauncher(yield* captureLauncher, {
        recordedKind: "managed",
        initialPort: 5999,
      });
      assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
      assert.lengthOf(
        result.events.filter((event) => event.startsWith("probe ")),
        1,
      );
    }),
  );

  it.effect(
    "starts a server instead of adopting a recorded external port nothing vouches for",
    () =>
      Effect.gen(function* () {
        // No runtime record names the port, so whatever answers there may be another account's.
        const result = runLauncher(yield* captureLauncher, { recordedKind: "external" });
        assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
        assert.isTrue(result.events.some((event) => event.startsWith("start ")));
      }),
  );

  it.effect.each([
    ["exited but unreaped", { stat: "Z" }],
    // Root can signal any account's process, so kill -0 alone proves nothing there.
    ["run by another account", { uid: 4_242_424 }],
  ] as const)(
    "starts a server instead of trusting a runtime record whose server is %s",
    ([, recordedServer]) =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, {
          recordedKind: "external",
          initialPort: 5999,
          recordedServer,
        });
        assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
        assert.isTrue(result.events.some((event) => event.startsWith("start ")));
      }),
  );

  // Root passes kill -0 for any PID, so a recycled PID with a matching command line is not enough.
  // A setuid program another account started keeps that account as its real uid.
  it.effect.each([
    ["runs", { uid: 4_242_424 }],
    ["started through a setuid program", { ruid: 4_242_424 }],
  ] as const)(
    "starts a server instead of trusting a managed record whose PID another account %s",
    ([, recordedServer]) =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, {
          recordedKind: "managed",
          recordedServer,
        });
        assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
        assert.isTrue(result.events.some((event) => event.startsWith("start ")));
      }),
  );

  it.effect.skipIf(!NodeFS.existsSync("/proc/self/status"))(
    "checks a runtime record's server through /proc where ps has no -p",
    () =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, {
          recordedKind: "external",
          initialPort: 5999,
          psWithoutPid: true,
        });
        assert.deepEqual(result.output, { remotePort: 5999, serverKind: "external" });
        assert.isFalse(result.events.some((event) => event.startsWith("start ")));
      }),
  );

  it.effect("keeps a recorded external port while the runtime record names it", () =>
    Effect.gen(function* () {
      const result = runLauncher(yield* captureLauncher, {
        recordedKind: "external",
        initialPort: 5999,
      });
      assert.deepEqual(result.output, { remotePort: 5999, serverKind: "external" });
      assert.isFalse(result.events.some((event) => event.startsWith("start ")));
    }),
  );

  it.effect("does not contend for the launch lock while the SSH script is incomplete", () =>
    Effect.gen(function* () {
      const script = yield* captureLauncher;
      // Stop inside the last conditional so even an incremental shell reports a syntax error.
      const end = script.lastIndexOf("\nfi\n");
      assert.isAbove(end, 0);
      const result = runLauncher(script.slice(0, end), {
        launchLocks: { lock: `${process.pid}\n`, releaseAt: 1_000 },
        allowFailure: true,
      });
      assert.equal(result.now, 0);
      assert.notEqual(result.status, 0);
    }),
  );

  it.effect("exits after reporting readiness without reading another command from SSH", () =>
    Effect.gen(function* () {
      // A sentinel after the script makes an extra read fail without a wall-clock timeout.
      const result = runLauncher(`${yield* captureLauncher}\nexit 86\n`, { allowFailure: true });
      assert.equal(result.status, 0);
      assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
    }),
  );

  it.effect("recovers once a full disk that broke the launch lock's owner writes frees up", () =>
    Effect.gen(function* () {
      const result = runLauncher(yield* captureLauncher, {
        lockWritesFailUntil: 5_000,
        allowFailure: true,
      });
      assert.equal(result.stderr, "");
      assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
    }),
  );

  it.effect("starts immediately without a marker", () =>
    Effect.gen(function* () {
      const result = runLauncher(yield* captureLauncher, {});
      assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
      assert.equal(result.now, 0);
      assert.equal(result.events.filter((event) => event.startsWith("start ")).length, 1);
      assert.equal(result.events.filter((event) => event.startsWith("marker ")).length, 1);
      assert.equal(result.events.filter((event) => event.startsWith("runtime ")).length, 1);
    }),
  );

  it.effect.each([
    ["dead owner", "99999999\n", 0],
    ["empty file", "", 4_000],
  ] as const)(
    "fails fast without deleting an abandoned recovery lock (%s)",
    ([, breakLock, expectedNow]) =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, {
          launchLocks: { lock: "99999999\n", breakLock },
          allowFailure: true,
        });
        assert.equal(result.status, 1);
        assert.equal(result.now, expectedNow);
        assert.isTrue(result.breakLockExists);
        assert.include(result.stderr, "An N9 server launch stopped while recovering");
        assert.include(result.stderr, ".launch.lock.break");
      }),
  );

  it.effect("takes over the lock of a launch that was killed and never reaped", () =>
    Effect.gen(function* () {
      const result = runLauncher(yield* captureLauncher, {
        launchLocks: { lock: `${process.pid}\n` },
        recordedServer: { stat: "Zs" },
      });
      assert.equal(result.now, 0);
      assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
    }),
  );

  it.effect("waits for a live recovery lock instead of failing fast", () =>
    Effect.gen(function* () {
      const result = runLauncher(yield* captureLauncher, {
        launchLocks: { lock: "99999999\n", breakLock: `${process.pid}\n`, releaseAt: 2_000 },
      });
      assert.equal(result.now, 2_000);
      assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
    }),
  );
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("remote stop script", () => {
  // In a container whose PID 1 never reaps orphans (`sshd && exec sleep infinity`),
  // a stopped server stays a zombie, and kill -0 still accepts its PID.
  it.live("disconnecting stops a managed server whose exit is never reaped", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "n9-stop-zombie-" });
      const home = `${root}/home`;
      const target = { alias: "devbox", hostname: "devbox", username: null, port: null } as const;
      const stateDir = `${home}/.n9/ssh-launch/${yield* remoteStateKey(target)}`;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      // The shell starts the server, then becomes a sleep that never waits for it.
      const parent = yield* realSpawner.spawn(
        ChildProcess.make("/bin/sh", [
          "-c",
          `"$0" -e 'setInterval(() => {}, 1000)' serve --host 127.0.0.1 --port 5999 & echo $!; exec sleep 30`,
          process.execPath,
        ]),
      );
      const serverPid = Number(
        Option.getOrThrow(
          yield* parent.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead),
        ),
      );
      yield* fs.writeFileString(`${stateDir}/pid`, `${serverPid}\n`);
      yield* fs.writeFileString(`${stateDir}/port`, "5999\n");
      yield* fs.writeFileString(`${stateDir}/managed`, "managed\n");
      const sshAsLocalShell = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand" || command.command !== "ssh") {
          return realSpawner.spawn(command);
        }
        if (command.args.includes("-G")) return Effect.succeed(makeSuccessfulProcess(""));
        const [remote = "sh", ...remoteArgs] = command.args.slice(command.args.indexOf("--") + 2);
        return realSpawner.spawn(
          ChildProcess.make(remote as string, remoteArgs, {
            ...command.options,
            env: { PATH: process.env.PATH ?? "", HOME: home },
            extendEnv: false,
          }),
        );
      });
      const layer = Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, sshAsLocalShell),
        Layer.succeed(HttpClient.HttpClient, testHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );

      yield* Effect.flatMap(SshTunnel.SshEnvironmentManager, (manager) =>
        manager.disconnectEnvironment(target),
      ).pipe(Effect.provide(layer));
      assert.isFalse(yield* fs.exists(`${stateDir}/pid`), "the stopped server is still on record");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("release archive throughput guard", () => {
  it("keeps sustained transfers at or above 50 KB/s alive", () => {
    const minBps = ReleaseArchive.MIN_DOWNLOAD_BYTES_PER_SECOND;
    fc.assert(
      fc.property(
        fc.integer({ min: 100, max: 2_000 }),
        fc.integer({ min: minBps, max: minBps * 10 }),
        fc.array(fc.integer({ min: 0, max: 64 * 1024 }), { minLength: 25, maxLength: 60 }),
        (intervalMs, bytesPerSecond, extraBytes) => {
          const tracker = ReleaseArchive.createDownloadThroughputTracker(0);
          const baseChunk = Math.ceil((bytesPerSecond * intervalMs) / 1000);
          for (let i = 0; i < extraBytes.length; i += 1) {
            const check = tracker.record((i + 1) * intervalMs, baseChunk + extraBytes[i]!);
            assert.isTrue(check.ok);
          }
        },
      ),
    );
  });

  it("trips within [20s, 20s + chunkInterval] when sustained speed stays below 50 KB/s", () => {
    const windowMs = ReleaseArchive.SLOW_DOWNLOAD_WINDOW_MS;
    const minBps = ReleaseArchive.MIN_DOWNLOAD_BYTES_PER_SECOND;
    fc.assert(
      fc.property(
        fc.integer({ min: 100, max: 2_000 }),
        fc.double({ min: 0.01, max: 0.99, noNaN: true }),
        (intervalMs, fractionOfSafeSlowRate) => {
          const safeSlowBps = Math.floor((minBps * windowMs) / (windowMs + intervalMs));
          const chunkBytes = Math.floor((safeSlowBps * fractionOfSafeSlowRate * intervalMs) / 1000);
          const tracker = ReleaseArchive.createDownloadThroughputTracker(0);
          let trippedAt: number | null = null;
          const limit = Math.ceil((windowMs + intervalMs * 2) / intervalMs);
          for (let i = 1; i <= limit; i += 1) {
            const nowMs = i * intervalMs;
            const check = tracker.record(nowMs, chunkBytes);
            if (!check.ok) {
              trippedAt = nowMs;
              assert.isBelow(check.bytesPerSecond, minBps);
              assert.isFalse(check.progressed);
              break;
            }
          }
          assert.isNotNull(trippedAt);
          assert.isAtLeast(trippedAt!, windowMs);
          assert.isAtMost(trippedAt!, windowMs + intervalMs);
        },
      ),
    );
  });

  it("trips at exactly 20s for any sub-threshold rate on intervals dividing 20s", () => {
    const windowMs = ReleaseArchive.SLOW_DOWNLOAD_WINDOW_MS;
    const minBps = ReleaseArchive.MIN_DOWNLOAD_BYTES_PER_SECOND;
    fc.assert(
      fc.property(
        fc.constantFrom(200, 250, 500, 1_000, 2_000, 4_000, 5_000),
        fc.integer({ min: 1, max: minBps - 1 }),
        (intervalMs, bytesPerSecond) => {
          const chunkBytes = Math.floor((bytesPerSecond * intervalMs) / 1000);
          const tracker = ReleaseArchive.createDownloadThroughputTracker(0);
          let trippedAt: number | null = null;
          for (let nowMs = intervalMs; nowMs <= windowMs; nowMs += intervalMs) {
            const check = tracker.record(nowMs, chunkBytes);
            if (!check.ok) {
              trippedAt = nowMs;
              assert.isBelow(check.bytesPerSecond, minBps);
              assert.isFalse(check.progressed);
              break;
            }
          }
          assert.equal(trippedAt, windowMs);
        },
      ),
    );
  });

  it("handles out-of-order timestamps without negative elapsed times", () => {
    const tracker = ReleaseArchive.createDownloadThroughputTracker(1_000);
    assert.isTrue(tracker.record(500, 10).ok);
    const failed = tracker.record(21_000, 10);
    assert.isFalse(failed.ok);
    if (!failed.ok) {
      assert.equal(failed.elapsedMs, ReleaseArchive.SLOW_DOWNLOAD_WINDOW_MS);
      assert.isAtLeast(failed.bytesPerSecond, 0);
      assert.isFalse(failed.progressed);
    }
  });

  const makePacedChunkStream = (chunkBytes: number, intervalMs: number, count: number) =>
    Stream.fromIterable(Array.from({ length: count }, () => new Uint8Array(chunkBytes))).pipe(
      Stream.mapEffect((chunk) => Effect.sleep(Duration.millis(intervalMs)).pipe(Effect.as(chunk))),
    );

  it.effect("fails a trickling 20 KB/s download stream at 20s without retrying", () =>
    Effect.gen(function* () {
      const fiber = yield* makePacedChunkStream(20 * 1024, 1_000, 120).pipe(
        ReleaseArchive.guardDownloadThroughput,
        Stream.runDrain,
        Effect.flip,
        Effect.forkChild,
      );
      yield* TestClock.adjust(Duration.seconds(19));
      assert.isUndefined(fiber.pollUnsafe());
      yield* TestClock.adjust(Duration.seconds(1));
      const error = yield* Fiber.join(fiber);
      assert.equal(error._tag, "ReleaseArchiveError");
      assert.isFalse(error.retryable);
      assert.include(error.message, "50 KB/s");
      assert.include(error.message, "20.0 KB/s");
      assert.include(error.message, "proxy");
      assert.include(error.message, "N9_RELEASE_BASE_URL");
    }),
  );

  it.effect(
    "marks a burst-then-crawl stream retryable so HTTP Range preserves prior progress",
    () =>
      Effect.gen(function* () {
        const burst = Stream.make(new Uint8Array(2 * 1024 * 1024));
        const crawl = makePacedChunkStream(20 * 1024, 1_000, 40);
        const fiber = yield* burst.pipe(
          Stream.concat(crawl),
          ReleaseArchive.guardDownloadThroughput,
          Stream.runDrain,
          Effect.flip,
          Effect.forkChild,
        );
        yield* TestClock.adjust(Duration.seconds(20));
        assert.isUndefined(fiber.pollUnsafe());
        yield* TestClock.adjust(Duration.seconds(1));
        const error = yield* Fiber.join(fiber);
        assert.equal(error._tag, "ReleaseArchiveError");
        assert.isTrue(error.retryable);
        assert.isAtLeast(yield* Clock.currentTimeMillis, 21_000);
      }),
  );

  it.effect("allows a sustained 60 KB/s download stream to finish past 20s", () =>
    Effect.gen(function* () {
      const fiber = yield* makePacedChunkStream(60 * 1024, 1_000, 25).pipe(
        ReleaseArchive.guardDownloadThroughput,
        Stream.runFold(
          () => 0,
          (total, chunk) => total + chunk.byteLength,
        ),
        Effect.forkChild,
      );
      yield* TestClock.adjust(Duration.seconds(25));
      assert.equal(yield* Fiber.join(fiber), 25 * 60 * 1024);
    }),
  );
});
