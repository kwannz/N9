// 职责：把 t4 驱动接进 OrchestratorV2 回放：替身 spawner 重放录制帧，驱动与适配器都是真实实现。
// 边界：只支撑单进程帧序列；背景子代理与门控标签的夹具不在本替身能力内。
// 不变量：进程参数被忽略但每条出站命令都必须按序命中，漏帧或多余命令都判回放失败。

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  ProviderReplayEntry,
  type ProviderReplayTranscript,
  type ResolvedProviderInstanceEnvironment,
} from "@t4tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import * as IdAllocator from "@t4tools/provider-core/server/IdAllocator";
import { ProviderDriverError } from "@t4tools/provider-core/server/errors";
import * as TestProviderHost from "@t4tools/provider-testing/TestProviderHost";
import { T4HarnessDriver } from "@t4tools/provider-t4/server";
import { T4_HARNESS_DRIVER_KIND } from "@t4tools/provider-t4/settings";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import type { OrchestratorV2ProviderReplayHarness } from "../testkit/ProviderReplayHarness.ts";

export const T4_HARNESS_REPLAY_PROTOCOL = "pi.rpc-jsonl";
/** A recorded value that must not be compared: the harness rewrites these paths per run. */
export const T4_HARNESS_REPLAY_ANY = "<any>";

export const T4HarnessReplayTranscript = Schema.Struct({
  provider: Schema.Literal(T4_HARNESS_DRIVER_KIND),
  protocol: Schema.Literal(T4_HARNESS_REPLAY_PROTOCOL),
  version: Schema.String,
  scenario: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  entries: Schema.Array(ProviderReplayEntry),
});
export type T4HarnessReplayTranscript = typeof T4HarnessReplayTranscript.Type;
export const decodeT4HarnessReplayTranscript =
  Schema.decodeUnknownEffect(T4HarnessReplayTranscript);

