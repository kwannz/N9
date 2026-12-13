// 职责：T4 Harness 的回放夹具：用录制的 Pi RPC 帧把真实驱动的一整轮跑一遍（建连、模型、提示、回复）。
// 边界：驱动真实、帧是录制的；OrchestratorV2 的进程内装配由其它驱动的 ReplayFixtures 套件覆盖。
// 不变量：录制帧必须按序全部命中，请求 id 由适配器重新分配；漏帧、乱序或多发命令都判回放失败。

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Stream from "effect/Stream";
import { ProviderInstanceId, ProviderSessionId, ThreadId } from "@t4tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpProviderSessions from "@t4tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t4tools/provider-core/server/ProviderAdapter";

import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import { makeTurnInput } from "../Adapters/AcpAdapterV2.testkit.ts";
import {
  makeT4HarnessReplayAdapterLayer,
  T4_HARNESS_REPLAY_MODEL_SELECTION,
  T4HarnessOrchestratorReplayHarness,
  T4HarnessReplayController,
} from "../Adapters/T4HarnessAdapterV2.testkit.ts";
import { readReplayFixtureTranscript } from "./ProviderReplayFixtures.ts";

const TRANSCRIPT_FILE = new URL("./fixtures/t4_handshake/t4_transcript.ndjson", import.meta.url);
/** Discovery frames through the get_entries answer; the turn path starts at the next command. */
export const T4_HARNESS_HANDSHAKE_ENTRIES = 7;

const readTranscript = Effect.gen(function* () {
  const recorded = yield* readReplayFixtureTranscript(TRANSCRIPT_FILE);
  return yield* T4HarnessOrchestratorReplayHarness.decodeTranscript(recorded);
});

describe("T4 Harness replay fixtures", () => {
  it.effect("replays the recorded turn through the real driver", () =>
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
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: T4_HARNESS_REPLAY_MODEL_SELECTION,
          runtimePolicy,
        });
        // 握手正好停在录制里的第一条回合帧之前：既没漏帧，也没多发命令。
        assert.strictEqual(controller.position, T4_HARNESS_HANDSHAKE_ENTRIES);
        assert.isString(providerThread.id);

        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId: ProviderInstanceId.make("t4"),
            runtimePolicy,
            now,
            modelSelection: T4_HARNESS_REPLAY_MODEL_SELECTION,
            messageText: "Respond with the following text: fixture simple ok",
          }),
        );
        const turnEvents = Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );
        assert.isTrue(turnEvents.some((event) => event.type === "turn.terminal"));
        // 录制的回复文本必须原样到达适配器：帧顺序对了但内容丢了同样是坏夹具。
        assert.include(JSON.stringify(turnEvents), "fixture simple ok");
        // 整段录制都被消费：没有因为提前结束而把回合帧留在后面。
        controller.assertComplete();
      }).pipe(Effect.provide(adapterLayer), Effect.scoped);
    }),
  );
});
