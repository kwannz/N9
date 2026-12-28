// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小 query/command 替身隔离 WebSocket 运行时，验证独立 Bot 设置面板的 4 分组 Tab、审批聚合、更新、会话轮换、模板升级与危险区操作。
import {
  BotId,
  BotTemplateId,
  BotTemplateVersionNumber,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RoomId,
  RoomMemberId,
  RoomMemberInstanceId,
  ThreadId,
  type Bot,
  type BotTemplate,
  type RoomSummary,
} from "@n9tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  bot: null as Bot | null,
  rooms: [] as ReadonlyArray<RoomSummary>,
  templates: [] as ReadonlyArray<BotTemplate>,
  snapshot: { projects: [], threads: [], archivedThreads: [] } as unknown,
  canUpdate: true,
  canRemove: true,
  canRestore: true,
  canUpgrade: true,
  canRotate: true,
  calls: [] as Array<{ readonly command: string; readonly value: unknown }>,
  navigations: [] as Array<unknown>,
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
      ...rest
    }: {
      readonly children?: unknown;
      readonly to?: unknown;
      readonly [key: string]: unknown;
    }) => (
      <a href={String(to ?? "#")} {...rest}>
        {children as never}
      </a>
    ),
  } as never;
});

vi.mock(import("../../confirmDialog"), () => ({
  requestConfirmDialog: async () => true,
}));

vi.mock(
  import("../../hooks/useSettings"),
  () =>
    ({
      useClientSettings: () => "24-hour",
      useEnvironmentSettings: () => ({ providerInstances: {} }),
    }) as never,
);

vi.mock(
  import("../../state/managedPolicy"),
  () => ({ useManagedPolicy: () => undefined }) as never,
);

vi.mock(
  import("../../state/shell"),
  () => ({ environmentSnapshotAtom: () => Atom.make(state.snapshot) }) as never,
);

vi.mock(
  import("../../state/server"),
  () =>
    ({
      serverEnvironment: {
        providersValueAtom: () => Atom.make([]),
        scheduledTasksLive: () => ({ __key: "scheduled-tasks" }),
      },
    }) as never,
);

vi.mock(
  import("../../state/query"),
  () =>
    ({
      useEnvironmentQuery: (atom: { readonly __key?: string } | null) => {
        const key = atom?.__key;
        const data =
          key === "bot-get"
            ? state.bot
            : key === "rooms-list"
              ? { rooms: state.rooms }
              : key === "templates-list"
                ? { templates: state.templates }
                : key === "bot-notes"
                  ? { notes: [] }
                  : key === "scheduled-tasks"
                    ? { tasks: [], timeZone: "UTC" }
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
      },
    }) as never,
);

vi.mock(import("../../state/use-atom-command"), () => {
  const commandRunners = new Map<
    string,
    (value: unknown) => Promise<AsyncResult.AsyncResult<unknown, never>>
  >();
  return {
    useAtomCommand: (command: { readonly __key: string }) => {
      let runner = commandRunners.get(command.__key);
      if (runner === undefined) {
        runner = (value: unknown): Promise<AsyncResult.AsyncResult<unknown, never>> => {
          state.calls.push({ command: command.__key, value });
          if (command.__key === "bots.previewUpgrade") {
            return Promise.resolve(
              AsyncResult.success({
                changedFields: ["persona"],
                autoAppliedFields: ["persona"],
                conflicts: [],
                willClampThreads: false,
                willRevokeMcp: false,
              }),
            );
          }
          return Promise.resolve(AsyncResult.success(undefined));
        };
        commandRunners.set(command.__key, runner);
      }
      return runner;
    },
  } as never;
});

vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      botEnvironment: {
        get: () => ({ __key: "bot-get" }),
        listNotes: () => ({ __key: "bot-notes" }),
        addNote: { __key: "bots.addNote", permissionAtom: () => Atom.make(true) },
        updateNote: { __key: "bots.updateNote", permissionAtom: () => Atom.make(true) },
        removeNote: { __key: "bots.removeNote", permissionAtom: () => Atom.make(true) },
        update: { __key: "bots.update", permissionAtom: () => Atom.make(state.canUpdate) },
        remove: { __key: "bots.remove", permissionAtom: () => Atom.make(state.canRemove) },
        restore: { __key: "bots.restore", permissionAtom: () => Atom.make(state.canRestore) },
        previewUpgrade: { __key: "bots.previewUpgrade" },
        upgrade: { __key: "bots.upgrade", permissionAtom: () => Atom.make(state.canUpgrade) },
        rotateSession: {
          __key: "bots.rotateSession",
          permissionAtom: () => Atom.make(state.canRotate),
        },
      },
      botTemplateEnvironment: {
        list: () => ({ __key: "templates-list" }),
      },
      roomEnvironment: {
        list: () => ({ __key: "rooms-list" }),
        removeMemberInstance: {
          __key: "rooms.removeMemberInstance",
          permissionAtom: () => Atom.make(true),
        },
        acceptPending: {
          __key: "rooms.acceptPending",
          permissionAtom: () => Atom.make(true),
        },
      },
    }) as never,
);

import "~/index.css";
import { render } from "../../../test/render";
import { BotSettingsView } from "./BotSettingsView";

const environmentId = EnvironmentId.make("env:1");
const roomId = RoomId.make("room:alpha");
const projectId = ProjectId.make("proj:alpha");
const botId = "bot:scout";

const makeBot = (overrides: Partial<Bot> = {}): Bot => ({
  botId,
  name: "Scout",
  status: "active",
  templateId: BotTemplateId.make("tpl:1"),
  pinnedVersion: BotTemplateVersionNumber.make(1),
  baseline: {
    persona: "Disciplined reviewer",
    defaultModel: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
    runtimeModeLimit: "approval-required",
    allowMcp: true,
    avatar: null,
    systemPrompt: null,
    specialty: null,
    allowedTools: null,
    skills: [],
    seedNotes: [],
  },
  overrides: {},
  standaloneThreadId: ThreadId.make("thread:dm"),
  standaloneThread: {
    threadId: ThreadId.make("thread:dm"),
    projectId,
    bindingKind: "mounted",
  },
  latestTemplateVersion: BotTemplateVersionNumber.make(2),
  templateUpgradeAvailable: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
  ...overrides,
});

const makeRoomSummary = (): RoomSummary =>
  ({
    room: {
      id: roomId,
      name: "Alpha Room",
      projectId,
      folders: [projectId],
      hostThreadId: ThreadId.make("thread:host"),
      replyPolicy: "mentions",
      handoffLimit: 4,
      archivedAt: null,
      paused: false,
    },
    members: [
      {
        kind: "bot",
        memberId: RoomMemberId.make("rmi:scout"),
        instanceId: RoomMemberInstanceId.make("rmi:scout"),
        botId: BotId.make(botId),
        sourceBotId: BotId.make(botId),
        name: "Scout",
        status: "active",
        threadId: ThreadId.make("thread:member"),
        threads: [{ projectId, threadId: ThreadId.make("thread:member") }],
      },
    ],
    state: {
      epoch: 1,
      paused: false,
      stopReason: null,
      handoffCount: 0,
      pending: [
        {
          deliveryId: MessageId.make("del:proposal-current"),
          status: "proposal",
          epoch: 1,
          targetMemberId: RoomMemberId.make("rmi:scout"),
          senderMemberId: RoomMemberId.make("human"),
          text: '<room-data-0123456789abcdef author="Scout" room="Alpha Room" kind="tell">\nReview PR #42\n</room-data-0123456789abcdef>',
        },
        {
          deliveryId: MessageId.make("del:queued-pending"),
          status: "pending",
          epoch: 1,
          targetMemberId: RoomMemberId.make("rmi:scout"),
          senderMemberId: RoomMemberId.make("human"),
          text: "Queued delivery must not count as approval",
        },
        {
          deliveryId: MessageId.make("del:stale-epoch"),
          status: "proposal",
          epoch: 0,
          targetMemberId: RoomMemberId.make("rmi:scout"),
          senderMemberId: RoomMemberId.make("human"),
          text: "Stale epoch proposal must be ignored",
        },
      ],
      openAsks: [],
      openTells: [],
    },
  }) as unknown as RoomSummary;

