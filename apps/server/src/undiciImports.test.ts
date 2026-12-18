// 职责：守住「服务端运行时代码不静态导入 undici」，否则 CLI 单可执行构建（ServerCliExecutableImportError）失败。
// 边界：只读扫描 apps/server/src 下的非测试 .ts 源码；不打包、不触网络。
// 不变量：∀ 运行时源文件，undici 只能 `import type` 或经 outboundHttp.loadUndici（createRequire）加载。
// oxlint-disable effecttsgo/node-builtin-import -- a synchronous source scan, like the CLI build check it mirrors.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const SRC = import.meta.dirname;
const RUNTIME_UNDICI_IMPORT =
  /^\s*(?:import(?!\s+type\b)[^;]*?from\s*["']undici["']|export(?!\s+type\b)[^;]*?from\s*["']undici["'])|\bimport\(\s*["']undici["']\s*\)/mu;

describe("undici imports", () => {
  it("∀ runtime source files: undici is never imported statically", () => {
    const offenders = NodeFS.readdirSync(SRC, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && !/\.test\.ts$|\.test-d\.ts$/u.test(file))
      .filter((file) =>
        RUNTIME_UNDICI_IMPORT.test(NodeFS.readFileSync(NodePath.join(SRC, file), "utf8")),
      );
    expect(offenders).toEqual([]);
  });
});
