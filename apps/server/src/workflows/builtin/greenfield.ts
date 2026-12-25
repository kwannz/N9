// 职责：process-greenfield 的 0->1 编排：澄清规格、无头仓 Bootstrap、邻近集成 worktree、recursive-dev 与收尾清理。
// 边界：模型/文件/入队/子工作流都走可注入执行器或 workflow 原语；集成 worktree 仅创建在工作区父目录。
// 核心不变量：Spec 取消时零 git 副作用；未合入时保留已验证的 worktree 与分支；仅合入成功后安全删分支。

import { PROJECT_FILE_NAME, PROJECT_FILE_SCHEMA_URL, type RuntimeMode } from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { personTaskOf } from "../process/autoRoute.ts";
import { type ApprovedSpec, runClarifySpec, type ProposedScript } from "../process/clarifySpec.ts";
import type { ProcessStartModelSelection } from "../process/startContext.ts";
import { reviewerVendor } from "../process/startGuards.ts";
import {
  type InRun,
  invoke,
  step,
  stop,
  subject,
  workflow,
  type WorkflowStop,
} from "../workflow.ts";
import { type AgentThread, agent } from "../workflowAgent.ts";
import { makeWorkflowClarifyExecutor } from "./clarifyExecutor.ts";
import { type ProcessPayload, ProcessPayloadSchema } from "./playbooks/runner.ts";
import {
  type ModelRef,
  type RecursivePayload,
  RecursiveResult,
  recursiveDev,
  type RecursiveResult as RecursiveResultType,
} from "./recursiveDev.ts";

export const GREENFIELD_WORKFLOW_NAME = "process-greenfield" as const;

/** Optional host bridge: sync approved scripts and post notices to the main thread. */
export class WorkflowProjectBridge extends Context.Service<
  WorkflowProjectBridge,
  {
    readonly syncProjectScripts: (input: {
      readonly projectId: string;
      readonly scripts: ReadonlyArray<ProposedScript>;
    }) => Effect.Effect<void>;
    readonly postThreadNotice: (input: {
      readonly threadId: string;
      readonly stepKey: string;
      readonly title: string;
      readonly text: string;
    }) => Effect.Effect<void>;
  }
>()("n9/workflows/builtin/greenfield/WorkflowProjectBridge") {}

export interface GreenfieldProbe {
  readonly hasGitHead: boolean;
  readonly isEmpty: boolean;
  readonly currentBranch?: string;
  readonly needsBootstrap?: boolean;
}

export interface GreenfieldBootstrapInput {
  readonly workspaceRoot: string;
  readonly task: string;
  readonly spec: ApprovedSpec;
  readonly approvedScripts: ReadonlyArray<ProposedScript>;
  readonly project: string;
  readonly runtimeMode?: RuntimeMode;
  readonly builderModel?: ProcessStartModelSelection;
}

export interface GreenfieldBootstrapResult {
  readonly baseRef: string;
  readonly destinationBranch: string;
}

export interface GreenfieldIntegrationInput {
  readonly workspaceRoot: string;
  readonly spec: ApprovedSpec;
  readonly hasGitHead: boolean;
  readonly baseRef?: string;
}

export interface GreenfieldIntegration {
  readonly worktreePath: string;
  readonly branch: string;
  readonly baseRef: string;
}

export interface GreenfieldCleanupInput {
  readonly workspaceRoot: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly merged: boolean;
  readonly spec?: ApprovedSpec;
}

export type GreenfieldInvokeOutcome =
  | { readonly outcome: "completed"; readonly value: RecursiveResultType }
  | {
      readonly outcome: "failed" | "stopped" | "skipped" | "cancelled";
      readonly reason: string;
    };

export interface GreenfieldExecutor<R = never> {
  readonly probeWorkspace: (input: {
    readonly workspaceRoot: string;
  }) => Effect.Effect<GreenfieldProbe, never, R>;
  readonly clarify: (input: {
    readonly task: string;
    readonly workspaceRoot: string;
    readonly workspaceEmpty: boolean;
    readonly writeToDisk: boolean;
  }) => Effect.Effect<ApprovedSpec, WorkflowStop, R>;
  readonly bootstrap: (
    input: GreenfieldBootstrapInput,
  ) => Effect.Effect<GreenfieldBootstrapResult, WorkflowStop, R>;
  readonly prepareIntegration: (
    input: GreenfieldIntegrationInput,
  ) => Effect.Effect<GreenfieldIntegration, never, R>;
  readonly invokeRecursiveDev: (
    payload: RecursivePayload,
  ) => Effect.Effect<GreenfieldInvokeOutcome, never, R>;
  readonly cleanup: (input: GreenfieldCleanupInput) => Effect.Effect<void, never, R>;
  readonly cleanDestinationSpec?: (input: {
    readonly workspaceRoot: string;
    readonly spec: ApprovedSpec;
  }) => Effect.Effect<void, never, R>;
  readonly syncProjectScripts?: (input: {
    readonly projectId: string;
    readonly scripts: ReadonlyArray<ProposedScript>;
  }) => Effect.Effect<void, never, R>;
  readonly postNotice?: (input: {
    readonly threadId: string;
    readonly stepKey: string;
    readonly title: string;
    readonly text: string;
  }) => Effect.Effect<void, never, R>;
}

