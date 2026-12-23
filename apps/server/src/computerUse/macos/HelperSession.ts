// 职责：启动一个 macOS 助手进程并经 unix socket 收发按行 JSON 请求；一个实例对应一代助手。
// 边界：只负责传输、鉴权令牌、握手与超时；重启策略与动作语义在 MacosProvider.ts。
// 不变量：进程、socket 与令牌目录都归所在 Scope 所有；会话一旦关闭就不可复用，所有未决请求必须失败。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import * as NodeNet from "node:net";

import { ComputerUseError, ComputerUseErrorCode } from "@n9tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { ComputerActionMethod, ComputerProviderCapabilities } from "../protocol.ts";
import { HelperLineBuffer } from "./HelperLineBuffer.ts";
import type { MacosHelper } from "./MacosHelper.ts";

const PROTOCOL_VERSION = 1;
const CONNECT_TIMEOUT = "10 seconds";
const REQUEST_TIMEOUT = "60 seconds";
const FORCE_KILL_AFTER = "2 seconds";
// The helper caps a screenshot near 1 MB; the rest is the accessibility tree.
const MAX_LINE_BYTES = 32 * 1024 * 1024;

export type HelperMethod =
  | "listApps"
  | "launchApp"
  | "listWindows"
  | "getAppState"
  | ComputerActionMethod;

const HelperReply = Schema.Union([
  Schema.Struct({ id: Schema.Number, ok: Schema.Literal(true), result: Schema.Unknown }),
  Schema.Struct({
    id: Schema.Number,
    ok: Schema.Literal(false),
    error: Schema.Struct({ code: Schema.String, message: Schema.String }),
  }),
]);
const decodeReply = Schema.decodeUnknownOption(Schema.fromJsonString(HelperReply));
const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isErrorCode = Schema.is(ComputerUseErrorCode);

const Switches = Schema.Record(Schema.String, Schema.Boolean);
const isCapabilities = Schema.is(
  Schema.Struct({
    protocolVersion: Schema.Number,
    supports: Schema.Struct({ apps: Switches, windows: Switches, actions: Switches }),
  }),
);
const isHelperCapabilities = (value: unknown): value is ComputerProviderCapabilities =>
  isCapabilities(value);

const helperError = (reason: string, cause?: unknown) =>
  new ComputerUseError({
    code: "accessibility_error",
    reason,
    ...(cause === undefined ? {} : { cause }),
  });

class HelperNotListening extends Schema.TaggedError<HelperNotListening>()("HelperNotListening", {
  cause: Schema.Defect(),
}) {}

export interface HelperHost {
  readonly runtimeDirectory: string;
  readonly connect: (socketPath: string) => NodeNet.Socket;
}

export const defaultHost: HelperHost = {
  // macOS limits socket paths to 104 bytes, which the per-user temp directory can exceed.
  runtimeDirectory: "/tmp",
  connect: (socketPath) => NodeNet.createConnection(socketPath),
};

export interface HelperSession {
  readonly capabilities: ComputerProviderCapabilities;
  readonly request: (
    method: HelperMethod,
    params: object,
    /** Runs in the same step that hands the request to the helper. */
    onSent?: () => void,
  ) => Effect.Effect<unknown, ComputerUseError>;
  /** Fails when this helper can no longer be used. */
  readonly closed: Deferred.Deferred<never, ComputerUseError>;
}

