// 职责：守住服务端 appContext 文件写入：与扩展同名、原子替换、失败只降级不失败回合。
// 边界：只碰临时目录；不启动 Pi。
// 不变量：路径由 appContextPath 单一决定；写成功时目录里没有残留临时文件；写失败仍完成回合调用。
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type * as ProviderAdapter from "@n9tools/provider-core/server/ProviderAdapter";

import { appContextFileName } from "../extension/appContextPath.ts";
import { appContextFilePath } from "../extension/contextEntry.ts";
import {
  appContextDirectory,
  withAppContextAdapter,
  withAppContextFiles,
} from "./appContextFiles.ts";
import { withN9HarnessLabsGate } from "./driver.ts";

interface FakeTurnInput {
  readonly threadId: string;
  readonly appContext?: ReadonlyArray<{ readonly key: string; readonly text: string }>;
}

function fakeAdapter(record: Array<FakeTurnInput>) {
  const session = {
    startTurn: (input: FakeTurnInput) => {
      record.push(input);
      return Effect.void;
    },
    resumeTurn: (input: FakeTurnInput) => {
      record.push(input);
      return Effect.void;
    },
    steerTurn: (input: FakeTurnInput) => {
      record.push(input);
      return Effect.void;
    },
  };
  return {
    ...({} as ProviderAdapter.ProviderAdapterV2["Service"]),
    openSession: () =>
      Effect.succeed(session as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
  } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];
}

it.effect("writes each turn with the extension's own file name", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const agentDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-harness-appctx-" });
    const directory = appContextDirectory(agentDir, path);
    const turns: Array<FakeTurnInput> = [];
    const adapter = withAppContextAdapter(fakeAdapter(turns), directory);

    const session = yield* adapter.openSession({} as Parameters<typeof adapter.openSession>[0]);
    const threadId = "thread/a with spaces";
    yield* session.startTurn({
      threadId,
      appContext: [{ key: "room_identity_x", text: "<room_identity>x</room_identity>" }],
    } as never);

    const expected = appContextFilePath(directory, threadId);
    assert.strictEqual(path.basename(expected as string), appContextFileName(threadId));
    const written = yield* fs.readFileString(expected as string);
    assert.strictEqual(
      written,
      JSON.stringify({
        entries: [{ key: "room_identity_x", text: "<room_identity>x</room_identity>" }],
      }),
    );
    // 原子替换后不应残留临时文件。
    const entries = yield* fs.readDirectory(directory);
    assert.deepStrictEqual(
      entries.filter((name) => name.endsWith(".tmp")),
      [],
    );
    assert.strictEqual(turns.length, 1);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("degrades to a lost context when the file cannot be written", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const agentDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-harness-appctx-ro-" });
    const directory = appContextDirectory(agentDir, path);
    yield* fs.makeDirectory(directory, { recursive: true });
    yield* fs.chmod(directory, 0o500);

    const turns: Array<FakeTurnInput> = [];
    const adapter = withAppContextAdapter(fakeAdapter(turns), directory);
    const session = yield* adapter.openSession({} as Parameters<typeof adapter.openSession>[0]);
    yield* session
      .startTurn({ threadId: "thread", appContext: [] } as never)
      .pipe(Effect.ensuring(fs.chmod(directory, 0o700).pipe(Effect.ignore)));

    assert.strictEqual(turns.length, 1);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("writes distinct temp files for concurrent turns and leaves no temp residue", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const agentDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-harness-appctx-concurrent-" });
    const directory = appContextDirectory(agentDir, path);
    const session = {
      startTurn: () => Effect.void,
      resumeTurn: () => Effect.void,
      steerTurn: () => Effect.void,
    } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
    const wrapped = withAppContextFiles(session, directory);
    const threadId = "thread-concurrent";
    yield* Effect.all([
      wrapped.startTurn({ threadId, appContext: [{ key: "a", text: "first" }] } as never),
      wrapped.startTurn({ threadId, appContext: [{ key: "b", text: "second" }] } as never),
    ]);
    const target = appContextFilePath(directory, threadId) as string;
    const parsed = JSON.parse(yield* fs.readFileString(target)) as {
      entries: ReadonlyArray<{ key: string }>;
    };
    assert.isAbove(parsed.entries.length, 0);
    const entries = yield* fs.readDirectory(directory);
    assert.deepStrictEqual(
      entries.filter((name) => name.endsWith(".tmp")),
      [],
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("does not write appContext when the Labs gate rejects the turn", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const agentDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-harness-appctx-gate-" });
    const directory = appContextDirectory(agentDir, path);
    const session = {
      instanceId: "n9",
      providerSessionId: "provider-session",
      startTurn: () => Effect.void,
      ensureThread: () => Effect.succeed({} as never),
      resumeThread: () => Effect.succeed({} as never),
      forkThread: () => Effect.succeed({} as never),
    } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
    const gated = withN9HarnessLabsGate(
      withAppContextFiles(session, directory),
      Effect.succeed(false),
    );
    const failure = yield* Effect.flip(
      gated.startTurn({
        threadId: "thread",
        providerThread: { id: "pt" },
        runId: "run",
        appContext: [{ key: "a", text: "must not write" }],
      } as never),
    );
    assert.isDefined(failure);
    assert.deepStrictEqual(
      yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => [])),
      [],
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
