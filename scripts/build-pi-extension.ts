// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone build script: Node APIs and console output keep it small.
// 职责：把 packages/provider-pi/src/extension 的真实 TS 源码打包成 Pi 注入扩展单文件。
// 边界：仅在构建/开发期运行；esbuild 是 scripts 包的开发依赖，产物不得含 T4 运行时导入。
// 不变量：产物保留 `export default async function t4McpExtension`，且每个 import 语句独占一行并以分号结尾。

import { build, type Plugin } from "esbuild";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const ENTRY = NodePath.join(ROOT, "packages/provider-pi/src/extension/index.ts");
const OUTPUT = NodePath.join(ROOT, "packages/provider-pi/src/extension/piT4Extension.generated.ts");
/** T4 Harness bindings injected after the base bridge, in load order. */
export const HARNESS_ENTRIES: ReadonlyArray<readonly [name: string, entry: string]> = [
  ["t4-harness-tool-contract.mjs", "packages/provider-t4/src/extension/toolContract.ts"],
  ["t4-harness-compaction.mjs", "packages/provider-t4/src/extension/compaction.ts"],
  ["t4-harness-context.mjs", "packages/provider-t4/src/extension/contextEntry.ts"],
  ["t4-harness-permissions.mjs", "packages/provider-t4/src/extension/permissions.ts"],
  ["t4-harness-todo.mjs", "packages/provider-t4/src/extension/todo.ts"],
];
const HARNESS_OUTPUT = NodePath.join(
  ROOT,
  "packages/provider-t4/src/extension/harnessExtensions.generated.ts",
);
// Pi maps these from its own installation; everything else is inlined.
const EXTERNAL = ["@earendil-works/pi-coding-agent", "typebox"];

// T4 modules evaluated at build time and replaced with literals. Bundling them would
// pull the whole server graph into an extension that runs inside the user's Pi.
const INLINE_CONSTANTS: Record<string, ReadonlyArray<string>> = {
  "@t4tools/provider-core/server/orchestrationInstructions": [
    "T4_CODE_BROWSER_TOOL_INSTRUCTIONS",
    "T4_CODE_ORCHESTRATION_INSTRUCTIONS",
  ],
  "@t4tools/provider-core/server/runtimeInstructions": ["PULL_REQUEST_LINKING_INSTRUCTIONS"],
  "@t4tools/shared/composerInlineTokens": ["SKILL_TRAILING_PUNCTUATION"],
  "@t4tools/shared/markdownLinks": ["SCRIPT_PUNCTUATION"],
  // Permissions only needs the global names; importing the module normally drags the
  // provider-core, markdown and Effect graph into the harness extension.
  "@t4tools/provider-pi/extension/constants": [
    "T4_PERMISSIONS_ACTIVE_GLOBAL",
    "T4_PREPARED_COMPACTION_USED_GLOBAL",
  ],
};

function serializeConstant(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null) return "null";
  if (value instanceof RegExp) {
    return `new RegExp(${JSON.stringify(value.source)}, ${JSON.stringify(value.flags)})`;
  }
  if (value instanceof Set) {
    return `new Set([${[...value].map(serializeConstant).join(", ")}])`;
  }
  if (Array.isArray(value)) return `[${value.map(serializeConstant).join(", ")}]`;
  throw new Error(
    `Unsupported Pi extension constant type: ${Object.prototype.toString.call(value)}`,
  );
}

function inlineT4Constants(
  options: {
    /** Harness extensions intentionally bundle harness-core sources; only listed modules inline. */
    readonly allowUnlistedT4Modules?: boolean;
  } = {},
): Plugin {
  return {
    name: "t4-inline-constants",
    setup(build) {
      build.onResolve({ filter: /^@t4tools\// }, async (args) => {
        // The nested resolve below re-enters this plugin; let the default resolver finish it.
        if ((args.pluginData as { t4Resolve?: boolean } | undefined)?.t4Resolve === true) {
          return undefined;
        }
        const names = INLINE_CONSTANTS[args.path];
        if (names === undefined) {
          if (options.allowUnlistedT4Modules === true) return undefined;
          throw new Error(`Pi extension cannot import T4 module '${args.path}'`);
        }
        const resolved = await build.resolve(args.path, {
          resolveDir: args.resolveDir,
          kind: args.kind,
          pluginData: { t4Resolve: true },
        });
        if (resolved.errors.length > 0) {
          throw new Error(`Cannot resolve T4 module '${args.path}'`);
        }
        return {
          // Keep the virtual path stable so the committed bundle carries no machine paths.
          path: args.path,
          namespace: "t4-inline",
          pluginData: { specifier: args.path, file: resolved.path },
        };
      });
      build.onLoad({ filter: /.*/, namespace: "t4-inline" }, async (args) => {
        const { specifier, file } = args.pluginData as { specifier: string; file: string };
        const names = INLINE_CONSTANTS[specifier] ?? [];
        const module = (await import(NodeURL.pathToFileURL(file).href)) as Record<string, unknown>;
        const contents = names
          .map((name) => {
            if (!(name in module)) {
              throw new Error(`T4 module '${specifier}' has no export '${name}'`);
            }
            return `export const ${name} = ${serializeConstant(module[name])};`;
          })
          .join("\n");
        return { contents, loader: "js" };
      });
    },
  };
}

