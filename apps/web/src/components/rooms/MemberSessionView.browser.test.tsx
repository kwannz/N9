// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小查询/线程替身验证成员会话页的状态头、空态与链接目标。
import {
  BotId,
  BotTemplateId,
  BotTemplateVersionNumber,
  EnvironmentId,
  ProjectId,
  RoomId,
  RoomMemberId,
  RoomMemberInstanceId,
  ThreadId,
  type RoomMember,
  type RoomSummary,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  links: [] as Array<unknown>,
  navigations: [] as Array<unknown>,
  wakeCalls: [] as Array<{ readonly command: string; readonly value: unknown }>,
  snapshot: null as unknown,
  summary: null as unknown,
  templates: [] as ReadonlyArray<unknown>,
  wakeFailure: null as string | null,
}));

vi.mock(import("@tanstack/react-router"), async (original) => {
  const actual = await original<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useNavigate:
      () =>
      (options: unknown): Promise<void> => {
        state.navigations.push(options);
        return Promise.resolve();
      },
    Link: ({
      children,
      to,
      params,
      search,
      onClick,
    }: {
      readonly children?: unknown;
      readonly to?: unknown;
      readonly params?: unknown;
      readonly search?: unknown;
      readonly onClick?: (event: unknown) => void;
    }) => {
      state.links.push({ to, params, search });
      return (
        <a href="#" onClick={(event) => onClick?.(event)}>
          {children as never}
        </a>
      );
    },
  } as never;
});

vi.mock(
  import("../ChatView"),
  () =>
    ({
      default: (props: {
        readonly threadId: string;
        readonly embedded?: unknown;
        readonly composerDisabledReason?: string | null;
      }) => (
        <div
          data-testid="chat-view"
          data-thread={props.threadId}
          data-composer-disabled={props.composerDisabledReason ?? ""}
        />
      ),
    }) as never,
);

vi.mock(
  import("../../state/query"),
  () =>
    ({
      useEnvironmentQuery: (atom: { readonly __key?: string } | null) => {
        if (atom?.__key === "get") {
          return {
            data: state.summary,
            error: null,
            isPending: state.summary === null,
            refresh: () => {},
          };
        }
        if (atom?.__key === "templates") {
          return {
            data: { templates: state.templates },
            error: null,
            isPending: false,
            refresh: () => {},
          };
        }
        return null;
      },
    }) as never,
);

vi.mock(import("../../state/shell"), async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentSnapshotAtom: () => Atom.make(state.snapshot as never),
  } as never;
});

vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      roomEnvironment: {
        get: (input: unknown) => ({ __key: "get", input }),
        wakeMember: {
          __key: "wakeMember",
          permissionAtom: () => Atom.make(true),
        },
      },
      botTemplateEnvironment: { list: (input: unknown) => ({ __key: "templates", input }) },
    }) as never,
);
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: { readonly __key?: string }) =>
    (value: unknown): Promise<AsyncResult.AsyncResult<unknown, never>> => {
      state.wakeCalls.push({ command: command.__key ?? "unknown", value });
      if (state.wakeFailure !== null) {
        return Promise.resolve(
          AsyncResult.failure(Cause.fail(new Error(state.wakeFailure) as never)),
        );
      }
      return Promise.resolve(
        AsyncResult.success({
          roomId,
          memberId,
          threadId: ThreadId.make("thread:woken"),
        }),
      );
    }) as never,
}));

import "~/index.css";
import { render } from "../../../test/render";
import { MemberSessionView } from "./MemberSessionView";
import { isRecentWokenThread, rememberWokenThread, WOKEN_THREAD_TTL_MS } from "./memberWake";

const environmentId = EnvironmentId.make("env");
const roomId = RoomId.make("room:1");
const memberId = RoomMemberId.make("rmi:scout");

function makeMember(overrides: Partial<RoomMember> = {}): RoomMember {
  return {
    roomId,
    memberId,
    instanceId: RoomMemberInstanceId.make("rmi:scout"),
    templateId: BotTemplateId.make("tpl:reviewer"),
    pinnedVersion: BotTemplateVersionNumber.make(1),
    status: "active",
    kind: "bot",
    botId: BotId.make("tpl:reviewer"),
    threadId: ThreadId.make("thread:scout"),
    name: "Scout",
    threads: [],
    joinedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } as unknown as RoomMember;
}

