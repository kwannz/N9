// 职责：把每轮 appContext 条目写到按线程命名的文件，供 Pi 进程内的 T4 Harness 扩展读取。
// 边界：只做文件写入与 session 方法的包装；条目内容由编排层生成，驱动不解释其语义。
// 不变量：同一线程同一时刻只有一个回合，因此一个文件只承载当前回合；写失败只降级丢上下文，不失败回合。
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type * as ProviderAdapter from "@t4tools/provider-core/server/ProviderAdapter";

export const APP_CONTEXT_DIR_NAME = "app-context";

export function appContextDirectory(agentDir: string, path: Path.Path): string {
  return path.join(agentDir, APP_CONTEXT_DIR_NAME);
}

export function appContextFile(directory: string, threadId: string, path: Path.Path): string {
  return path.join(directory, `${threadId.replace(/[^\w.-]/gu, "_")}.json`);
}

interface AppContextEntry {
  readonly key: string;
  readonly text: string;
  readonly updatedAt?: string;
}

export const writeAppContextFile = Effect.fn("T4Harness.writeAppContextFile")(function* (input: {
  readonly directory: string;
  readonly threadId: string;
  readonly entries: ReadonlyArray<AppContextEntry> | undefined;
}): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(input.directory, { recursive: true }).pipe(
    Effect.andThen(
      fileSystem.writeFileString(
        appContextFile(input.directory, input.threadId, path),
        // oxlint-disable-next-line effecttsgo/global-json-in-effect -- only serializes known driver entries to a file.
        JSON.stringify({ entries: input.entries ?? [] }),
      ),
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("T4 Harness could not write its appContext file", {
        threadId: input.threadId,
        cause,
      }),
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
 * Wraps a session so every prompt carries the current turn's appContext in the extension's file.
 * The extension dedupes by content and resets on a new session or after compaction.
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
