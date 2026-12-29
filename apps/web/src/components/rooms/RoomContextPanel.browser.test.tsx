// 职责：验证房间上下文面板的块统计、摘要重建/成员轮换按钮门控与出处跳转。
// 边界：以最小原子/命令替身隔离 WebSocket 运行时，只渲染面板组件。
// 不变量：canEdit 关闭时写按钮禁用；写命令携带 environmentId/roomId/memberId；出处按钮仍触发跳转。
import {
  BotId,
  BotTemplateId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RoomId,
  RoomMemberId,
  RoomMemberInstanceId,
  ThreadId,
  type RoomContextOverview,
  type RoomMember,
  type RoomTimelineItem,
} from "@n9tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
// oxlint-disable n9code/no-mock-soup-in-tests -- 本切片要求验证面板在最小 query/command 原子替身下的统计展示、权限禁用与命令载荷，隔离 WebSocket 运行时。
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "~/index.css";

const state = vi.hoisted(() => ({
  overview: null as RoomContextOverview | null,
  calls: [] as Array<{ readonly command: string; readonly value: unknown }>,
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: { readonly __key?: string }) => {
    const data =
      atom?.__key === "context"
        ? state.overview
        : atom?.__key === "templates"
          ? { templates: [] }
          : null;
    return {
      data,
      dataUpdatedAt: 0,
      error: null,
      failure: null,
      isPending: false,
      isSuccess: data !== null,
      refresh: () => {},
    };
  }) as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: { readonly __key: string }) =>
    (value: unknown): Promise<AsyncResult.AsyncResult<unknown, never>> => {
      state.calls.push({ command: command.__key, value });
      return Promise.resolve(AsyncResult.success(undefined));
    }) as never,
}));
vi.mock(
  import("../../state/shell"),
  () => ({ environmentSnapshotAtom: () => Atom.make(null) }) as never,
);
vi.mock(
  import("./roomContextAtoms"),
  () =>
    ({
      roomContextEnvironment: {
        context: () => ({ __key: "context" }),
        rebuildSummary: { __key: "rebuildSummary", permissionAtom: () => Atom.make(true) },
        rotateMemberSession: {
          __key: "rotateMemberSession",
          permissionAtom: () => Atom.make(true),
        },
        addPin: { __key: "addPin" },
        removePin: { __key: "removePin" },
        addBotNote: { __key: "addBotNote" },
        updateBotNote: { __key: "updateBotNote" },
        removeBotNote: { __key: "removeBotNote" },
      },
    }) as never,
);
vi.mock(
  import("../../state/managedPolicy"),
  () => ({ useManagedPolicy: () => undefined }) as never,
);
vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      roomEnvironment: {
        updateMemberHeartbeat: {
          __key: "updateMemberHeartbeat",
          permissionAtom: () => Atom.make(true),
        },
        updateMemberInstance: {
          __key: "updateMemberInstance",
          permissionAtom: () => Atom.make(true),
        },
        upgradeMemberInstance: {
          __key: "upgradeMemberInstance",
          permissionAtom: () => Atom.make(true),
        },
        updateOrchestration: {
          __key: "updateOrchestration",
          permissionAtom: () => Atom.make(true),
        },
      },
      botTemplateEnvironment: {
        list: () => ({ __key: "templates" }),
        getVersion: () => ({ __key: "version" }),
      },
    }) as never,
);
vi.mock(import("../../hooks/useRoomSnapshotRefresh"), () => ({
  useRoomSnapshotRefresh: () => {},
}));
vi.mock(import("./BotNotesEditor"), () => ({ BotNotesEditor: () => null }) as never);
vi.mock(import("./RoomFoldersSection"), () => ({ RoomFoldersSection: () => null }) as never);
vi.mock(import("./RoomPinsEditor"), () => ({ RoomPinsEditor: () => null }) as never);
vi.mock(import("./RoomWorkLedgerSection"), () => ({ RoomWorkLedgerSection: () => null }) as never);
vi.mock(
  import("./RoomScheduledTasksSection"),
  () => ({ RoomScheduledTasksSection: () => null }) as never,
);

import { RoomContextPanel } from "./RoomContextPanel";

