// 职责：读写本机全局指令文件（AGENTS.md 给 Codex，CLAUDE.md 给 Claude Code）。
// 边界：路径只来自 HostProcess 的 env 与 home；不缓存、不复制，磁盘即唯一真源。
// 不变量：写入前比对 etag（文件字节的 sha256），不一致即 conflict；写入经同目录临时文件 + rename 原子落盘；
// 进程内写入串行；超过 GLOBAL_INSTRUCTIONS_MAX_BYTES 的读写都拒绝。
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous sha256 over at most 256 KiB.
import * as NodeCrypto from "node:crypto";

import {
  GLOBAL_INSTRUCTIONS_MAX_BYTES,
  GlobalInstructionsError,
  type GlobalInstructionsFile,
  type GlobalInstructionsKind,
  type GlobalInstructionsResult,
  type GlobalInstructionsWriteInput,
} from "@n9tools/contracts";
import { writeFileStringAtomically } from "@n9tools/shared/atomicWrite";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";

const NEW_FILE_MODE = 0o644;

const configDir = (value: string | undefined, homeDir: string, fallback: string): string =>
  value !== undefined && value.trim() !== "" ? value : `${homeDir}/${fallback}`;

const globalInstructionFile = (
  kind: GlobalInstructionsKind,
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
): string =>
  kind === "agents"
    ? `${configDir(env.CODEX_HOME, homeDir, ".codex")}/AGENTS.md`
    : `${configDir(env.CLAUDE_CONFIG_DIR, homeDir, ".claude")}/CLAUDE.md`;

const etagOf = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

export class GlobalInstructions extends Context.Service<
  GlobalInstructions,
  {
    readonly read: Effect.Effect<GlobalInstructionsResult, GlobalInstructionsError>;
    readonly write: (
      input: GlobalInstructionsWriteInput,
    ) => Effect.Effect<GlobalInstructionsFile, GlobalInstructionsError>;
  }
>()("n9/globalInstructions/GlobalInstructions") {}

export const make = Effect.fn("GlobalInstructions.make")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const writeLock = yield* Semaphore.make(1);

  // Resolved per call: CODEX_HOME / CLAUDE_CONFIG_DIR are read where the agents read them.
  const pathOf = Effect.fn("GlobalInstructions.pathOf")(function* (kind: GlobalInstructionsKind) {
    const env = yield* HostProcess.Environment;
    const home = yield* HostProcess.HomeDirectory;
    return path.resolve(globalInstructionFile(kind, env, home));
  });

  const ioError = (filePath: string) => (cause: PlatformError.PlatformError) =>
    new GlobalInstructionsError({ reason: "io", path: filePath, detail: cause.message });

  const readFile = Effect.fn("GlobalInstructions.readFile")(function* (
    kind: GlobalInstructionsKind,
  ) {
    const filePath = yield* pathOf(kind);
    const bytes = yield* fs.readFile(filePath).pipe(
      Effect.map((value): Uint8Array | null => value),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
      Effect.mapError(ioError(filePath)),
    );
    if (bytes !== null && bytes.byteLength > GLOBAL_INSTRUCTIONS_MAX_BYTES) {
      return yield* new GlobalInstructionsError({ reason: "too_large", path: filePath });
    }
    return {
      kind,
      path: filePath,
      content: bytes === null ? null : new TextDecoder().decode(bytes),
      etag: bytes === null ? null : etagOf(bytes),
    } satisfies GlobalInstructionsFile;
  });

  const read = Effect.gen(function* () {
    const [agents, claude] = yield* Effect.all([readFile("agents"), readFile("claude")], {
      concurrency: 2,
    });
    return { agents, claude };
  }).pipe(Effect.withSpan("GlobalInstructions.read"));

  const write = Effect.fn("GlobalInstructions.write")(function* (
    input: GlobalInstructionsWriteInput,
  ) {
    const bytes = new TextEncoder().encode(input.content);
    const current = yield* readFile(input.which);
    const filePath = current.path;
    if (bytes.byteLength > GLOBAL_INSTRUCTIONS_MAX_BYTES) {
      return yield* new GlobalInstructionsError({ reason: "too_large", path: filePath });
    }
    if (current.etag !== input.expectedEtag) {
      return yield* new GlobalInstructionsError({ reason: "conflict", path: filePath });
    }
    yield* writeFileStringAtomically({ filePath, contents: input.content }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(ioError(filePath)),
    );
    // The shared writer creates owner-only files; these are plain config the user's agents read.
    if (current.content === null) {
      yield* fs.chmod(filePath, NEW_FILE_MODE).pipe(Effect.ignore({ log: true }));
    }
    return {
      kind: input.which,
      path: filePath,
      content: input.content,
      etag: etagOf(bytes),
    } satisfies GlobalInstructionsFile;
  }, writeLock.withPermits(1));

  return GlobalInstructions.of({ read, write });
});

export const layer = Layer.effect(GlobalInstructions, make());
