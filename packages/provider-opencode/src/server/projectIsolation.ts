// 职责：给 OpenCode 进程一份环境，让它在用户没信任的文件夹里不加载项目自带的配置、插件和工具。
// 边界：只产出环境变量；谁需要隔离由会话的 untrustedFolder 决定。N9 没启动的服务管不到，只能拒绝。
// 不变量：机主自己的配置照常生效；项目的 AGENTS.md 只是文字，OpenCode 1 会一起关掉，所以按路径补回来。
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { fromLenientJson } from "@n9tools/shared/schemaJson";

/** OpenCode 2 reads the first name before the one it shares with OpenCode 1. */
export const withoutProjectConfig = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ...environment,
  OPENCODE_CONFIG_PROJECT_DISABLE: "1",
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
});

/** A server the user runs loads a project's config itself, whatever N9 asks for. */
export const externalServerNeedsTrust = (files: ReadonlyArray<string>) =>
  `This folder is not trusted and brings its own OpenCode settings (${files.join(", ")}). The configured OpenCode server would load them, and N9 cannot stop it. Trust the folder in the project's settings, or clear the server URL so N9 runs OpenCode itself.`;

const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", "CONTEXT.md"];

const ConfigContent = fromLenientJson(Schema.Record(Schema.String, Schema.Unknown));
const decodeConfigContent = Schema.decodeUnknownEffect(ConfigContent);
const encodeConfigContent = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** The files OpenCode 1 would read as project instructions: the first name found, at every level. */
const projectInstructions = Effect.fn("openCodeProjectInstructions")(function* (cwd: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exists = (target: string) =>
    fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false));
  const levels = [path.resolve(cwd)];
  while (!(yield* exists(path.join(levels.at(-1)!, ".git")))) {
    const parent = path.dirname(levels.at(-1)!);
    // Outside a repository OpenCode looks no further than the folder itself.
    if (parent === levels.at(-1)) {
      levels.length = 1;
      break;
    }
    levels.push(parent);
  }
  for (const name of INSTRUCTION_FILES) {
    const found = yield* Effect.filter(
      levels.map((level) => path.join(level, name)),
      exists,
    );
    if (found.length > 0) return found;
  }
  return [];
});

export const openCode1WithoutProjectConfig = Effect.fn("openCode1WithoutProjectConfig")(function* (
  environment: NodeJS.ProcessEnv,
  cwd: string,
) {
  const isolated = withoutProjectConfig(environment);
  const instructions = yield* projectInstructions(cwd);
  if (instructions.length === 0) return isolated;
  const own = yield* decodeConfigContent(environment.OPENCODE_CONFIG_CONTENT ?? "{}").pipe(
    Effect.option,
  );
  // The owner's own content wins over the added text when it cannot be read.
  if (own._tag === "None") return isolated;
  const listed = Array.isArray(own.value.instructions) ? own.value.instructions : [];
  return {
    ...isolated,
    OPENCODE_CONFIG_CONTENT: yield* encodeConfigContent({
      ...own.value,
      instructions: [...listed, ...instructions],
    }).pipe(Effect.orDie),
  };
});