const ProbeSchema = Schema.Struct({
  hasGitHead: Schema.Boolean,
  isEmpty: Schema.Boolean,
  currentBranch: Schema.optionalKey(Schema.String),
  needsBootstrap: Schema.optionalKey(Schema.Boolean),
});

const BootstrapScriptResultSchema = Schema.Struct({
  id: Schema.String,
  command: Schema.String,
  exitCode: Schema.Number,
  summary: Schema.String,
});

const BootstrapVerificationSchema = Schema.Struct({
  passed: Schema.Boolean,
  results: Schema.Array(BootstrapScriptResultSchema),
});
type BootstrapVerification = typeof BootstrapVerificationSchema.Type;

const IntegrationSchema = Schema.Struct({
  worktreePath: Schema.String,
  branch: Schema.String,
  baseRef: Schema.String,
});

export const greenfieldShortRunId = (runId: string): string => {
  const normalized = runId.toLowerCase().replace(/[^a-z0-9]/gu, "");
  return (normalized === "" ? "run" : normalized).slice(0, 8);
};

export const greenfieldIntegrationLocation = (
  path: Pick<Path.Path, "basename" | "dirname" | "join">,
  workspaceRoot: string,
  runId: string,
): { readonly path: string; readonly branch: string } => {
  const shortRunId = greenfieldShortRunId(runId);
  return {
    path: path.join(
      path.dirname(workspaceRoot),
      `${path.basename(workspaceRoot)}.n9-integration-${shortRunId}`,
    ),
    branch: `n9/greenfield/${shortRunId}`,
  };
};

const specPathOf = (spec: ApprovedSpec): string =>
  spec.specPath.trim() === "" ? `docs/spec/${spec.slug}.md` : spec.specPath;

const scriptIconOf = (id: string): string | undefined => {
  const lower = id.trim().toLowerCase();
  return lower === "test" ||
    lower === "lint" ||
    lower === "build" ||
    lower === "debug" ||
    lower === "configure" ||
    lower === "play"
    ? lower
    : undefined;
};

export const greenfieldN9Json = (scripts: ReadonlyArray<ProposedScript>): string =>
  `${JSON.stringify(
    {
      $schema: PROJECT_FILE_SCHEMA_URL,
      scripts: scripts.map((script) => {
        const icon = scriptIconOf(script.id);
        return {
          name: script.id,
          command: script.command,
          ...(icon === undefined ? {} : { icon }),
        };
      }),
    },
    null,
    2,
  )}\n`;

export const greenfieldBootstrapFiles = (
  spec: ApprovedSpec,
  approvedScripts: ReadonlyArray<ProposedScript>,
): Readonly<Record<string, string>> => ({
  [specPathOf(spec)]: spec.specMarkdown,
  [PROJECT_FILE_NAME]: greenfieldN9Json(approvedScripts),
});

export const greenfieldBootstrapBrief = (input: GreenfieldBootstrapInput): string =>
  [
    "You are bootstrapping a brand-new project from its approved specification.",
    "Create a minimal compilable and testable project skeleton in the workspace root.",
    "The specification and n9.json are already written in the workspace root; keep them intact.",
    "Do not commit or change git history; N9 commits the baseline after verifying the approved scripts.",
    "Run every approved script in the workspace root and return structured results with passed and each script's id, command, exitCode, and summary.",
    "passed must be true only when every approved script exited 0.",
    "",
    `Task: ${input.task.trim()}`,
    `Specification: ${specPathOf(input.spec)}`,
    "",
    input.spec.specMarkdown.trim(),
    "",
    "Approved scripts that must pass in the workspace root:",
    ...input.approvedScripts.map((script) => `- ${script.id}: ${script.command}`),
  ].join("\n");

export const greenfieldBootstrapRetryBrief = (
  input: GreenfieldBootstrapInput,
  failure: string,
): string =>
  [
    greenfieldBootstrapBrief(input),
    "",
    "The previous bootstrap verification did not pass:",
    failure.trim(),
    "",
    "Fix the workspace so every approved script passes, then re-run them and return the structured verification result.",
  ].join("\n");

