// 职责：按需启动一个常驻 PowerShell 助手（runtime.ps1 -Serve），以逐行 JSON 串行收发操作。
// 边界：只负责进程、排队与超时；脚本拒绝的错误码由 bridgeErrors 映射，请求内容由 provider 组装。
// 不变量：同一时刻只有一个请求；请求只在助手宣告 ready 之后写入，写入后绝不重放，也不因调用方离开而中断；
//         正在执行的助手只因超时、超长或乱序的回复与 scope 关闭而终止；终止时只结束它自己，不波及它替用户打开的应用。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import { ComputerUseError } from "@n9tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberHandle from "effect/FiberHandle";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { finishOnceSent } from "../finishOnceSent.ts";
import type { BeforeSend } from "../protocol.ts";
import {
  encodeBridgeRequest,
  MAX_RESPONSE_BYTES,
  parseBridgeResponse,
  REQUEST_TIMEOUT_MS,
} from "./bridgeProtocol.ts";
import type { BridgeRequest, BridgeResponse } from "./bridgeProtocol.ts";

const IDLE_SHUTDOWN_MS = 120_000;
const MAX_STARTS = 2;
const STDERR_TAIL_CHARS = 1_000;
const NEWLINE = 0x0a;
const OBSERVATIONS: ReadonlySet<string> = new Set([
  "handshake",
  "list_apps",
  "list_windows",
  "get_app_state",
]);

/** RemoteSigned avoids an unneeded Bypass; a start the policy blocks is retried once with Bypass. */
type ExecutionPolicy = "RemoteSigned" | "Bypass";

// PowerShell localizes and wraps its messages, so match stable identifiers. The word boundary keeps
// UnauthorizedAccessException, an ordinary file error, out.
const POLICY_BLOCKED = /\bUnauthorizedAccess\b|\bSecurityError\b|about_Execution_Policies/;

/**
 * On Windows the spawner's own release runs `taskkill /T`, which would also force-close the apps
 * launch_app started for the user, unsaved work included. It skips a helper that has already exited.
 */
const endHelperOnly = Effect.fn("DesktopScript.endHelper")(function* (
  child: ChildProcessSpawner.ChildProcessHandle,
) {
  if (!(yield* child.isRunning)) return;
  yield* Effect.sync(() => process.kill(child.pid, "SIGKILL"));
  yield* child.exitCode;
});

/** The helper ended; `detail` is its exit and the end of its stderr. */
class HelperGone extends Schema.TaggedError<HelperGone>()("HelperGone", {
  detail: Schema.String,
}) {}
/** The helper ended before it announced readiness, so no operation ran and a replay is safe. */
class HelperNotStarted extends Schema.TaggedError<HelperNotStarted>()("HelperNotStarted", {
  detail: Schema.String,
}) {}

interface Helper {
  readonly scope: Scope.Closeable;
  readonly stdin: ChildProcessSpawner.ChildProcessHandle["stdin"];
  readonly responses: Queue.Queue<BridgeResponse, HelperGone | ComputerUseError>;
  readonly ready: Deferred.Deferred<void>;
  gone: boolean;
}

