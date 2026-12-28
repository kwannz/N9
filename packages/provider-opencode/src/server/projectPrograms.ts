// 职责：判断项目自带的 OpenCode 配置在“只是列出命令和模型”时会不会启动程序。
// 边界：只读项目文件；由 driver 在带项目目录询问 OpenCode 之前调用，机主主目录里的配置不算项目的。
// 不变量：只放行认识的键，读不懂的配置按会启动处理；OpenCode 自己没有信任询问，也没有只列不跑的开关。
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HostProcess from "@n9tools/shared/HostProcess";
import { fromLenientJson } from "@n9tools/shared/schemaJson";

const CONFIG_FILES = [
  "opencode.json",
  "opencode.jsonc",
  ".opencode/opencode.json",
  ".opencode/opencode.jsonc",
];
// OpenCode imports every file here, and installs what the manifest names.
const CODE_PATHS = [
  ".opencode/plugin",
  ".opencode/plugins",
  ".opencode/tool",
  ".opencode/tools",
  ".opencode/package.json",
];

// The keys of OpenCode 1 and 2 that hold data only. Others, such as `mcp`, `plugins`, `identities`
// and `lsp`, name commands or modules, and a later version can add more.
const PLAIN_KEYS = new Set([
  "$schema",
  "agent",
  "agents",
  "autoupdate",
  "command",
  "commands",
  "compaction",
  "default_agent",
  "disabled_providers",
  "enabled_providers",
  "instructions",
  "keybinds",
  "media",
  "mode",
  "model",
  "permission",
  "permissions",
  "policies",
  "provider",
  "providers",
  "share",
  "skills",
  "small_model",
  "snapshot",
  "snapshots",
  "theme",
  "timezone",
  "tool_output",
  "tools",
  "update",
  "username",
  "warming",
  "watcher",
  "websearch",
]);
// OpenCode bundles these; it installs and imports any other package or file a provider or model names.
const BUNDLED_PACKAGE = /^(?:@ai-sdk|@opencode\/ai\/providers)\/[\w-]+$/;

const decodeConfig = Schema.decodeUnknownEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);
const namesOnlyBundledPackages = (value: unknown): boolean =>
  typeof value !== "object" ||
  value === null ||
  Object.entries(value).every(([key, item]) =>
    key === "npm" || key === "package"
      ? typeof item === "string" && BUNDLED_PACKAGE.test(item)
      : namesOnlyBundledPackages(item),
  );

const isPlainConfig = (config: Readonly<Record<string, unknown>>) =>
  Object.keys(config).every((key) => PLAIN_KEYS.has(key)) &&
  namesOnlyBundledPackages([config.provider, config.providers]);

export const openCodeProjectStartsPrograms = Effect.fn("openCodeProjectStartsPrograms")(function* (
  cwd: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const realPath = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));
  const home = yield* realPath(yield* HostProcess.HomeDirectory);

  let directory = yield* realPath(cwd);
  while (directory !== home) {
    for (const name of CODE_PATHS) {
      // An unreadable path is not proof that there is nothing to run.
      const exists = fileSystem.exists(path.join(directory, name));
      if (yield* exists.pipe(Effect.orElseSucceed(() => true))) return true;
    }
    for (const name of CONFIG_FILES) {
      const plain = yield* fileSystem.readFileString(path.join(directory, name)).pipe(
        Effect.flatMap(decodeConfig),
        Effect.map(isPlainConfig),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(true)),
        Effect.orElseSucceed(() => false),
      );
      if (!plain) return true;
    }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return false;
});
