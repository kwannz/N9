// 职责：解析默认数据目录：新装用 ~/.n9，改名前的安装继续用原地的 ~/.t4。
// 边界：只经 Effect FileSystem 判断目录是否存在；服务端、CLI、桌面后端与 sudo 场景共用同一条规则；显式 --base-dir/N9_HOME 不走这里。
// 不变量：从不复制、移动或修改 ~/.t4——正在运行的旧进程可能还在写它，复制会得到不一致的 SQLite 快照；~/.n9 一旦存在就永远优先。

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export const N9_HOME_DIRNAME = ".n9";
export const LEGACY_HOME_DIRNAME = ".t4";

/** Pure rule shared with the desktop shell, which resolves its home synchronously. */
export function pickN9Home(input: {
  readonly n9Home: string;
  readonly legacyHome: string;
  readonly n9Exists: boolean;
  readonly legacyExists: boolean;
}): string {
  return !input.n9Exists && input.legacyExists ? input.legacyHome : input.n9Home;
}

export const resolveDefaultN9Home = Effect.fn("n9Home.resolveDefaultN9Home")(function* (input: {
  readonly homeDirectory: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const n9Home = path.join(input.homeDirectory, N9_HOME_DIRNAME);
  const legacyHome = path.join(input.homeDirectory, LEGACY_HOME_DIRNAME);
  const exists = (dir: string) => fs.exists(dir).pipe(Effect.orElseSucceed(() => false));
  return pickN9Home({
    n9Home,
    legacyHome,
    n9Exists: yield* exists(n9Home),
    legacyExists: yield* exists(legacyHome),
  });
});
