// 职责：流程启动前的穷尽式需求澄清与规格确认状态机：探查工作区、单步追问、确认后落盘/入库。
// 边界：纯状态机，适配器负责模型评估、提问 UI、文件写入与存储；本文件不直接做 I/O。
// 核心不变量：非空工作区先探查再追问；无跳过出口、无轮数截断；取消/超时以 WorkflowStop 退出且不落盘。

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { stop, type WorkflowStop } from "../workflow.ts";
import type { AskAnswer, AskChoice } from "../workflowAgent.ts";
import type { ProcessStartModelSelection } from "./startContext.ts";

export const CUSTOM_CLARIFY_CHOICE = "custom" as const;

export interface ClarificationQAEntry {
  readonly question: string;
  readonly answer: string;
  readonly reason?: string;
}

export interface ClarificationQuestion {
  readonly question: string;
  readonly recommendedChoice: string;
  readonly otherChoices: ReadonlyArray<string>;
  readonly rationale: string;
}

export interface ProposedScript {
  readonly id: string;
  readonly command: string;
}

export type ClarificationResult =
  | ({ readonly status: "ask" } & ClarificationQuestion)
  | {
      readonly status: "ready";
      readonly slug: string;
      readonly title: string;
      readonly specMarkdown: string;
      readonly proposedScripts?: ReadonlyArray<ProposedScript>;
    };

export interface ApprovedSpec {
  readonly slug: string;
  readonly title: string;
  readonly specMarkdown: string;
  readonly specPath: string;
  readonly proposedScripts: ReadonlyArray<ProposedScript>;
  readonly rounds: number;
  readonly qaHistory: ReadonlyArray<ClarificationQAEntry>;
}

export interface ClarifySpecInput {
  readonly task: string;
  readonly workspaceRoot?: string;
  readonly workspaceEmpty?: boolean;
  readonly writeToDisk?: boolean;
  readonly clarifierModel?: ProcessStartModelSelection;
}

export interface ClarifySpecExecutor<R = never> {
  readonly exploreWorkspace: (input: {
    readonly workspaceRoot: string;
    readonly task: string;
  }) => Effect.Effect<string, never, R>;
  readonly evaluateClarification: (input: {
    readonly task: string;
    readonly workspaceSummary: string | undefined;
    readonly qaHistory: ReadonlyArray<ClarificationQAEntry>;
    readonly round: number;
    readonly clarifierModel?: ProcessStartModelSelection;
  }) => Effect.Effect<ClarificationResult, WorkflowStop, R>;
  readonly askQuestion: (
    name: string,
    input: {
      readonly title: string;
      readonly body: string;
      readonly choices: ReadonlyArray<AskChoice<string>>;
    },
  ) => Effect.Effect<Option.Option<AskAnswer<string>>, never, R>;
  readonly confirmSpec: (
    name: string,
    input: {
      readonly title: string;
      readonly specMarkdown: string;
      readonly slug: string;
      readonly choices: ReadonlyArray<AskChoice<"approve" | "revise" | "cancel">>;
    },
  ) => Effect.Effect<Option.Option<AskAnswer<"approve" | "revise" | "cancel">>, never, R>;
  readonly writeSpecToWorkspace: (input: {
    readonly workspaceRoot: string | undefined;
    readonly slug: string;
    readonly specPath: string;
    readonly specMarkdown: string;
    readonly writeToDisk: boolean;
  }) => Effect.Effect<void, never, R>;
  readonly saveSpecToStore: (spec: ApprovedSpec) => Effect.Effect<void, never, R>;
  readonly journal?: (name: string, value: unknown) => Effect.Effect<void, never, R>;
}

export const sanitizeSpecSlug = (raw: string): string => {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64)
    .replace(/-+$/gu, "");
  return slug === "" ? "spec" : slug;
};

const clarifyBody = (result: ClarificationQuestion): string =>
  [result.rationale, `Recommended: ${result.recommendedChoice}`]
    .filter((part) => part.trim() !== "")
    .join("\n\n");

const clarifyChoices = (result: ClarificationQuestion): ReadonlyArray<AskChoice<string>> => {
  const recommended = `(Recommended) ${result.recommendedChoice}`;
  const seen = new Set<string>([recommended, CUSTOM_CLARIFY_CHOICE]);
  const choices: Array<AskChoice<string>> = [{ value: recommended }];
  for (const choice of result.otherChoices) {
    if (seen.has(choice)) continue;
    seen.add(choice);
    choices.push({ value: choice });
  }
  choices.push({
    value: CUSTOM_CLARIFY_CHOICE,
    description: "Describe a different answer in your own words.",
    requireReason: true,
  });
  return choices;
};