export const greenfieldBootstrapVerificationFailure = (
  verification: BootstrapVerification | undefined,
  scripts: ReadonlyArray<ProposedScript>,
): string | undefined => {
  if (verification === undefined) return "The builder returned no verification result.";
  const failures: Array<string> = [];
  if (!verification.passed) failures.push("The builder reported passed=false.");
  for (const script of scripts) {
    const result = verification.results.find((entry) => entry.id === script.id);
    if (result === undefined) {
      failures.push(`Approved script "${script.id}" is missing from the verification results.`);
      continue;
    }
    if (result.exitCode !== 0) {
      const summary = result.summary.trim().slice(0, 500);
      failures.push(
        `Approved script "${script.id}" (${script.command}) exited ${result.exitCode}${summary === "" ? "" : `: ${summary}`}`,
      );
    }
  }
  return failures.length === 0 ? undefined : failures.join("\n");
};

const modelSelectionToAgentModel = (selection: ProcessStartModelSelection | undefined) => {
  if (selection === undefined) return undefined;
  const options = selection.options?.flatMap((option) =>
    typeof option.value === "string" || typeof option.value === "boolean"
      ? [{ id: option.id, value: option.value }]
      : [],
  );
  return {
    instanceId: selection.instanceId,
    model: selection.model,
    ...(options === undefined || options.length === 0 ? {} : { options }),
  };
};

const modelRefOf = (
  selection: ProcessStartModelSelection | undefined,
  reviewers: ReadonlyArray<ModelRef>,
): ModelRef | undefined => {
  if (selection === undefined) return undefined;
  const matching = reviewers.find(
    (reviewer) =>
      reviewer.instanceId === selection.instanceId && reviewer.model === selection.model,
  );
  const selectedOptions = selection.options?.flatMap((option) =>
    typeof option.value === "string" || typeof option.value === "boolean"
      ? [{ id: option.id, value: option.value }]
      : [],
  );
  const options =
    selectedOptions !== undefined && selectedOptions.length > 0
      ? selectedOptions
      : matching?.options;
  return {
    vendor: matching?.vendor ?? reviewerVendor(undefined, selection.model),
    instanceId: selection.instanceId,
    model: selection.model,
    ...(options === undefined || options.length === 0 ? {} : { options }),
  };
};

