// 职责：T4 Harness 的回放夹具：OrchestratorV2 整轮回放，加上真实驱动的适配器级握手回放。
// 边界：驱动真实、帧是录制的；背景子代理与门控标签的录制不在本夹具覆盖范围。
// 不变量：录制帧必须按序全部命中，请求 id 由适配器重新分配；漏帧、乱序或多发命令都判回放失败。

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, ProviderSessionId, ThreadId } from "@t4tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpProviderSessions from "@t4tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t4tools/provider-core/server/ProviderAdapter";

import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import {
  makeT4HarnessReplayAdapterLayer,
  T4_HARNESS_REPLAY_MODEL_SELECTION,
  T4HarnessOrchestratorReplayHarness,
  T4HarnessReplayController,
} from "../Adapters/T4HarnessAdapterV2.testkit.ts";
import {
  itRunsReplayFixtures,
  readReplayFixtureTranscript,
  runReplayFixture,
} from "./ProviderReplayFixtures.ts";

const TRANSCRIPT_FILE = new URL("./fixtures/simple/t4_transcript.ndjson", import.meta.url);
/** Discovery frames through the get_entries answer; the turn path starts at the next command. */
const T4_HARNESS_HANDSHAKE_ENTRIES = 7;

const readTranscript = Effect.gen(function* () {
  const recorded = yield* readReplayFixtureTranscript(TRANSCRIPT_FILE);
  return yield* T4HarnessOrchestratorReplayHarness.decodeTranscript(recorded);
});

describe("T4 Harness replay fixtures", () => {
  // PRE:A-6：整轮回放走 OrchestratorV2，事件、投影与命令都来自录制帧。
  itRunsReplayFixtures("t4", (input) =>
    runReplayFixture({ ...input, harness: T4HarnessOrchestratorReplayHarness }).pipe(
      Effect.provide(NodeCrypto.layerSecureRandom),
    ),
  );

  // 适配器级回放：只跑驱动自己的握手，能在编排层之外定位驱动的帧协议问题。
  it.effect("replays the recorded discovery handshake through the real driver", () =>
    Effect.gen(function* () {
      const transcript = yield* readTranscript;
      const controller = new T4HarnessReplayController(transcript);
      const adapterLayer = makeT4HarnessReplayAdapterLayer({ transcript, controller }).pipe(
        Layer.provide(McpProviderSessions.layer),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      yield* Effect.gen(function* () {
        const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
        const adapter = yield* registry.get(ProviderInstanceId.make("t4"));
        assert.strictEqual(adapter.driver, "t4");

        const threadId = ThreadId.make("thread-t4-replay");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-t4-replay"),
          modelSelection: T4_HARNESS_REPLAY_MODEL_SELECTION,
          runtimePolicy,
        });
        // 注入的 driver 必须贯穿适配器、会话与线程引用，否则客户端会当成 Pi 线程。
        assert.strictEqual(runtime.driver, "t4");
        assert.strictEqual(runtime.providerSession.driver, "t4");
        const thread = yield* runtime.ensureThread({
          threadId,
          modelSelection: T4_HARNESS_REPLAY_MODEL_SELECTION,
          runtimePolicy,
        });
        assert.strictEqual(thread.driver, "t4");
        assert.isDefined(thread.nativeThreadRef);
        assert.strictEqual(thread.nativeThreadRef?.driver, "t4");
        // 握手正好停在录制里的第一条回合帧之前：既没漏帧，也没多发命令。
        assert.strictEqual(controller.position, T4_HARNESS_HANDSHAKE_ENTRIES);
        assert.isFunction(runtime.startTurn);
      }).pipe(Effect.provide(adapterLayer), Effect.scoped);
    }),
  );
});