const environmentId = EnvironmentId.make("environment");
const roomId = RoomId.make("room-1");
const hostThreadId = ThreadId.make("thread-host");
const botThreadId = ThreadId.make("thread-bot");
const host: RoomMember = {
  roomId,
  memberId: RoomMemberId.make("human:host"),
  kind: "human",
  botId: null,
  threadId: hostThreadId,
  name: "You",
  threads: [],
  joinedAt: "2026-01-01T00:00:00.000Z",
};
const bot: RoomMember = {
  roomId,
  memberId: RoomMemberId.make("bot:red"),
  kind: "bot",
  botId: BotId.make("bot-red"),
  instanceId: RoomMemberInstanceId.make("rmi:red"),
  templateId: BotTemplateId.make("tpl:red"),
  pinnedVersion: 1,
  status: "active",
  folderAccess: { kind: "all_mounted" },
  threadId: botThreadId,
  name: "red",
  threads: [],
  joinedAt: "2026-01-01T00:00:00.000Z",
};
const message: RoomTimelineItem = {
  type: "message",
  order: 1,
  eventSequence: 1,
  messageId: MessageId.make("room:1"),
  threadId: botThreadId,
  role: "assistant",
  author: { kind: "bot", botId: BotId.make("bot-red"), name: "red" },
  text: "source text",
  createdAt: "2026-01-01T00:00:00.000Z",
};
const summaryText = [
  '<room_summary covered="1" last="room:1">',
  "<summary_conclusions>",
  "- conclusion room:1 by red:",
  '<room-data-1111111111111111 author="red" kind="conclusion">',
  "Did the thing",
  "Next step: test",
  "</room-data-1111111111111111>",
  "</summary_conclusions>",
  "</room_summary>",
].join("\n");

function overview(): RoomContextOverview {
  return {
    summary: {
      roomId,
      text: summaryText,
      bytes: summaryText.length,
      coveredMessageBytes: 20,
      watermark: { messageCount: 1, lastMessageId: "room:1" },
      pointers: ["room:1"],
      generatedAt: "2026-01-01T00:00:00.000Z",
    },
    pins: { pins: [], limits: { maxCount: 10, maxTextBytes: 2_000, maxBytes: 20_000 } },
    ledger: { items: [] },
    rotations: [],
    contextBlockBytes: 2_048,
    droppedItems: 2,
  } as RoomContextOverview;
}

const boundRoom = (projectId = ProjectId.make("project")) => ({
  id: roomId,
  projectId,
  folders: [projectId],
  mountedFolders: [
    {
      projectId,
      access: "read-write" as const,
      mountedAt: "2026-01-01T00:00:00.000Z",
      sortOrder: 0,
    },
  ],
  isZeroFolder: false,
  projectBinding: "project" as const,
  hostThreadId: hostThreadId as never,
  replyPolicy: "mentions" as const,
  handoffLimit: 8,
});

it("shows block metrics, runs summary rebuild and member rotation, and keeps source jumps", async () => {
  state.overview = overview();
  state.calls = [];
  const onJump = vi.fn();
  await using screen = await render(
    <RoomContextPanel
      environmentId={environmentId}
      roomId={roomId}
      room={boundRoom()}
      members={[host, bot]}
      items={[message]}
      canEdit
      onClose={() => {}}
      onJumpToTimeline={onJump}
      onOpenThread={() => {}}
    />,
  );
  await expect.element(screen.getByText(/Context block: 2048 bytes/)).toBeVisible();
  await expect.element(screen.getByText(/2 items dropped/)).toBeVisible();

  await screen.getByRole("button", { name: "Rebuild summary" }).click();
  await expect
    .poll(() => state.calls.find((call) => call.command === "rebuildSummary")?.value)
    .toEqual({ environmentId, input: { roomId } });

  await screen.getByRole("button", { name: "Rotate session" }).click();
  await expect
    .poll(() => state.calls.find((call) => call.command === "rotateMemberSession")?.value)
    .toEqual({
      environmentId,
      input: { roomId, memberId: bot.memberId },
    });

  await screen.getByRole("button", { name: "Open source message" }).click();
  expect(onJump).toHaveBeenCalledWith("room:1");
});

