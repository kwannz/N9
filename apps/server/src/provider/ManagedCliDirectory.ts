// 职责：维护 N9 自管 CLI 目录 `<baseDir>/tools/bin`，写入桌面端随包 Pi 的启动脚本。
// 边界与依赖：只处理启动脚本与环境变量；下载与校验归 npmCliInstall，PATH 拼接归 vendorCliInstall。
// 核心不变量：该目录在 PATH 末尾，用户自己的 CLI 永远优先；任何失败只记日志，绝不阻塞启动。
import * as HostProcess from "@n9tools/shared/HostProcess";
import {
  BUNDLED_PI_ARCHIVE,
  BUNDLED_PI_ENTRY,
  MANAGED_CLI_DIRECTORY_ENV,
} from "@n9tools/shared/vendorCliInstall";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export const managedCliDirectory = (path: Path.Path, baseDir: string) =>
  path.join(baseDir, "tools", "bin");

const shellWord = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
/** cmd.exe expands `%` even inside quotes; Windows paths cannot contain `"`. */
const cmdWord = (value: string) => `"${value.replaceAll("%", "%%")}"`;

/** Runs the bundled Pi with the desktop app's own Electron binary, which acts as Node here. */
function renderBundledPiLauncher(input: {
  readonly platform: NodeJS.Platform;
  readonly executable: string;
  readonly entry: string;
}): string {
  if (input.platform === "win32") {
    // cmd.exe reads the script in the console codepage, so a non-ASCII install path needs UTF-8.
    const utf8 = /[^\x20-\x7e]/u.test(input.executable + input.entry);
    return [
      "@echo off",
      "setlocal EnableExtensions DisableDelayedExpansion",
      ...(utf8
        ? [
            `for /f "tokens=2 delims=:." %%c in ('chcp') do set "n9_codepage=%%c"`,
            "chcp 65001 >nul",
          ]
        : []),
      'set "ELECTRON_RUN_AS_NODE=1"',
      `${cmdWord(input.executable)} ${cmdWord(input.entry)} %*`,
      'set "n9_exit=%ERRORLEVEL%"',
      ...(utf8 ? ["chcp %n9_codepage% >nul"] : []),
      "exit /b %n9_exit%",
      "",
    ].join("\r\n");
  }
  return `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${shellWord(input.executable)} ${shellWord(input.entry)} "$@"\n`;
}

/**
 * Points providers at the folder and refreshes the bundled Pi launcher in it. An AppImage mounts at
 * a new path every run and a server without the app has no Pi, so every start rewrites or removes it.
 */
export const prepare = Effect.fn("ManagedCliDirectory.prepare")(function* (input: {
  readonly baseDir: string;
  /** Electron's resources folder; undefined for a server that Electron does not run. */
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
    const archive = input.resourcesPath && path.join(input.resourcesPath, BUNDLED_PI_ARCHIVE);
    if (!archive || !(yield* fs.exists(archive))) {
      yield* fs.remove(launcher, { force: true });
      return;
    }
    const content = renderBundledPiLauncher({
      platform,
      executable,
      entry: path.join(archive, BUNDLED_PI_ENTRY),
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
