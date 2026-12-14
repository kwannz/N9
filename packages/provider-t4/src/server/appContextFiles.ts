// 职责：把每轮 appContext 条目写到按线程命名的文件，供 Pi 进程内的 T4 Harness 扩展读取。
// 边界：只做文件写入与 session 方法的包装；条目内容由编排层生成，驱动不解释其语义。
// 不变量：文件名由 appContextPath 统一决定；唯一临时文件 + 重试 rename 原子替换；写失败只丢上下文，不失败回合。

import { randomUuidV4 } from "@t4tools/provider-core/server/randomUuid";
import type * as ProviderAdapter from "@t4tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";

import { appContextFileName } from "../extension/appContextPath.ts";

const APP_CONTEXT_DIR_NAME = "app-context";
const RENAME_RETRIES = 3;
const RENAME_RETRY_DELAY = "10 millis";

export function appContextDirectory(agentDir: string, path: Path.Path): string {
  return path.join(agentDir, APP_CONTEXT_DIR_NAME);
}

interface AppContextEntry {
  readonly key: string;
  readonly text: string;
  readonly updatedAt?: string;
}

const retryableRename = (error: unknown): boolean => {
  const cause = (error as { readonly reason?: { readonly cause?: unknown } } | undefined)?.reason
    ?.cause;
  const code =
    typeof cause === "object" && cause !== null && "code" in cause
      ? (cause as { readonly code?: unknown }).code
      : undefined;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
};

const writeAppContextFile = Effect.fn("T4Harness.writeAppContextFile")(function* (input: {
  readonly directory: string;
  readonly threadId: string;
  readonly entries: ReadonlyArray<AppContextEntry> | undefined;
}): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = path.join(input.directory, appContextFileName(input.threadId));
  // 唯一临时文件：同线程并发写入互不覆盖；rename 同目录原子替换，扩展侧不会读到半截 JSON。
  const temporary = `${target}.${process.pid}.${yield* randomUuidV4}.tmp`;
  yield* fileSystem.makeDirectory(input.directory, { recursive: true }).pipe(
    Effect.andThen(
      fileSystem.writeFileString(
        temporary,
        // oxlint-disable-next-line effecttsgo/global-json-in-effect -- only serializes known driver entries to a file.
        JSON.stringify({ entries: input.entries ?? [] }),
      ),
    ),
    Effect.andThen(
      fileSystem.rename(temporary, target).pipe(
        Effect.retry({
          times: RENAME_RETRIES,
          schedule: Schedule.spaced(RENAME_RETRY_DELAY),
          while: retryableRename,
        }),
      ),
    ),
    Effect.catchCause((cause) =>
      fileSystem.remove(temporary).pipe(
        Effect.ignore,
        Effect.andThen(
          Effect.logWarning("T4 Harness could not write its appContext file", {
            threadId: input.threadId,
            cause,
          }),
        ),
      ),
    ),
  );
});

type TurnInputLike = {
  readonly threadId: string;
  readonly appContext?: ReadonlyArray<AppContextEntry>;
};

type TurnMethod = (input: never) => Effect.Effect<unknown, ProviderAdapter.ProviderAdapterV2Error>;

const APP_CONTEXT_TURN_METHODS = ["startTurn", "resumeTurn", "steerTurn"] as const;

/**
 * Wraps a session so every prompt writes the current turn's appContext for the extension to read.
 * Pi rebuilds the system prompt each run, so the extension resends the whole block.
 */
export function withAppContextFiles(
  session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  directory: string,
): ProviderAdapter.ProviderAdapterV2SessionRuntime {
  const wrap = (method: TurnMethod) => (input: TurnInputLike) =>
    writeAppContextFile({
      directory,
      threadId: input.threadId,
      entries: input.appContext,
    }).pipe(Effect.andThen(method.call(session, input as never)));
  const wrapped: Record<string, unknown> = { ...session };
  for (const name of APP_CONTEXT_TURN_METHODS) {
    const current = (session as unknown as Record<string, unknown>)[name];
    if (typeof current === "function") {
      wrapped[name] = wrap(current as TurnMethod);
    }
  }
  return wrapped as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
}

/** Wraps the adapter's openSession so every opened session writes appContext files. */
export function withAppContextAdapter(
  adapter: ProviderAdapter.ProviderAdapterV2["Service"],
  directory: string,
): ProviderAdapter.ProviderAdapterV2["Service"] {
  return {
    ...adapter,
    openSession: (input) =>
      Effect.map(adapter.openSession(input), (session) => withAppContextFiles(session, directory)),
  };
}
