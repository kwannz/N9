// 职责：每个操作启动一次 python3 运行 runtime.py，并在解释器缺少 PyGObject 时换用系统 Python。
// 边界：只负责进程与文本；脚本拒绝的错误码由 bridgeErrors 映射，进程超时与强杀由 ProcessRunner 完成。
// 不变量：操作只经 stdin 传入，不进 argv、日志或磁盘；只有脚本在执行操作之前退出时才允许重试。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import { ComputerUseError } from "@n9tools/contracts";
import { stripAppImageRuntimeEnv } from "@n9tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@n9tools/shared/HostProcess";
import { resolveCommandPath } from "@n9tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { BeforeSend } from "../protocol.ts";
import * as ProcessRunner from "../../processRunner.ts";
import {
  encodeBridgeRequest,
  MAX_RESPONSE_BYTES,
  parseBridgeResponse,
  REQUEST_TIMEOUT_MS,
} from "./bridgeProtocol.ts";
import type { BridgeRequest } from "./bridgeProtocol.ts";

// Distribution python3-gi and AT-SPI packages install only for the system interpreter.
const SYSTEM_PYTHON = "/usr/bin/python3";
const STDERR_TAIL_CHARS = 1_000;
const PACKAGES = "python3-gi gir1.2-atspi-2.0 at-spi2-core";
// runtime.py prints this before it does anything, so another interpreter cannot repeat an action.
const MISSING_PYGOBJECT = /PyGObject unavailable in interpreter: (.+)/;

export const make = Effect.fn("DesktopScript.linuxBridge.make")(function* (scriptPath: string) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  // The mount's libraries would break the system interpreter.
  const env = stripAppImageRuntimeEnv(yield* HostProcess.Environment);

  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const findInterpreters = Effect.gen(function* () {
    const onPath = yield* resolveCommandPath("python3", { env });
    const hasSystem = yield* fileSystem
      .exists(SYSTEM_PYTHON)
      .pipe(Effect.orElseSucceed(() => false));
    // Not compared by real path: a virtual environment shares the system binary but not its packages.
    return [...new Set([...(onPath ? [onPath] : []), ...(hasSystem ? [SYSTEM_PYTHON] : [])])];
  }).pipe(Effect.provideContext(services));
  /** The interpreter that last ran the runtime; until one has, each request looks again. */
  let working: string | undefined;

  return Effect.fn("DesktopScript.linuxRequest")(function* (
    request: BridgeRequest,
    beforeSend: BeforeSend,
  ) {
    const stdin = encodeBridgeRequest(request);
    const interpreters = working === undefined ? yield* findInterpreters : [working];
    if (interpreters.length === 0) {
      return yield* new ComputerUseError({
        code: "unsupported_capability",
        reason: `Computer use on Linux needs python3, and none was found. Install python3 with ${PACKAGES}, then retry.`,
      });
    }
    yield* beforeSend;
    for (const command of interpreters) {
      const output = yield* runner
        .run({
          command,
          args: [scriptPath],
          env,
          stdin,
          timeout: REQUEST_TIMEOUT_MS,
          maxOutputBytes: MAX_RESPONSE_BYTES,
        })
        .pipe(
          Effect.catchTags({
            ProcessTimeoutError: (cause) =>
              Effect.fail(
                new ComputerUseError({
                  code: "action_timeout",
                  reason: `The computer-use runtime did not answer within ${REQUEST_TIMEOUT_MS / 1000} seconds. The action may already have taken effect.`,
                  cause,
                }),
              ),
          }),
          Effect.mapError((cause) =>
            cause._tag === "ComputerUseError"
              ? cause
              : new ComputerUseError({
                  code: "accessibility_error",
                  reason: "The computer-use runtime could not be run.",
                  cause,
                }),
          ),
        );
      if (output.stdout.trim() === "" && MISSING_PYGOBJECT.test(output.stderr)) {
        working = undefined;
        continue;
      }
      working = command;
      const response = parseBridgeResponse(output.stdout);
      if (response) return response;
      // The runtime answers its own refusals, so this one crashed, perhaps after it acted.
      const detail = output.stderr.trim().slice(-STDERR_TAIL_CHARS);
      return yield* new ComputerUseError({
        code: "accessibility_error",
        reason: `The computer-use runtime stopped without a valid response, and the action may already have taken effect${detail ? `: ${detail}` : "."}`,
      });
    }
    return yield* new ComputerUseError({
      code: "unsupported_capability",
      reason: `Computer use on Linux needs the PyGObject and AT-SPI packages, which ${interpreters.join(" and ")} cannot load. Install ${PACKAGES}, then retry.`,
    });
  });
});