export const make = Effect.fn("DesktopScript.serveBridge.make")(function* (input: {
  readonly command: string;
  readonly scriptPath: string;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scope = yield* Scope.Scope;
  const turn = yield* Semaphore.make(1);
  const idle = yield* FiberHandle.make<void>();

  let helper: Helper | undefined;
  let policy: ExecutionPolicy = "RemoteSigned";
  /** `policy` has started a working helper. */
  let policyProven = false;
  let nextRequestId = 1;

  const stopHelper = Effect.suspend(() => {
    const stopped = helper;
    helper = undefined;
    return stopped ? Scope.close(stopped.scope, Exit.void) : Effect.void;
  }).pipe(Effect.uninterruptible);

  const startHelper = Effect.gen(function* () {
    const helperScope = yield* Scope.fork(scope);
    const child = yield* spawner
      .spawn(
        ChildProcess.make(
          input.command,
          // -NoLogo: a banner on stdout would be read as a response line.
          [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            policy,
            "-File",
            input.scriptPath,
            "-Serve",
          ],
          { stdin: { stream: "pipe", endOnDone: false }, forceKillAfter: "1 second" },
        ),
      )
      .pipe(
        Effect.tap((child) => Effect.addFinalizer(() => Effect.ignoreCause(endHelperOnly(child)))),
        Scope.provide(helperScope),
        Effect.onError(() => Scope.close(helperScope, Exit.void)),
        Effect.mapError(
          (error) =>
            new HelperNotStarted({ detail: `it could not be launched (${error.reason._tag})` }),
        ),
      );
    // Bounded so a helper that floods stdout blocks on its pipe instead of filling memory.
    const responses = yield* Queue.bounded<BridgeResponse, HelperGone | ComputerUseError>(2);
    const started: Helper = {
      scope: helperScope,
      stdin: child.stdin,
      responses,
      ready: Deferred.makeUnsafe(),
      gone: false,
    };
    const lines = new BoundedLines(MAX_RESPONSE_BYTES);
    let stderr = "";
    const stderrDecoder = new TextDecoder();
    const readStdout = child.stdout.pipe(
      // Per chunk, within the request's span.
      Stream.runForEach(
        Effect.fnUntraced(function* (chunk: Uint8Array) {
          const complete = lines.push(chunk);
          if (complete === undefined) {
            return yield* new ComputerUseError({
              code: "accessibility_error",
              reason: "The computer-use runtime's response was too large.",
            });
          }
          for (const line of complete) {
            const response = parseBridgeResponse(line);
            if (response?.ready) {
              // Recorded here, not by the waiting request, so no exit can overtake it and allow a replay.
              Deferred.doneUnsafe(started.ready, Effect.void);
              policyProven = true;
            } else if (response) {
              yield* Queue.offer(responses, response);
            }
          }
        }),
      ),
    );
    const readStderr = child.stderr.pipe(
      Stream.runForEach((chunk) =>
        Effect.sync(() => {
          stderr = (stderr + stderrDecoder.decode(chunk, { stream: true })).slice(
            -STDERR_TAIL_CHARS,
          );
        }),
      ),
    );
    yield* Effect.all([readStdout, readStderr], { concurrency: 2, discard: true }).pipe(
      Effect.catchTags({ PlatformError: () => Effect.void }),
      Effect.andThen(
        child.exitCode.pipe(
          Effect.match({
            onSuccess: (code) => `it exited with code ${code}`,
            onFailure: () => "it was terminated",
          }),
        ),
      ),
      Effect.flatMap((exit) =>
        Effect.fail(new HelperGone({ detail: [exit, stderr.trim()].filter(Boolean).join(": ") })),
      ),
      Effect.catch((error) => {
        started.gone = true;
        return Queue.fail(responses, error);
      }),
      Effect.forkIn(helperScope),
    );
    helper = started;
    return started;
  }).pipe(Effect.uninterruptible);

  const receive = Effect.fnUntraced(function* (current: Helper, requestId: number) {
    const response = yield* Queue.take(current.responses);
    if (response.requestId === requestId) return response;
    return yield* new ComputerUseError({
      code: "accessibility_error",
      reason:
        "The computer-use runtime answered a different request. The action may already have taken effect.",
    });
  });

  const exchange = Effect.fnUntraced(function* (
    request: BridgeRequest,
    beforeSend: BeforeSend,
    onWrite: () => void,
  ) {
    // A helper that ended while idle ran nothing of this request.
    if (helper?.gone) yield* stopHelper;
    const current = helper ?? (yield* startHelper);
    const requestId = nextRequestId++;
    const payload = new TextEncoder().encode(`${encodeBridgeRequest({ ...request, requestId })}\n`);
    return yield* receive(current, requestId).pipe(
      Effect.raceFirst(
        // Written only once the helper is ready, so a request given up before that never runs.
        Deferred.await(current.ready).pipe(
          Effect.andThen(
            Effect.andThen(
              beforeSend,
              Effect.suspend(() => {
                onWrite();
                // A failed write means the helper is ending; its exit says why, so wait for that.
                return Effect.ignore(Stream.run(Stream.make(payload), current.stdin));
              }),
            ),
          ),
          Effect.andThen(Effect.never),
        ),
      ),
      Effect.timeoutOrElse({
        duration: REQUEST_TIMEOUT_MS,
        orElse: () =>
          new ComputerUseError({
            code: "action_timeout",
            reason: `The computer-use runtime did not answer within ${REQUEST_TIMEOUT_MS / 1000} seconds. The action may already have taken effect.`,
          }),
      }),
      Effect.catchTags({
        HelperGone: ({ detail }) =>
          Deferred.isDoneUnsafe(current.ready)
            ? new ComputerUseError({
                // Never a code read from the crash text: some mean that nothing was sent.
                code: "accessibility_error",
                reason: `The computer-use runtime stopped during the action, which may already have taken effect: ${detail}`,
              })
            : new HelperNotStarted({ detail }),
      }),
      // Only stopping the process ends a stuck native call or resynchronizes its output.
      Effect.onError(() => stopHelper),
    );
  });

  const send = Effect.fnUntraced(function* (
    request: BridgeRequest,
    beforeSend: BeforeSend,
    onWrite: () => void,
  ) {
    yield* FiberHandle.clear(idle);
    let starts = 0;
    for (;;) {
      const result = yield* Effect.result(exchange(request, beforeSend, onWrite));
      if (Result.isSuccess(result)) return result.success;
      const error = result.failure;
      if (error._tag === "ComputerUseError") return yield* error;
      if (policy === "RemoteSigned" && !policyProven && POLICY_BLOCKED.test(error.detail)) {
        policy = "Bypass";
        continue;
      }
      starts += 1;
      // AppLocker blocks look like policy blocks, and Bypass does not lift them.
      const bypassFailed = policy === "Bypass" && !policyProven;
      if (bypassFailed) policy = "RemoteSigned";
      if (bypassFailed || starts >= MAX_STARTS) {
        return yield* new ComputerUseError({
          code: "accessibility_error",
          reason: `The Windows computer-use runtime could not start: ${error.detail}`,
        });
      }
    }
  });

  const run = Effect.fnUntraced(function* (
    request: BridgeRequest,
    beforeSend: BeforeSend,
    on: { readonly turn?: () => void; readonly write?: () => void },
  ) {
    let state: "waiting" | "sent" | "expired" = "waiting";
    // Waiting has its own limit, so a started operation keeps its full time.
    const expiry = Effect.sleep(REQUEST_TIMEOUT_MS).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (state === "sent") return Effect.never;
          state = "expired";
          return new ComputerUseError({
            code: "action_timeout",
            reason: "Earlier computer-use actions are still running; nothing was sent.",
          });
        }),
      ),
    );
    const work = turn.withPermits(1)(
      Effect.suspend(() => {
        // An expired request must never deliver input after its caller was told it failed.
        if (state === "expired") return Effect.never;
        state = "sent";
        on.turn?.();
        return send(request, beforeSend, on.write ?? (() => {}));
      }).pipe(
        Effect.ensuring(
          FiberHandle.run(
            idle,
            Effect.sleep(IDLE_SHUTDOWN_MS).pipe(Effect.andThen(turn.withPermits(1)(stopHelper))),
          ),
        ),
      ),
    );
    return yield* Effect.raceFirst(work, expiry);
  });

  return Effect.fn("DesktopScript.windowsRequest")(function* (
    request: BridgeRequest,
    beforeSend: BeforeSend = Effect.void,
  ) {
    // Restoring a window changes the desktop, so that read can be withdrawn until it is written.
    const changesDesktop = !OBSERVATIONS.has(request.tool) || request.restoreWindow === true;
    // A plain read counts as sent once it has its turn: callers with a short deadline would
    // otherwise kill a helper that is still compiling, every time.
    return yield* finishOnceSent(scope, (onSent) =>
      run(request, beforeSend, changesDesktop ? { write: onSent } : { turn: onSent }),
    );
  });
});

/** Reassembles lines from byte chunks; decoding whole lines keeps split UTF-8 characters intact. */
class BoundedLines {
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private readonly maxBytes: number;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  /** `undefined` when a line exceeds the limit. */
  push(chunk: Uint8Array): ReadonlyArray<string> | undefined {
    const lines: string[] = [];
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(NEWLINE, start);
      const part = chunk.subarray(start, newline === -1 ? undefined : newline);
      this.pendingBytes += part.byteLength;
      if (this.pendingBytes > this.maxBytes) return undefined;
      if (part.byteLength > 0) this.pending.push(part);
      if (newline === -1) return lines;
      lines.push(Buffer.concat(this.pending, this.pendingBytes).toString("utf8"));
      this.pending = [];
      this.pendingBytes = 0;
      start = newline + 1;
    }
  }
}
