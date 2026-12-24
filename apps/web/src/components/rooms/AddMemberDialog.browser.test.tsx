// oxlint-disable n9code/no-mock-soup-in-tests -- 本切片要求验证组件在最小 query/command 原子替身下的布局、载荷与门控，隔离 WebSocket 运行时。
// 职责：验证 AddMemberDialog 的 DEF-08 滚动布局类、模板列表过滤与实例化载荷。
// 边界：以最小 query/command 替身隔离 WebSocket 运行时。
import {
  BotId,
  BotTemplateId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type Bot,
  type BotTemplate,
  type BotTemplateSpec,
  type RoomSummary,
  type ServerProvider,
} from "@n9tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const home = ProjectId.make("project:home");
const api = ProjectId.make("project:api");
const model = { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" };
const reasoningModel = {
  instanceId: ProviderInstanceId.make("n9"),
  model: "deepseek-reasoner",
  options: [{ id: "effort", value: "high" as const }],
};
const provider = {
  instanceId: ProviderInstanceId.make("n9"),
  driver: ProviderDriverKind.make("n9"),
  displayName: "N9",
  enabled: true,
  installed: true,
  status: "ready",
  availability: "available",
  auth: { status: "authenticated" },
  models: [
    { slug: "deepseek-chat", name: "DeepSeek Chat", isCustom: false, capabilities: null },
    {
      slug: "deepseek-reasoner",
      name: "DeepSeek Reasoner",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Effort",
            type: "select",
            options: [
              { id: "low", label: "Low" },
              { id: "high", label: "High" },
            ],
            currentValue: "low",
          },
        ],
      },
    },
  ],
  slashCommands: [],
  skills: [],
} as unknown as ServerProvider;
const spec: BotTemplateSpec = {
  persona: "Reviewer",
  defaultModel: model,
  runtimeModeLimit: "approval-required",
  allowMcp: true,
  allowedTools: null,
  skills: [],
  seedNotes: ["keep calm"],
};
const reviewerTemplate: BotTemplate = {
  templateId: BotTemplateId.make("tpl:reviewer"),
  name: "Reviewer",
  status: "active",
  headVersion: 2,
  spec,
  contentHash: "hash-2",
  source: { kind: "manual" },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  deletedAt: null,
};
const oldTemplate: BotTemplate = {
  ...reviewerTemplate,
  templateId: BotTemplateId.make("tpl:old"),
  name: "Old reviewer",
  status: "deleted",
  deletedAt: "2026-01-02T00:00:00.000Z",
};

const state = vi.hoisted(() => ({
  templates: [] as ReadonlyArray<BotTemplate>,
  bots: [] as ReadonlyArray<Bot>,
  providers: [] as ReadonlyArray<ServerProvider>,
  settings: null as unknown,
  calls: [] as Array<{ readonly environmentId: string; readonly input: unknown }>,
}));

vi.mock(
  import("../../state/shell"),
  () =>
    ({
      environmentSnapshotAtom: () =>
        Atom.make({
          projects: [
            { id: "project:home" as ProjectId, title: "Home app" },
            { id: "project:api" as ProjectId, title: "API" },
          ],
        }),
    }) as never,
);

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: { readonly __key?: string }) => {
    const data =
      atom?.__key === "templates"
        ? { templates: state.templates }
        : atom?.__key === "bots"
          ? { bots: state.bots }
          : atom?.__key === "versions"
            ? { versions: [{ version: 2 }, { version: 1 }] }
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

vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      roomEnvironment: {
        instantiateMember: {
          __key: "instantiateMember",
          permissionAtom: () => Atom.make(true),
        },
        addBotMember: {
          __key: "addBotMember",
          permissionAtom: () => Atom.make(true),
        },
      },
      botEnvironment: {
        list: () => ({ __key: "bots" }),
      },
      botTemplateEnvironment: {
        list: () => ({ __key: "templates" }),
        listVersions: () => ({ __key: "versions" }),
      },
    }) as never,
);