class T4HarnessReplayTranscriptDecodeError extends Schema.TaggedError<T4HarnessReplayTranscriptDecodeError>()(
  "T4HarnessReplayTranscriptDecodeError",
  {
    driver: Schema.optional(Schema.String),
    protocol: Schema.optional(Schema.String),
    scenario: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to decode the T4 Harness replay transcript for scenario ${this.scenario ?? "<unknown>"}.`;
  }
}

class T4HarnessReplayMismatchError extends Schema.TaggedError<T4HarnessReplayMismatchError>()(
  "T4HarnessReplayMismatchError",
  {
    scenario: Schema.String,
    cursor: Schema.Number,
    expected: Schema.Unknown,
    actual: Schema.Unknown,
  },
) {
  override get message(): string {
    return `T4 Harness replay frame mismatch at cursor ${this.cursor} in scenario ${this.scenario}.`;
  }
}

class T4HarnessReplayIncompleteError extends Schema.TaggedError<T4HarnessReplayIncompleteError>()(
  "T4HarnessReplayIncompleteError",
  {
    scenario: Schema.String,
    cursor: Schema.Number,
    remaining: Schema.Number,
  },
) {
  override get message(): string {
    return `T4 Harness replay ended with ${this.remaining} unconsumed entries at cursor ${this.cursor} in scenario ${this.scenario}.`;
  }
}

const T4HarnessReplayError = Schema.Union([
  T4HarnessReplayTranscriptDecodeError,
  T4HarnessReplayMismatchError,
]);
type T4HarnessReplayError = typeof T4HarnessReplayError.Type;

/** Decoding a fixture and building the real driver both fail with their own typed errors. */
export type T4HarnessReplayHarnessError = T4HarnessReplayError | ProviderDriverError;
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const frameType = (frame: unknown): string | undefined => {
  const type = isRecord(frame) ? frame.type : undefined;
  return typeof type === "string" ? type : undefined;
};

const decodeJsonLine = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const requestId = (frame: unknown): string | undefined => {
  const id = isRecord(frame) ? frame.id : undefined;
  return typeof id === "string" ? id : undefined;
};

const normalizeText = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/**
 * 只比对该驱动真正决定、且录制里稳定的部分：命令类型，以及 prompt 带上的用户文本。
 * 请求 id 由适配器自己分配，参数里还有每轮临时目录，逐字段比对只会锁住实现细节。
 */
function replayFrameMatches(expected: unknown, actual: unknown): boolean {
  if (expected === T4_HARNESS_REPLAY_ANY) return true;
  const expectedType = frameType(expected);
  if (expectedType === undefined || expectedType !== frameType(actual)) return false;
  if (expectedType !== "prompt") return true;
  return (
    normalizeText((expected as { readonly message?: unknown }).message) ===
    normalizeText((actual as { readonly message?: unknown }).message)
  );
}

/** Only `expect_outbound`/`emit_inbound` can address a process; `runtime_exit` closes it. */
interface ReplayProcess {
  readonly stdout: Queue.Queue<Uint8Array, Cause.Done>;
  open: boolean;
}

/** 单进程、按序的替身：出站命令必须命中下一条 `expect_outbound`，入站帧按录制顺序写出。 */
export class T4HarnessReplayController {
  private cursor = 0;
  private failure: unknown = null;
  private process: ReplayProcess | null = null;
  private readonly ids = new Map<string, string>();
  private readonly transcript: T4HarnessReplayTranscript;

  constructor(transcript: T4HarnessReplayTranscript) {
    this.transcript = transcript;
  }

  /** Entries consumed so far; the first unconsumed entry is what the driver owes next. */
  get position(): number {
    return this.cursor;
  }

  spawn(stdout: Queue.Queue<Uint8Array, Cause.Done>): ReplayProcess {
    this.process = { stdout, open: true };
    this.advance();
    return this.process;
  }

  receive(actual: unknown): void {
    if (this.failure !== null) return;
    const entry = this.transcript.entries[this.cursor];
    if (entry?.type !== "expect_outbound" || !replayFrameMatches(entry.frame, actual)) {
      this.fail(
        new T4HarnessReplayMismatchError({
          scenario: this.transcript.scenario,
          cursor: this.cursor,
          expected: entry ?? null,
          actual,
        }),
      );
      return;
    }
    // The adapter allocates its own request ids; a recorded response only lands if the id it
    // echoes is the one this run actually used.
    const recordedId = requestId(entry.frame);
    const actualId = requestId(actual);
    if (recordedId !== undefined && actualId !== undefined) {
      this.ids.set(recordedId, actualId);
    }
    this.cursor += 1;
    this.advance();
  }

  close(): void {
    const process = this.process;
    if (process === null) return;
    process.open = false;
    Queue.endUnsafe(process.stdout);
  }

  assertComplete(): void {
    if (this.failure !== null) throw this.failure;
    if (this.cursor !== this.transcript.entries.length) {
      throw new T4HarnessReplayIncompleteError({
        scenario: this.transcript.scenario,
        cursor: this.cursor,
        remaining: this.transcript.entries.length - this.cursor,
      });
    }
  }

  private advance(): void {
    const process = this.process;
    while (this.failure === null && process !== null) {
      const entry = this.transcript.entries[this.cursor];
      if (entry?.type === "runtime_exit") {
        this.cursor += 1;
        this.close();
        return;
      }
      if (entry?.type !== "emit_inbound") return;
      this.cursor += 1;
      if (!process.open) continue;
      Queue.offerUnsafe(
        process.stdout,
        new TextEncoder().encode(`${JSON.stringify(this.rebind(entry.frame))}\n`),
      );
    }
  }

  private rebind(frame: unknown): unknown {
    const id = requestId(frame);
    const rebound = id === undefined ? undefined : this.ids.get(id);
    return rebound === undefined || !isRecord(frame) ? frame : { ...frame, id: rebound };
  }

  private fail(cause: unknown): void {
    if (this.failure !== null) return;
    this.failure = cause;
    this.close();
  }
}

/** Deliberately outside the valid pid range so PiRpc's group kill never lands. */
const REPLAY_PID = 999_999_999;

function makeReplaySpawner(
  controller: T4HarnessReplayController,
): ChildProcessSpawner.ChildProcessSpawner["Service"] {
  return ChildProcessSpawner.make(() =>
    Effect.gen(function* () {
      const process = controller.spawn(yield* Queue.unbounded<Uint8Array, Cause.Done>());
      yield* Effect.addFinalizer(() => Effect.sync(() => controller.close()));
      let buffer = "";
      const decoder = new TextDecoder();
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(REPLAY_PID),
        exitCode: Effect.never,
        exitStatus: Effect.never,
        isRunning: Effect.succeed(true),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: Uint8Array) =>
          Effect.sync(() => {
            buffer += decoder.decode(chunk, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) {
              const text = line.replace(/\r$/u, "");
              if (text.length > 0) controller.receive(decodeJsonLine(text));
            }
          }),
        ),
        stdout: Stream.fromQueue(process.stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
}

export const T4_HARNESS_REPLAY_INSTANCE_ID = ProviderInstanceId.make("t4");
export const T4_HARNESS_REPLAY_MODEL_SELECTION = {
  instanceId: T4_HARNESS_REPLAY_INSTANCE_ID,
  model: "t4-harness/deepseek-v4-flash",
} as const;

export function makeT4HarnessReplayAdapterLayer(input: {
  readonly transcript: T4HarnessReplayTranscript;
  readonly controller: T4HarnessReplayController;
  readonly environment?: ResolvedProviderInstanceEnvironment;
}) {
  const { controller } = input;
  return ProviderAdapterRegistry.layerFromAdaptersEffect(
    T4HarnessDriver.create({
      instanceId: T4_HARNESS_REPLAY_INSTANCE_ID,
      displayName: undefined,
      accentColor: undefined,
      environment: input.environment ?? [],
      enabled: true,
      config: {
        ...T4HarnessDriver.defaultConfig(),
        enabled: true,
        baseUrl: "https://harness.example.test/v1",
        protocol: "openai-chat",
        apiKey: "replay-key",
        customModels: ["deepseek-v4-flash"],
      },
      // The instance driver returns a ProviderInstance; the replay registry only needs its adapter.
    }).pipe(Effect.map((instance) => [instance.orchestrationAdapter])),
  ).pipe(
    Layer.provide(
      Layer.effect(
        ChildProcessSpawner.ChildProcessSpawner,
        Effect.sync(() => makeReplaySpawner(controller)),
      ),
    ),
    Layer.provide(
      Layer.mergeAll(
        // Labs must be on for the driver to build a runnable instance; replay supplies nothing else.
        TestProviderHost.layer({
          settings: { ...DEFAULT_SERVER_SETTINGS, t4HarnessEnabled: true },
        }),
        IdAllocator.layer,
      ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
  );
}

export const T4HarnessOrchestratorReplayHarness: OrchestratorV2ProviderReplayHarness<
  T4HarnessReplayTranscript,
  T4HarnessReplayHarnessError
> = {
  driver: T4_HARNESS_DRIVER_KIND,
  decodeTranscript: (transcript: ProviderReplayTranscript) =>
    decodeT4HarnessReplayTranscript(transcript).pipe(
      Effect.mapError(
        (cause) =>
          new T4HarnessReplayTranscriptDecodeError({
            driver: transcript.provider,
            protocol: transcript.protocol,
            scenario: transcript.scenario,
            cause,
          }),
      ),
    ),
  makeProviderAdapterRegistryLayer: (transcript) =>
    makeT4HarnessReplayAdapterLayer({
      transcript,
      controller: new T4HarnessReplayController(transcript),
    }),
};
