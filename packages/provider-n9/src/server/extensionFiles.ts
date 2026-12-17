// 职责：把构建期打包的 N9 Harness 扩展物化到实例隔离目录，供 Pi 以 --extension 加载。
// 边界：只写 agentDir 下固定文件名的 .mjs 产物；内容来自 harnessExtensions.generated.ts。
// 不变量：同名文件内容与构建产物逐字节一致时才复用，否则重写；返回顺序即 Pi 加载顺序。
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { PI_HARNESS_EXTENSION_BUNDLES } from "../extension/harnessExtensions.generated.ts";

export const writeHarnessExtensions = Effect.fn("writeHarnessExtensions")(function* (
  agentDir: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem
    .makeDirectory(agentDir, { recursive: true })
    .pipe(Effect.orElseSucceed(() => undefined));
  const paths: Array<string> = [];
  for (const { name, source } of PI_HARNESS_EXTENSION_BUNDLES) {
    const file = path.join(agentDir, name);
    const current = yield* fileSystem.readFileString(file).pipe(Effect.option);
    if (Option.isNone(current) || current.value !== source) {
      yield* fileSystem.writeFileString(file, source);
    }
    paths.push(file);
  }
  return paths;
});