vi.mock(
  import("../../state/use-atom-command"),
  () =>
    ({
      useAtomCommand:
        () => (value: { readonly environmentId: string; readonly input: unknown }) => {
          state.calls.push(value);
          return Promise.resolve(AsyncResult.success(undefined));
        },
    }) as never,
);
vi.mock(
  import("../../hooks/useSettings"),
  () => ({ useEnvironmentSettings: () => state.settings }) as never,
);
vi.mock(import("../../state/server"), async () => {
  const { Atom: AtomModule } = await import("effect/reactivity");
  return {
    serverEnvironment: {
      providersValueAtom: () => AtomModule.make(state.providers),
    },
  } as never;
});

import "~/index.css";
import { render } from "../../../test/render";
import { AddMemberDialog } from "./AddMemberDialog";

const environmentId = EnvironmentId.make("env");
state.settings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [ProviderInstanceId.make("n9")]: {
      driver: ProviderDriverKind.make("n9"),
      enabled: true,
      config: {},
    },
  },
};
state.providers = [provider];

function roomSummary(): RoomSummary {
  return {
    room: {
      id: "room:1",
      name: "existing",
      projectId: home,
      folders: [home, api],
      hostThreadId: "thread:host",
      replyPolicy: "mentions",
      handoffLimit: 8,
      epoch: 0,
      paused: false,
      archivedAt: null,
      mountedFolders: [
        {
          projectId: home,
          access: "read-write",
          mountedAt: "2026-01-01T00:00:00.000Z",
          sortOrder: 0,
        },
        {
          projectId: api,
          access: "read-only",
          mountedAt: "2026-01-01T00:00:00.000Z",
          sortOrder: 1,
        },
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    members: [],
    state: {
      roomId: "room:1",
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
  } as unknown as RoomSummary;
}

function boundRoomSummary(): RoomSummary {
  const base = roomSummary();
  return {
    ...base,
    room: {
      ...base.room,
      projectId: home,
      folders: [home],
      hostThreadId: "thread:host",
      projectBinding: "project",
      mountedFolders: [
        {
          projectId: home,
          access: "read-write",
          mountedAt: "2026-01-01T00:00:00.000Z",
          sortOrder: 0,
        },
      ],
    },
  } as unknown as RoomSummary;
}

describe("AddMemberDialog", () => {
  it("renders a bounded flex scroll form and lists only active templates", async () => {
    state.templates = [reviewerTemplate, oldTemplate];
    state.calls = [];
    await using screen = await render(
      <AddMemberDialog
        environmentId={environmentId}
        room={roomSummary()}
        open
        onOpenChange={() => {}}
      />,
    );
    expect(screen).toBeDefined();
    const dialog = page.getByRole("dialog").element();
    expect(dialog.querySelector("form")?.className).toContain("flex min-h-0 flex-col");
    expect(dialog.querySelector('[data-slot="dialog-footer"]')).not.toBeNull();
    await userEvent.click(page.getByRole("combobox", { name: "Template" }));
    await expect.element(page.getByRole("option", { name: "Reviewer" })).toBeVisible();
    expect(page.getByRole("option", { name: "Old reviewer" }).elements()).toHaveLength(0);
  });

  it("instantiates the selected template version with a folder subset and MCP override", async () => {
    state.templates = [reviewerTemplate, oldTemplate];
    state.calls = [];
    await using screen = await render(
      <AddMemberDialog
        environmentId={environmentId}
        room={roomSummary()}
        open
        onOpenChange={() => {}}
      />,
    );
    expect(screen).toBeDefined();
    await userEvent.click(page.getByRole("combobox", { name: "Template" }));
    await expect.element(page.getByRole("option", { name: "Reviewer" })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: "Reviewer" }));
    await userEvent.click(page.getByRole("combobox", { name: "Version" }));
    await expect.element(page.getByRole("option", { name: "v1" })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: "v1" }));
    await userEvent.type(page.getByRole("textbox", { name: "Display name" }), "Reviewer One");
    await userEvent.click(page.getByRole("combobox", { name: "Allow MCP tools" }));
    await expect.element(page.getByRole("option", { name: "Blocked" })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: "Blocked" }));
    await userEvent.click(page.getByRole("combobox", { name: "Folder access" }));
    await expect.element(page.getByRole("option", { name: "Selected folders" })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: "Selected folders" }));
    await userEvent.click(page.getByRole("checkbox", { name: "API" }));
    await userEvent.click(page.getByRole("button", { name: "Add member" }));
    await expect
      .poll(() => state.calls[0])
      .toEqual({
        environmentId,
        input: {
          roomId: "room:1",
          templateId: "tpl:reviewer",
          version: 1,
          copySeedNotes: true,
          displayName: "Reviewer One",
          folderAccess: { kind: "subset", folders: [{ projectId: home, access: "read-write" }] },
          overrides: { allowMcp: { mode: "override", value: false } },
        },
      });
  });

  it("keeps the bound project in member access", async () => {
    state.templates = [reviewerTemplate];
    state.calls = [];
    await using screen = await render(
      <AddMemberDialog
        environmentId={environmentId}
        room={boundRoomSummary()}
        open
        onOpenChange={() => {}}
      />,
    );
    expect(screen).toBeDefined();
    await userEvent.click(page.getByRole("combobox", { name: "Template" }));
    await expect.element(page.getByRole("option", { name: "Reviewer" })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: "Reviewer" }));
    await userEvent.click(page.getByRole("combobox", { name: "Folder access" }));
    expect(page.getByRole("option", { name: "No folders" }).elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("option", { name: "Selected folders" }));
    const checkbox = page.getByRole("checkbox", { name: "Home app" });
    await expect.element(checkbox).toBeChecked();
    await expect.element(checkbox).toBeDisabled();
    await userEvent.click(page.getByRole("button", { name: "Add member" }));
    await expect
      .poll(() => state.calls[0])
      .toEqual({
        environmentId,
        input: {
          roomId: "room:1",
          templateId: "tpl:reviewer",
          version: 2,
          copySeedNotes: true,
          folderAccess: { kind: "subset", folders: [{ projectId: home, access: "read-write" }] },
        },
      });
  });

  it("always sends the selected version explicitly and copies seed notes", async () => {
    state.templates = [reviewerTemplate];
    state.calls = [];
    await using screen = await render(
      <AddMemberDialog
        environmentId={environmentId}
        room={roomSummary()}
        open
        onOpenChange={() => {}}
      />,
    );
    expect(screen).toBeDefined();
    await userEvent.click(page.getByRole("combobox", { name: "Template" }));
    await expect.element(page.getByRole("option", { name: "Reviewer" })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: "Reviewer" }));
    await userEvent.click(page.getByRole("button", { name: "Add member" }));
    await expect
      .poll(() => state.calls[0])
      .toEqual({
        environmentId,
        input: {
          roomId: "room:1",
          templateId: "tpl:reviewer",
          version: 2,
          copySeedNotes: true,
          folderAccess: { kind: "all_mounted" },
        },
      });
  });

  it("scrolls the form in a constrained viewport without clipping the footer", async () => {
    state.templates = [reviewerTemplate, oldTemplate];
    const previous = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(900, 360);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height),
    };
    await using screen = await render(
      <AddMemberDialog
        environmentId={environmentId}
        room={roomSummary()}
        open
        onOpenChange={() => {}}
      />,
    );
    expect(screen).toBeDefined();
    const dialog = page.getByRole("dialog").element();
    const viewport = dialog.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
    expect(viewport).not.toBeNull();
    expect(viewport!.scrollHeight).toBeGreaterThan(viewport!.clientHeight);
    const footer = dialog.querySelector<HTMLElement>('[data-slot="dialog-footer"]');
    expect(footer).not.toBeNull();
    const rect = footer!.getBoundingClientRect();
    expect(rect.bottom).toBeLessThanOrEqual(window.innerHeight);
    expect(rect.top).toBeGreaterThanOrEqual(0);
    await expect.element(page.getByRole("button", { name: "Add member" })).toBeVisible();
  });

  it("instantiates a template member with an explicit model and reasoning level", async () => {
    state.templates = [reviewerTemplate];
    state.bots = [];
    state.calls = [];
    await using screen = await render(
      <AddMemberDialog
        environmentId={environmentId}
        room={roomSummary()}
        open
        onOpenChange={() => {}}
      />,
    );
    expect(screen).toBeDefined();
    await userEvent.click(page.getByRole("combobox", { name: "Template" }));
    await userEvent.click(page.getByRole("option", { name: "Reviewer" }));
    await userEvent.click(page.getByRole("combobox", { name: "Default model" }));
    await userEvent.click(page.getByRole("option", { name: "N9 · DeepSeek Reasoner (n9)" }));
    await userEvent.click(page.getByRole("combobox", { name: "Reasoning level" }));
    await userEvent.click(page.getByRole("option", { name: "High" }));
    await userEvent.click(page.getByRole("button", { name: "Add member" }));
    await expect
      .poll(() => state.calls[0])
      .toEqual({
        environmentId,
        input: {
          roomId: "room:1",
          templateId: "tpl:reviewer",
          version: 2,
          copySeedNotes: true,
          folderAccess: { kind: "all_mounted" },
          overrides: {
            defaultModel: { mode: "override", value: reasoningModel },
          },
        },
      });
  });

  it("joins an existing Bot with a per-room model override", async () => {
    state.templates = [];
    state.calls = [];
    state.bots = [
      {
        botId: BotId.make("bot:scout"),
        name: "Scout",
        status: "active",
        templateId: reviewerTemplate.templateId,
        pinnedVersion: 1,
        baseline: spec,
        overrides: {},
        standaloneThreadId: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        deletedAt: null,
      },
    ];
    await using screen = await render(
      <AddMemberDialog
        environmentId={environmentId}
        room={roomSummary()}
        open
        onOpenChange={() => {}}
      />,
    );
    expect(screen).toBeDefined();
    await userEvent.click(page.getByRole("combobox", { name: "Bot" }));
    await userEvent.click(page.getByRole("option", { name: "Scout" }));
    await userEvent.click(page.getByRole("combobox", { name: "Default model" }));
    await userEvent.click(page.getByRole("option", { name: "N9 · DeepSeek Reasoner (n9)" }));
    await userEvent.click(page.getByRole("combobox", { name: "Reasoning level" }));
    await userEvent.click(page.getByRole("option", { name: "High" }));
    await userEvent.click(page.getByRole("button", { name: "Add Bot" }));
    await expect
      .poll(() => state.calls[0])
      .toEqual({
        environmentId,
        input: {
          roomId: "room:1",
          botId: BotId.make("bot:scout"),
          folderAccess: { kind: "all_mounted" },
          overrides: {
            defaultModel: { mode: "override", value: reasoningModel },
          },
        },
      });
  });
  it("joins a Bot with Bot default inheritance including reasoning options", async () => {
    state.templates = [];
    state.calls = [];
    state.bots = [
      {
        botId: BotId.make("bot:scout"),
        name: "Scout",
        status: "active",
        templateId: reviewerTemplate.templateId,
        pinnedVersion: 1,
        baseline: spec,
        overrides: {
          defaultModel: {
            mode: "override",
            value: {
              instanceId: ProviderInstanceId.make("n9"),
              model: "deepseek-reasoner",
              options: [{ id: "effort", value: "high" }],
            },
          },
        },
        standaloneThreadId: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        deletedAt: null,
      },
    ];
    await using screen = await render(
      <AddMemberDialog
        environmentId={environmentId}
        room={roomSummary()}
        open
        onOpenChange={() => {}}
      />,
    );
    expect(screen).toBeDefined();
    await userEvent.click(page.getByRole("combobox", { name: "Bot" }));
    await userEvent.click(page.getByRole("option", { name: "Scout" }));
    await userEvent.click(page.getByRole("combobox", { name: "Default model" }));
    await expect
      .element(
        page.getByRole("option", {
          name: "Bot default · N9 · DeepSeek Reasoner (n9) · High",
        }),
      )
      .toBeVisible();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(page.getByRole("button", { name: "Add Bot" }));
    await expect
      .poll(() => state.calls[0])
      .toEqual({
        environmentId,
        input: {
          roomId: "room:1",
          botId: BotId.make("bot:scout"),
          folderAccess: { kind: "all_mounted" },
        },
      });
  });
});
