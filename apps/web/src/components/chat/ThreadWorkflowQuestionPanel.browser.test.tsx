import {
  EnvironmentId,
  type WorkflowQuestion,
  type WorkflowRun,
  type WorkflowRunsSnapshot,
} from "@n9tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { ThreadWorkflowQuestionPanel } from "./ThreadWorkflowQuestionPanel";

const environmentId = EnvironmentId.make("laptop");
const threadId = "thread-1";
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString();
const run = (runId: string, fields: Partial<WorkflowRun> = {}): WorkflowRun => ({
  runId,
  workflow: "process-greenfield",
  version: 1,
  title: runId,
  status: "waiting",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: at(0),
  updatedAt: at(0),
  endedAt: null,
  subject: {
    kind: "thread",
    key: threadId,
    address: { threadId },
    title: "Thread",
    url: null,
  },
  ...fields,
});
const question = (
  runId: string,
  request: unknown,
  name = "approve",
  minute = 1,
): WorkflowQuestion => ({
  runId,
  name,
  request: request as never,
  askedAt: at(minute),
  thread: null,
});

const state = vi.hoisted(() => ({
  liveRequest: { query: "workflows-live" },
  aboutRequest: { query: "workflows-about" },
  liveSnapshot: { workflows: [], runs: [], questions: [] } as WorkflowRunsSnapshot,
  about: {
    runs: [] as ReadonlyArray<WorkflowRun>,
    questions: [] as ReadonlyArray<WorkflowQuestion>,
  },
  commands: [] as Array<Record<string, unknown>>,
  canAnswer: true,
}));
const allowed = Atom.make(true);
const denied = Atom.make(false);

// oxlint-disable t4code/no-mock-soup-in-tests -- 本切片按验收要求验证面板在 server/query/command 原子接缝下的渲染、必答校验与只读禁用，故用最小替身隔离这三个全局运行时。
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      workflowsLive: (() => state.liveRequest) as never,
      workflowRunsAbout: (() => state.aboutRequest) as never,
      answerWorkflowQuestion: {
        ...actual.serverEnvironment.answerWorkflowQuestion,
        permissionAtom: () => (state.canAnswer ? allowed : denied),
      },
    },
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((request: unknown) => {
    const answered = (data: unknown) => ({
      data,
      error: null,
      isPending: false,
      refresh: vi.fn(),
    });
    if (request === state.liveRequest) return answered(state.liveSnapshot);
    if (request === state.aboutRequest) return answered(state.about);
    return answered(null);
  }) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => (value: { readonly input: unknown }) => {
    state.commands.push(value.input as Record<string, unknown>);
    return Promise.resolve(AsyncResult.success(undefined));
  }) as never,
}));
vi.mock("../ChatMarkdown", () => ({
  default: ({ text }: { readonly text: string }) => <div data-testid="markdown">{text}</div>,
}));

function setup() {
  state.liveSnapshot = { workflows: [], runs: [], questions: [] };
  state.about = { runs: [], questions: [] };
  state.commands = [];
  state.canAnswer = true;
}

