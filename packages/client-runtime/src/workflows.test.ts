import {
  applyWorkflowRunsUpdate,
  type WorkflowQuestion,
  type WorkflowRun,
  type WorkflowStep,
} from "@n9tools/contracts";
import * as fc from "fast-check";
import type { M } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  allWorkflowRunNodes,
  buildWorkflowFeed,
  buildWorkflowTimeline,
  composerProcessStartPlan,
  defaultWorkflowListTab,
  defaultWorkflowRunId,
  groupWorkflowRuns,
  formatWorkflowQuestionChoice,
  isLongWorkflowQuestionChoice,
  readWorkflowQuestion,
  selectThreadWorkflowQuestions,
  workflowAgentSummary,
  workflowChip,
  workflowFlowFocus,
  processStartPlan,
  workflowPausedBeat,
  workflowQuestionChoiceLabel,
  workflowRunInvolves,
  workflowRunLists,
  workflowRunNow,
  workflowRunRefreshKey,
  workflowRunChildren,
  workflowRunState,
  workflowOneLine,
  workflowSaidStart,
  workflowTriggerLine,
} from "./workflows.ts";

const two = (value: number) => String(value).padStart(2, "0");
const at = (minute: number, second = 0) => `2026-11-01T00:${two(minute)}:${two(second)}.000Z`;

const run = (runId: string, fields: Partial<WorkflowRun> = {}): WorkflowRun => ({
  runId,
  workflow: "release",
  version: 1,
  title: runId,
  status: "running",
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
  ...fields,
});
const step = (
  name: string,
  kind: WorkflowStep["kind"],
  from: string,
  to: string | null,
  fields: Partial<WorkflowStep> = {},
): WorkflowStep => ({
  name,
  kind,
  status: to === null ? "running" : "completed",
  attempts: 1,
  detail: null,
  threadId: null,
  environmentId: null,
  result: null,
  said: null,
  startedAt: from,
  endedAt: to,
  ...fields,
});
const question = (runId: string, request: unknown = { title: "Ship?" }): WorkflowQuestion => ({
  runId,
  name: "approve",
  request: request as never,
  askedAt: at(1),
  thread: null,
});

describe("groupWorkflowRuns", () => {
  const registered = [
    { name: "release", version: 1, triggers: ["webhook tags"] },
    { name: "check", version: 1, triggers: [] },
    { name: "report", version: 2, triggers: ["daily at 09:00"] },
  ];

  it("puts what waits on a person first, then each workflow with its own runs", () => {
    const groups = groupWorkflowRuns(
      registered,
      [
        run("done", { status: "completed", endedAt: at(9) }),
        run("busy"),
        run("parent", { status: "waiting", detail: "check" }),
        // The child is what is paused, so its parent is the entry that needs someone.
        run("child", {
          workflow: "check",
          status: "paused",
          parentRunId: "parent",
          parentStep: "check",
        }),
        run("asks", { workflow: "old", status: "waiting", detail: "approve" }),
        run("orphan", { workflow: "old", status: "completed", endedAt: at(8), parentRunId: "x" }),
      ],
      [question("asks")],
    );
    expect(groups.needsYou.map((node) => node.run.runId)).toEqual(["parent", "asks"]);
    expect(groups.needsYou[0]?.children.map((node) => node.run.runId)).toEqual(["child"]);
    expect(
      groups.workflows.map((section) => [
        section.name,
        workflowTriggerLine(section),
        [...section.active, ...section.finished].map((node) => node.run.runId),
      ]),
    ).toEqual([
      // What is under way comes first, then what has run, then what only exists.
      ["release", "Starts on webhook tags", ["busy", "done"]],
      ["old", "No longer registered on this server", ["orphan"]],
      ["check", "Runs as part of other workflows", []],
      ["report", "Starts on daily at 09:00", []],
    ]);
    expect(allWorkflowRunNodes(groups).map((node) => node.run.runId)).toEqual([
      "parent",
      "child",
      "asks",
      "busy",
      "done",
      "orphan",
    ]);
    // Opening the page lands on the first thing to act on, not on its untroubled parent.
    expect(defaultWorkflowRunId(groups)).toBe("child");
  });
});

