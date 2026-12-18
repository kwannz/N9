// 职责：解析默认数据目录 ~/.n9。
// 边界：服务端、CLI、桌面后端与 sudo 场景共用同一条规则；显式 --base-dir/N9_HOME 不走这里。

import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

export const N9_HOME_DIRNAME = ".n9";

export const resolveDefaultN9Home = Effect.fn("n9Home.resolveDefaultN9Home")(function* (input: {
  readonly homeDirectory: string;
}) {
  const path = yield* Path.Path;
  return path.join(input.homeDirectory, N9_HOME_DIRNAME);
});