describe("ThreadWorkflowQuestionPanel", () => {
  it("renders nothing without active questions for this thread", async () => {
    setup();
    const otherThread = "other-thread";
    state.liveSnapshot = {
      workflows: [],
      runs: [
        run("other", {
          subject: {
            kind: "thread",
            key: otherThread,
            address: { threadId: otherThread },
            title: "Other",
            url: null,
          },
        }),
      ],
      questions: [
        question("other", {
          title: "Other thread?",
          choices: ["Yes", "No"],
        }),
      ],
    };
    await using screen = await render(
      <ThreadWorkflowQuestionPanel environmentId={environmentId} threadId={threadId} />,
    );
    expect(screen.container.querySelector("[data-thread-workflow-question]")).toBeNull();
    expect(screen.container.textContent).toBe("");
  });

  it("shows the title, body, links, and choices, highlighting the first and offering no skip", async () => {
    setup();
    state.liveSnapshot = {
      workflows: [],
      runs: [run("run-1")],
      questions: [
        question(
          "run-1",
          {
            title: "Choose the rollout?",
            choices: ["Approve", "Revise"],
            choiceDetails: [{ value: "Revise", description: "Ask for changes" }],
            data: { body: "# Spec\n\nDetails" },
            links: [{ label: "The spec", url: "https://example.com/spec" }],
          },
          "plan",
          1,
        ),
        question("run-1", { title: "Later question", choices: ["Yes"] }, "later", 2),
      ],
    };
    await using screen = await render(
      <ThreadWorkflowQuestionPanel environmentId={environmentId} threadId={threadId} />,
    );
    await expect.element(screen.getByText("Choose the rollout?")).toBeVisible();
    expect(screen.getByTestId("markdown").element().textContent).toContain("# Spec");
    await expect.element(screen.getByText("The spec")).toBeVisible();
    await expect.element(screen.getByText("Ask for changes")).toBeVisible();
    await expect.element(screen.getByText("1 / 2")).toBeVisible();
    const approve = screen.getByRole("button", { name: "Approve" });
    const revise = screen.getByRole("button", { name: "Revise" });
    expect(approve.element().className).toContain("bg-primary");
    expect(revise.element().className).not.toContain("bg-primary");
    const labels = [...screen.container.querySelectorAll("button")].map((button) =>
      button.textContent?.trim(),
    );
    expect(labels.some((label) => /skip|dismiss|close/i.test(label ?? ""))).toBe(false);

    await approve.click();
    await vi.waitFor(() =>
      expect(state.commands).toEqual([{ runId: "run-1", name: "plan", choice: "Approve" }]),
    );
  });

  it("marks the panel for composer focus handoff and exposes a focusable choice", async () => {
    setup();
    state.liveSnapshot = {
      workflows: [],
      runs: [run("run-1")],
      questions: [
        question("run-1", { title: "Approve?", choices: ["Approve", "Revise"] }, "plan", 1),
      ],
    };
    await using screen = await render(
      <ThreadWorkflowQuestionPanel environmentId={environmentId} threadId={threadId} />,
    );
    const panel = screen.container.querySelector<HTMLElement>(
      '[data-testid="workflow-question-panel"]',
    );
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute("data-thread-workflow-question")).toBe("true");
    const approve = screen.getByRole("button", { name: "Approve" }).element() as HTMLButtonElement;
    approve.focus();
    expect(document.activeElement).toBe(approve);
  });

  it("requires a non-empty reason for a requireReason choice before submitting", async () => {
    setup();
    state.liveSnapshot = {
      workflows: [],
      runs: [run("run-1")],
      questions: [
        question(
          "run-1",
          {
            title: "Approve the spec?",
            choices: ["Approve", "Revise"],
            choiceDetails: [
              { value: "Revise", description: "Ask for changes", requireReason: true },
            ],
          },
          "plan",
          1,
        ),
      ],
    };
    await using screen = await render(
      <ThreadWorkflowQuestionPanel environmentId={environmentId} threadId={threadId} />,
    );
    await screen.getByRole("button", { name: "Revise" }).click();
    await expect.element(screen.getByRole("textbox", { name: /Reason/ })).toBeVisible();
    await expect.element(screen.getByRole("alert")).toBeVisible();
    expect(state.commands).toEqual([]);

    await screen.getByRole("textbox", { name: /Reason/ }).fill("Tighten the scope");
    await screen.getByRole("button", { name: "Submit" }).click();
    await vi.waitFor(() =>
      expect(state.commands).toEqual([
        { runId: "run-1", name: "plan", choice: "Revise", reason: "Tighten the scope" },
      ]),
    );
  });

  it("disables choices and does not submit when the answer permission is false", async () => {
    setup();
    state.canAnswer = false;
    state.liveSnapshot = {
      workflows: [],
      runs: [run("run-1")],
      questions: [
        question("run-1", { title: "Approve?", choices: ["Approve", "Revise"] }, "plan", 1),
      ],
    };
    await using screen = await render(
      <ThreadWorkflowQuestionPanel environmentId={environmentId} threadId={threadId} />,
    );
    const approve = screen.getByRole("button", { name: "Approve" });
    const revise = screen.getByRole("button", { name: "Revise" });
    await expect.element(approve).toBeDisabled();
    await expect.element(revise).toBeDisabled();
    (approve.element() as HTMLButtonElement).click();
    expect(state.commands).toEqual([]);
  });
});
