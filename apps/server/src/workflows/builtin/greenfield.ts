// 职责：process-greenfield 的 0->1 编排：澄清规格、无头仓 Bootstrap、邻近集成 worktree、recursive-dev 与收尾清理。
// 边界：模型/文件/入队/子工作流都走可注入执行器或 workflow 原语；集成 worktree 仅创建在工作区父目录。
// 核心不变量：Spec 取消时零 git 副作用；无论子工作流成功/失败/拒绝都清理邻近 worktree；仅合入成功后安全删分支。

import type { RuntimeMode } from "@t4tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { type ApprovedSpec, runClarifySpec, type ProposedScript } from "../process/clarifySpec.ts";
import type { ProcessStartModelSelection } from "../process/startContext.ts";
import {
  type InRun,
  invoke,
  step,
  stop,
  subject,
  workflow,
  type WorkflowStop,
} from "../workflow.ts";
import { agent } from "../workflowAgent.ts";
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

export interface GreenfieldProbe {
  readonly hasGitHead: boolean;
  readonly isEmpty: boolean;
  readonly currentBranch?: string;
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
  ) => Effect.Effect<GreenfieldBootstrapResult, never, R>;
  readonly prepareIntegration: (
    input: GreenfieldIntegrationInput,
  ) => Effect.Effect<GreenfieldIntegration, never, R>;
  readonly invokeRecursiveDev: (
    payload: RecursivePayload,
  ) => Effect.Effect<GreenfieldInvokeOutcome, never, R>;
  readonly cleanup: (input: GreenfieldCleanupInput) => Effect.Effect<void, never, R>;
}

const ProbeSchema = Schema.Struct({
  hasGitHead: Schema.Boolean,
  isEmpty: Schema.Boolean,
  currentBranch: Schema.optionalKey(Schema.String),
});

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
      `${path.basename(workspaceRoot)}.t4-integration-${shortRunId}`,
    ),
    branch: `t4/greenfield/${shortRunId}`,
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

export const greenfieldT4Json = (scripts: ReadonlyArray<ProposedScript>): string =>
  `${JSON.stringify(
    {
      $schema: "https://t4.codes/schema/t4.json",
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
  "t4.json": greenfieldT4Json(approvedScripts),
});

export const greenfieldBootstrapBrief = (input: GreenfieldBootstrapInput): string =>
  [
    "You are bootstrapping a brand-new project from its approved specification.",
    "Create a minimal compilable and testable project skeleton in the workspace root.",
    "The specification and t4.json are already written in the workspace root; keep them intact.",
    "Do not commit or change git history; T4 commits the baseline after verifying the approved scripts.",
    "",
    `Task: ${input.task.trim()}`,
    `Specification: ${specPathOf(input.spec)}`,
    "",
    input.spec.specMarkdown.trim(),
    "",
    "Approved scripts that must pass in the workspace root:",
    ...input.approvedScripts.map((script) => `- ${script.id}: ${script.command}`),
  ].join("\n");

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
  return {
    vendor: matching?.vendor ?? selection.instanceId,
    instanceId: selection.instanceId,
    model: selection.model,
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

/**
 * 跑完一条 greenfield 流程：探查并澄清规格，空仓先 bootstrap，再建邻近集成 worktree，
 * 交给 recursive-dev 实施与合入，最后无论结局都清理 worktree（合入成功才安全删临时分支）。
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
    writeToDisk: false,
  });

  const approvedScripts =
    payload.approvedScripts !== undefined && payload.approvedScripts.length > 0
      ? payload.approvedScripts
      : spec.proposedScripts;
  if (approvedScripts.length === 0) {
    return yield* stop(
      "process-greenfield needs at least one approved script to verify the baseline.",
    );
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

  let integration: GreenfieldIntegration | undefined;
  let merged = false;
  const initialDestinationBranch =
    probe.currentBranch ??
    (payload.baseRef !== undefined && payload.baseRef !== "HEAD" ? payload.baseRef : "main");

  const body = Effect.gen(function* () {
    let baseRef = payload.baseRef ?? "HEAD";
    let destinationBranch = initialDestinationBranch;
    if (!probe.hasGitHead) {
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
    return outcome.value;
  });

  return yield* body.pipe(
    Effect.ensuring(
      Effect.suspend(() => {
        const prepared = integration;
        return prepared === undefined
          ? Effect.void
          : executor.cleanup({
              workspaceRoot,
              worktreePath: prepared.worktreePath,
              branch: prepared.branch,
              merged,
            });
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

const runScript = (command: string, cwd: string): Effect.Effect<CommandResult, never, never> =>
  runCommand(command, [], {
    cwd,
    shell: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

const probeWorkspace = Effect.fn("workflow.greenfield.probeWorkspace")(function* (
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
  return {
    hasGitHead,
    isEmpty,
    ...(currentBranch === undefined ? {} : { currentBranch }),
  } satisfies GreenfieldProbe;
});

const bootstrapWorkspace = Effect.fn("workflow.greenfield.bootstrap")(function* (
  input: GreenfieldBootstrapInput,
) {
  yield* step(
    "greenfield/bootstrap/init",
    { returns: Schema.Void },
    Effect.gen(function* () {
      const fileSystem = yield* fileSystemService;
      const path = yield* pathService;
      const root = path.resolve(input.workspaceRoot);
      yield* fileSystem.makeDirectory(root, { recursive: true });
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
      const files = greenfieldBootstrapFiles(input.spec, input.approvedScripts);
      for (const [relativePath, contents] of Object.entries(files)) {
        const target = path.join(root, relativePath);
        yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
        yield* fileSystem.writeFileString(target, contents);
      }
    }),
  );

  const model = modelSelectionToAgentModel(input.builderModel);
  yield* agent("greenfield/bootstrap/build", {
    project: input.project,
    workspace: { type: "root" },
    ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
    ...(model === undefined ? {} : { model }),
    brief: greenfieldBootstrapBrief(input),
  });

  yield* step(
    "greenfield/bootstrap/verify",
    { returns: Schema.Void },
    Effect.gen(function* () {
      for (const script of input.approvedScripts) {
        const result = yield* runScript(script.command, input.workspaceRoot);
        if (!result.ok || result.code !== 0) {
          const detail = (result.stderr.trim() || result.stdout.trim()).slice(-2000);
          return yield* Effect.die(
            new Error(
              `Approved script "${script.id}" failed (exit ${result.code})${detail === "" ? "" : `: ${detail}`}`,
            ),
          );
        }
      }
    }),
  );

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
          "user.name=T4",
          "-c",
          "user.email=t4@t4.codes",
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
  return { baseRef, destinationBranch: "main" };
});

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
      "user.name=T4",
      "-c",
      "user.email=t4@t4.codes",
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
        ...(payload.project === undefined ? {} : { project: payload.project }),
        ...(payload.runtimeMode === undefined ? {} : { runtimeMode: payload.runtimeMode }),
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
  cleanup: (input) =>
    step(
      "greenfield/cleanup",
      { returns: Schema.Void },
      Effect.gen(function* () {
        const path = yield* pathService;
        const root = path.resolve(input.workspaceRoot);
        yield* runGit(["worktree", "remove", "--force", input.worktreePath], root);
        yield* runGit(["worktree", "prune"], root);
        if (input.merged) {
          yield* runGit(["branch", "-d", input.branch], root);
        }
      }),
    ),
});

export const makeGreenfield = (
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