export const open = Effect.fn("computerUse.macos.openHelperSession")(function* (
  helper: MacosHelper,
  host: HelperHost,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const random = yield* SecureRandom.SecureRandom;

  const closed = Deferred.makeUnsafe<never, ComputerUseError>();
  const pending = new Map<number, Deferred.Deferred<unknown, ComputerUseError>>();
  const close = (error: ComputerUseError) => {
    if (!Deferred.doneUnsafe(closed, Effect.fail(error))) return;
    for (const reply of pending.values()) Deferred.doneUnsafe(reply, Effect.fail(error));
    pending.clear();
  };

  const startupError = (cause: unknown) => helperError("Could not start N9 Computer Use.", cause);
  const token = yield* random.uuidV4();
  const { socketPath, tokenPath } = yield* Effect.gen(function* () {
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      directory: host.runtimeDirectory,
      prefix: "n9-computer-use-",
    });
    yield* fileSystem.chmod(directory, 0o700);
    const tokenPath = path.join(directory, "provider.token");
    yield* fileSystem.writeFileString(tokenPath, token, { mode: 0o600 });
    return { socketPath: path.join(directory, "provider.sock"), tokenPath };
  }).pipe(Effect.mapError(startupError));

  const child = yield* spawner
    .spawn(
      ChildProcess.make(
        helper.executablePath,
        [
          "--agent",
          socketPath,
          "--token-file",
          tokenPath,
          ...(helper.selfResponsible ? ["--self-responsible"] : []),
        ],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          forceKillAfter: FORCE_KILL_AFTER,
        },
      ),
    )
    .pipe(Effect.mapError(startupError));
  yield* child.exitCode.pipe(
    Effect.exit,
    Effect.andThen(Effect.sync(() => close(helperError("N9 Computer Use exited unexpectedly.")))),
    Effect.forkScoped,
  );

  const connect = Effect.callback<NodeNet.Socket, HelperNotListening>((resume) => {
    const socket = host.connect(socketPath);
    // Stays attached for the socket's life: an unhandled "error" event would crash the server.
    socket.on("error", (cause) => resume(Effect.fail(new HelperNotListening({ cause }))));
    socket.once("connect", () => resume(Effect.succeed(socket)));
    return Effect.sync(() => socket.destroy());
  });
  const socket = yield* Effect.acquireRelease(
    connect.pipe(
      Effect.retry(Schedule.spaced("100 millis")),
      Effect.timeoutOrElse({
        duration: CONNECT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new ComputerUseError({
              code: "action_timeout",
              reason: "N9 Computer Use did not start in time.",
            }),
          ),
      }),
      Effect.catchTags({ HelperNotListening: startupError }),
      Effect.raceFirst(Deferred.await(closed)),
    ),
    (socket) =>
      Effect.sync(() => {
        close(helperError("N9 Computer Use was stopped."));
        socket.destroy();
      }),
    { interruptible: true },
  );
  const lines = new HelperLineBuffer(MAX_LINE_BYTES);
  const receive = (chunk: Buffer) => {
    const complete = lines.push(chunk);
    if (complete === null) {
      close(helperError("N9 Computer Use sent a reply that is too large."));
      return;
    }
    for (const line of complete) {
      const decoded = decodeReply(line);
      if (Option.isNone(decoded)) {
        close(helperError("N9 Computer Use sent a reply N9 could not read."));
        return;
      }
      const reply = decoded.value;
      const request = pending.get(reply.id);
      // The caller gave up on this request before the helper answered.
      if (request === undefined) continue;
      Deferred.doneUnsafe(
        request,
        reply.ok
          ? Effect.succeed(reply.result)
          : Effect.fail(
              new ComputerUseError({
                code: isErrorCode(reply.error.code) ? reply.error.code : "accessibility_error",
                reason: reply.error.message,
              }),
            ),
      );
    }
  };
  const disconnected = () => close(helperError("N9 Computer Use closed its connection."));
  socket.on("data", receive);
  socket.on("error", (cause) =>
    close(helperError("Lost the connection to N9 Computer Use.", cause)),
  );
  socket.once("close", disconnected);
  // It may have closed before these listeners were attached.
  if (socket.destroyed) disconnected();
  yield* fileSystem.remove(tokenPath, { force: true }).pipe(Effect.ignore);

  let nextId = 1;
  const send = Effect.fn("computerUse.macos.request")(function* (
    method: HelperMethod | "handshake",
    params: object,
    onSent?: () => void,
  ) {
    yield* Effect.annotateCurrentSpan({ "computer_use.method": method });
    if (Deferred.isDoneUnsafe(closed)) return yield* Deferred.await(closed);
    const id = nextId++;
    const reply = Deferred.makeUnsafe<unknown, ComputerUseError>();
    const line = yield* encodeRequest({ id, method, params, token }).pipe(
      Effect.mapError(
        (cause) =>
          new ComputerUseError({
            code: "invalid_argument",
            reason: `The ${method} parameters cannot be sent.`,
            cause,
          }),
      ),
    );
    return yield* Effect.sync(() => {
      onSent?.();
      pending.set(id, reply);
      socket.write(`${line}\n`);
    }).pipe(
      Effect.andThen(Deferred.await(reply)),
      Effect.timeoutOrElse({
        duration: REQUEST_TIMEOUT,
        orElse: () => {
          const error = new ComputerUseError({
            code: "action_timeout",
            reason: `N9 Computer Use did not answer ${method} in time.`,
          });
          // A helper that stopped answering is wedged, so the next request needs a new one.
          close(error);
          return Effect.fail(error);
        },
      }),
      Effect.ensuring(Effect.sync(() => pending.delete(id))),
    );
  });

  const capabilities = yield* send("handshake", {});
  if (!isHelperCapabilities(capabilities) || capabilities.protocolVersion !== PROTOCOL_VERSION) {
    return yield* new ComputerUseError({
      code: "provider_incompatible",
      reason:
        "This N9 Computer Use version does not match the N9 server. Update the N9 desktop app.",
    });
  }
  const session: HelperSession = { capabilities, request: send, closed };
  return session;
});
