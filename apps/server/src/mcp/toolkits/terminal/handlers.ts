/**
 * 职责：把 `n9_terminal_run` 接到 `LinkedCommands`。
 * 边界：只解码、调用、转换错误；权限在 `McpToolAccess.runsLinkedCommand`。
 * 不变量：此处理器只在接收方机器上执行，发起方的调用已被转发走。
 */
import { OrchestratorMcpFailure } from "@n9tools/contracts";
import * as Effect from "effect/Effect";

import * as LinkedCommands from "../../../terminal/LinkedCommands.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DEFAULT_WAIT_TIMEOUT_MS } from "../../threadAccess.ts";
import { TerminalToolkit } from "./tools.ts";

const refuse = (error: Error) =>
  Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }));

export const layer = McpToolAccess.toLayer(TerminalToolkit, {
  n9_terminal_run: McpToolAccess.runsLinkedCommand(({ command, cwd, timeoutMs }) =>
    Effect.gen(function* () {
      const commands = yield* LinkedCommands.LinkedCommands;
      return yield* commands
        .run({ command, cwd, timeoutMs: timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS })
        .pipe(
          Effect.catchTags({
            LinkedCommandFolderError: refuse,
            LinkedCommandLinesError: refuse,
          }),
          Effect.mapError((error) =>
            error._tag === "OrchestratorMcpFailure"
              ? error
              : new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message:
                    error._tag === "ProcessSpawnError"
                      ? "That machine could not start the command."
                      : "The command started on that machine, but its result was lost. Check what it did before running it again.",
                }),
          ),
        );
    }),
  ),
});
