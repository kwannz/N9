/**
 * 职责：`n9 dynamic-workflow` 的 start/stop/resume/show/list 命令，经运行中服务器的 WS RPC 操作动态 workflow。
 * 边界：不直接打开数据库或启动服务；没有服务器时明确报错。审批卡仍由线程呈现，CLI 可用 --approve 代答。
 * 不变量：CLI 只使用编排读写作用域；所有运行状态以服务器的 RPC 返回为准，不在本地缓存。
 */
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ORCHESTRATION_PROTOCOL_VERSION,
  WS_METHODS,
  WsRpcGroup,
  type DynamicWorkflowListResult,
  type DynamicWorkflowRunDetail,
  type DynamicWorkflowStartResult,
} from "@n9tools/contracts";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { jsonFlag, printJson, ThreadServerNotRunningError } from "./thread.ts";

const messageOf = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return String(error);
};

class DynamicWorkflowUsageError extends Schema.TaggedError<DynamicWorkflowUsageError>()(
  "DynamicWorkflowUsageError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

const report = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.tapError((error) => Console.error(messageOf(error))));

/** 审批卡的 CLI 摘要；有来源文件时追加 `source <path>`，同名命令才能分清跑的是哪一份。 */
export const startResultLine = (result: DynamicWorkflowStartResult): string =>
  [
    result.runId,
    result.status,
    result.scriptPath,
    result.approval === undefined
      ? ""
      : `approval: ${result.approval.name} (${result.approval.phases.length} phases)`,
    result.approval?.sourcePath === undefined ? "" : `source ${result.approval.sourcePath}`,
  ]
    .filter((part) => part.length > 0)
    .join("  ");

const printStart = (result: DynamicWorkflowStartResult, json: boolean) =>
  json
    ? printJson(result)
    : Console.log(startResultLine(result)).pipe(
        Effect.andThen(
          result.status === "awaiting_approval"
            ? Console.error(
                "Waiting for approval. Add --approve once (or --approve always) to the start or resume command.",
              )
            : Effect.void,
        ),
      );

const printDetail = (detail: DynamicWorkflowRunDetail, json: boolean) => {
  if (json) return printJson(detail);
  const { run } = detail;
  return Effect.gen(function* () {
    yield* Console.log(
      [
        run.runId,
        run.paused === true ? `${run.status} (paused)` : run.status,
        run.name,
        `created ${DateTime.formatIso(DateTime.makeUnsafe(run.createdAt))}`,
        ...(run.endedAt === undefined
          ? []
          : [`ended ${DateTime.formatIso(DateTime.makeUnsafe(run.endedAt))}`]),
      ].join("  "),
    );
    for (const phase of run.phases) {
      yield* Console.log(`  phase  ${phase.status.padEnd(9)} ${phase.title}`);
    }
    for (const agent of run.agents) {
      yield* Console.log(
        `  agent  ${agent.status.padEnd(9)} ${agent.label ?? agent.id}${
          agent.threadId === undefined ? "" : `  ${agent.threadId}`
        }`,
      );
    }
    if (detail.resultText !== undefined) yield* Console.log(detail.resultText);
  });
};

const makeClient = () => RpcClient.make(WsRpcGroup);
type Client = Effect.Success<ReturnType<typeof makeClient>>;

const withServerAuth = Effect.fn("cli.dynamicWorkflow.withServerAuth")(function* <A, E, R>(
  flags: { readonly baseDir: Option.Option<string>; readonly json: boolean },
  run: (client: Client) => Effect.Effect<A, E, R>,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: flags.json });
  const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(runtimeState)) {
    return yield* new ThreadServerNotRunningError({ baseDir: config.baseDir });
  }
  const origin = runtimeState.value.origin;
  const minimumLogLevel = flags.json ? "Error" : config.logLevel;
  return yield* Effect.gen(function* () {
    const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const session = yield* Effect.acquireRelease(
      environmentAuth.issueSession({
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        subject: "cli",
        label: "n9 dynamic workflow cli",
        ttl: Duration.minutes(2),
      }),
      (issued) =>
        environmentAuth.revokeSession(issued.sessionId, { endedBy: "process" }).pipe(Effect.ignore),
    );
    const ticket = yield* environmentAuth.issueWebSocketTicket({ sessionId: session.sessionId });
    const socketUrl = `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(Redacted.value(ticket.ticket))}`;
    const socketLayer = Socket.layerWebSocket(socketUrl).pipe(
      Layer.provide(Socket.layerWebSocketConstructorGlobal),
    );
    const protocol = RpcClient.layerProtocolSocket().pipe(
      Layer.provide(socketLayer),
      Layer.provide(RpcSerialization.layerJson),
    );
    return yield* Effect.gen(function* () {
      const client = yield* makeClient();
      return yield* run(client);
    }).pipe(Effect.provide(protocol), Effect.scoped);
  }).pipe(
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
      ),
    ),
    Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
  );
});

const scriptFlag = Flag.String("script").pipe(
  Flag.withDescription(
    "Path to the workflow .js script. Must be inside the project workspace or N9's data folder.",
  ),
);

const approveFlag = Flag.Literals("approve", ["once", "always"]).pipe(
  Flag.withDescription("Answer the approval card at once: once, or always for this script."),
  Flag.optional,
);

const decodeWorkflowArgs = Schema.decodeEffect(Schema.fromJsonString(Schema.Json));
const decodeArgs = (text: string) => decodeWorkflowArgs(text);