describe("the list of runs", () => {
  const only = (fields: Partial<WorkflowRun>, questions: ReadonlyArray<WorkflowQuestion> = []) =>
    allWorkflowRunNodes(groupWorkflowRuns([], [run("a", fields)], questions))[0]!;

  it("gives a run the word the thread list would, and says what it is at", () => {
    const told = (fields: Partial<WorkflowRun>, questions?: ReadonlyArray<WorkflowQuestion>) => {
      const node = only(fields, questions);
      return `${workflowRunState(node).word}: ${workflowRunNow(node)}`;
    };
    expect(told({ status: "waiting", detail: "agent review" })).toBe("Working: review is working");
    expect(told({ status: "waiting", detail: "sleep night" })).toBe("Sleeping: Sleeping at night");
    expect(told({ status: "waiting", detail: "ci" })).toBe("Waiting: Waiting for ci");
    expect(told({ status: "waiting", detail: "approve" }, [question("a")])).toBe(
      "Needs you: Asks: Ship?",
    );
    expect(told({ status: "paused", detail: "build: exit 1\n  at build.ts" })).toBe(
      "Paused: build: exit 1",
    );
    expect(told({ status: "completed", endedAt: at(1), result: { merged: "ba6ac73" } })).toBe(
      "Done: merged: ba6ac73",
    );
    expect(told({ status: "cancelled", endedAt: at(1), detail: "superseded" })).toBe(
      "Cancelled: superseded",
    );
  });

  it("says a run needs you while a run it invoked asks, whatever else it is at", () => {
    const told = (fields: Partial<WorkflowRun>) => {
      const groups = groupWorkflowRuns(
        [],
        [
          run("parent", fields),
          run("child", { workflow: "check", status: "waiting", parentRunId: "parent" }),
        ],
        [question("child")],
      );
      const parent = groups.needsYou[0]!;
      return `${workflowRunState(parent).word}: ${workflowRunNow(parent)}`;
    };
    for (const detail of ["agent review", "sleep night", "queue builders"]) {
      expect(told({ status: "waiting", detail })).toBe("Needs you: child: Asks: Ship?");
    }
    expect(told({ status: "running" })).toBe("Needs you: child: Asks: Ship?");
  });

  it("sorts runs into what waits on a person, what is under way, and everything", () => {
    const groups = groupWorkflowRuns(
      [],
      [
        run("old", { status: "completed", endedAt: at(1), updatedAt: at(1) }),
        run("busy", { updatedAt: at(2) }),
        run("stuck", { status: "paused", updatedAt: at(3) }),
        run("new", { status: "completed", endedAt: at(4), updatedAt: at(4) }),
      ],
      [],
    );
    const lists = workflowRunLists(groups);
    const ids = (nodes: ReadonlyArray<{ readonly run: WorkflowRun }>) =>
      nodes.map((node) => node.run.runId);
    expect(ids(lists["needs-you"])).toEqual(["stuck"]);
    expect(ids(lists.running)).toEqual(["busy"]);
    expect(ids(lists.all)).toEqual(["stuck", "busy", "new", "old"]);
    expect(defaultWorkflowListTab(groups)).toBe("needs-you");
    expect(defaultWorkflowListTab(groupWorkflowRuns([], [run("busy")], []))).toBe("running");
    expect(
      defaultWorkflowListTab(
        groupWorkflowRuns([], [run("old", { status: "completed", endedAt: at(1) })], []),
      ),
    ).toBe("all");
    const invoked = workflowRunLists(
      groupWorkflowRuns(
        [],
        [run("parent"), run("child", { workflow: "check", parentRunId: "parent" }), run("other")],
        [],
      ),
    ).all;
    expect(ids(invoked.filter((node) => workflowRunInvolves(node, "check")))).toEqual(["parent"]);
  });
});

describe("applyWorkflowRunsUpdate", () => {
  it("keeps the list a fresh snapshot would show, newest run and oldest question first", () => {
    const first = applyWorkflowRunsUpdate(undefined, {
      workflows: [],
      runs: [run("c", { startedAt: at(3) }), run("b", { startedAt: at(2) }), run("a")],
      questions: [question("b"), question("c")],
    });
    const later = { ...question("d"), askedAt: at(2) };
    const next = applyWorkflowRunsUpdate(first, {
      _tag: "changed",
      runs: [run("b", { startedAt: at(2), status: "completed" }), run("d", { startedAt: at(4) })],
      removed: ["a"],
      questions: [later, question("c", { title: "Ship now?" })],
      closed: [{ runId: "b", name: "approve" }],
    });
    expect(next.runs.map((entry) => [entry.runId, entry.status])).toEqual([
      ["d", "running"],
      ["c", "running"],
      ["b", "completed"],
    ]);
    expect(next.questions).toEqual([question("c", { title: "Ship now?" }), later]);
  });
});

describe("workflowChip", () => {
  it("keeps combining marks and joined emoji whole", () => {
    expect(workflowChip("e\u0301clair build").letters).toBe("E\u0301B");
    expect(workflowChip("\u{1F469}\u200D\u{1F4BB}").letters).toBe("\u{1F469}\u200D\u{1F4BB}");
  });

  it("reads only the start of a name with a long run of combining marks", () => {
    expect([...workflowChip(`a${"\u0301".repeat(12_000)}!`).letters]).toHaveLength(32);
  });
});

describe("workflowRunRefreshKey", () => {
  it("reads an ended run again only when it changes, and one under way on any change", () => {
    const snapshot = (runs: ReadonlyArray<WorkflowRun>) => ({ workflows: [], runs, questions: [] });
    const ended = run("old", { endedAt: at(5), updatedAt: at(5) });
    const before = snapshot([ended, run("busy", { updatedAt: at(6) })]);
    const after = snapshot([ended, run("busy", { updatedAt: at(7) })]);
    expect(workflowRunRefreshKey(before, "old")).toBe(workflowRunRefreshKey(after, "old"));
    expect(workflowRunRefreshKey(before, "busy")).not.toBe(workflowRunRefreshKey(after, "busy"));
  });
});

describe("workflowAgentSummary", () => {
  it("tells an agent's words apart from the facts of its result", () => {
    expect(workflowAgentSummary({ result: "Fixed in one line.", said: null })).toEqual({
      said: "Fixed in one line.",
      facts: [],
    });
    expect(
      workflowAgentSummary({
        said: "Reproduced on main.",
        result: { kind: "bug", reproduced: true, surfaces: ["web", "desktop"], prUrl: null },
      }),
    ).toEqual({
      said: "Reproduced on main.",
      facts: [
        { label: "kind", value: "bug" },
        { label: "reproduced", value: "yes" },
        { label: "surfaces", value: "web, desktop" },
      ],
    });
  });
});

describe("workflowSaidStart", () => {
  it("cuts at a paragraph whatever the line endings", () => {
    const first = "Reproduced on main.";
    const rest = "The fix normalizes line endings before it splits the reply.";
    expect(workflowSaidStart(`${first}\n\n${rest}`, 30)).toBe(first);
    expect(workflowSaidStart(`${first}\r\n\r\n${rest}`, 30)).toBe(first);
    expect(workflowSaidStart(`${first}\r\r${rest}`, 30)).toBe(first);
  });
});

