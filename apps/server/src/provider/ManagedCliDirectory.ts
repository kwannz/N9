// 职责：维护 N9 自管 CLI 目录 `<baseDir>/tools/bin`，写入桌面端随包 Pi 的启动脚本。
// 边界与依赖：只处理启动脚本与环境变量；下载与校验归 npmCliInstall，PATH 拼接归 vendorCliInstall。
// 核心不变量：该目录在 PATH 末尾，用户自己的 CLI 永远优先；任何失败只记日志，绝不阻塞启动。
import * as HostProcess from "@n9tools/shared/HostProcess";
import {
  BUNDLED_PI_ARCHIVE,
  BUNDLED_PI_DIRECTORY,
  BUNDLED_PI_ENTRY,
  BUNDLED_PI_ENTRY_ENV,
  BUNDLED_PI_STANDALONE_ENTRY,
  BUNDLED_PI_SUBCOMMAND,
  MANAGED_CLI_DIRECTORY_ENV,
} from "@n9tools/shared/vendorCliInstall";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- win32 launcher generation needs path.win32 semantics on any host OS.
import * as NodePath from "node:path";
import * as NodeSea from "node:sea";

export const BUNDLED_PI_EXECUTABLE_ENV = "N9CODE_BUNDLED_PI_EXECUTABLE";

/** Where this package keeps its files: Electron's resources, or the folder of the `n9` executable. */
export const bundledResourcesPath = Effect.gen(function* () {
  const path = yield* Path.Path;
  const electron = (process as { readonly resourcesPath?: string }).resourcesPath;
  if (electron !== undefined) return electron;
  return NodeSea.isSea() ? path.dirname(yield* HostProcess.ExecutablePath) : undefined;
});

export const managedCliDirectory = (path: Path.Path, baseDir: string) =>
  path.join(baseDir, "tools", "bin");

const shellWord = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
/** cmd.exe expands `%` even inside quotes; Windows paths cannot contain `"`. */
const escapeCmd = (value: string) => value.replaceAll("%", "%%");
const cmdWord = (value: string) => `"${escapeCmd(value)}"`;

/** Runs the bundled Pi with the desktop app's own Electron binary or the standalone `n9`. */
function renderBundledPiLauncher(input: {
  readonly platform: NodeJS.Platform;
  readonly directory: string;
  readonly executable: string;
  readonly entry: string;
  readonly standalone: boolean;
}): string {
  const subcommand = input.standalone ? `${BUNDLED_PI_SUBCOMMAND} ` : "";
  if (input.platform === "win32") {
    const relativeExecutable = NodePath.win32.relative(input.directory, input.executable);
    const relativeEntry = NodePath.win32.relative(input.directory, input.entry);
    const useRelative =
      relativeExecutable.length > 0 &&
      relativeEntry.length > 0 &&
      !NodePath.win32.isAbsolute(relativeExecutable) &&
      !NodePath.win32.isAbsolute(relativeEntry);
    const fallbackExecutable = useRelative
      ? `"%~dp0${escapeCmd(relativeExecutable)}"`
      : cmdWord(input.executable);
    const fallbackEntry = useRelative ? `"%~dp0${escapeCmd(relativeEntry)}"` : cmdWord(input.entry);
    // GUI children pass UTF-16 env vars without a console; chcp is only for non-ASCII external fallback.
    const utf8 = /[^\x20-\x7e]/u.test(fallbackExecutable + fallbackEntry);
    return [
      "@echo off",
      "setlocal EnableExtensions DisableDelayedExpansion",
      'set "ELECTRON_RUN_AS_NODE=1"',
      `if not defined ${BUNDLED_PI_EXECUTABLE_ENV} goto :fallback`,
      `if not defined ${BUNDLED_PI_ENTRY_ENV} goto :fallback`,
      `if not exist "%${BUNDLED_PI_EXECUTABLE_ENV}%" goto :fallback`,
      `if not exist "%${BUNDLED_PI_ENTRY_ENV}%" goto :fallback`,
      `"%${BUNDLED_PI_EXECUTABLE_ENV}%" ${subcommand}"%${BUNDLED_PI_ENTRY_ENV}%" %*`,
      "exit /b %ERRORLEVEL%",
      ":fallback",
      ...(utf8
        ? [
            'set "n9_cp="',
            'for /f "tokens=2 delims=:." %%c in (\'chcp 2^>nul\') do set "n9_cp=%%c"',
            "if defined n9_cp chcp 65001 >nul 2>nul",
            `${fallbackExecutable} ${subcommand}${fallbackEntry} %*`,
            'set "n9_rc=%ERRORLEVEL%"',
            "if defined n9_cp chcp %n9_cp% >nul 2>nul",
            "exit /b %n9_rc%",
          ]
        : [`${fallbackExecutable} ${subcommand}${fallbackEntry} %*`, "exit /b %ERRORLEVEL%"]),
      "",
    ].join("\r\n");
  }
  return `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${shellWord(input.executable)} ${subcommand}${shellWord(input.entry)} "$@"\n`;
}

/**
 * Points providers at the folder and refreshes the bundled Pi launcher in it. An AppImage mounts at
 * a new path every run and a server without the app has no Pi, so every start rewrites or removes it.
 */
export const prepare = Effect.fn("ManagedCliDirectory.prepare")(function* (input: {
  readonly baseDir: string;
  /** Undefined for a server run from source or npm, which has no packaged files beside it. */
  readonly resourcesPath: string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const executable = yield* HostProcess.ExecutablePath;
  const environment = yield* HostProcess.Environment;
  const directory = managedCliDirectory(path, input.baseDir);
  environment[MANAGED_CLI_DIRECTORY_ENV] = directory;

  const launcher = path.join(directory, platform === "win32" ? "pi.cmd" : "pi");
  yield* Effect.gen(function* () {
    let entry: string | undefined;
    let standalone = false;
    for (const [folder, file] of [
      [BUNDLED_PI_ARCHIVE, BUNDLED_PI_ENTRY],
      [BUNDLED_PI_DIRECTORY, BUNDLED_PI_STANDALONE_ENTRY],
    ] as const) {
      if (!input.resourcesPath || entry !== undefined) continue;
      const candidate = path.join(input.resourcesPath, folder, file);
      // Not the archive itself: Electron's fs.access reports ENOENT for an asar's root.
      if (!(yield* fs.exists(candidate))) continue;
      entry = candidate;
      standalone = folder === BUNDLED_PI_DIRECTORY;
    }
    if (entry === undefined) {
      delete environment[BUNDLED_PI_EXECUTABLE_ENV];
      delete environment[BUNDLED_PI_ENTRY_ENV];
      yield* fs.remove(launcher, { force: true });
      return;
    }
    environment[BUNDLED_PI_EXECUTABLE_ENV] = executable;
    environment[BUNDLED_PI_ENTRY_ENV] = entry;
    const content = renderBundledPiLauncher({
      platform,
      directory,
      executable,
      entry,
      standalone,
    });
    const current = yield* fs.readFileString(launcher).pipe(Effect.orElseSucceed(() => null));
    if (current === content) return;
    yield* fs.makeDirectory(directory, { recursive: true });
    const staged = yield* fs.makeTempDirectoryScoped({ directory, prefix: ".pi-" });
    const file = path.join(staged, "pi");
    yield* fs.writeFileString(file, content, { mode: 0o755 });
    yield* fs.rename(file, launcher);
  }).pipe(
    Effect.scoped,
    Effect.catch((cause) =>
      Effect.logWarning("Could not prepare the bundled Pi launcher.", { cause }),
    ),
  );
});