it("disables summary rebuild and member rotation without edit permission", async () => {
  state.overview = overview();
  state.calls = [];
  await using screen = await render(
    <RoomContextPanel
      environmentId={environmentId}
      roomId={roomId}
      room={boundRoom()}
      members={[host, bot]}
      items={[message]}
      canEdit={false}
      onClose={() => {}}
      onJumpToTimeline={() => {}}
      onOpenThread={() => {}}
    />,
  );
  await expect.element(screen.getByRole("button", { name: "Rebuild summary" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Rotate session" })).toBeDisabled();
});

it("turns a bot's heartbeat on with the default weekday schedule", async () => {
  state.overview = overview();
  state.calls = [];
  await using screen = await render(
    <RoomContextPanel
      environmentId={environmentId}
      roomId={roomId}
      room={boundRoom()}
      members={[host, bot]}
      items={[message]}
      canEdit
      onClose={() => {}}
      onJumpToTimeline={() => {}}
      onOpenThread={() => {}}
    />,
  );
  await screen.getByRole("switch", { name: "red: Heartbeat" }).click();
  await expect
    .poll(() => state.calls.find((call) => call.command === "updateMemberHeartbeat")?.value)
    .toEqual({
      environmentId,
      input: {
        roomId,
        memberId: bot.memberId,
        heartbeat: { enabled: true, preset: "every-4h", weekdaysOnly: true },
      },
    });
});

it("opens the member session link and focuses the requested member editor", async () => {
  state.overview = overview();
  state.calls = [];
  const onOpenMemberSession = vi.fn();
  await using screen = await render(
    <RoomContextPanel
      environmentId={environmentId}
      roomId={roomId}
      room={boundRoom()}
      members={[host, bot]}
      items={[message]}
      canEdit
      onClose={() => {}}
      onJumpToTimeline={() => {}}
      onOpenThread={() => {}}
      onOpenMemberSession={onOpenMemberSession}
      focusMemberId={bot.memberId}
    />,
  );
  await expect
    .poll(() => document.activeElement?.getAttribute("data-member-editor-id"))
    .toBe(bot.memberId);
  const button = screen.getByRole("button", { name: "Open member session" });
  await expect.element(button).toBeVisible();
  await button.click();
  expect(onOpenMemberSession).toHaveBeenCalledWith(bot.memberId);
});

it("normalizes bound-room member folder grants and hides excluding options", async () => {
  state.overview = overview();
  state.calls = [];
  const project = ProjectId.make("project");
  await using screen = await render(
    <RoomContextPanel
      environmentId={environmentId}
      roomId={roomId}
      room={{
        id: roomId,
        projectId: project,
        folders: [project],
        mountedFolders: [
          {
            projectId: project,
            access: "read-write",
            mountedAt: "2026-01-01T00:00:00.000Z",
            sortOrder: 0,
          },
        ],
        isZeroFolder: false,
        projectBinding: "project",
        hostThreadId: hostThreadId as never,
        replyPolicy: "mentions",
        handoffLimit: 8,
      }}
      members={[host, { ...bot, folderAccess: { kind: "none" } }]}
      items={[message]}
      canEdit
      onClose={() => {}}
      onJumpToTimeline={() => {}}
      onOpenThread={() => {}}
    />,
  );
  const access = screen.getByRole("combobox", { name: "Folder access" });
  await expect.element(access).toHaveTextContent("All mounted folders");
  await userEvent.click(access);
  await expect.element(page.getByRole("option", { name: "Selected folders" })).toBeVisible();
  expect(page.getByRole("option", { name: "No folders" }).elements()).toHaveLength(0);
  await userEvent.click(page.getByRole("option", { name: "Selected folders" }));
  const checkbox = page.getByRole("checkbox", { name: /Unavailable folder/i });
  await expect.element(checkbox).toBeDisabled();
  await expect.element(checkbox).toBeChecked();
  await userEvent.click(page.getByRole("combobox", { name: "Folder access: Unavailable folder" }));
  await expect.element(page.getByRole("option", { name: "Read-only" })).toBeVisible();
  await userEvent.click(page.getByRole("option", { name: "Read-only" }));
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await expect
    .poll(() => state.calls.find((call) => call.command === "updateMemberInstance")?.value)
    .toMatchObject({
      environmentId,
      input: {
        roomId,
        instanceId: bot.instanceId,
        folderAccess: {
          kind: "subset",
          folders: [{ projectId: project, access: "read-only" }],
        },
      },
    });
});

it("disables legacy room summary rebuild, member rotation and heartbeat writes", async () => {
  state.overview = overview();
  state.calls = [];
  await using screen = await render(
    <RoomContextPanel
      environmentId={environmentId}
      roomId={roomId}
      room={{
        id: roomId,
        projectId: ProjectId.make("project"),
        folders: [],
        replyPolicy: "mentions",
        handoffLimit: 8,
      }}
      members={[host, bot]}
      items={[message]}
      canEdit
      onClose={() => {}}
      onJumpToTimeline={() => {}}
      onOpenThread={() => {}}
    />,
  );
  await expect.element(screen.getByRole("button", { name: "Rebuild summary" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Rotate session" })).toBeDisabled();
  await expect.element(screen.getByRole("switch", { name: "red: Heartbeat" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Save orchestration" })).toBeDisabled();
  await expect.element(page.getByText(/not bound to a project yet/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Remove member" }).elements()).toHaveLength(0);
});

it("keeps unsaved orchestration edits when lifting the room ceiling from a member editor", async () => {
  state.overview = overview();
  state.calls = [];
  const memberWithOverride: RoomMember = {
    ...bot,
    overrides: {
      runtimeModeLimit: { mode: "override", value: "full-access" },
    },
  };
  const initialRoom = {
    ...boundRoom(),
    runtimeModeCeiling: "approval-required" as const,
  };
  await using screen = await render(
    <RoomContextPanel
      environmentId={environmentId}
      roomId={roomId}
      room={initialRoom}
      members={[host, memberWithOverride]}
      items={[message]}
      canEdit
      onClose={() => {}}
      onJumpToTimeline={() => {}}
      onOpenThread={() => {}}
    />,
  );

  await userEvent.click(page.getByRole("combobox", { name: "Orchestration mode" }));
  await userEvent.click(page.getByRole("option", { name: "Group engine" }));
  await userEvent.click(page.getByRole("combobox", { name: "Engine mode" }));
  await userEvent.click(page.getByRole("option", { name: "Moderated" }));
  await userEvent.click(page.getByRole("combobox", { name: "Moderator" }));
  await userEvent.click(page.getByRole("option", { name: "red", exact: true }));
  const maxTurns = page.getByRole("spinbutton", { name: "Max turns per round" });
  await userEvent.clear(maxTurns);
  await userEvent.type(maxTurns, "6");

  await userEvent.click(page.getByRole("button", { name: "Allow Full access in this room" }));
  await expect
    .poll(() => state.calls.find((call) => call.command === "updateOrchestration")?.value)
    .toEqual({
      environmentId,
      input: {
        roomId,
        runtimeModeCeiling: "full-access",
      },
    });

  await screen.rerender(
    <RoomContextPanel
      environmentId={environmentId}
      roomId={roomId}
      room={{ ...initialRoom, runtimeModeCeiling: "full-access" }}
      members={[host, memberWithOverride]}
      items={[message]}
      canEdit
      onClose={() => {}}
      onJumpToTimeline={() => {}}
      onOpenThread={() => {}}
    />,
  );

  await expect
    .element(page.getByRole("combobox", { name: "Orchestration mode" }))
    .toHaveTextContent("Group engine");
  await expect
    .element(page.getByRole("combobox", { name: "Engine mode" }))
    .toHaveTextContent("Moderated");
  await expect.element(page.getByRole("combobox", { name: "Moderator" })).toHaveTextContent("red");
  await expect
    .element(page.getByRole("spinbutton", { name: "Max turns per round" }))
    .toHaveValue(6);
  await expect
    .element(page.getByRole("combobox", { name: "Room permission ceiling" }))
    .toHaveTextContent("Full access");

  await userEvent.click(page.getByRole("button", { name: "Save orchestration" }));
  await expect
    .poll(() => state.calls.filter((call) => call.command === "updateOrchestration")[1]?.value)
    .toEqual({
      environmentId,
      input: {
        roomId,
        orchestration: {
          mode: "group_engine",
          engineMode: "moderated",
          moderatorInstanceId: bot.instanceId,
          maxTurnsPerRound: 6,
        },
      },
    });
});
