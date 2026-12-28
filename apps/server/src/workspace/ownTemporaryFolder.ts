// 职责：给一个 Agent 进程建它自己的空目录，用完只在仍为空时删除。
// 边界：放系统临时目录，不放 N9 数据目录或仓库里，免得 Agent 向上找到别的配置。
// 不变量：每个进程一个，不得复用——上一个进程留下的配置会被下一个加载；非空就留着，里面可能是用户要的文件。
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

export const removeIfEmpty = Effect.fn("ownTemporaryFolder.removeIfEmpty")(function* (
  folder: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem.readDirectory(folder).pipe(
    Effect.flatMap((entries) =>
      entries.length === 0
        ? fileSystem.remove(folder, { recursive: true })
        : Effect.logWarning("An agent left files in its temporary folder, so it was kept.", {
            folder,
          }),
    ),
    Effect.ignore({ log: "Warn" }),
  );
});

export const makeOwnTemporaryFolder = (prefix: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.makeTempDirectory({ prefix }));