describe("buildWorkflowTimeline", () => {
  it("keeps the beats of a run and folds the bookkeeping between them", () => {
    const parent = run("r", { startedAt: at(0), endedAt: at(10) });
    const child = run("c", { parentRunId: "r", parentStep: "check", title: "Check web" });
    const timeline = buildWorkflowTimeline({
      run: parent,
      children: [child],
      nowMs: Date.parse(at(10)),
      steps: [
        step("load", "step", at(0), at(0)),
        step("switch", "step", at(0), at(0)),
        step("triage", "agent", at(0), at(3), { threadId: "t1" }),
        // Two reviews at once.
        step("review-a", "agent", at(3), at(5)),
        step("review-b", "agent", at(3), at(6)),
        step("record", "step", at(6), at(6)),
        step("check/start", "step", at(6), at(6)),
        step("check", "wait", at(6), at(8)),
        step("build", "step", at(8), at(9)),
        step("publish", "step", at(9), at(9), { status: "failed", detail: "503" }),
      ],
    });
    expect(
      timeline.rows.map((row) =>
        row.kind === "quick"
          ? `quick:${row.steps.map((quick) => quick.name).join(",")}`
          : `${row.kind}:${row.name}${row.parallel ? ":parallel" : ""}`,
      ),
    ).toEqual([
      "quick:load,switch",
      "agent:triage",
      "agent:review-a:parallel",
      "agent:review-b:parallel",
      "quick:record",
      // The step that started the invoked run is told by the wait for it.
      "run:check",
      // A plain step that took a minute is a beat; so is one that failed in no time.
      "step:build",
      "step:publish",
    ]);
    const invoked = timeline.rows.find((row) => row.kind === "run");
    expect(invoked?.kind === "run" ? invoked.childRun?.title : null).toBe("Check web");
    // Read as a feed, the two reviews are one row, and the path has a stop per row that matters.
    const feed = buildWorkflowFeed(timeline);
    expect(
      feed.map((row) =>
        row.kind === "together"
          ? row.beats.map((beat) => beat.name).join("+")
          : row.kind === "quick"
            ? "quick"
            : row.name,
      ),
    ).toEqual(["quick", "triage", "review-a+review-b", "quick", "check", "build", "publish"]);
    // The flow opens where the run needs someone, then where it failed, then on how it ended.
    const focus = (status: WorkflowRun["status"], questions: ReadonlyArray<string> = []) =>
      workflowFlowFocus({ rows: feed, status, ended: status === "completed", questions });
    expect(focus("waiting", ["approve"])).toBe("question:approve");
    expect(focus("paused")).toBe("step:publish");
    expect(focus("completed")).toBe("end");
    expect(focus("running")).toBe("step:publish");
    expect(workflowPausedBeat(feed, "paused")?.name).toBe("publish");
    // A failure the workflow caught, with the run going on after it, is not where it paused.
    const caught = buildWorkflowFeed(
      buildWorkflowTimeline({
        run: run("r", { startedAt: at(0) }),
        children: [],
        nowMs: Date.parse(at(10)),
        steps: [
          step("lint", "agent", at(0), at(2), { status: "failed", detail: "timed out" }),
          step("build", "agent", at(2), at(4)),
        ],
      }),
    );
    expect(workflowPausedBeat(caught, "paused")).toBeNull();
    expect(workflowFlowFocus({ rows: caught, status: "paused", ended: false, questions: [] })).toBe(
      "pause",
    );
  });
});

describe("workflowRunChildren", () => {
  it("keeps invoked runs the list has dropped, and prefers the list's live copy", () => {
    const parent = run("r", { status: "completed", endedAt: at(5) });
    const old = run("old", { parentRunId: "r", parentStep: "a", status: "completed" });
    const stale = run("now", { parentRunId: "r", parentStep: "b", status: "running" });
    const live = { ...stale, status: "completed" as const };
    const [node] = allWorkflowRunNodes(groupWorkflowRuns([], [parent, live], []));
    expect(
      workflowRunChildren(node!, { children: [old, stale] }).map(
        (child) => `${child.runId}:${child.status}`,
      ),
    ).toEqual(["old:completed", "now:completed"]);
  });
});

