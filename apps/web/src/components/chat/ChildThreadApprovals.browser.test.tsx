import type { ChildThreadApproval } from "@n9tools/client-runtime/state/thread-requests";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";

const state = vi.hoisted(() => ({
  respond: vi.fn(),
  approvalsAtom: null as unknown,
  stopAskingContext: null as unknown,
}));

vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.respond }));
vi.mock("../../state/threads", () => ({
  childThreadApprovalsAtom: () => state.approvalsAtom,
  threadEnvironment: { respondToApproval: {} },
}));
vi.mock("./stopAskingInThread", () => ({
  useStopAskingContext: () => state.stopAskingContext,
  stopAskingInThread: (_thread: unknown, respond: () => Promise<unknown>) => respond(),
}));

import { ChildThreadApprovals } from "./ChildThreadApprovals";

function setup() {
  state.stopAskingContext = null;
  state.respond.mockReset();
  state.respond
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Child environment offline"))))
    .mockResolvedValueOnce(AsyncResult.success(undefined));
  const thread = {
    environmentId: EnvironmentId.make("child-env"),
    threadId: ThreadId.make("child"),
  };
  state.approvalsAtom = Atom.make<ReadonlyArray<ChildThreadApproval>>([
    {
      thread,
      title: "Compile task",
      approval: {
        requestId: RuntimeRequestId.make("approval"),
        requestKind: "command",
        detail: "Run compiler",
        createdAt: "2026-11-01T00:00:00.000Z",
        responseCapability: "live",
      },
    },
  ]);
  return thread;
}

it("shows a failed decision and clears the error when the user retries", async () => {
  const thread = setup();
  await using screen = await render(<ChildThreadApprovals threadRef={thread} />);
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Child environment offline");
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});

it("keeps the card and shows why when a child thread may not stop asking", async () => {
  const thread = setup();
  state.stopAskingContext = {
    capabilities: { stopAskingInThread: true },
    managedPolicy: undefined,
    runtimeMode: "approval-required",
  };
  await using screen = await render(<ChildThreadApprovals threadRef={thread} />);
  const stopAsking = screen.getByRole("button", { name: "Approve and stop asking in this thread" });
  await expect.element(stopAsking).toHaveAccessibleDescription(/Compile task switches to Full/);
  await stopAsking.click();
  expect(state.respond).toHaveBeenCalledWith({
    environmentId: thread.environmentId,
    input: {
      threadId: thread.threadId,
      requestId: "approval",
      decision: "accept",
      stopAsking: true,
    },
  });
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Child environment offline");
  await expect.element(stopAsking).toBeEnabled();
});

it("blocks rapid repeat approvals, plays one impact frame per decision, and guards the next row after collapse", async () => {
  const firstThread = setup();
  state.respond.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const secondThread = {
    environmentId: EnvironmentId.make("child-env-2"),
    threadId: ThreadId.make("child-2"),
  };
  const approval = (id: string, detail: string) => ({
    requestId: RuntimeRequestId.make(id),
    requestKind: "command" as const,
    detail,
    createdAt: "2026-11-01T00:00:00.000Z",
    responseCapability: "live" as const,
  });
  state.approvalsAtom = Atom.make<ReadonlyArray<ChildThreadApproval>>([
    {
      thread: firstThread,
      title: "Compile task",
      approval: approval("approval-1", "Run compiler"),
    },
    { thread: secondThread, title: "Lint task", approval: approval("approval-2", "Run linter") },
  ]);
  // The mounted row reads the clock, and faking it later would restart it at zero.
  using _timers = fakeTimers();
  await using screen = await render(<ChildThreadApprovals threadRef={firstThread} />);
  const sections = [...screen.container.querySelectorAll("section")];
  const approveButton = (section: HTMLElement | undefined) => {
    const button = [...(section?.querySelectorAll("button") ?? [])].find(
      (candidate) => candidate.textContent?.trim() === "Approve",
    );
    if (!button) throw new Error("Approve button is missing");
    return button;
  };
  const firstApprove = approveButton(sections[0]);
  const secondApprove = approveButton(sections[1]);

  await act(async () => {
    firstApprove.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(state.respond).toHaveBeenCalledOnce();
  const firstRing = sections[0]!.querySelector('[data-slot="impact-ring"]');
  expect(firstRing).not.toBeNull();
  const ringStyle = getComputedStyle(firstRing!);
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    expect(ringStyle.animationName).toBe("none");
  } else {
    expect(ringStyle.animationIterationCount).toBe("1");
  }

  await act(async () => {
    secondApprove.click();
    await Promise.resolve();
  });
  expect(state.respond).toHaveBeenCalledOnce();

  await act(() => vi.advanceTimersByTime(421));
  await act(async () => {
    firstApprove.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(state.respond).toHaveBeenCalledTimes(2);
  await expect
    .poll(() => sections[0]!.querySelector('[data-slot="impact-ring"]'))
    .not.toBe(firstRing);
});