const GENERATED_HEADER = `// 职责：Pi 运行时注入扩展的构建产物，由 T4 物化到会话缓存目录后经 --extension 加载。
// 边界：由 scripts/build-pi-extension.ts 从 src/extension/ 源码打包生成，禁止手工编辑。
// 不变量：内容必须与源码打包结果一致；不得包含 T4 运行时代码或第三方包内联副本。
// prettier-ignore
`;

function toPiExtensionModule(bundle: string): string {
  const exportMatch = /export \{\s*([A-Za-z0-9_$]+) as default\s*\};?\s*$/.exec(bundle);
  if (exportMatch === null) {
    throw new Error("Pi extension bundle must end with exactly one default export");
  }
  const name = exportMatch[1]!;
  let output = `${bundle.slice(0, exportMatch.index).trimEnd()}\n`;
  const declaration = `async function ${name}(`;
  if (!output.includes(declaration)) {
    throw new Error(`Pi extension bundle is missing '${declaration}'`);
  }
  output = output.replace(declaration, `export default async function ${name}(`);
  for (const line of output.split("\n")) {
    if (line.startsWith("import ") && !line.endsWith(";")) {
      throw new Error("Pi extension imports must stay on one line for the runtime test harness");
    }
    if (line.startsWith("import ") && line.includes("@t4tools/")) {
      throw new Error("Pi extension bundle still imports T4 code; mark it inline or not external");
    }
  }
  return output;
}

export async function bundlePiExtension(): Promise<string> {
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: [ENTRY],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: EXTERNAL,
    plugins: [inlineT4Constants()],
    write: false,
    logLevel: "silent",
  });
  const file = result.outputFiles?.[0];
  if (file === undefined) throw new Error("esbuild produced no Pi extension output");
  return toPiExtensionModule(file.text);
}

function generatedModule(bundle: string): string {
  return `${GENERATED_HEADER}export const PI_T4_EXTENSION_BUNDLE = ${JSON.stringify(bundle)};\n`;
}

/** 与基础扩展相同的不变量：产物不得内联第三方包或残留 T4 导入。 */
function assertHarnessBundleIsSelfContained(bundle: string, entry: string): void {
  if (/^\/\/ node_modules[\\/]/mu.test(bundle)) {
    throw new Error(
      `Harness extension '${entry}' inlined third-party packages; list their constants as inline or mark them external`,
    );
  }
  for (const line of bundle.split("\n")) {
    if (line.startsWith("import ") && line.includes("@t4tools/")) {
      throw new Error(
        `Harness extension '${entry}' still imports T4 code; mark it inline or not external`,
      );
    }
  }
}

export async function bundleHarnessExtension(entry: string): Promise<string> {
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: [NodePath.join(ROOT, entry)],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: EXTERNAL,
    // harness-core 源码本来就该随扩展分发；只有列出的常量模块被内联裁剪。
    plugins: [inlineT4Constants({ allowUnlistedT4Modules: true })],
    write: false,
    logLevel: "silent",
  });
  const file = result.outputFiles?.[0];
  if (file === undefined) throw new Error(`esbuild produced no output for ${entry}`);
  assertHarnessBundleIsSelfContained(file.text, entry);
  return file.text;
}

async function harnessGeneratedModule(): Promise<string> {
  const bundles = [];
  for (const [name, entry] of HARNESS_ENTRIES) {
    bundles.push({ name, source: await bundleHarnessExtension(entry) });
  }
  return `${GENERATED_HEADER}export interface PiHarnessExtensionBundle {
  readonly name: string;
  readonly source: string;
}
export const PI_HARNESS_EXTENSION_BUNDLES: ReadonlyArray<PiHarnessExtensionBundle> = ${JSON.stringify(bundles)};
`;
}

if (import.meta.main) {
  const bundle = await bundlePiExtension();
  const generated = generatedModule(bundle);
  const harnessGenerated = await harnessGeneratedModule();

  if (process.argv.includes("--check")) {
    let stale = false;
    for (const [path, content] of [
      [OUTPUT, generated],
      [HARNESS_OUTPUT, harnessGenerated],
    ] as const) {
      const current = await NodeFSP.readFile(path, "utf8").catch(() => "");
      if (current !== content) {
        console.error(
          `${NodePath.relative(ROOT, path)} is stale; run node scripts/build-pi-extension.ts`,
        );
        stale = true;
      } else {
        console.log(`${NodePath.relative(ROOT, path)} is up to date`);
      }
    }
    if (stale) process.exitCode = 1;
  } else {
    await NodeFSP.writeFile(OUTPUT, generated);
    await NodeFSP.writeFile(HARNESS_OUTPUT, harnessGenerated);
    console.log(`wrote ${NodePath.relative(ROOT, OUTPUT)} (${bundle.length} chars)`);
    console.log(
      `wrote ${NodePath.relative(ROOT, HARNESS_OUTPUT)} (${harnessGenerated.length} chars)`,
    );
  }
}