describe("selectThreadWorkflowQuestions", () => {
  const threadSubject = (threadId: string): WorkflowRun["subject"] => ({
    kind: "thread",
    key: threadId,
    address: { threadId },
    title: `Thread ${threadId}`,
    url: null,
  });
  const asked = (runId: string, name: string, minute: number): WorkflowQuestion => ({
    runId,
    name,
    request: { title: `${runId}: ${name}` },
    askedAt: at(minute),
    thread: null,
  });

  it("merges about and live runs, prefers live copies, and walks nested invoked runs", () => {
    const staleRoot = run("root", {
      workflow: "process-greenfield",
      subject: threadSubject("t1"),
      status: "completed",
      endedAt: at(5),
    });
    const liveRoot = run("root", {
      workflow: "process-greenfield",
      subject: threadSubject("t1"),
    });
    const child = run("child", {
      workflow: "recursive-dev",
      parentRunId: "root",
      parentStep: "build",
    });
    const grandchild = run("grandchild", {
      workflow: "recursive-dev",
      parentRunId: "child",
      parentStep: "review",
    });
    const aboutOnly = run("about-child", {
      workflow: "check",
      parentRunId: "root",
      parentStep: "check",
    });
    const otherThread = run("other-thread", {
      workflow: "process-bug-fix",
      subject: threadSubject("t2"),
    });
    const otherWorkflow = run("release", {
      workflow: "release",
      subject: threadSubject("t1"),
    });
    const nonThreadSubject = run("issue-release", {
      workflow: "release",
      subject: {
        kind: "issue",
        key: "t1",
        address: { threadId: "t1" },
        title: "Issue",
        url: null,
      },
    });
    const items = selectThreadWorkflowQuestions({
      liveSnapshot: {
        workflows: [],
        runs: [liveRoot, grandchild, otherThread, otherWorkflow, nonThreadSubject],
        questions: [
          asked("grandchild", "review", 3),
          asked("root", "approve", 1),
          asked("about-child", "check", 2),
          asked("other-thread", "approve", 4),
          asked("release", "approve", 5),
          asked("issue-release", "approve", 6),
        ],
      },
      aboutRuns: [staleRoot, child, aboutOnly],
      threadId: "t1",
    });
    expect(items.map((item) => [item.runId, item.workflow, item.view.title])).toEqual([
      ["root", "process-greenfield", "root: approve"],
      ["about-child", "check", "about-child: check"],
      ["grandchild", "recursive-dev", "grandchild: review"],
      ["release", "release", "release: approve"],
    ]);
    expect(items[0]?.question).toEqual(asked("root", "approve", 1));
  });

  it("filters ended roots and ended descendants, and ignores null inputs", () => {
    const endedRoot = run("ended-root", {
      workflow: "process-bug-fix",
      subject: threadSubject("t1"),
      status: "completed",
      endedAt: at(4),
    });
    const underEndedRoot = run("under-ended-root", {
      workflow: "recursive-dev",
      parentRunId: "ended-root",
    });
    const activeRoot = run("root", {
      workflow: "process-greenfield",
      subject: threadSubject("t1"),
    });
    const endedChild = run("ended-child", {
      workflow: "recursive-dev",
      parentRunId: "root",
      status: "completed",
      endedAt: at(3),
    });
    const activeGrandchild = run("grandchild", {
      workflow: "recursive-dev",
      parentRunId: "ended-child",
    });
    const items = selectThreadWorkflowQuestions({
      liveSnapshot: {
        workflows: [],
        runs: [endedRoot, underEndedRoot, activeRoot, endedChild, activeGrandchild],
        questions: [
          asked("under-ended-root", "approve", 1),
          asked("ended-child", "approve", 2),
          asked("grandchild", "approve", 3),
        ],
      },
      aboutRuns: [],
      threadId: "t1",
    });
    expect(items.map((item) => item.runId)).toEqual(["grandchild"]);
    expect(
      selectThreadWorkflowQuestions({ liveSnapshot: null, aboutRuns: null, threadId: "t1" }),
    ).toEqual([]);
    expect(
      selectThreadWorkflowQuestions({ liveSnapshot: null, aboutRuns: null, threadId: null }),
    ).toEqual([]);
    expect(
      selectThreadWorkflowQuestions({ liveSnapshot: null, aboutRuns: null, threadId: undefined }),
    ).toEqual([]);
  });

  it("stops on cyclic parentRunId links and ignores disconnected cycles", () => {
    const root = run("root", {
      workflow: "process-feature",
      subject: threadSubject("t1"),
      parentRunId: "c",
    });
    const a = run("a", { workflow: "recursive-dev", parentRunId: "root" });
    const b = run("b", { workflow: "recursive-dev", parentRunId: "a" });
    const c = run("c", { workflow: "recursive-dev", parentRunId: "b" });
    const x = run("x", { workflow: "recursive-dev", parentRunId: "y" });
    const y = run("y", { workflow: "recursive-dev", parentRunId: "x" });
    const items = selectThreadWorkflowQuestions({
      liveSnapshot: {
        workflows: [],
        runs: [root, a, b, c, x, y],
        questions: [asked("a", "approve", 2), asked("c", "approve", 1), asked("x", "approve", 3)],
      },
      aboutRuns: [],
      threadId: "t1",
    });
    expect(items.map((item) => [item.runId, item.question.askedAt])).toEqual([
      ["c", at(1)],
      ["a", at(2)],
    ]);
  });

  it("orders questions asked at the same time by runId then name", () => {
    const root = run("root", {
      workflow: "process-greenfield",
      subject: threadSubject("t1"),
    });
    const child = run("child", {
      workflow: "recursive-dev",
      parentRunId: "root",
    });
    const items = selectThreadWorkflowQuestions({
      liveSnapshot: {
        workflows: [],
        runs: [root, child],
        questions: [
          { ...asked("root", "revise", 1), askedAt: at(1) },
          { ...asked("root", "approve", 1), askedAt: at(1) },
          { ...asked("child", "approve", 1), askedAt: at(1) },
        ],
      },
      aboutRuns: [],
      threadId: "t1",
    });
    expect(items.map((item) => [item.runId, item.question.name])).toEqual([
      ["child", "approve"],
      ["root", "approve"],
      ["root", "revise"],
    ]);
  });

  it("recalls deep open questions past a missing ancestor without duplicates", () => {
    const root = run("root", {
      workflow: "process-greenfield",
      subject: threadSubject("t1"),
    });
    const byThread = run("by-thread", {
      workflow: "recursive-dev",
      parentRunId: "truncated-ancestor",
    });
    const bySubject = run("by-subject", {
      workflow: "release",
      subject: threadSubject("t1"),
      parentRunId: "truncated-ancestor",
    });
    const endedByThread = run("ended-by-thread", {
      workflow: "recursive-dev",
      parentRunId: "truncated-ancestor",
      status: "completed",
      endedAt: at(4),
    });
    const endedBySubject = run("ended-by-subject", {
      workflow: "release",
      subject: threadSubject("t1"),
      parentRunId: "truncated-ancestor",
      status: "completed",
      endedAt: at(4),
    });
    const otherThread = run("other-thread", {
      workflow: "process-bug-fix",
      subject: threadSubject("t2"),
    });
    const threadQuestion = (
      runId: string,
      name: string,
      minute: number,
      threadId: string,
    ): WorkflowQuestion => ({
      ...asked(runId, name, minute),
      thread: { threadId, environmentId: null },
    });
    const items = selectThreadWorkflowQuestions({
      liveSnapshot: {
        workflows: [],
        runs: [root, byThread, bySubject, endedByThread, endedBySubject, otherThread],
        questions: [
          { ...asked("root", "approve", 1), thread: { threadId: "t1", environmentId: null } },
          threadQuestion("by-thread", "approve", 2, "t1"),
          threadQuestion("ghost", "approve", 3, "t1"),
          asked("by-subject", "approve", 4),
          threadQuestion("ended-by-thread", "approve", 5, "t1"),
          asked("ended-by-subject", "approve", 6),
          threadQuestion("other-thread", "approve", 7, "t2"),
        ],
      },
      aboutRuns: [],
      threadId: "t1",
    });
    expect(items.map((item) => [item.runId, item.workflow])).toEqual([
      ["root", "process-greenfield"],
      ["by-thread", "recursive-dev"],
      ["ghost", "workflow"],
      ["by-subject", "release"],
    ]);
    expect(items.filter((item) => item.runId === "root")).toHaveLength(1);
    expect(items.some((item) => item.runId === "other-thread")).toBe(false);
  });

  it("sorts ties by runId and name and stays sorted for arbitrary run graphs", () => {
    const runId = fc.integer({ min: 0, max: 7 }).map((index) => `r${index}`);
    const graph = fc
      .array(
        fc.record({
          parent: fc.option(fc.integer({ min: -1, max: 7 }), { nil: null }),
          isProcessRoot: fc.boolean(),
          subjectKind: fc.constantFrom("thread", "issue"),
          subjectKey: fc.constantFrom("t1", "t2"),
          workflow: fc.constantFrom(
            "process-bug-fix",
            "process-greenfield",
            "recursive-dev",
            "release",
          ),
          ended: fc.boolean(),
          live: fc.boolean(),
        }),
        { minLength: 1, maxLength: 8 },
      )
      .map((entries) =>
        entries.map((entry, index) => {
          const runIdValue = `r${index}`;
          const parentRunId = entry.parent === null || entry.parent < 0 ? null : `r${entry.parent}`;
          return {
            ...entry,
            run: run(runIdValue, {
              workflow: entry.isProcessRoot ? "process-bug-fix" : entry.workflow,
              subject: {
                kind: entry.subjectKind,
                key: entry.subjectKey,
                address: { threadId: entry.subjectKey },
                title: "Subject",
                url: null,
              },
              parentRunId,
              ...(entry.ended ? { status: "completed" as const, endedAt: at(6) } : {}),
            }),
          };
        }),
      );
    const questions = fc.array(
      fc.record({
        runId,
        name: fc.constantFrom("approve", "revise"),
        minute: fc.integer({ min: 0, max: 2 }),
      }),
      { maxLength: 8 },
    );
    fc.assert(
      fc.property(graph, questions, (entries, questionSpecs) => {
        const runs = entries.map((entry) => entry.run);
        const byId = new Map(runs.map((entry) => [entry.runId, entry]));
        const liveRuns = runs.filter((_, index) => entries[index]!.live);
        const liveQuestions = questionSpecs.map((spec) => ({
          ...asked(spec.runId, spec.name, spec.minute),
          runId: spec.runId,
        }));
        const items = selectThreadWorkflowQuestions({
          liveSnapshot: { workflows: [], runs: liveRuns, questions: liveQuestions },
          aboutRuns: runs,
          threadId: "t1",
        });
        for (const item of items) {
          const entry = byId.get(item.runId);
          expect(entry?.endedAt).toBeNull();
          expect(item.workflow).toBe(entry?.workflow);
          expect(item.view).toEqual(readWorkflowQuestion(item.question));
        }
        const compareText = (left: string, right: string) =>
          left === right ? 0 : left < right ? -1 : 1;
        for (let index = 1; index < items.length; index += 1) {
          const previous = items[index - 1]!;
          const current = items[index]!;
          const order =
            compareText(previous.question.askedAt, current.question.askedAt) ||
            compareText(previous.runId, current.runId) ||
            compareText(previous.question.name, current.question.name);
          expect(order).toBeLessThanOrEqual(0);
        }
        if (runs.every((entry) => entry.endedAt !== null)) expect(items).toEqual([]);
        if (questionSpecs.length === 0) expect(items).toEqual([]);
      }),
      { numRuns: 100 },
    );
  });

  it("keeps a thread's open questions reachable through missing ancestors by thread or subject", () => {
    const scenario = fc.record({
      runState: fc.constantFrom("active", "ended", "missing"),
      subjectKind: fc.constantFrom("thread", "issue", "none"),
      subjectKey: fc.constantFrom("t1", "t2"),
      questionThreadId: fc.constantFrom("t1", "t2", null),
      workflow: fc.constantFrom("recursive-dev", "release", "process-greenfield"),
      minute: fc.integer({ min: 0, max: 9 }),
    });
    fc.assert(
      fc.property(scenario, (spec) => {
        const root = run("root", {
          workflow: "process-greenfield",
          subject: threadSubject("t1"),
        });
        const target =
          spec.runState === "missing"
            ? undefined
            : run("target", {
                workflow: spec.workflow,
                parentRunId: "missing-ancestor",
                ...(spec.subjectKind === "none"
                  ? {}
                  : {
                      subject: {
                        kind: spec.subjectKind,
                        key: spec.subjectKey,
                        address: { threadId: spec.subjectKey },
                        title: "Subject",
                        url: null,
                      },
                    }),
                ...(spec.runState === "ended"
                  ? { status: "completed" as const, endedAt: at(6) }
                  : {}),
              });
        const question: WorkflowQuestion = {
          ...asked("target", "approve", spec.minute),
          thread:
            spec.questionThreadId === null
              ? null
              : { threadId: spec.questionThreadId, environmentId: null },
        };
        const items = selectThreadWorkflowQuestions({
          liveSnapshot: {
            workflows: [],
            runs: [...(target === undefined ? [] : [target]), root],
            questions: [question],
          },
          aboutRuns: [],
          threadId: "t1",
        });
        const openRun = target !== undefined && target.endedAt === null;
        const byQuestion = spec.questionThreadId === "t1" && (target === undefined || openRun);
        const bySubject = openRun && spec.subjectKind === "thread" && spec.subjectKey === "t1";
        expect(items.map((item) => [item.runId, item.workflow])).toEqual(
          byQuestion || bySubject ? [["target", target?.workflow ?? "workflow"]] : [],
        );
      }),
      { numRuns: 100 },
    );
  });

  it("adds an active question once even when both thread and subject fallbacks match", () => {
    const questionSpec = fc.record({
      runId: fc.constantFrom("root", "child"),
      name: fc.constantFrom("approve", "revise"),
      threadId: fc.constantFrom("t1", "t2", null),
    });
    fc.assert(
      fc.property(fc.array(questionSpec, { minLength: 1, maxLength: 6 }), (specs) => {
        const root = run("root", {
          workflow: "process-greenfield",
          subject: threadSubject("t1"),
        });
        const child = run("child", {
          workflow: "recursive-dev",
          subject: threadSubject("t1"),
          parentRunId: "root",
        });
        const questions = specs.map((spec): WorkflowQuestion => ({
          ...asked(spec.runId, spec.name, 1),
          thread: spec.threadId === null ? null : { threadId: spec.threadId, environmentId: null },
        }));
        const items = selectThreadWorkflowQuestions({
          liveSnapshot: { workflows: [], runs: [root, child], questions },
          aboutRuns: [],
          threadId: "t1",
        });
        expect(items).toHaveLength(questions.length);
        expect(new Set(items.map((item) => item.question)).size).toBe(questions.length);
        expect(items.every((item) => item.runId === "root" || item.runId === "child")).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  it("never leaks another thread's runs or questions into this thread", () => {
    const foreign = fc.record({
      workflow: fc.constantFrom("process-bug-fix", "recursive-dev", "release"),
      ended: fc.boolean(),
      subjectKind: fc.constantFrom("thread", "issue"),
      threadId: fc.constantFrom("t2", null),
      runPresent: fc.boolean(),
      minute: fc.integer({ min: 0, max: 9 }),
    });
    fc.assert(
      fc.property(fc.array(foreign, { minLength: 1, maxLength: 8 }), (specs) => {
        const root = run("root", {
          workflow: "process-greenfield",
          subject: threadSubject("t1"),
        });
        const runs = specs.flatMap((spec, index) =>
          spec.runPresent
            ? [
                run(`foreign-${index}`, {
                  workflow: spec.workflow,
                  subject:
                    spec.subjectKind === "thread"
                      ? threadSubject("t2")
                      : {
                          kind: "issue",
                          key: "t2",
                          address: { threadId: "t2" },
                          title: "Issue t2",
                          url: null,
                        },
                  ...(spec.ended ? { status: "completed" as const, endedAt: at(9) } : {}),
                }),
              ]
            : [],
        );
        const questions = specs.map((spec, index): WorkflowQuestion => ({
          ...asked(`foreign-${index}`, "approve", spec.minute),
          thread: spec.threadId === null ? null : { threadId: spec.threadId, environmentId: null },
        }));
        const items = selectThreadWorkflowQuestions({
          liveSnapshot: { workflows: [], runs: [...runs, root], questions },
          aboutRuns: [],
          threadId: "t1",
        });
        expect(items).toEqual([]);
      }),
      { numRuns: 100 },
    );
  });
});

describe("readWorkflowQuestion", () => {
  it("reads the title, the choices and the body, and drops parts of another shape", () => {
    expect(
      readWorkflowQuestion(
        question("r", { title: "Ship it?", choices: ["yes", 2], data: { body: "Diff is small." } }),
      ),
    ).toEqual({
      title: "Ship it?",
      choices: [{ value: "yes", description: null, requireReason: false }],
      body: "Diff is small.",
      links: [],
    });
    expect(readWorkflowQuestion(question("r", null))).toEqual({
      title: "approve",
      choices: [],
      body: null,
      links: [],
    });
  });

  it("prefers data.body and falls back to data.detail", () => {
    expect(
      readWorkflowQuestion(question("r", { data: { detail: "Asked by the playbook." } })).body,
    ).toBe("Asked by the playbook.");
    expect(
      readWorkflowQuestion(question("r", { data: { body: "Body", detail: "Detail" } })).body,
    ).toBe("Body");
    expect(
      readWorkflowQuestion(question("r", { data: { body: " ", detail: "Detail" } })).body,
    ).toBe("Detail");
  });

  it("∀ data: body wins over detail and detail fills in when body is blank", () => {
    const maybeText = fc.option(fc.string(), { nil: null });
    fc.assert(
      fc.property(maybeText, maybeText, (body, detail) => {
        const view = readWorkflowQuestion(question("r", { data: { body, detail } }));
        const expected =
          body !== null && body.trim() !== ""
            ? body
            : detail !== null && detail.trim() !== ""
              ? detail
              : null;
        expect(view.body).toBe(expected);
      }),
      { numRuns: 100 },
    );
  });

  it("reads what each choice does, which need a reason, and the links that open on the web even where URL.parse is missing", () => {
    const parse = URL.parse;
    Reflect.deleteProperty(URL, "parse");
    try {
      expect(
        readWorkflowQuestion(
          question("r", {
            title: "Build this?",
            choices: ["Yes", "No"],
            choiceDetails: [{ value: "No", description: "It is closed", requireReason: true }],
            links: [
              { label: "The request", url: "https://example.com/1" },
              { label: "Script", url: "javascript:alert(1)" },
              { label: "Broken", url: "not a url" },
              { label: " ", url: "https://example.com/2" },
            ],
          }),
        ),
      ).toEqual({
        title: "Build this?",
        choices: [
          { value: "Yes", description: null, requireReason: false },
          { value: "No", description: "It is closed", requireReason: true },
        ],
        body: null,
        links: [{ label: "The request", url: "https://example.com/1" }],
      });
    } finally {
      URL.parse = parse;
    }
  });
});

describe("workflowOneLine", () => {
  it("reads a reply's first sentence as plain words", () => {
    expect(workflowOneLine("## Done\n\nI added `clamp` next to **sum**. Tests pass.")).toBe(
      "I added clamp next to sum.",
    );
    expect(workflowOneLine("- See [the issue](https://x.test/2) first")).toBe(
      "See the issue first",
    );
    expect(workflowOneLine("See [the issue](https://example.com/file(test)). Fixed.")).toBe(
      "See the issue.",
    );
    expect(
      workflowOneLine(
        'Check [docs](<https://example.com/a(b)>) and [fn](https://example.com/foo(bar(1)) "title"). Next.',
      ),
    ).toBe("Check docs and fn.");
    expect(workflowOneLine("_italic_ __bold__ *italic* **bold** (_nested_) **yes**_now_.")).toBe(
      "italic bold italic bold (nested) yesnow.",
    );
    expect(workflowOneLine("Fixed **`foo_bar`** and _see `x`_ now.")).toBe(
      "Fixed foo_bar and see x now.",
    );
    expect(workflowOneLine("#4512 is merged.\nTests pass.")).toBe("#4512 is merged.");
    expect(workflowOneLine("Ran `vp test run a.ts b.ts` and `echo hi! done` once. More.")).toBe(
      "Ran vp test run a.ts b.ts and echo hi! done once.",
    );
    expect(workflowOneLine("> ## Summary\n\nAll good.")).toBe("All good.");
    expect(workflowOneLine("####### Seven hashes.\nok.")).toBe("####### Seven hashes.");
    expect(workflowOneLine("我修复了这个错误。测试全部通过。")).toBe("我修复了这个错误。");
    expect(workflowOneLine("「修正しました。」テストも通ります。")).toBe("「修正しました。」");
    expect(workflowOneLine('I set the flag to "on." Tests pass.')).toBe('I set the flag to "on."');
    expect(workflowOneLine("He asked “Why?” She smiled.")).toBe("He asked “Why?”");
    expect(workflowOneLine("Renamed it to ‘draft.’ Tests pass.")).toBe("Renamed it to ‘draft.’");
    expect(workflowOneLine('Split on "." and "?" only. Tests pass.')).toBe(
      'Split on "." and "?" only.',
    );
  });
});

describe("composerProcessStartPlan", () => {
  it("maps a route to its built-in playbook and keeps the thread as the payload", () => {
    const plan = (route: string) =>
      processStartPlan({ route, threadId: "thread-1", idempotencyKey: "key" });
    expect(plan("bug-fix")?.workflow).toBe("process-bug-fix");
    expect(plan("figure-it-out")?.workflow).toBe("process-figure-it-out");
    expect(plan("direct")).toBeUndefined();
    expect(
      composerProcessStartPlan({
        route: "bug-fix",
        threadId: "thread-1",
        isDraftThread: false,
        isEditingQueuedMessage: false,
        workflowsEnabled: true,
        idempotencyKey: "thread-1:message-1",
      }),
    ).toEqual({
      workflow: "process-bug-fix",
      payload: { thread: { threadId: "thread-1" } },
      idempotencyKey: "thread-1:message-1",
    });
  });

  it("starts nothing without an existing thread, a workflow run, or a routable command", () => {
    const base = {
      route: "bug-fix",
      threadId: "thread-1",
      isDraftThread: false,
      isEditingQueuedMessage: false,
      workflowsEnabled: true,
      idempotencyKey: "key",
    } as const;
    expect(composerProcessStartPlan({ ...base, route: "direct" })).toBeUndefined();
    expect(composerProcessStartPlan({ ...base, isDraftThread: true })).toBeUndefined();
    expect(composerProcessStartPlan({ ...base, isEditingQueuedMessage: true })).toBeUndefined();
    expect(composerProcessStartPlan({ ...base, workflowsEnabled: false })).toBeUndefined();
    expect(composerProcessStartPlan({ ...base, threadId: null })).toBeUndefined();
  });
});

describe("formatWorkflowQuestionChoice", () => {
  it("localizes built-in clarify and spec confirmation choices without changing raw values", () => {
    const zh = ((message: unknown): string => {
      if (typeof message === "string") {
        const dict: Record<string, string> = {
          "Describe a different answer in your own words.": "用你自己的话描述其他回答。",
          "Approve and write this spec.": "批准并写入此规格说明。",
          "Send feedback and return to clarification.": "发送反馈并返回继续澄清。",
          "Stop without writing this spec.": "停止且不写入此规格说明。",
        };
        return dict[message] ?? message;
      }
      const template = message as {
        readonly tree?: string | ReadonlyArray<unknown>;
        readonly values?: Readonly<Record<string, unknown>>;
        readonly context?: string;
      };
      if (template.context === "workflow question choice: write a custom answer") return "自定义";
      if (template.context === "workflow specification decision") {
        const raw = typeof template.tree === "string" ? template.tree : "";
        return raw === "Approve"
          ? "批准"
          : raw === "Revise"
            ? "修改"
            : raw === "Cancel"
              ? "取消"
              : raw;
      }
      if (template.context === "workflow gate decision") {
        const raw = typeof template.tree === "string" ? template.tree : "";
        return raw === "Reject" ? "拒绝" : raw === "Retry" ? "重试" : raw === "Stop" ? "停止" : raw;
      }
      if (template.values !== undefined && "choice" in template.values) {
        return `（推荐）${String(template.values.choice)}`;
      }
      return typeof template.tree === "string" ? template.tree : "";
    }) as M;

    expect(
      formatWorkflowQuestionChoice(
        { value: "custom", description: "Describe a different answer in your own words." },
        zh,
      ),
    ).toEqual({ value: "custom", label: "自定义", description: "用你自己的话描述其他回答。" });
    expect(
      formatWorkflowQuestionChoice(
        { value: "approve", description: "Approve and write this spec." },
        zh,
      ),
    ).toEqual({ value: "approve", label: "批准", description: "批准并写入此规格说明。" });
    expect(
      formatWorkflowQuestionChoice(
        { value: "revise", description: "Send feedback and return to clarification." },
        zh,
      ),
    ).toEqual({ value: "revise", label: "修改", description: "发送反馈并返回继续澄清。" });
    expect(
      formatWorkflowQuestionChoice(
        { value: "cancel", description: "Stop without writing this spec." },
        zh,
      ),
    ).toEqual({ value: "cancel", label: "取消", description: "停止且不写入此规格说明。" });
    expect(formatWorkflowQuestionChoice({ value: "approve", description: null }, zh)).toEqual({
      value: "approve",
      label: "批准",
      description: null,
    });
    expect(formatWorkflowQuestionChoice({ value: "reject", description: null }, zh)).toEqual({
      value: "reject",
      label: "拒绝",
      description: null,
    });
    expect(formatWorkflowQuestionChoice({ value: "retry", description: null }, zh)).toEqual({
      value: "retry",
      label: "重试",
      description: null,
    });
    expect(formatWorkflowQuestionChoice({ value: "stop", description: null }, zh)).toEqual({
      value: "stop",
      label: "停止",
      description: null,
    });
    expect(
      formatWorkflowQuestionChoice(
        { value: "(Recommended) 使用本地 SQLite", description: null },
        zh,
      ),
    ).toEqual({
      value: "(Recommended) 使用本地 SQLite",
      label: "（推荐）使用本地 SQLite",
      description: null,
    });
    expect(
      formatWorkflowQuestionChoice({ value: "approve", description: "Merge PR." }, zh),
    ).toEqual({ value: "approve", label: "approve", description: "Merge PR." });
    expect(
      formatWorkflowQuestionChoice({ value: "reject", description: "Keep branch." }, zh),
    ).toEqual({ value: "reject", label: "reject", description: "Keep branch." });
    expect(
      formatWorkflowQuestionChoice({ value: "(Recommended) Postgres", description: null }),
    ).toEqual({
      value: "(Recommended) Postgres",
      label: "(Recommended) Postgres",
      description: null,
    });
    expect(
      workflowQuestionChoiceLabel(
        [
          { value: "approve", description: null },
          { value: "reject", description: null },
        ],
        "reject",
        zh,
      ),
    ).toBe("拒绝");
    expect(
      workflowQuestionChoiceLabel([{ value: "approve", description: null }], "other", zh),
    ).toBe("other");
  });

  it("∀ non-empty choice text: (Recommended) prefix localizes while preserving the suffix verbatim", () => {
    const suffix = fc.string({ minLength: 1 });
    const resolveRecommended = ((message: unknown): string => {
      if (typeof message === "string") return message;
      const values = (message as { readonly values?: Readonly<Record<string, unknown>> }).values;
      return values && "choice" in values ? `（推荐）${String(values.choice)}` : "";
    }) as M;
    fc.assert(
      fc.property(suffix, (rest) => {
        const localized = formatWorkflowQuestionChoice(
          { value: `(Recommended) ${rest}`, description: null },
          resolveRecommended,
        );
        expect(localized).toEqual({
          value: `(Recommended) ${rest}`,
          label: `（推荐）${rest}`,
          description: null,
        });
        expect(
          formatWorkflowQuestionChoice({ value: `(Recommended) ${rest}`, description: null }),
        ).toEqual({
          value: `(Recommended) ${rest}`,
          label: `(Recommended) ${rest}`,
          description: null,
        });
      }),
    );
  });

  it("measures East Asian wide characters as 2 columns when deciding stacked choice layout", () => {
    expect(
      isLongWorkflowQuestionChoice({
        label: "使用多智能体并行协同执行开发任务",
        description: null,
      }),
    ).toBe(true);
    expect(
      isLongWorkflowQuestionChoice({
        label: "自定义",
        description: "请用中文详细说明你期望的多智能体分工策略以及最终的验收标准和风险边界",
      }),
    ).toBe(true);
    expect(
      isLongWorkflowQuestionChoice({ label: "批准", description: "批准并写入此规格说明。" }),
    ).toBe(false);
    expect(isLongWorkflowQuestionChoice({ label: "Bug", description: "Crash on launch" })).toBe(
      false,
    );

    fc.assert(
      fc.property(fc.integer({ min: 1, max: 40 }), (count) => {
        const han = "中".repeat(count);
        const ascii = "a".repeat(count);
        expect(isLongWorkflowQuestionChoice({ label: han, description: null })).toBe(
          count * 2 > 28,
        );
        expect(isLongWorkflowQuestionChoice({ label: ascii, description: null })).toBe(count > 28);
      }),
    );
  });
});