const startCommand = Command.make("start", {
  ...projectLocationFlags,
  script: scriptFlag,
  thread: Argument.String("thread").pipe(
    Argument.withDescription("The thread that starts the run and gets its result."),
    Argument.optional,
  ),
  threadFlag: Flag.String("thread").pipe(
    Flag.withDescription("The starting thread's id; alternative to the positional argument."),
    Flag.optional,
  ),
  name: Flag.String("name").pipe(
    Flag.withDescription("The workflow's name for the approval card; defaults to meta.name."),
    Flag.optional,
  ),
  args: Flag.String("args").pipe(
    Flag.withDescription("Structured arguments for the script, as JSON."),
    Flag.optional,
  ),
  approve: approveFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Start a dynamic workflow run in a thread's background."),
  Command.withHandler((flags) =>
    report(
      Effect.gen(function* () {
        const thread = Option.isSome(flags.threadFlag)
          ? flags.threadFlag.value
          : Option.getOrUndefined(flags.thread);
        if (thread === undefined) {
          return yield* new DynamicWorkflowUsageError({
            reason: "Pass the starting thread's id as an argument or with --thread.",
          });
        }
        const args =
          Option.isSome(flags.args) && flags.args.value.trim().length > 0
            ? yield* decodeArgs(flags.args.value)
            : undefined;
        yield* withServerAuth(flags, (client) =>
          Effect.gen(function* () {
            const started = yield* client[WS_METHODS.dynamicWorkflowStart]({
              parentThreadId: thread as never,
              scriptPath: flags.script,
              ...(Option.isSome(flags.name) ? { name: flags.name.value } : {}),
              ...(args === undefined ? {} : { args }),
            });
            const final =
              started.status === "awaiting_approval" && Option.isSome(flags.approve)
                ? yield* client[WS_METHODS.dynamicWorkflowApprove]({
                    runId: started.runId,
                    remember: flags.approve.value === "always",
                  })
                : started;
            yield* printStart(final, flags.json);
          }),
        );
      }),
    ),
  ),
);

const stopCommand = Command.make("stop", {
  ...projectLocationFlags,
  run: Argument.String("run").pipe(Argument.withDescription("Run id.")),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Stop a dynamic workflow run and every child thread it started."),
  Command.withHandler((flags) =>
    report(
      withServerAuth(flags, (client) =>
        client[WS_METHODS.dynamicWorkflowStop]({ runId: flags.run }).pipe(
          Effect.flatMap((result) => printStart(result, flags.json)),
        ),
      ),
    ),
  ),
);

const resumeCommand = Command.make("resume", {
  ...projectLocationFlags,
  run: Argument.String("run").pipe(Argument.withDescription("Run id whose archive is replayed.")),
  script: Flag.String("script").pipe(
    Flag.withDescription("Replacement script path; defaults to the archived script."),
    Flag.optional,
  ),
  approve: approveFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Replay a stopped run's archive: unchanged agents hit the log, the first changed one and after rerun.",
  ),
  Command.withHandler((flags) =>
    report(
      withServerAuth(flags, (client) =>
        Effect.gen(function* () {
          const started = yield* client[WS_METHODS.dynamicWorkflowResume]({
            runId: flags.run,
            ...(Option.isSome(flags.script) ? { scriptPath: flags.script.value } : {}),
          });
          const final =
            started.status === "awaiting_approval" && Option.isSome(flags.approve)
              ? yield* client[WS_METHODS.dynamicWorkflowApprove]({
                  runId: started.runId,
                  remember: flags.approve.value === "always",
                })
              : started;
          yield* printStart(final, flags.json);
        }),
      ),
    ),
  ),
);

const showCommand = Command.make("show", {
  ...projectLocationFlags,
  run: Argument.String("run").pipe(Argument.withDescription("Run id.")),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Show a run's phases, agents and result envelope."),
  Command.withHandler((flags) =>
    report(
      withServerAuth(flags, (client) =>
        client[WS_METHODS.dynamicWorkflowGet]({ runId: flags.run }).pipe(
          Effect.flatMap((detail) => printDetail(detail, flags.json)),
        ),
      ),
    ),
  ),
);

const listCommand = Command.make("list", {
  ...projectLocationFlags,
  thread: Flag.String("thread").pipe(
    Flag.withDescription("Only this thread's runs."),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("List dynamic workflow runs, newest first."),
  Command.withHandler((flags) =>
    report(
      withServerAuth(flags, (client) =>
        client[WS_METHODS.dynamicWorkflowList](
          Option.isSome(flags.thread) ? { parentThreadId: flags.thread.value as never } : {},
        ).pipe(
          Effect.flatMap((result: DynamicWorkflowListResult) => {
            if (flags.json) return printJson(result);
            return Effect.forEach(result.runs, (run) =>
              Console.log(
                [
                  run.runId,
                  (run.paused === true ? "paused" : run.status).padEnd(17),
                  run.name,
                  run.parentThreadId,
                ].join("  "),
              ),
            ).pipe(Effect.asVoid);
          }),
        ),
      ),
    ),
  ),
);

export const dynamicWorkflowCommand = Command.make("dynamic-workflow").pipe(
  Command.withDescription("Run a model-written dynamic workflow through the running server."),
  Command.withSubcommands([startCommand, stopCommand, resumeCommand, showCommand, listCommand]),
);