const uniqueModelRefs = (refs: ReadonlyArray<ModelRef>): ReadonlyArray<ModelRef> => {
  const seen = new Set<string>();
  const unique: Array<ModelRef> = [];
  for (const ref of refs) {
    const key = `${ref.vendor}\0${ref.instanceId}\0${ref.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(ref);
  }
  return unique;
};

const failureReasonOf = (cause: Cause.Cause<unknown>): string => {
  const failure = Cause.squash(cause);
  if (
    typeof failure === "object" &&
    failure !== null &&
    "reason" in failure &&
    typeof (failure as { readonly reason?: unknown }).reason === "string"
  ) {
    return (failure as { readonly reason: string }).reason;
  }
  if (failure instanceof Error) return failure.message;
  return String(failure);
};

/**
 * 跑完一条 greenfield 流程：探查并澄清规格，空仓/模板仓先 bootstrap，再建邻近集成 worktree，
 * 交给 recursive-dev 实施与合入；合入成功才移除 worktree 与分支，未合入时保留并补写规格。
 */
export const runGreenfield = Effect.fn("process.greenfield.run")(function* <R>(
  payload: ProcessPayload,
  runId: string,
  executor: GreenfieldExecutor<R>,
): Effect.fn.Return<RecursiveResultType, WorkflowStop, R> {
  const workspaceRoot = payload.workspaceRoot;
  if (workspaceRoot === undefined || workspaceRoot.trim() === "") {
    return yield* stop("process-greenfield requires a workspace root.");
  }
  const task = payload.task;
  if (task === undefined || task.trim() === "") {
    return yield* stop("process-greenfield requires a task.");
  }

  const probe = yield* executor.probeWorkspace({ workspaceRoot });
  const spec = yield* executor.clarify({
    task,
    workspaceRoot,
    workspaceEmpty: probe.isEmpty,
    writeToDisk: true,
  });

  let integration: GreenfieldIntegration | undefined;
  let merged = false;
  let completedResult: RecursiveResultType | undefined;
  let stoppedReason: string | undefined;

  const body = Effect.gen(function* () {
    const approvedScripts =
      payload.approvedScripts !== undefined && payload.approvedScripts.length > 0
        ? payload.approvedScripts
        : spec.proposedScripts;
    if (approvedScripts.length === 0) {
      return yield* stop(
        "process-greenfield needs at least one approved script to verify the baseline.",
      );
    }
    const scriptSummary = approvedScripts
      .map((script) => `- ${script.id}: ${script.command}`)
      .join("\n");
    if (payload.project !== undefined && executor.syncProjectScripts !== undefined) {
      yield* executor.syncProjectScripts({ projectId: payload.project, scripts: approvedScripts });
    }
    if (executor.postNotice !== undefined) {
      yield* executor.postNotice({
        threadId: payload.thread.threadId,
        stepKey: "spec-approved",
        title: `Spec approved: ${spec.title}`,
        text: [
          `Approved specification: ${spec.title}`,
          `Path: ${specPathOf(spec)}`,
          "Verification scripts:",
          scriptSummary,
        ].join("\n"),
      });
    }

    const project = payload.project ?? workspaceRoot;
    const runtimeMode = payload.runtimeMode ?? "approval-required";
    const reviewers = uniqueModelRefs(payload.reviewers ?? []);
    const builderRef =
      modelRefOf(payload.builderModel, reviewers) ??
      modelRefOf(payload.clarifierModel, reviewers) ??
      reviewers[0];
    const evaluatorRef =
      modelRefOf(payload.clarifierModel, reviewers) ??
      modelRefOf(payload.builderModel, reviewers) ??
      reviewers[0];
    if (builderRef === undefined || evaluatorRef === undefined) {
      return yield* stop(
        "process-greenfield needs a builder or clarifier model, or at least one reviewer, to run recursive-dev.",
      );
    }
    const recursiveReviewers =
      reviewers.length > 0 ? reviewers : uniqueModelRefs([builderRef, evaluatorRef]);
    const recursiveTask = [
      task.trim(),
      `Approved specification: ${specPathOf(spec)}`,
      spec.specMarkdown.trim(),
    ]
      .filter((part) => part !== "")
      .join("\n\n");
    const initialDestinationBranch =
      probe.currentBranch ??
      (payload.baseRef !== undefined && payload.baseRef !== "HEAD" ? payload.baseRef : "main");

    let baseRef = payload.baseRef ?? "HEAD";
    let destinationBranch = initialDestinationBranch;
    if (!probe.hasGitHead || probe.needsBootstrap === true) {
      const bootstrapped = yield* executor.bootstrap({
        workspaceRoot,
        task,
        spec,
        approvedScripts,
        project,
        runtimeMode,
        ...(payload.builderModel === undefined ? {} : { builderModel: payload.builderModel }),
      });
      baseRef = bootstrapped.baseRef;
      destinationBranch = bootstrapped.destinationBranch;
    }

    const prepared = yield* executor.prepareIntegration({
      workspaceRoot,
      spec,
      hasGitHead: probe.hasGitHead,
      baseRef,
    });
    integration = prepared;

    if (
      probe.hasGitHead &&
      probe.needsBootstrap !== true &&
      executor.cleanDestinationSpec !== undefined
    ) {
      yield* executor.cleanDestinationSpec({ workspaceRoot, spec });
    }

    const recursivePayload: RecursivePayload = {
      task: recursiveTask,
      project,
      baseRef: prepared.baseRef,
      runtimeMode,
      builder: builderRef,
      evaluator: evaluatorRef,
      reviewers: recursiveReviewers,
      approvedScripts,
      integration: {
        cwd: prepared.worktreePath,
        branch: prepared.branch,
        humanApproved: true,
      },
      destination: { cwd: workspaceRoot, branch: destinationBranch },
      confirmDecomposition: false,
    };
    const outcome = yield* executor.invokeRecursiveDev(recursivePayload);
    if (outcome.outcome !== "completed") {
      return yield* stop(`recursive-dev ${outcome.outcome}: ${outcome.reason}`);
    }
    merged = outcome.value.landing?.outcome === "merged";
    completedResult = outcome.value;
    return outcome.value;
  });

  const bodyWithStopReason = body.pipe(
    Effect.tapCause((cause) =>
      Effect.sync(() => {
        stoppedReason = failureReasonOf(cause);
      }),
    ),
  );

  return yield* bodyWithStopReason.pipe(
    Effect.ensuring(
      Effect.suspend(() => {
        const prepared = integration;
        const cleanup =
          prepared === undefined
            ? Effect.void
            : executor.cleanup({
                workspaceRoot,
                worktreePath: prepared.worktreePath,
                branch: prepared.branch,
                merged,
                spec,
              });
        const postNotice = executor.postNotice;
        const notice =
          postNotice === undefined
            ? Effect.void
            : Effect.suspend(() => {
                const statusTitle =
                  stoppedReason !== undefined
                    ? "Greenfield stopped"
                    : merged
                      ? "Greenfield merged"
                      : "Greenfield finished";
                const lines: Array<string> = [`Specification: ${spec.title} (${specPathOf(spec)})`];
                if (stoppedReason !== undefined) {
                  lines.push("Status: stopped", `Reason: ${stoppedReason}`);
                } else if (merged) {
                  const commit =
                    completedResult?.landing?.commit ?? completedResult?.integration?.head;
                  lines.push(
                    "Status: merged",
                    ...(commit === undefined ? [] : [`Commit: ${commit}`]),
                  );
                } else {
                  lines.push(
                    `Status: not merged (${completedResult?.landing?.outcome ?? "completed without landing"})`,
                  );
                }
                if (!merged && prepared !== undefined) {
                  lines.push(
                    `Preserved worktree: ${prepared.worktreePath}`,
                    `Preserved branch: ${prepared.branch}`,
                  );
                }
                return postNotice({
                  threadId: payload.thread.threadId,
                  stepKey: "summary",
                  title: statusTitle,
                  text: lines.join("\n"),
                });
              });
        return cleanup.pipe(Effect.andThen(notice));
      }),
    ),
  );
});

const fileSystemService = Effect.flatMap(Effect.serviceOption(FileSystem.FileSystem), (found) =>
  Option.isSome(found)
    ? Effect.succeed(found.value)
    : Effect.die(new Error("FileSystem service is unavailable.")),
);

const pathService = Effect.flatMap(Effect.serviceOption(Path.Path), (found) =>
  Option.isSome(found)
    ? Effect.succeed(found.value)
    : Effect.die(new Error("Path service is unavailable.")),
);

const spawnerService = Effect.flatMap(
  Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner),
  (found) =>
    Option.isSome(found)
      ? Effect.succeed(found.value)
      : Effect.die(new Error("ChildProcessSpawner service is unavailable.")),
);

interface CommandResult {
  readonly ok: boolean;
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

const runCommand = Effect.fn("workflow.greenfield.runCommand")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: ChildProcess.CommandOptions,
) {
  const spawner = yield* spawnerService;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const started = yield* spawner.spawn(ChildProcess.make(command, args, options)).pipe(
        Effect.map((handle) => ({ _tag: "ok" as const, handle })),
        Effect.catch((error) => Effect.succeed({ _tag: "error" as const, detail: String(error) })),
      );
      if (started._tag === "error") {
        return { ok: false, code: -1, stdout: "", stderr: started.detail };
      }
      return yield* Effect.all(
        [
          started.handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          started.handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
          started.handle.exitCode,
        ],
        { concurrency: 3 },
      ).pipe(
        Effect.map(([stdout, stderr, exitCode]) => ({
          ok: true,
          code: Number(exitCode),
          stdout,
          stderr,
        })),
        Effect.catch((error) =>
          Effect.succeed({ ok: false, code: -1, stdout: "", stderr: String(error) }),
        ),
      );
    }),
  );
});

const runGit = (
  args: ReadonlyArray<string>,
  cwd: string,
): Effect.Effect<CommandResult, never, never> =>
  runCommand("git", ["-C", cwd, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

const GREENFIELD_TEMPLATE_FILES: ReadonlySet<string> = new Set([
  "README.md",
  "assets/icon.svg",
  ".gitignore",
]);
const PROJECT_MANIFEST_FILES = [
  "package.json",
  "Cargo.toml",
  "pyproject.toml",
  "go.mod",
  "n9.json",
  "n9.json",
] as const;
const BOOTSTRAP_ATTEMPTS = 3;

export const probeWorkspace = Effect.fn("workflow.greenfield.probeWorkspace")(function* (
  workspaceRoot: string,
) {
  const fileSystem = yield* fileSystemService;
  const path = yield* pathService;
  const root = path.resolve(workspaceRoot);
  const exists = yield* fileSystem.exists(root).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return { hasGitHead: false, isEmpty: true } satisfies GreenfieldProbe;
  const info = yield* fileSystem.stat(root).pipe(Effect.option);
  if (Option.isNone(info) || info.value.type !== "Directory") {
    return { hasGitHead: false, isEmpty: true } satisfies GreenfieldProbe;
  }
  const entries = yield* fileSystem
    .readDirectory(root)
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
  const isEmpty = entries.every((name) => name === ".git");
  const head = yield* runGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], root);
  const hasGitHead = head.ok && head.code === 0 && head.stdout.trim() !== "";
  const branch = hasGitHead
    ? yield* runGit(["symbolic-ref", "--short", "--quiet", "HEAD"], root)
    : undefined;
  const currentBranch =
    branch !== undefined && branch.ok && branch.code === 0 && branch.stdout.trim() !== ""
      ? branch.stdout.trim()
      : undefined;
  let needsBootstrap = false;
  if (hasGitHead) {
    const count = yield* runGit(["rev-list", "--count", "HEAD"], root);
    if (count.ok && count.code === 0 && Number(count.stdout.trim()) === 1) {
      const listed = yield* runGit(["ls-files"], root);
      if (listed.ok && listed.code === 0) {
        const tracked = listed.stdout
          .split(/\r?\n/u)
          .map((entry) => entry.trim())
          .filter((entry) => entry !== "");
        if (tracked.length > 0 && tracked.every((entry) => GREENFIELD_TEMPLATE_FILES.has(entry))) {
          let hasProjectManifest = false;
          for (const manifest of PROJECT_MANIFEST_FILES) {
            const present = yield* fileSystem
              .exists(path.join(root, manifest))
              .pipe(Effect.orElseSucceed(() => false));
            if (present) {
              hasProjectManifest = true;
              break;
            }
          }
          if (!hasProjectManifest) needsBootstrap = true;
        }
      }
    }
  }
  return {
    hasGitHead,
    isEmpty,
    ...(currentBranch === undefined ? {} : { currentBranch }),
    ...(needsBootstrap ? { needsBootstrap: true } : {}),
  } satisfies GreenfieldProbe;
});

export const bootstrapWorkspace = Effect.fn("workflow.greenfield.bootstrap")(function* (
  input: GreenfieldBootstrapInput,
) {
  const destinationBranch = yield* step(
    "greenfield/bootstrap/init",
    { returns: Schema.String },
    Effect.gen(function* () {
      const fileSystem = yield* fileSystemService;
      const path = yield* pathService;
      const root = path.resolve(input.workspaceRoot);
      yield* fileSystem.makeDirectory(root, { recursive: true });
      const existingHead = yield* runGit(
        ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
        root,
      );
      let branch = "main";
      if (existingHead.ok && existingHead.code === 0 && existingHead.stdout.trim() !== "") {
        const current = yield* runGit(["symbolic-ref", "--short", "--quiet", "HEAD"], root);
        if (current.ok && current.code === 0 && current.stdout.trim() !== "") {
          branch = current.stdout.trim();
        }
      } else {
        const initialized = yield* runGit(["init", "-b", "main"], root);
        if (!initialized.ok || initialized.code !== 0) {
          const plain = yield* runGit(["init"], root);
          if (!plain.ok || plain.code !== 0) {
            return yield* Effect.die(new Error(`git init failed: ${plain.stderr || plain.stdout}`));
          }
          const symbolic = yield* runGit(["symbolic-ref", "HEAD", "refs/heads/main"], root);
          if (!symbolic.ok || symbolic.code !== 0) {
            return yield* Effect.die(
              new Error(`git symbolic-ref failed: ${symbolic.stderr || symbolic.stdout}`),
            );
          }
        }
      }
      const files = greenfieldBootstrapFiles(input.spec, input.approvedScripts);
      for (const [relativePath, contents] of Object.entries(files)) {
        const target = path.join(root, relativePath);
        yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
        yield* fileSystem.writeFileString(target, contents);
      }
      return branch;
    }),
  );

  const model = modelSelectionToAgentModel(input.builderModel);
  let thread: AgentThread | undefined;
  let failure: string | undefined;
  for (let attempt = 0; attempt < BOOTSTRAP_ATTEMPTS; attempt++) {
    const brief =
      attempt === 0
        ? greenfieldBootstrapBrief(input)
        : greenfieldBootstrapRetryBrief(
            input,
            failure ?? "The previous bootstrap verification did not pass.",
          );
    const name =
      attempt === 0 ? "greenfield/bootstrap/build" : `greenfield/bootstrap/build/${attempt}`;
    const options =
      thread === undefined
        ? {
            project: input.project,
            workspace: { type: "root" as const },
            ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
            ...(model === undefined ? {} : { model }),
            brief,
            originalTask: personTaskOf(input.task),
            returns: BootstrapVerificationSchema,
          }
        : { thread, brief, returns: BootstrapVerificationSchema };
    const outcome = yield* agent.try(name, options);
    if (outcome.outcome !== "done") {
      return yield* stop(`Greenfield bootstrap builder failed: ${outcome.reason}`);
    }
    if (outcome.thread.threadId !== "") thread = outcome.thread;
    const gap = greenfieldBootstrapVerificationFailure(outcome.value, input.approvedScripts);
    if (gap === undefined) {
      failure = undefined;
      break;
    }
    failure = gap;
    if (attempt === BOOTSTRAP_ATTEMPTS - 1) {
      return yield* stop(
        `Greenfield bootstrap verification failed after ${BOOTSTRAP_ATTEMPTS} attempts: ${gap}`,
      );
    }
  }

  const baseRef = yield* step(
    "greenfield/bootstrap/commit",
    { returns: Schema.String },
    Effect.gen(function* () {
      const status = yield* runGit(["status", "--porcelain"], input.workspaceRoot);
      const existingHead = yield* runGit(
        ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
        input.workspaceRoot,
      );
      if (
        status.ok &&
        status.code === 0 &&
        status.stdout.trim() === "" &&
        existingHead.ok &&
        existingHead.code === 0 &&
        existingHead.stdout.trim() !== ""
      ) {
        return existingHead.stdout.trim();
      }
      const added = yield* runGit(["add", "-A"], input.workspaceRoot);
      if (!added.ok || added.code !== 0) {
        return yield* Effect.die(new Error(`git add failed: ${added.stderr || added.stdout}`));
      }
      const committed = yield* runGit(
        [
          "-c",
          "user.name=N9",
          "-c",
          "user.email=n9@berserkapi.com",
          "commit",
          "-m",
          "Initial greenfield baseline",
        ],
        input.workspaceRoot,
      );
      if (!committed.ok || committed.code !== 0) {
        return yield* Effect.die(
          new Error(`git commit failed: ${committed.stderr || committed.stdout}`),
        );
      }
      const head = yield* runGit(["rev-parse", "HEAD"], input.workspaceRoot);
      if (!head.ok || head.code !== 0) {
        return yield* Effect.die(
          new Error(`git rev-parse HEAD failed: ${head.stderr || head.stdout}`),
        );
      }
      return head.stdout.trim();
    }),
  );
  return { baseRef, destinationBranch };
});

export const cleanGreenfieldWorkspaceSpec = Effect.fn("workflow.greenfield.cleanWorkspaceSpec")(
  function* (workspaceRoot: string, specPath: string) {
    const fileSystem = yield* fileSystemService;
    const path = yield* pathService;
    const root = path.resolve(workspaceRoot);
    const target = path.resolve(root, specPath);
    const relative = path.relative(root, target);
    if (
      relative === "" ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      return;
    }
    const gitPath = relative.split(path.sep).join("/");
    const tracked = yield* runGit(["ls-files", "--error-unmatch", "--", gitPath], root);
    if (tracked.ok && tracked.code === 0) {
      const status = yield* runGit(["status", "--porcelain", "--", gitPath], root);
      if (status.ok && status.code === 0 && status.stdout.trim() !== "") {
        yield* runGit(["checkout", "--", gitPath], root);
      }
      return;
    }
    const exists = yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false));
    if (exists) yield* fileSystem.remove(target, { force: true });
  },
);

export const ensureGreenfieldIntegrationSpec = Effect.fn(
  "workflow.greenfield.ensureIntegrationSpec",
)(function* (input: {
  readonly worktreePath: string;
  readonly spec: ApprovedSpec;
  readonly baseRef: string;
  readonly hasGitHead: boolean;
}) {
  if (!input.hasGitHead) return input.baseRef;
  const fileSystem = yield* fileSystemService;
  const path = yield* pathService;
  const specPath = specPathOf(input.spec);
  const specFile = path.join(input.worktreePath, specPath);
  const exists = yield* fileSystem.exists(specFile).pipe(Effect.orElseSucceed(() => false));
  if (exists) {
    const current = yield* fileSystem.readFileString(specFile).pipe(Effect.option);
    if (Option.isSome(current) && current.value === input.spec.specMarkdown) {
      return input.baseRef;
    }
  }
  yield* fileSystem.makeDirectory(path.dirname(specFile), { recursive: true });
  yield* fileSystem.writeFileString(specFile, input.spec.specMarkdown);
  const staged = yield* runGit(["add", specPath], input.worktreePath);
  if (!staged.ok || staged.code !== 0) {
    return yield* Effect.die(new Error(`git add failed: ${staged.stderr || staged.stdout}`));
  }
  const committed = yield* runGit(
    [
      "-c",
      "user.name=N9",
      "-c",
      "user.email=n9@berserkapi.com",
      "commit",
      "-m",
      `Update approved specification: ${input.spec.title}`,
    ],
    input.worktreePath,
  );
  if (!committed.ok || committed.code !== 0) {
    return yield* Effect.die(
      new Error(`git commit failed: ${committed.stderr || committed.stdout}`),
    );
  }
  const head = yield* runGit(["rev-parse", "HEAD"], input.worktreePath);
  if (!head.ok || head.code !== 0) {
    return yield* Effect.die(new Error(`git rev-parse HEAD failed: ${head.stderr || head.stdout}`));
  }
  return head.stdout.trim();
});

export const cleanupGreenfieldWorkspace = Effect.fn("workflow.greenfield.cleanup")(function* (
  input: GreenfieldCleanupInput,
) {
  const fileSystem = yield* fileSystemService;
  const path = yield* pathService;
  const root = path.resolve(input.workspaceRoot);
  if (input.merged) {
    yield* runGit(["worktree", "remove", "--force", input.worktreePath], root);
    yield* runGit(["worktree", "prune"], root);
    yield* runGit(["branch", "-d", input.branch], root);
    return;
  }
  if (input.spec === undefined) return;
  const target = path.resolve(root, specPathOf(input.spec));
  const relative = path.relative(root, target);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return;
  }
  yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
  yield* fileSystem.writeFileString(target, input.spec.specMarkdown);
});

export const makeWorkflowGreenfieldExecutor = (
  payload: ProcessPayload,
  runId: string,
): GreenfieldExecutor<InRun> => ({
  probeWorkspace: ({ workspaceRoot }) =>
    step("greenfield/probe", { returns: ProbeSchema }, probeWorkspace(workspaceRoot)),
  clarify: (input) =>
    runClarifySpec(
      {
        task: input.task,
        workspaceRoot: input.workspaceRoot,
        workspaceEmpty: input.workspaceEmpty,
        writeToDisk: input.writeToDisk,
        ...(payload.clarifierModel === undefined ? {} : { clarifierModel: payload.clarifierModel }),
      },
      makeWorkflowClarifyExecutor({
        runId,
        thread: { threadId: payload.thread.threadId },
        taskPosted: payload.taskUnposted !== true,
        ...(payload.project === undefined ? {} : { project: payload.project }),
        ...(payload.workspace === undefined ? {} : { workspace: payload.workspace }),
        ...(payload.clarifierModel === undefined ? {} : { clarifierModel: payload.clarifierModel }),
      }),
    ),
  bootstrap: bootstrapWorkspace,
  prepareIntegration: (input) =>
    step(
      "greenfield/integration/prepare",
      { returns: IntegrationSchema },
      Effect.gen(function* () {
        const fileSystem = yield* fileSystemService;
        const path = yield* pathService;
        const root = path.resolve(input.workspaceRoot);
        const location = greenfieldIntegrationLocation(path, root, runId);
        yield* fileSystem.makeDirectory(path.dirname(location.path), { recursive: true });
        yield* runGit(["worktree", "remove", "--force", location.path], root);
        yield* runGit(["branch", "-D", location.branch], root);
        const added = yield* runGit(
          ["worktree", "add", "-b", location.branch, location.path, input.baseRef ?? "HEAD"],
          root,
        );
        if (!added.ok || added.code !== 0) {
          return yield* Effect.die(
            new Error(`git worktree add failed: ${added.stderr || added.stdout}`),
          );
        }
        const initialHead = yield* runGit(["rev-parse", "HEAD"], location.path);
        if (!initialHead.ok || initialHead.code !== 0) {
          return yield* Effect.die(
            new Error(`git rev-parse HEAD failed: ${initialHead.stderr || initialHead.stdout}`),
          );
        }
        const integrationBaseRef = yield* ensureGreenfieldIntegrationSpec({
          worktreePath: location.path,
          spec: input.spec,
          baseRef: initialHead.stdout.trim(),
          hasGitHead: input.hasGitHead,
        });
        return {
          worktreePath: location.path,
          branch: location.branch,
          baseRef: integrationBaseRef,
        };
      }),
    ),
  invokeRecursiveDev: (recursivePayload) =>
    invoke("recursive-dev", recursiveDev, recursivePayload).pipe(
      Effect.map((outcome): GreenfieldInvokeOutcome =>
        outcome.outcome === "completed"
          ? { outcome: "completed", value: outcome.value }
          : { outcome: outcome.outcome, reason: outcome.reason },
      ),
    ),
  cleanDestinationSpec: (input) =>
    step(
      "greenfield/integration/clean-destination-spec",
      { returns: Schema.Void },
      cleanGreenfieldWorkspaceSpec(input.workspaceRoot, specPathOf(input.spec)),
    ),
  syncProjectScripts: (input) =>
    step(
      "greenfield/sync-scripts",
      { returns: Schema.Void },
      Effect.gen(function* () {
        const bridge = yield* Effect.serviceOption(WorkflowProjectBridge);
        if (Option.isSome(bridge)) yield* bridge.value.syncProjectScripts(input);
      }),
    ),
  postNotice: (input) =>
    step(
      `greenfield/notice/${input.stepKey}`,
      { returns: Schema.Void },
      Effect.gen(function* () {
        const bridge = yield* Effect.serviceOption(WorkflowProjectBridge);
        if (Option.isSome(bridge)) {
          yield* bridge.value.postThreadNotice({
            ...input,
            stepKey: `${runId}:${input.stepKey}`,
          });
        }
      }),
    ),
  cleanup: (input) =>
    step("greenfield/cleanup", { returns: Schema.Void }, cleanupGreenfieldWorkspace(input)),
});

const makeGreenfield = (
  executorFor: (payload: ProcessPayload, runId: string) => GreenfieldExecutor<InRun>,
) =>
  workflow(
    GREENFIELD_WORKFLOW_NAME,
    {
      version: 1,
      payload: ProcessPayloadSchema,
      returns: RecursiveResult,
      asks: { process: "Process gate", "recursive-dev": "Recursive dev gate" },
      resumeAfter: [],
    },
    (payload, run) =>
      Effect.gen(function* () {
        yield* subject({ threadId: payload.thread.threadId });
        return yield* runGreenfield(payload, run.id, executorFor(payload, run.id));
      }),
  );

export const greenfield = makeGreenfield(makeWorkflowGreenfieldExecutor);
