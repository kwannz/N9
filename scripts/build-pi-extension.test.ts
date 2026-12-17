// 职责：守护 Pi Harness 扩展的打包边界：入口可带 harness-core 源码，但不得内联第三方包。
// 边界：在 test 进程内调用构建脚本的打包函数，不落盘；esbuild 只读仓库源码。
// 不变量：permissions 入口的 N9 常量以内联字面量出现，产物无 `// node_modules/` 标记。

import { describe, expect, it } from "vite-plus/test";

import { PI_HARNESS_EXTENSION_BUNDLES } from "../packages/provider-n9/src/extension/harnessExtensions.generated.ts";

import { bundleHarnessExtension } from "./build-pi-extension.ts";

describe("Pi harness extension bundling", () => {
  it("inlines the permissions constant instead of the third-party server graph", async () => {
    const bundle = await bundleHarnessExtension(
      "packages/provider-n9/src/extension/permissions.ts",
    );
    expect(bundle).toContain("__n9HarnessPermissionsActive");
    expect(bundle).not.toMatch(/^\/\/ node_modules\//mu);
    expect(bundle).not.toMatch(/^import .*@n9tools\//mu);
    expect(bundle.length).toBeLessThan(100_000);
  });

  it("commits harness bundles without inlined third-party packages", () => {
    for (const bundle of PI_HARNESS_EXTENSION_BUNDLES) {
      expect(bundle.source, bundle.name).not.toMatch(/^\/\/ node_modules\//mu);
      expect(bundle.source.length, bundle.name).toBeLessThan(100_000);
    }
  });
});
