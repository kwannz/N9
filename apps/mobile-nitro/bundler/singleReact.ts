// 职责：让包里只有应用自己的一份 React，并让共享包里编译过的 hook 找到 react/compiler-runtime。
// 边界：只改 react 及其子路径的解析；nitro-ui-renderer 固定依赖另一个补丁版本，client-runtime 按设计不依赖 react。
// 不变量：始终从应用自己的入口解析；出现第二份 React 时，所有 hook 都会在启动时失败。
interface PluginContext {
  readonly resolve: (
    source: string,
    importer: string,
    options: { readonly skipSelf: boolean },
  ) => Promise<unknown>;
}

const REACT = /^react(?:\/|$)/;
const APP_ENTRY = decodeURIComponent(new URL("../src/index.tsx", import.meta.url).pathname);

export default function singleReact() {
  return {
    name: "n9-single-react",
    resolveId(this: PluginContext, source: string) {
      return REACT.test(source) ? this.resolve(source, APP_ENTRY, { skipSelf: true }) : null;
    },
  };
}