function makeSummary(overrides: Partial<RoomSummary> = {}): RoomSummary {
  const projectId = ProjectId.make("project:home");
  return {
    room: {
      id: roomId,
      name: "Room",
      projectId,
      folders: [projectId],
      hostThreadId: ThreadId.make("thread:host"),
      replyPolicy: "mentions",
      handoffLimit: 8,
      epoch: 0,
      paused: false,
      archivedAt: null,
      mountedFolders: [
        {
          projectId,
          access: "read-write",
          mountedAt: "2026-01-01T00:00:00.000Z",
          sortOrder: 0,
        },
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    members: [makeMember()],
    state: {
      roomId,
      epoch: 0,
      lastSequence: 0,
      humanUtteranceCount: 0,
      handoffCount: 0,
      handoffLimit: 8,
      paused: false,
      stopReason: null,
      watermarks: {},
      pending: [],
      openAsks: [],
      humanUtterances: [],
    },
    ...overrides,
  } as unknown as RoomSummary;
}

describe("MemberSessionView", () => {
  it("shows the member status header and links to the full thread and settings", async () => {
    state.links = [];
    state.summary = makeSummary();
    state.snapshot = {
      projects: [{ id: ProjectId.make("project:home"), title: "game" }],
      threads: [
        {
          id: ThreadId.make("thread:scout"),
          status: "running",
          activeRunId: "run:1",
          itemCount: 2,
          visibleItemCount: 2,
          pendingRuntimeRequest: null,
          hasActionableProposedPlan: false,
          lastError: null,
        },
      ],
      archivedThreads: [],
    };
    state.templates = [{ templateId: "tpl:reviewer", headVersion: 2, status: "active" }];
    await using _screen = await render(
      <MemberSessionView environmentId={environmentId} roomId={roomId} memberId={memberId} />,
    );
    expect(page.getByRole("status")).toHaveTextContent("Working");
    expect(page.getByText("Latest run: running")).toBeVisible();
    expect(page.getByText("game")).toBeVisible();
    expect(page.getByText("v1")).toBeVisible();
    expect(page.getByText("Update available")).toBeVisible();
    expect(state.links).toContainEqual({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: ThreadId.make("thread:scout") },
      search: undefined,
    });
  });

  it("opens the requested member thread and switches folders", async () => {
    state.links = [];
    state.navigations = [];
    const projectA = ProjectId.make("project:a");
    const projectB = ProjectId.make("project:b");
    state.summary = makeSummary({
      members: [
        makeMember({
          threadId: ThreadId.make("thread:a"),
          threads: [
            { projectId: projectA, threadId: ThreadId.make("thread:a") },
            { projectId: projectB, threadId: ThreadId.make("thread:b") },
          ],
        }),
      ],
    });
    state.snapshot = {
      projects: [
        { id: projectA, title: "alpha" },
        { id: projectB, title: "beta" },
      ],
      threads: [
        { id: ThreadId.make("thread:a"), status: "idle" },
        { id: ThreadId.make("thread:b"), status: "idle" },
      ],
      archivedThreads: [],
    };
    await using _screen = await render(
      <MemberSessionView
        environmentId={environmentId}
        roomId={roomId}
        memberId={memberId}
        threadId="thread:b"
      />,
    );
    await expect.element(page.getByTestId("chat-view")).toHaveAttribute("data-thread", "thread:b");
    await userEvent.click(page.getByRole("combobox", { name: "Folder" }));
    await userEvent.click(page.getByRole("option", { name: "alpha" }));
    expect(state.navigations).toContainEqual({
      to: "/rooms/$roomId",
      params: { roomId },
      search: { env: environmentId, member: memberId, thread: ThreadId.make("thread:a") },
      replace: true,
    });
  });

  it("ignores a requested thread that is not one of the member's active threads", async () => {
    state.links = [];
    state.navigations = [];
    state.summary = makeSummary({
      members: [
        makeMember({
          threadId: ThreadId.make("thread:scout"),
          threads: [
            { projectId: ProjectId.make("project:home"), threadId: ThreadId.make("thread:scout") },
          ],
        }),
      ],
    });
    state.snapshot = {
      projects: [{ id: ProjectId.make("project:home"), title: "game" }],
      threads: [
        { id: ThreadId.make("thread:scout"), status: "idle" },
        { id: ThreadId.make("thread:foreign"), status: "idle" },
      ],
      archivedThreads: [],
    };
    await using _screen = await render(
      <MemberSessionView
        environmentId={environmentId}
        roomId={roomId}
        memberId={memberId}
        threadId="thread:foreign"
      />,
    );
    await expect
      .element(page.getByTestId("chat-view"))
      .toHaveAttribute("data-thread", "thread:scout");
  });

  it("shows pending approval count and entry", async () => {
    state.links = [];
    state.navigations = [];
    state.summary = makeSummary();
    state.snapshot = {
      projects: [],
      threads: [
        {
          id: ThreadId.make("thread:scout"),
          status: "waiting",
          activeRunId: null,
          itemCount: 1,
          visibleItemCount: 1,
          pendingRuntimeRequest: { id: "request:1", kind: "approval" },
          hasActionableProposedPlan: false,
          lastError: null,
        },
      ],
      archivedThreads: [],
    };
    await using _screen = await render(
      <MemberSessionView environmentId={environmentId} roomId={roomId} memberId={memberId} />,
    );
    const approval = page.getByRole("link", { name: /Approval needed/ });
    await expect.element(approval).toBeVisible();
    expect(approval.element().textContent).toContain("1");
  });
});

describe("MemberSessionView states", () => {
  it("shows the not-started state and wakes a pending member without a thread", async () => {
    state.links = [];
    state.wakeCalls = [];
    state.summary = makeSummary({
      members: [makeMember({ threadId: ThreadId.make("pending:rmi:scout") })],
    });
    state.snapshot = { projects: [], threads: [], archivedThreads: [] };
    await using _screen = await render(
      <MemberSessionView environmentId={environmentId} roomId={roomId} memberId={memberId} />,
    );
    expect(page.getByText(/This member has not started work yet/)).toBeVisible();
    expect(page.getByTestId("chat-view").elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("button", { name: "Wake" }));
    await expect
      .poll(() => state.wakeCalls)
      .toEqual([
        {
          command: "wakeMember",
          value: {
            environmentId,
            input: { roomId, memberId, commandId: expect.any(String) },
          },
        },
      ]);
  });

  it("disables waking a pending member while the room is archived", async () => {
    state.links = [];
    const base = makeSummary();
    state.summary = makeSummary({
      room: { ...base.room, archivedAt: "2026-01-02T00:00:00.000Z" },
      members: [makeMember({ threadId: ThreadId.make("pending:rmi:scout") })],
    });
    state.snapshot = { projects: [], threads: [], archivedThreads: [] };
    await using _screen = await render(
      <MemberSessionView environmentId={environmentId} roomId={roomId} memberId={memberId} />,
    );
    await expect.element(page.getByRole("button", { name: "Wake" })).toBeDisabled();
    await expect
      .element(page.getByText("This room is archived. Restore it before waking a member."))
      .toBeVisible();
  });

  it("disables direct messages for archived and stopped rooms", async () => {
    state.links = [];
    const base = makeSummary();
    state.summary = makeSummary({
      room: { ...base.room, archivedAt: "2026-01-02T00:00:00.000Z" },
    });
    state.snapshot = { projects: [], threads: [], archivedThreads: [] };
    await using _screen = await render(
      <MemberSessionView environmentId={environmentId} roomId={roomId} memberId={memberId} />,
    );
    const notice = page.getByText("This room is archived. Direct messages are disabled.");
    await expect.element(notice).toBeVisible();
    await expect
      .element(page.getByTestId("chat-view"))
      .toHaveAttribute(
        "data-composer-disabled",
        "This room is archived. Direct messages are disabled.",
      );
  });

  it("shows the stopped notice when the room is paused", async () => {
    state.links = [];
    const base = makeSummary();
    state.summary = makeSummary({
      room: { ...base.room, paused: true },
      state: { ...base.state, paused: true },
    });
    state.snapshot = { projects: [], threads: [], archivedThreads: [] };
    await using _screen = await render(
      <MemberSessionView environmentId={environmentId} roomId={roomId} memberId={memberId} />,
    );
    expect(
      page.getByText("This room is stopped. Resume it to send direct messages."),
    ).toBeVisible();
  });

  it("disables direct messages for a legacy room until it is bound", async () => {
    state.links = [];
    const base = makeSummary();
    state.summary = makeSummary({
      room: { ...base.room, projectBinding: "legacy" },
    });
    state.snapshot = { projects: [], threads: [], archivedThreads: [] };
    await using _screen = await render(
      <MemberSessionView environmentId={environmentId} roomId={roomId} memberId={memberId} />,
    );
    const reason =
      "This room is not bound to a project yet. Bind it to a project before continuing.";
    await expect.element(page.getByText(reason)).toBeVisible();
    await expect
      .element(page.getByTestId("chat-view"))
      .toHaveAttribute("data-composer-disabled", reason);
  });

  it("reports a missing member", async () => {
    state.links = [];
    state.summary = makeSummary({ members: [] });
    state.snapshot = { projects: [], threads: [], archivedThreads: [] };
    await using _screen = await render(
      <MemberSessionView environmentId={environmentId} roomId={roomId} memberId={memberId} />,
    );
    expect(page.getByText("That member is not in this room.")).toBeVisible();
  });

  it("shows the latest error for a failed member", async () => {
    state.links = [];
    state.summary = makeSummary({ members: [makeMember({ health: "crashed" })] });
    state.snapshot = {
      projects: [],
      threads: [
        {
          id: ThreadId.make("thread:scout"),
          status: "failed",
          activeRunId: null,
          itemCount: 1,
          visibleItemCount: 1,
          pendingRuntimeRequest: null,
          hasActionableProposedPlan: false,
          lastError: "boom",
        },
      ],
      archivedThreads: [],
    };
    await using _screen = await render(
      <MemberSessionView environmentId={environmentId} roomId={roomId} memberId={memberId} />,
    );
    await expect.element(page.getByText("Failed")).toBeVisible();
    await expect.element(page.getByText("boom")).toBeVisible();
  });
  it("offers Wake in the header for an existing idle thread with a commandId", async () => {
    state.links = [];
    state.wakeCalls = [];
    state.wakeFailure = null;
    state.summary = makeSummary();
    state.snapshot = {
      projects: [{ id: ProjectId.make("project:home"), title: "game" }],
      threads: [
        {
          id: ThreadId.make("thread:scout"),
          status: "idle",
          activeRunId: null,
          itemCount: 0,
          visibleItemCount: 0,
          pendingRuntimeRequest: null,
          hasActionableProposedPlan: false,
          lastError: null,
        },
      ],
      archivedThreads: [],
    };
    await using _screen = await render(
      <MemberSessionView environmentId={environmentId} roomId={roomId} memberId={memberId} />,
    );
    await expect
      .element(page.getByTestId("chat-view"))
      .toHaveAttribute("data-thread", "thread:scout");
    const wake = page.getByRole("button", { name: "Wake" });
    await expect.element(wake).toBeEnabled();
    await userEvent.click(wake);
    await expect
      .poll(() => state.wakeCalls)
      .toEqual([
        {
          command: "wakeMember",
          value: {
            environmentId,
            input: { roomId, memberId, commandId: expect.any(String) },
          },
        },
      ]);
  });

  it("disables Wake with visible reasons for working, stalled, and waiting members", async () => {
    const cases = [
      {
        health: undefined,
        snapshotStatus: "running",
        reason: "This member is already running. Wait for it to finish before waking it.",
      },
      {
        health: "stalled" as const,
        snapshotStatus: "idle",
        reason: "This member's run is stalled. Wait for it to finish or stop it before waking it.",
      },
      {
        health: "waiting" as const,
        snapshotStatus: "waiting",
        reason:
          "This member is waiting for your attention. Respond in its thread before waking it.",
      },
    ];
    for (const testCase of cases) {
      state.summary = makeSummary({
        members: [makeMember(testCase.health === undefined ? {} : { health: testCase.health })],
      });
      state.snapshot = {
        projects: [],
        threads: [
          {
            id: ThreadId.make("thread:scout"),
            status: testCase.snapshotStatus,
            activeRunId: null,
            itemCount: 1,
            visibleItemCount: 1,
            pendingRuntimeRequest:
              testCase.health === "waiting" ? { id: "request:1", kind: "approval" } : null,
            hasActionableProposedPlan: false,
            lastError: null,
          },
        ],
        archivedThreads: [],
      };
      await using _screen = await render(
        <MemberSessionView environmentId={environmentId} roomId={roomId} memberId={memberId} />,
      );
      await expect.element(page.getByRole("button", { name: "Wake" })).toBeDisabled();
      await expect.element(page.getByText(testCase.reason)).toBeVisible();
    }
  });

  it("accepts a woken thread recorded by the Wake button before the room refresh includes it", async () => {
    state.links = [];
    state.navigations = [];
    state.summary = makeSummary();
    state.snapshot = {
      projects: [],
      threads: [
        {
          id: ThreadId.make("thread:scout"),
          status: "idle",
          activeRunId: null,
          itemCount: 0,
          visibleItemCount: 0,
          pendingRuntimeRequest: null,
          hasActionableProposedPlan: false,
          lastError: null,
        },
      ],
      archivedThreads: [],
    };
    const scope = { environmentId, roomId, memberId };
    rememberWokenThread(scope, null);
    {
      await using _first = await render(
        <MemberSessionView environmentId={environmentId} roomId={roomId} memberId={memberId} />,
      );
      await userEvent.click(page.getByRole("button", { name: "Wake" }));
      await expect
        .poll(() => state.navigations)
        .toContainEqual({
          to: "/rooms/$roomId",
          params: { roomId },
          search: { env: environmentId, member: memberId, thread: "thread:woken" },
          replace: true,
        });
      expect(isRecentWokenThread(scope, "thread:woken")).toBe(true);
    }
    {
      await using _screen = await render(
        <MemberSessionView
          environmentId={environmentId}
          roomId={roomId}
          memberId={memberId}
          threadId="thread:woken"
        />,
      );
      await expect
        .element(page.getByTestId("chat-view"))
        .toHaveAttribute("data-thread", "thread:woken");
      expect(page.getByText(/This member has not started work yet/).elements()).toHaveLength(0);
    }
    rememberWokenThread(scope, null);
  });

  it("ignores a foreign route thread parameter", async () => {
    state.links = [];
    state.navigations = [];
    state.summary = makeSummary();
    state.snapshot = {
      projects: [],
      threads: [
        {
          id: ThreadId.make("thread:scout"),
          status: "idle",
          activeRunId: null,
          itemCount: 0,
          visibleItemCount: 0,
          pendingRuntimeRequest: null,
          hasActionableProposedPlan: false,
          lastError: null,
        },
      ],
      archivedThreads: [],
    };
    const scope = { environmentId, roomId, memberId };
    rememberWokenThread(scope, null);
    await using _screen = await render(
      <MemberSessionView
        environmentId={environmentId}
        roomId={roomId}
        memberId={memberId}
        threadId="thread:foreign"
      />,
    );
    await expect
      .element(page.getByTestId("chat-view"))
      .toHaveAttribute("data-thread", "thread:scout");
  });

  it("ignores an expired remembered wake thread", async () => {
    state.links = [];
    state.summary = makeSummary();
    state.snapshot = {
      projects: [],
      threads: [
        {
          id: ThreadId.make("thread:scout"),
          status: "idle",
          activeRunId: null,
          itemCount: 0,
          visibleItemCount: 0,
          pendingRuntimeRequest: null,
          hasActionableProposedPlan: false,
          lastError: null,
        },
      ],
      archivedThreads: [],
    };
    const scope = { environmentId, roomId, memberId };
    rememberWokenThread(scope, "thread:woken", 1_000_000_000_000 - WOKEN_THREAD_TTL_MS - 1);
    await using _screen = await render(
      <MemberSessionView
        environmentId={environmentId}
        roomId={roomId}
        memberId={memberId}
        threadId="thread:woken"
      />,
    );
    await expect
      .element(page.getByTestId("chat-view"))
      .toHaveAttribute("data-thread", "thread:scout");
    rememberWokenThread(scope, null);
  });
  it("reuses the same commandId when retrying a failed wake", async () => {
    state.links = [];
    state.wakeCalls = [];
    state.wakeFailure = "This member is already running. Wait for it to finish before waking it.";
    state.summary = makeSummary();
    state.snapshot = { projects: [], threads: [], archivedThreads: [] };
    await using _screen = await render(
      <MemberSessionView environmentId={environmentId} roomId={roomId} memberId={memberId} />,
    );
    await userEvent.click(page.getByRole("button", { name: "Wake" }));
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("This member is already running. Wait for it to finish before waking it.");
    state.wakeFailure = null;
    await userEvent.click(page.getByRole("button", { name: "Wake" }));
    await expect.poll(() => state.wakeCalls.length).toBe(2);
    const first = state.wakeCalls[0]?.value as {
      readonly input?: { readonly commandId?: unknown };
    };
    const second = state.wakeCalls[1]?.value as {
      readonly input?: { readonly commandId?: unknown };
    };
    expect(typeof first.input?.commandId).toBe("string");
    expect(second.input?.commandId).toBe(first.input?.commandId);
  });
});
