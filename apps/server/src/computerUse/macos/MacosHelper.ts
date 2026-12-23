// 职责：定位 macOS 助手应用（N9 Computer Use.app）及其可执行文件。
// 边界：只读文件系统，不启动任何进程；顺序为环境变量覆盖、桌面应用资源目录、开发构建产物。
// 不变量：只有开发构建才声明 selfResponsible，打包助手的系统权限归属由其签名身份决定。
import { ComputerUseError } from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const APP_NAME = "N9 Computer Use.app";
const EXECUTABLE_NAME = "n9-computer-use-macos";
// macOS 13.4, the helper's LSMinimumSystemVersion.
const OLDEST_SUPPORTED_DARWIN = { major: 22, minor: 5 };

export interface MacosHelper {
  readonly appPath: string;
  readonly executablePath: string;
  /** Makes macOS judge permissions for the helper itself instead of whatever started the server. */
  readonly selfResponsible: boolean;
}

const unavailable = (reason: string) =>
  new ComputerUseError({ code: "unsupported_capability", reason });

export const resolve = Effect.fn("computerUse.macos.resolveHelper")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const serverExecutable = yield* HostProcess.ExecutablePath;
  const kernelRelease = yield* HostProcess.KernelRelease;

  // An unreadable version must not disable the feature; an old macOS must.
  const [major = Number.NaN, minor = Number.NaN] = kernelRelease.split(".").map(Number);
  const oldest = OLDEST_SUPPORTED_DARWIN;
  if (major < oldest.major || (major === oldest.major && minor < oldest.minor)) {
    return yield* unavailable("Computer use needs macOS 13.4 or newer.");
  }

  const override = environment.N9CODE_COMPUTER_USE_HELPER_APP;
  const development = [
    path.resolve(import.meta.dirname, "../../../../../native"),
    path.resolve(import.meta.dirname, "../../../native"),
  ].map((directory) => path.join(directory, "computer-use-macos/.build/release", APP_NAME));
  const candidates = [
    ...(override ? [override] : []),
    // The desktop app runs the server with its own executable, Contents/MacOS/<name>.
    path.resolve(path.dirname(serverExecutable), "../Resources/computer-use", APP_NAME),
    // The packaged server is Resources/server.asar/apps/server/dist.
    path.resolve(import.meta.dirname, "../../../../computer-use", APP_NAME),
    ...development,
  ];

  for (const appPath of candidates) {
    const executablePath = path.join(appPath, "Contents/MacOS", EXECUTABLE_NAME);
    const exists = yield* fileSystem.exists(executablePath).pipe(Effect.orElseSucceed(() => false));
    if (exists) {
      const helper: MacosHelper = {
        appPath,
        executablePath,
        selfResponsible: development.includes(appPath),
      };
      return helper;
    }
  }
  return yield* unavailable("Computer use on macOS needs the N9 desktop app.");
});