export const formatSpecConfirmationMarkdown = (
  specMarkdown: string,
  proposedScripts: ReadonlyArray<ProposedScript>,
): string => {
  const scripts =
    proposedScripts.length === 0
      ? "_None_"
      : proposedScripts.map((script) => `- \`${script.id}\`: \`${script.command}\``).join("\n");
  return `${specMarkdown.trimEnd()}\n\n## Proposed Verification Scripts\n\n${scripts}`;
};

const confirmChoices: ReadonlyArray<AskChoice<"approve" | "revise" | "cancel">> = [
  { value: "approve", description: "Approve and write this spec." },
  {
    value: "revise",
    description: "Send feedback and return to clarification.",
    requireReason: true,
  },
  { value: "cancel", description: "Stop without writing this spec." },
];

export const runClarifySpec = Effect.fn("process.clarifySpec")(function* <R>(
  input: ClarifySpecInput,
  executor: ClarifySpecExecutor<R>,
): Effect.fn.Return<ApprovedSpec, WorkflowStop, R> {
  const journal = (name: string, value: unknown): Effect.Effect<void, never, R> =>
    executor.journal === undefined ? Effect.void : executor.journal(name, value);

  const workspaceRoot = input.workspaceRoot;
  let workspaceSummary: string | undefined;
  if (input.workspaceEmpty !== true && workspaceRoot !== undefined && workspaceRoot.trim() !== "") {
    workspaceSummary = yield* executor.exploreWorkspace({ workspaceRoot, task: input.task });
    yield* journal("clarify/explore", { workspaceSummary });
  }

  let round = 0;
  let confirmCount = 0;
  const qaHistory: Array<ClarificationQAEntry> = [];

  while (true) {
    const result = yield* executor.evaluateClarification({
      task: input.task,
      workspaceSummary,
      qaHistory: qaHistory.slice(),
      round,
      ...(input.clarifierModel === undefined ? {} : { clarifierModel: input.clarifierModel }),
    });
    if (result.status === "ask") {
      round += 1;
      const answerOption = yield* executor.askQuestion(`clarify/${round}`, {
        title: result.question,
        body: clarifyBody(result),
        choices: clarifyChoices(result),
      });
      if (Option.isNone(answerOption)) {
        return yield* stop("The clarification question was cancelled or timed out.");
      }
      const answer = answerOption.value;
      const entry: ClarificationQAEntry = {
        question: result.question,
        answer:
          answer.choice === CUSTOM_CLARIFY_CHOICE && answer.reason !== undefined
            ? answer.reason
            : answer.choice,
        ...(answer.reason === undefined ? {} : { reason: answer.reason }),
      };
      qaHistory.push(entry);
      yield* journal(`clarify/answer/${round}`, entry);
      continue;
    }

    confirmCount += 1;
    const confirmation = yield* executor.confirmSpec(`confirm/spec/${confirmCount}`, {
      title: result.title,
      specMarkdown: formatSpecConfirmationMarkdown(
        result.specMarkdown,
        result.proposedScripts ?? [],
      ),
      slug: result.slug,
      choices: confirmChoices,
    });
    if (Option.isNone(confirmation)) {
      return yield* stop("The spec confirmation was cancelled or timed out.");
    }
    const answer = confirmation.value;
    if (answer.choice === "cancel") {
      return yield* stop("The person cancelled the spec.");
    }
    if (answer.choice === "revise") {
      const feedback = answer.reason ?? answer.choice;
      const entry: ClarificationQAEntry = {
        question: `Spec confirmation ${confirmCount}`,
        answer: feedback,
        ...(answer.reason === undefined ? {} : { reason: answer.reason }),
      };
      qaHistory.push(entry);
      yield* journal(`clarify/revise/${confirmCount}`, entry);
      continue;
    }

    const cleanSlug = sanitizeSpecSlug(result.slug);
    const specPath = `docs/spec/${cleanSlug}.md`;
    const writeToDisk =
      input.writeToDisk ?? (input.workspaceRoot !== undefined && input.workspaceRoot !== "");
    yield* executor.writeSpecToWorkspace({
      workspaceRoot: input.workspaceRoot,
      slug: cleanSlug,
      specPath,
      specMarkdown: result.specMarkdown,
      writeToDisk,
    });
    const approved: ApprovedSpec = {
      slug: cleanSlug,
      title: result.title,
      specMarkdown: result.specMarkdown,
      specPath,
      proposedScripts: result.proposedScripts ?? [],
      rounds: round,
      qaHistory: qaHistory.slice(),
    };
    yield* executor.saveSpecToStore(approved);
    yield* journal("clarify/approved", approved);
    return approved;
  }
});