const makeTemplate = (): BotTemplate =>
  ({
    templateId: BotTemplateId.make("tpl:1"),
    name: "Reviewer Template",
    status: "active",
    headVersion: BotTemplateVersionNumber.make(2),
    source: { kind: "manual" },
    spec: {
      persona: "Updated reviewer persona",
      defaultModel: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
      runtimeModeLimit: "approval-required",
      allowMcp: true,
      avatar: null,
      systemPrompt: null,
      specialty: null,
      allowedTools: null,
      skills: [],
      seedNotes: [],
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
  }) as unknown as BotTemplate;

describe("BotSettingsView", () => {
  it("renders status bar, aggregated approvals, saves Identity & Model, rotates session, and upgrades template", async () => {
    state.bot = makeBot();
    state.rooms = [makeRoomSummary()];
    state.templates = [makeTemplate()];
    state.snapshot = {
      projects: [{ id: projectId, title: "Alpha Repo" }],
      threads: [
        {
          id: ThreadId.make("thread:member"),
          title: "Scout work",
          status: "waiting",
          activeRunId: "run:1",
          itemCount: 1,
          visibleItemCount: 1,
          pendingRuntimeRequest: { id: "req:1" },
          hasActionableProposedPlan: false,
        },
      ],
      archivedThreads: [],
    };
    state.canUpdate = true;
    state.canRemove = true;
    state.canUpgrade = true;
    state.canRotate = true;
    state.calls = [];

    await using _screen = await render(
      <BotSettingsView environmentId={environmentId} botId={botId} />,
    );

    // Top status bar & aggregated approvals bar (only current-epoch status=proposal + thread runtime request)
    await expect.element(page.getByText("Update available")).toBeVisible();
    await expect.element(page.getByTestId("bot-pending-approvals")).toBeVisible();
    await expect.element(page.getByText("2 approvals waiting for you")).toBeVisible();
    await expect.element(page.getByText("Alpha Room: Review PR #42")).toBeVisible();
    await expect.element(page.getByText(/room-data-/)).not.toBeInTheDocument();
    await expect
      .element(page.getByText("Queued delivery must not count as approval"))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByText("Stale epoch proposal must be ignored"))
      .not.toBeInTheDocument();

    // Edit name and save via bots.update
    const nameInput = page.getByLabelText("Name");
    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, "Scout Prime");
    await userEvent.click(page.getByRole("button", { name: "Save changes" }));
    expect(state.calls.some((call) => call.command === "bots.update")).toBe(true);

    // Switch to Rooms & Sessions tab: workspace binding + rotate session + joined room
    await userEvent.click(page.getByRole("button", { name: "Rooms & Sessions" }));
    await expect.element(page.getByText("Mounted folder: Alpha Repo")).toBeVisible();
    await expect.element(page.getByText("Alpha Room")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Rotate session" }));
    expect(state.calls).toContainEqual({
      command: "bots.rotateSession",
      value: { environmentId, input: { botId } },
    });

    // Switch to Version & Danger Zone tab: preview + apply upgrade, and soft-delete
    await userEvent.click(page.getByRole("button", { name: "Version & Danger Zone" }));
    await userEvent.click(page.getByRole("button", { name: "Review & upgrade template" }));
    await expect.element(page.getByText("Upgrade Bot")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Apply upgrade" }));
    expect(state.calls.some((call) => call.command === "bots.previewUpgrade")).toBe(true);
    expect(state.calls.some((call) => call.command === "bots.upgrade")).toBe(true);

    await userEvent.click(page.getByRole("button", { name: "Delete Bot" }));
    expect(state.calls).toContainEqual({
      command: "bots.remove",
      value: {
        environmentId,
        input: { botId, mode: "soft", removeFromRooms: true },
      },
    });
  });

  it("ignores non-proposal and stale-epoch pending entries, disables Remove for legacy rooms, and preserves unsaved drafts across updatedAt refreshes", async () => {
    const legacyRoomId = RoomId.make("room:legacy-unbound");
    state.bot = makeBot({ templateUpgradeAvailable: false });
    state.rooms = [
      {
        room: {
          id: legacyRoomId,
          name: "Legacy Unbound Room",
          projectId,
          folders: [],
          hostThreadId: null,
          projectBinding: "legacy",
          replyPolicy: "mentions",
          handoffLimit: 4,
          archivedAt: null,
          paused: false,
        },
        members: [
          {
            kind: "bot",
            memberId: RoomMemberId.make("rmi:scout-legacy"),
            instanceId: RoomMemberInstanceId.make("rmi:scout-legacy"),
            botId: BotId.make(botId),
            sourceBotId: BotId.make(botId),
            name: "Scout",
            status: "active",
            threadId: null,
            threads: [],
          },
        ],
        state: {
          epoch: 2,
          paused: false,
          stopReason: null,
          handoffCount: 0,
          pending: [
            {
              deliveryId: MessageId.make("del:only-pending"),
              status: "pending",
              epoch: 2,
              targetMemberId: RoomMemberId.make("rmi:scout-legacy"),
              senderMemberId: RoomMemberId.make("human"),
              text: "Ordinary queued message",
            },
            {
              deliveryId: MessageId.make("del:old-proposal"),
              status: "proposal",
              epoch: 1,
              targetMemberId: RoomMemberId.make("rmi:scout-legacy"),
              senderMemberId: RoomMemberId.make("human"),
              text: "Old epoch proposal",
            },
          ],
          openAsks: [],
          openTells: [],
        },
      } as unknown as RoomSummary,
    ];
    state.templates = [];
    state.snapshot = { projects: [], threads: [], archivedThreads: [] };
    state.canUpdate = true;
    state.calls = [];

    await using screen = await render(
      <BotSettingsView environmentId={environmentId} botId={botId} />,
    );

    // No valid approvals should be shown when pending only has status=pending or stale epoch proposals.
    await expect.element(page.getByTestId("bot-pending-approvals")).not.toBeInTheDocument();

    // Edit Name without saving, then simulate a background bot.updatedAt bump (e.g. session rotation).
    const nameInput = page.getByLabelText("Name");
    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, "Scout Unsaved Draft");
    state.bot = makeBot({
      templateUpgradeAvailable: false,
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    await screen.rerender(<BotSettingsView environmentId={environmentId} botId={botId} />);
    await expect.element(page.getByLabelText("Name")).toHaveValue("Scout Unsaved Draft");

    // Legacy room cannot remove member in Rooms & Sessions.
    await userEvent.click(page.getByRole("button", { name: "Rooms & Sessions" }));
    await expect.element(page.getByText("Legacy Unbound Room")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Remove" })).toBeDisabled();
  });

  it("renders read-only state when update permission is missing", async () => {
    state.bot = makeBot({ templateUpgradeAvailable: false });
    state.rooms = [];
    state.templates = [];
    state.snapshot = { projects: [], threads: [], archivedThreads: [] };
    state.canUpdate = false;
    state.calls = [];

    await using _screen = await render(
      <BotSettingsView environmentId={environmentId} botId={botId} />,
    );
    await expect
      .element(page.getByText("Read-only connection: Bot settings cannot be changed here."))
      .toBeVisible();
    await expect.element(page.getByLabelText("Name")).toBeDisabled();
  });
});
