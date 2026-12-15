// 初始化浏览器启动环境和本地时段插画。
// 仅在 DOM 入口注册时钟，热更新时清理监听。
// React 异步加载失败仍交给原有启动错误页处理。
import { startBrandSky } from "../../../assets/prod/n9-sky";
import { showBootError } from "./lib/bootError";
import { chunkLoadState, handleChunkLoadErrors } from "./lib/chunkReloadGuard";

handleChunkLoadErrors();
const stopBrandSky = startBrandSky("/n9-motion.svg");
import.meta.hot?.dispose(stopBrandSky);

// Safari has no Symbol.dispose, so a lowered `using` finds no disposer there and throws.
for (const name of ["dispose", "asyncDispose"] as const) {
  if (!(name in Symbol)) {
    Object.defineProperty(Symbol, name, { value: Symbol.for(`Symbol.${name}`) });
  }
}

// Shared dev chunks need the React refresh preamble first. Catch failures before React mounts.
export const boot = import("./main")
  .then(({ startup }) => startup)
  .catch((error: unknown) => {
    if (!chunkLoadState.reloadScheduled) showBootError(error);
  });
