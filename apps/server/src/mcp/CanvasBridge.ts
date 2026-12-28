// 职责：把 Agent 对画板的读取与修改转给正开着该线程画布的页面，并等它的回执。
// 边界：只在内存里记谁开着哪个线程的画布；画板内容、校验与撤销都在页面，权限由 RPC 与 MCP 两侧各自先行核对。
// 不变量：没有页面开着就立即失败，从不排队；一个请求只发给一个窗口，也只认那个窗口的回执；
//         同一窗口一次只处理一个请求；断线或超时时结果未知，从不自动重发。
import type {
  CanvasAgentAction,
  CanvasAgentOutcome,
  CanvasAgentRequest,
  CanvasReportInput,
  RunId,
  ThreadId,
} from "@n9tools/contracts";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

const ANSWER_TIMEOUT = "10 seconds";
// Sessions that ended are never reported here, so keep only the newest.
const MAX_OFFERED_SESSIONS = 256;

export class CanvasNotOpenError extends Schema.TaggedError<CanvasNotOpenError>()(
  "CanvasNotOpenError",
  { threadId: Schema.String },
) {
  override get message(): string {
    return "No window has this thread's canvas open.";
  }
}

/** The window went away or never answered, so the action may or may not have happened. */
export class CanvasAnswerLostError extends Schema.TaggedError<CanvasAnswerLostError>()(
  "CanvasAnswerLostError",
  { threadId: Schema.String },
) {
  override get message(): string {
    return "The window showing the canvas did not answer.";
  }
}

export class CanvasBridge extends Context.Service<
  CanvasBridge,
  {
    /** Registers `client`'s canvas for the thread until the stream ends, and sends it requests. */
    readonly subscribe: (threadId: ThreadId, client: string) => Stream.Stream<CanvasAgentRequest>;
    /** What `client` says; an outcome counts only from the window that was asked. */
    readonly report: (client: string, input: CanvasReportInput) => Effect.Effect<void>;
    readonly request: (
      threadId: ThreadId,
      action: CanvasAgentAction,
      runId?: RunId,
    ) => Effect.Effect<CanvasAgentOutcome, CanvasNotOpenError | CanvasAnswerLostError>;
    readonly isOpen: (threadId: ThreadId) => boolean;
    /**
     * Whether a provider session lists canvas_edit: from when it first finds the canvas open.
     * It keeps it after the canvas closes, since a call to a hidden tool hears "not found"
     * instead of what to do about it.
     */
    readonly offersTools: (threadId: ThreadId, providerSessionId: string) => boolean;
  }
>()("n9/mcp/CanvasBridge") {}

interface CanvasWindow {
  readonly threadId: ThreadId;
  readonly client: string;
  readonly queue: Queue.Queue<CanvasAgentRequest, Cause.Done>;
  readonly turn: Semaphore.Semaphore;
}

interface PendingRequest {
  readonly window: CanvasWindow;
  readonly answer: Deferred.Deferred<CanvasAgentOutcome, CanvasAnswerLostError>;
}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  // Least to most recently used, so the last match is the window the person is working in.
  let windows: ReadonlyArray<CanvasWindow> = [];
  const pending = new Map<string, PendingRequest>();
  const offeredSessions = new Set<string>();
  const windowOf = (threadId: ThreadId) =>
    windows.findLast((window) => window.threadId === threadId);

  const open = Effect.fn("CanvasBridge.open")(function* (threadId: ThreadId, client: string) {
    const window: CanvasWindow = {
      threadId,
      client,
      queue: yield* Queue.unbounded<CanvasAgentRequest, Cause.Done>(),
      turn: yield* Semaphore.make(1),
    };
    windows = [...windows, window];
    return window;
  });
  const close = Effect.fn("CanvasBridge.close")(function* (window: CanvasWindow) {
    windows = windows.filter((candidate) => candidate !== window);
    yield* Queue.shutdown(window.queue);
    for (const entry of pending.values()) {
      if (entry.window !== window) continue;
      yield* Deferred.fail(entry.answer, new CanvasAnswerLostError({ threadId: window.threadId }));
    }
  });

  const ask = Effect.fn("CanvasBridge.ask")(function* (
    window: CanvasWindow,
    action: CanvasAgentAction,
    runId: RunId | undefined,
  ) {
    // It may have closed while an earlier request held its turn.
    if (!windows.includes(window)) {
      return yield* new CanvasNotOpenError({ threadId: window.threadId });
    }
    const requestId = yield* random.uuidV4();
    const answer = yield* Deferred.make<CanvasAgentOutcome, CanvasAnswerLostError>();
    pending.set(requestId, { window, answer });
    return yield* Queue.offer(window.queue, {
      requestId,
      ...(runId === undefined ? {} : { runId }),
      action,
    }).pipe(
      Effect.andThen(Deferred.await(answer)),
      Effect.timeoutOrElse({
        duration: ANSWER_TIMEOUT,
        orElse: () => Effect.fail(new CanvasAnswerLostError({ threadId: window.threadId })),
      }),
      Effect.ensuring(Effect.sync(() => pending.delete(requestId))),
    );
  });

  return CanvasBridge.of({
    subscribe: (threadId, client) =>
      Stream.unwrap(
        Effect.acquireRelease(open(threadId, client), close).pipe(
          Effect.map((window) => Stream.fromQueue(window.queue)),
        ),
      ),
    report: Effect.fn("CanvasBridge.report")(function* (client, input) {
      if (input.type === "active") {
        const own = (window: CanvasWindow) =>
          window.client === client && window.threadId === input.threadId;
        windows = [...windows.filter((window) => !own(window)), ...windows.filter(own)];
        return;
      }
      const entry = pending.get(input.requestId);
      if (entry?.window.client !== client || entry.window.threadId !== input.threadId) return;
      yield* Deferred.succeed(entry.answer, input.outcome);
    }),
    request: Effect.fn("CanvasBridge.request")(function* (threadId, action, runId) {
      const window = windowOf(threadId);
      if (window === undefined) return yield* new CanvasNotOpenError({ threadId });
      return yield* window.turn.withPermits(1)(ask(window, action, runId));
    }),
    isOpen: (threadId) => windowOf(threadId) !== undefined,
    offersTools: (threadId, providerSessionId) => {
      if (offeredSessions.has(providerSessionId)) return true;
      if (windowOf(threadId) === undefined) return false;
      offeredSessions.add(providerSessionId);
      for (const oldest of offeredSessions) {
        if (offeredSessions.size <= MAX_OFFERED_SESSIONS) break;
        offeredSessions.delete(oldest);
      }
      return true;
    },
  });
});

export const layer = Layer.effect(CanvasBridge, make);
