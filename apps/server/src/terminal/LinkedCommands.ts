/**
 * 职责：为已链接机器上的代理在本机执行一条命令，返回退出码与有界输出。
 * 边界：只负责进程；谁可以调用由 `McpToolAccess.runsLinkedCommand` 判定。
 * 不变量：命令返回、超时或取消后，其进程组内不留存活进程；输出内存占用有上限。
 */
import * as HostProcess from "@n9tools/shared/HostProcess";
import { expandHomePath } from "@n9tools/provider-core/server/pathExpansion";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";
import { shouldExcludeTerminalEnvKey } from "./Manager.ts";

/** Kept per stream. The end is kept: that is where a failing command says why. */
export const MAX_OUTPUT_BYTES = 16 * 1024;

export class LinkedCommandFolderError extends Schema.TaggedError<LinkedCommandFolderError>()(
  "LinkedCommandFolderError",
  { cwd: Schema.String },
) {
  override get message(): string {
    return `The folder ${this.cwd} does not exist on this machine. Leave out cwd to use the home folder.`;
  }
}

/** `cmd.exe /c` runs the first line only and reports its result as the whole command's. */
export class LinkedCommandLinesError extends Schema.TaggedError<LinkedCommandLinesError>()(
  "LinkedCommandLinesError",
  {},
) {
  override get message(): string {
    return "Nothing ran. That machine runs Windows, where a command must be one line. Join the steps with && and try again.";
  }
}

export interface LinkedCommandResult {
  /** Null when it timed out; 128 plus the signal number when a signal ended it. */
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly timedOut: boolean;
}

export class LinkedCommands extends Context.Service<
  LinkedCommands,
  {
    readonly run: (input: {
      readonly command: string;
      readonly cwd?: string | undefined;
      readonly timeoutMs: number;
    }) => Effect.Effect<
      LinkedCommandResult,
      LinkedCommandFolderError | LinkedCommandLinesError | ProcessRunner.ProcessRunError
    >;
  }
>()("n9/terminal/LinkedCommands") {}

/** Keeps the last `MAX_OUTPUT_BYTES` of a stream, including one a timeout cut off. */
const outputTail = () => {
  let kept = Buffer.alloc(0);
  let truncated = false;
  return {
    push: (chunk: Uint8Array) => {
      kept = Buffer.concat([kept, chunk]);
      if (kept.byteLength <= MAX_OUTPUT_BYTES) return;
      truncated = true;
      kept = Buffer.from(kept.subarray(kept.byteLength - MAX_OUTPUT_BYTES));
    },
    text: () => {
      let start = 0;
      // A cut can land inside a character: skip what is left of it.
      while (truncated && start < 3 && (kept[start] ?? 0) >> 6 === 0b10) start += 1;
      return kept.subarray(start).toString("utf8");
    },
    truncated: () => truncated,
  };
};

const make = Effect.gen(function* () {
  const processes = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const onWindows = yield* HostProcess.isWindows;
  // What the integrated terminal hides from its shells, N9's own credentials included.
  const unset = Object.fromEntries(
    Object.keys(environment).flatMap((key) =>
      shouldExcludeTerminalEnvKey(key) ? [[key, undefined]] : [],
    ),
  );

  const run: LinkedCommands["Service"]["run"] = Effect.fn("LinkedCommands.run")(function* (input) {
    if (onWindows && /[\r\n]/u.test(input.command)) return yield* new LinkedCommandLinesError();
    const cwd = path.resolve(home, expandHomePath(input.cwd ?? home, home));
    const isFolder = yield* fileSystem.stat(cwd).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );
    if (!isFolder) return yield* new LinkedCommandFolderError({ cwd });
    const stdout = outputTail();
    const stderr = outputTail();
    const result = yield* processes.run({
      command: "shell",
      args: [],
      // Nobody can answer a prompt, so a command that reads stdin ends instead of waiting.
      shellLine: onWindows ? input.command : `exec </dev/null\n${input.command}`,
      cwd,
      env: unset,
      timeout: input.timeoutMs,
      timeoutBehavior: "timedOutResult",
      onStdoutChunk: stdout.push,
      onStderrChunk: stderr.push,
      // The tails above hold the output, so a timeout still returns what came before it.
      maxOutputBytes: 0,
      outputMode: "truncate",
    });
    return {
      exitCode: result.code,
      stdout: stdout.text(),
      stderr: stderr.text(),
      truncated: stdout.truncated() || stderr.truncated(),
      timedOut: result.timedOut,
    };
  });

  return LinkedCommands.of({ run });
});

export const layer = Layer.effect(LinkedCommands, make);
