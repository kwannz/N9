// 职责：把 Linux 或 Windows 的 computer use 运行时脚本放进安装包，桌面应用与独立 CLI 共用。
// 边界：只复制 native/ 下的单个脚本；macOS 助手由 apps/desktop/scripts/build-computer-use.mjs 构建。
// 不变量：目录结构与服务端的查找路径一致；逐字节复制，保留 runtime.ps1 的 UTF-8 BOM。
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export const stageComputerUseScript = Effect.fn("stageComputerUseScript")(function* (input: {
  readonly repoRoot: string;
  readonly resourcesDir: string;
  readonly platform: "linux" | "win";
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const script =
    input.platform === "linux"
      ? "computer-use-linux/runtime.py"
      : "computer-use-windows/runtime.ps1";
  const target = path.join(input.resourcesDir, "computer-use", script);
  yield* fs.makeDirectory(path.dirname(target), { recursive: true });
  yield* fs.copyFile(path.join(input.repoRoot, "native", script), target);
});
