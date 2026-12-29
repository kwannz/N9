// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小查询/线程替身验证成员会话页的状态头、无 Wake 锁死首条发送与链接目标。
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
  postCalls: [] as Array<{ readonly command: string; readonly value: unknown }>,
  snapshot: null as unknown,
  summary: null as unknown,
  templates: [] as ReadonlyArray<unknown>,
  postFailure: null as string | null,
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
        postMessage: {
          __key: "postMessage",
          permissionAtom: () => Atom.make(true),
        },
      },
      botTemplateEnvironment: { list: (input: unknown) => ({ __key: "templates", input }) },
    }) as never,
);
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: { readonly __key?: string }) =>
    (value: unknown): Promise<AsyncResult.AsyncResult<unknown, never>> => {
      state.postCalls.push({ command: command.__key ?? "unknown", value });
      if (state.postFailure !== null) {
        return Promise.resolve(
          AsyncResult.failure(Cause.fail(new Error(state.postFailure) as never)),
        );
      }
      return Promise.resolve(
        AsyncResult.success({
          utteranceNumber: 1,
          recipients: [memberId],
          queued: [],
          paused: false,
        }),
      );
    }) as never,
}));

import "~/index.css";
import { render } from "../../../test/render";
import { MemberSessionView } from "./MemberSessionView";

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
  it("shows the member status header without Wake button and links to the full thread and settings", async () => {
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
    expect(page.getByRole("button", { name: "Wake" }).elements()).toHaveLength(0);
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
  it("renders a usable first-message composer for a pending member with no Wake lockout", async () => {
    state.links = [];
    state.postCalls = [];
    state.postFailure = null;
    state.summary = makeSummary({
      members: [makeMember({ threadId: ThreadId.make("pending:rmi:scout") })],
    });
    state.snapshot = { projects: [], threads: [], archivedThreads: [] };
    await using _screen = await render(
      <MemberSessionView environmentId={environmentId} roomId={roomId} memberId={memberId} />,
    );
    expect(page.getByRole("button", { name: "Wake" }).elements()).toHaveLength(0);
    await expect.element(page.getByTestId("member-initial-composer")).toBeVisible();
    const input = page.getByRole("textbox", { name: "Message Scout" });
    await userEvent.type(input, "Check the sidebar layout");
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await expect
      .poll(() => state.postCalls)
      .toEqual([
        {
          command: "postMessage",
          value: {
            environmentId,
            input: { roomId, text: "@Scout Check the sidebar layout" },
          },
        },
      ]);
  });

  it("disables the initial composer for a pending member while the room is archived", async () => {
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
    await expect.element(page.getByRole("textbox", { name: "Message Scout" })).toBeDisabled();
    await expect
      .element(page.getByText("This room is archived. Direct messages are disabled."))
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
});
