// oxlint-disable n9code/no-mock-soup-in-tests -- 本切片要求验证组件在最小 query/command 原子替身下的布局、载荷与门控，隔离 WebSocket 运行时。
// 职责：验证 CreateRoomDialog 的单项目选择/内联新建、项目访问权限、模型选择与双权限门控。
// 边界：以最小 query/command 替身隔离 WebSocket 运行时。
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProjectId,
  type ManagedPolicySummary,
  type ServerProvider,
} from "@n9tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const provider = (
  instanceId: string,
  displayName: string,
  models: ReadonlyArray<{ readonly slug: string; readonly name: string }>,
): ServerProvider =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(instanceId),
    displayName,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: models.map((model) => ({ ...model, isCustom: false, capabilities: null })),
    slashCommands: [],
    skills: [],
  }) as unknown as ServerProvider;

const n9Provider = provider("codex", "N9", [
  { slug: "deepseek-chat", name: "DeepSeek Chat" },
  { slug: "deepseek-reasoner", name: "DeepSeek Reasoner" },
]);
const codexProvider = provider("claudeAgent", "Codex", [{ slug: "gpt-5", name: "GPT" }]);

const state = vi.hoisted(() => ({
  projects: [] as ReadonlyArray<{
    readonly id: ProjectId;
    readonly title: string;
    readonly workspaceRoot?: string;
  }>,
  bots: [] as ReadonlyArray<{
    readonly botId: string;
    readonly name: string;
    readonly status: "active" | "deleted";
    readonly baseline: {
      readonly defaultModel: { readonly instanceId: string; readonly model: string };
    };
    readonly overrides: {
      readonly defaultModel?:
        | { readonly mode: "inherit" }
        | {
            readonly mode: "override";
            readonly value: { readonly instanceId: string; readonly model: string };
          };
    };
  }>,
  addBotCalls: [] as Array<{ readonly environmentId: string; readonly input: unknown }>,
  updateOrchestrationCalls: [] as Array<{
    readonly environmentId: string;
    readonly input: unknown;
  }>,
  refreshCalls: [] as Array<unknown>,
  calls: [] as Array<{ readonly environmentId: string; readonly input: unknown }>,
  commandMode: "success" as "success" | "failure",
  failure: null as string | null,
  settings: null as unknown,
  providers: [] as ReadonlyArray<unknown> | null,
  config: null as unknown,
  failureCode: null as string | null,
  canCreateProject: true,
  projectCalls: [] as Array<{ readonly environmentId: string; readonly input: unknown }>,
  projectMode: "success" as "success" | "failure",
  projectFailure: "project failed",
  createdProjectId: null as ProjectId | null,
  createdWorkspaceRoot: "/workspace/new",
  managedPolicy: undefined as ManagedPolicySummary | undefined,
}));

vi.mock(import("../../state/shell"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSnapshotAtom: () => Atom.make({ projects: state.projects }),
  } as never;
});

vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      botEnvironment: {
        list: () => ({ __key: "botsList" }),
      },
      roomEnvironment: {
        create: { __key: "createRoom", permissionAtom: () => Atom.make(true) } as never,
        addBotMember: { __key: "addBotMember", permissionAtom: () => Atom.make(true) } as never,
        updateOrchestration: {
          __key: "updateOrchestration",
          permissionAtom: () => Atom.make(true),
        } as never,
      },
    }) as never,
);

vi.mock(import("../../state/query"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentQuery: (query: unknown) =>
      query !== null &&
      typeof query === "object" &&
      "__key" in query &&
      (query as { readonly __key?: string }).__key === "botsList"
        ? { data: { bots: state.bots } }
        : null,
  } as never;
});

vi.mock(import("../../state/projects"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      createNew: {
        __key: "createProject",
        permissionAtom: () => Atom.make(state.canCreateProject),
      },
    },
  } as never;
});

vi.mock(
  import("../../state/use-atom-command"),
  () =>
    ({
      useAtomCommand:
        (command: { readonly __key?: string }) =>
        (value: { readonly environmentId: string; readonly input: unknown }) => {
          if (command.__key === "createProject") {
            state.projectCalls.push(value);
            if (state.projectMode === "failure") {
              return Promise.resolve(
                AsyncResult.failure(Cause.fail(new Error(state.projectFailure))),
              );
            }
            return Promise.resolve(
              AsyncResult.success({
                projectId: state.createdProjectId ?? api,
                workspaceRoot: state.createdWorkspaceRoot,
              } as never),
            );
          }
          if (command.__key === "addBotMember") {
            state.addBotCalls.push(value);
            const botId = (value.input as { readonly botId: string }).botId;
            return Promise.resolve(AsyncResult.success({ instanceId: `rmi:${botId}` } as never));
          }
          if (command.__key === "updateOrchestration") {
            state.updateOrchestrationCalls.push(value);
            return Promise.resolve(AsyncResult.success(undefined as never));
          }
          state.calls.push(value);
          if (state.commandMode === "failure") {
            const failure =
              state.failureCode === null
                ? new Error(state.failure ?? "failed")
                : Object.assign(new Error(state.failure ?? "failed"), {
                    code: state.failureCode,
                  });
            return Promise.resolve(AsyncResult.failure(Cause.fail(failure)));
          }
          return Promise.resolve(AsyncResult.success({ room: { id: "room:new" } } as never));
        },
    }) as never,
);

vi.mock(
  import("../../hooks/useSettings"),
  () =>
    ({
      useEnvironmentSettings: () => state.settings,
    }) as never,
);

vi.mock(
  import("../../state/managedPolicy"),
  () =>
    ({
      useManagedPolicy: () => state.managedPolicy,
    }) as never,
);

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom: AtomModule } = await import("effect/reactivity");
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providersValueAtom: () => AtomModule.make(state.providers),
      configValueAtom: () => AtomModule.make(state.config),
      refreshProviders: {
        label: "refresh-providers",
        run: (_registry: unknown, input: unknown) => {
          state.refreshCalls.push(input);
          return Effect.succeed({ providers: state.providers ?? [] });
        },
      },
    },
  } as never;
});

import "~/index.css";
import { fakeTimers, render } from "../../../test/render";
import { CreateRoomDialog } from "./CreateRoomDialog";

const environmentId = EnvironmentId.make("env");
const home = ProjectId.make("project:home");
const api = ProjectId.make("project:api");

function setup() {
  state.projects = [
    { id: home, title: "Home app" },
    { id: api, title: "API" },
  ];
  state.bots = [];
  state.addBotCalls = [];
  state.updateOrchestrationCalls = [];
  state.calls = [];
  state.commandMode = "success";
  state.failure = null;
  state.settings = DEFAULT_SERVER_SETTINGS;
  state.providers = [n9Provider];
  state.config = null;
  state.failureCode = null;
  state.refreshCalls = [];
  state.canCreateProject = true;
  state.projectCalls = [];
  state.projectMode = "success";
  state.projectFailure = "project failed";
  state.createdProjectId = null;
  state.createdWorkspaceRoot = "/workspace/new";
  state.managedPolicy = undefined;
}

async function selectProject(name: string) {
  await userEvent.click(page.getByRole("combobox", { name: "Project" }));
  await expect.element(page.getByRole("option", { name })).toBeVisible();
  await userEvent.click(page.getByRole("option", { name }));
}

describe("CreateRoomDialog folders", () => {
  it("requires choosing a project when several are active instead of falling back to projects[0]", async () => {
    setup();
    const onCreated = vi.fn();
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={onCreated}
      />,
    );
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "ops room");
    await expect.element(page.getByRole("button", { name: "Create room" })).toBeDisabled();
    await selectProject("API");
    await userEvent.click(page.getByRole("combobox", { name: "Project access: API" }));
    await expect.element(page.getByRole("option", { name: "Read-only" })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: "Read-only" }));
    await userEvent.click(page.getByRole("button", { name: "Create room" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(state.calls[0]).toMatchObject({
      environmentId,
      input: {
        name: "ops room",
        projectId: api,
        mountedFolders: [{ projectId: api, access: "read-only" }],
        replyPolicy: "mentions",
        handoffLimit: 8,
      },
    });
    expect(onCreated).toHaveBeenCalledWith("room:new");
  });

  it("preselects the default project and sends a single project with its access", async () => {
    setup();
    const onCreated = vi.fn();
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={onCreated}
        defaultProjectId={home}
      />,
    );
    await expect
      .element(page.getByRole("combobox", { name: "Project" }))
      .toHaveTextContent("Home app");
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "delivery");
    await userEvent.click(page.getByRole("combobox", { name: "Project access: Home app" }));
    await expect.element(page.getByRole("option", { name: "Read-only" })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: "Read-only" }));
    await userEvent.click(page.getByRole("button", { name: "Create room" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(state.calls[0]).toEqual({
      environmentId,
      input: {
        name: "delivery",
        projectId: home,
        mountedFolders: [{ projectId: home, access: "read-only" }],
        replyPolicy: "mentions",
        handoffLimit: 8,
        runtimeModeCeiling: "full-access",
        orchestration: {
          mode: "group_engine",
          engineMode: "moderated",
          moderatorInstanceId: null,
          maxTurnsPerRound: 4,
        },
      },
    });
    expect(onCreated).toHaveBeenCalledWith("room:new");
  });

  it("auto-selects the only active project and allows inline creation when creating is permitted", async () => {
    setup();
    state.projects = [{ id: home, title: "Home app" }];
    state.createdProjectId = api;
    state.createdWorkspaceRoot = "/workspace/api";
    const onCreated = vi.fn();
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={onCreated}
      />,
    );
    await expect
      .element(page.getByRole("combobox", { name: "Project" }))
      .toHaveTextContent("Home app");
    await userEvent.click(page.getByRole("combobox", { name: "Project" }));
    await userEvent.click(page.getByRole("option", { name: "New project…" }));
    const projectName = page.getByRole("textbox", { name: "New project name" });
    await userEvent.type(projectName, "Fresh API");
    await userEvent.click(page.getByRole("button", { name: "Create project" }));
    await expect.poll(() => state.projectCalls.length).toBe(1);
    expect(state.projectCalls[0]).toEqual({
      environmentId,
      input: { name: "Fresh API" },
    });
    await expect
      .element(page.getByRole("combobox", { name: "Project" }))
      .toHaveTextContent("Fresh API");
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "fresh room");
    await userEvent.click(page.getByRole("button", { name: "Create room" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(state.calls[0]).toMatchObject({
      environmentId,
      input: {
        name: "fresh room",
        projectId: api,
        mountedFolders: [{ projectId: api, access: "read-write" }],
      },
    });
  });

  it("disables inline project creation without the project-create permission", async () => {
    setup();
    state.projects = [{ id: home, title: "Home app" }];
    state.canCreateProject = false;
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
      />,
    );
    await userEvent.click(page.getByRole("combobox", { name: "Project" }));
    await expect.element(page.getByRole("option", { name: "New project…" })).toBeDisabled();
    expect(state.projectCalls).toHaveLength(0);
  });

  it("shows a failed inline project creation error and keeps the dialog open", async () => {
    setup();
    state.projects = [{ id: home, title: "Home app" }];
    state.projectMode = "failure";
    state.projectFailure = "Workspace already exists";
    const onCreated = vi.fn();
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={onCreated}
      />,
    );
    await userEvent.click(page.getByRole("combobox", { name: "Project" }));
    await userEvent.click(page.getByRole("option", { name: "New project…" }));
    await userEvent.type(page.getByRole("textbox", { name: "New project name" }), "Broken");
    await userEvent.click(page.getByRole("button", { name: "Create project" }));
    await expect.element(page.getByText("Workspace already exists")).toBeVisible();
    expect(state.projectCalls).toHaveLength(1);
    expect(onCreated).not.toHaveBeenCalled();
  });

  it("sends the model chosen in the dialog when no default model exists", async () => {
    setup();
    state.providers = [n9Provider];
    const onCreated = vi.fn();
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={onCreated}
      />,
    );
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "ops room");
    await selectProject("Home app");
    await userEvent.click(page.getByRole("combobox", { name: "Default model" }));
    await expect
      .element(page.getByRole("option", { name: "N9 · DeepSeek Reasoner (codex)" }))
      .toBeVisible();
    await userEvent.click(page.getByRole("option", { name: "N9 · DeepSeek Reasoner (codex)" }));
    await userEvent.click(page.getByRole("button", { name: "Create room" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(state.calls[0]).toEqual({
      environmentId,
      input: {
        name: "ops room",
        projectId: home,
        mountedFolders: [{ projectId: home, access: "read-write" }],
        replyPolicy: "mentions",
        handoffLimit: 8,
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "deepseek-reasoner",
        },
        runtimeModeCeiling: "full-access",
        orchestration: {
          mode: "group_engine",
          engineMode: "moderated",
          moderatorInstanceId: null,
          maxTurnsPerRound: 4,
        },
      },
    });
    expect(onCreated).toHaveBeenCalledWith("room:new");
  });

  it("localizes the default-model failure and links to model settings", async () => {
    setup();
    state.commandMode = "failure";
    state.failure = "Choose a default model in Settings before creating a room in this folder.";
    const onCreated = vi.fn();
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={onCreated}
      />,
    );
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "ops room");
    await selectProject("Home app");
    await userEvent.click(page.getByRole("button", { name: "Create room" }));
    await expect
      .element(
        page.getByText("Choose a default model in Settings before creating a room in this folder."),
      )
      .toBeVisible();
    const link = page.getByRole("link", { name: "Open default model settings" });
    await expect.element(link).toBeVisible();
    await expect.element(link).toHaveAttribute("href", "/settings/threads#default-model");
    expect(onCreated).not.toHaveBeenCalled();
  });

  it("uses the primary folder's project default instead of the global default without overriding it", async () => {
    setup();
    state.providers = [n9Provider];
    const projectDefault = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "deepseek-reasoner",
      options: [{ id: "reasoning_effort", value: "high" }],
    };
    state.settings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "deepseek-chat",
      },
      projectSettingsOverrides: {
        [home]: { defaultModelSelection: projectDefault },
      },
    } as never;
    const onCreated = vi.fn();
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={onCreated}
      />,
    );
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "project default room");
    await selectProject("Home app");
    await expect
      .element(page.getByRole("combobox", { name: "Default model" }))
      .toHaveTextContent("N9 · DeepSeek Reasoner (codex)");
    await userEvent.click(page.getByRole("button", { name: "Create room" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(state.calls[0]).toEqual({
      environmentId,
      input: {
        name: "project default room",
        projectId: home,
        mountedFolders: [{ projectId: home, access: "read-write" }],
        replyPolicy: "mentions",
        handoffLimit: 8,
        runtimeModeCeiling: "full-access",
        orchestration: {
          mode: "group_engine",
          engineMode: "moderated",
          moderatorInstanceId: null,
          maxTurnsPerRound: 4,
        },
      },
    });
  });

  it("hides provider instances disabled for the primary project", async () => {
    setup();
    state.providers = [n9Provider, codexProvider];
    state.settings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [home]: {
          providerInstances: { [codexProvider.instanceId]: { enabled: false } },
        },
      },
    } as never;
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
      />,
    );
    await selectProject("Home app");
    await userEvent.click(page.getByRole("combobox", { name: "Default model" }));
    await expect
      .element(page.getByRole("option", { name: "N9 · DeepSeek Chat (codex)" }))
      .toBeVisible();
    expect(page.getByRole("option", { name: "Codex · GPT (claudeAgent)" }).elements()).toHaveLength(
      0,
    );
  });

  it("does not select a provider disabled for the primary project as the default", async () => {
    setup();
    state.providers = [n9Provider, codexProvider];
    state.settings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "deepseek-chat",
      },
      projectSettingsOverrides: {
        [home]: {
          providerInstances: { [n9Provider.instanceId]: { enabled: false } },
        },
      },
    } as never;
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
      />,
    );
    await selectProject("Home app");
    await expect
      .element(page.getByRole("combobox", { name: "Default model" }))
      .toHaveTextContent("Choose a model");
  });
  it("shows a usable fallback model when the configured default is usage exhausted", async () => {
    setup();
    const limited = {
      ...n9Provider,
      usageLimits: {
        checkedAt: "2026-01-01T00:00:00.000Z",
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            usedPercent: 100,
            resetsAt: "2099-01-01T00:00:00.000Z",
            windowDurationMins: 300,
          },
        ],
      },
    } as unknown as ServerProvider;
    state.providers = [limited, codexProvider];
    state.settings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "deepseek-chat",
      },
      fallbackModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "gpt-5",
      },
    } as never;
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
      />,
    );
    await selectProject("Home app");
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "fallback room");
    await expect
      .element(page.getByRole("combobox", { name: "Default model" }))
      .toHaveTextContent("Codex · GPT (claudeAgent)");
    await userEvent.click(page.getByRole("button", { name: "Create room" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(state.calls[0]).toMatchObject({
      environmentId,
      input: {
        name: "fallback room",
        projectId: home,
        mountedFolders: [{ projectId: home, access: "read-write" }],
        replyPolicy: "mentions",
        handoffLimit: 8,
      },
    });
    expect("modelSelection" in (state.calls[0]!.input as object)).toBe(false);
  });

  it("shows loading while providers are not loaded yet", async () => {
    setup();
    state.providers = null;
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
      />,
    );
    await expect.element(page.getByText("Loading models…")).toBeVisible();
    expect(page.getByText(/No model available/).elements()).toHaveLength(0);
  });

  it("shows no model available once providers loaded empty and disables submit", async () => {
    setup();
    state.providers = [];
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
      />,
    );
    await expect.element(page.getByText(/No model available/)).toBeVisible();
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "ops room");
    await selectProject("Home app");
    await expect.element(page.getByRole("button", { name: "Create room" })).toBeDisabled();
  });

  it("keeps the explicit model label fallback for a thinking-suffixed default", async () => {
    setup();
    const antigravity = {
      ...provider("antigravity", "Antigravity", []),
      driver: ProviderDriverKind.make("antigravity"),
      models: [
        {
          slug: "gemini-3.8-flash",
          name: "Gemini Flash",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "thinking",
                label: "Thinking",
                type: "select",
                role: "reasoning",
                options: [
                  { id: "low", label: "Low" },
                  { id: "high", label: "High" },
                ],
              },
            ],
          },
        },
      ],
    } as unknown as ServerProvider;
    state.providers = [antigravity];
    state.settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        antigravity: { driver: "antigravity", enabled: true, config: {} },
      },
      defaultModelSelection: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-3.8-flash-high",
      },
    } as never;
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
      />,
    );
    await expect
      .element(page.getByRole("combobox", { name: "Default model" }))
      .toHaveTextContent("Antigravity · gemini-3.8-flash-high (antigravity)");
  });

  it("does not offer models from a provider whose catalog is retained after an error", async () => {
    setup();
    const errored = {
      ...codexProvider,
      status: "error",
      modelsRetained: true,
      message: "Provider status is error.",
    } as unknown as ServerProvider;
    state.providers = [errored];
    state.settings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: {
        instanceId: codexProvider.instanceId,
        model: "gpt-5",
      },
    } as never;
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
      />,
    );
    expect(page.getByText(/No model available/).elements()).toHaveLength(1);
    await expect
      .element(
        page.getByText(
          "The selected provider is unavailable. Choose another model or check provider settings.",
        ),
      )
      .toBeVisible();
  });

  it("shows a workspace-only default model through the real snapshot refresh path", async () => {
    setup();
    const workspaceRoot = "/workspace/home";
    state.projects = [{ id: home, title: "Home app", workspaceRoot }];
    const workspaceProvider = {
      ...n9Provider,
      workspaceSnapshots: [
        {
          cwd: workspaceRoot,
          checkedAt: "2099-01-01T00:00:00.000Z",
          slashCommands: [],
          skills: [],
          models: [
            {
              slug: "workspace-model",
              name: "Workspace Model",
              isCustom: false,
              capabilities: null,
            },
          ],
        },
      ],
    } as unknown as ServerProvider;
    state.providers = [workspaceProvider];
    state.config = {
      environment: { capabilities: { providerWorkspaceSnapshotsOnDemand: true } },
    };
    state.settings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: {
        instanceId: n9Provider.instanceId,
        model: "workspace-model",
      },
    } as never;
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
      />,
    );
    await selectProject("Home app");
    await expect
      .element(page.getByRole("combobox", { name: "Default model" }))
      .toHaveTextContent("N9 · Workspace Model (codex)");
    expect(state.refreshCalls).toHaveLength(0);
  });

  it("refreshes the usage clock when the dialog opens", async () => {
    using _timers = fakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    setup();
    const limited = {
      ...n9Provider,
      usageLimits: {
        checkedAt: "2026-01-01T00:00:00.000Z",
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            usedPercent: 100,
            resetsAt: "2026-01-01T01:00:00.000Z",
            windowDurationMins: 300,
          },
        ],
      },
    } as unknown as ServerProvider;
    state.providers = [limited, codexProvider];
    state.settings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: {
        instanceId: n9Provider.instanceId,
        model: "deepseek-chat",
      },
      fallbackModelSelection: {
        instanceId: codexProvider.instanceId,
        model: "gpt-5",
      },
    } as never;
    const ui = (open: boolean) => (
      <CreateRoomDialog
        environmentId={environmentId}
        open={open}
        onOpenChange={() => {}}
        onCreated={vi.fn()}
      />
    );
    await using screen = await render(ui(true));
    expect(page.getByRole("combobox", { name: "Default model" }).element().textContent).toContain(
      "Codex · GPT (claudeAgent)",
    );
    await screen.rerender(ui(false));
    vi.setSystemTime(Date.parse("2026-01-01T02:00:00.000Z"));
    await screen.rerender(ui(true));
    expect(page.getByRole("combobox", { name: "Default model" }).element().textContent).toContain(
      "N9 · DeepSeek Chat (codex)",
    );
    expect(state.refreshCalls).toHaveLength(0);
  });
  it.each([
    {
      code: "default_model_missing",
      message: "Choose a default model in Settings before creating a room in this folder.",
      text: "Choose a default model in Settings before creating a room in this folder.",
      showsSettingsLink: true,
    },
    {
      code: "provider_disabled",
      message: "Provider instance 'codex' is disabled for this project.",
      text: "The selected provider is disabled for this project. Choose another model or update its project settings.",
      showsSettingsLink: true,
    },
    {
      code: "provider_unavailable",
      message: "Provider instance 'codex' is unavailable.",
      text: "The selected provider is unavailable. Choose another model or check provider settings.",
      showsSettingsLink: true,
    },
    {
      code: "model_unavailable",
      message: "Model 'missing' is not available for provider instance 'codex'.",
      text: "The selected model is not available for its provider. Choose another model or update the provider.",
      showsSettingsLink: true,
    },
    {
      code: "invalid_model_options",
      message: "Model 'gpt' on provider instance 'codex' rejected options: bad options.",
      text: "The selected model options are not supported. Choose another model or reset its options.",
      showsSettingsLink: false,
    },
  ])("localizes the structured $code failure", async (failureCase) => {
    setup();
    state.commandMode = "failure";
    state.failureCode = failureCase.code;
    state.failure = failureCase.message;
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
      />,
    );
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "ops room");
    await selectProject("Home app");
    await userEvent.click(page.getByRole("button", { name: "Create room" }));
    await expect.element(page.getByText(failureCase.text)).toBeVisible();
    const link = page.getByRole("link", { name: "Open default model settings" });
    if (failureCase.showsSettingsLink) {
      await expect.element(link).toBeVisible();
    } else {
      expect(link.elements()).toHaveLength(0);
    }
  });

  it("filters the scratch project out of the project choices and auto-selection", async () => {
    setup();
    state.config = { scratchWorkspaceRoot: "/scratch" } as never;
    state.projects = [
      { id: home, title: "Home app", workspaceRoot: "/repo/home" },
      { id: api, title: "No project", workspaceRoot: "/scratch" },
    ];
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
      />,
    );
    await expect
      .element(page.getByRole("combobox", { name: "Project" }))
      .toHaveTextContent("Home app");
    await userEvent.click(page.getByRole("combobox", { name: "Project" }));
    expect(page.getByRole("option", { name: "No project" }).elements()).toHaveLength(0);
  });

  it("resets the model choice when switching projects so the new project default is shown", async () => {
    setup();
    state.providers = [n9Provider, codexProvider];
    state.settings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [home]: {
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "deepseek-reasoner",
          },
        },
        [api]: {
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "gpt-5",
          },
        },
      },
    } as never;
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
        defaultProjectId={home}
      />,
    );
    await userEvent.click(page.getByRole("combobox", { name: "Default model" }));
    await userEvent.click(page.getByRole("option", { name: "N9 · DeepSeek Chat (codex)" }));
    await selectProject("API");
    await expect
      .element(page.getByRole("combobox", { name: "Default model" }))
      .toHaveTextContent("Codex · GPT (claudeAgent)");
  });

  it("defaults the room permission ceiling to full-access and submits a chosen ceiling", async () => {
    setup();
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
        defaultProjectId={home}
      />,
    );
    await expect
      .element(page.getByRole("combobox", { name: "Room permission ceiling" }))
      .toHaveTextContent("Full access");
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "ops room");
    await userEvent.click(page.getByRole("combobox", { name: "Room permission ceiling" }));
    await expect.element(page.getByRole("option", { name: "Supervised" })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: "Supervised" }));
    await userEvent.click(page.getByRole("button", { name: "Create room" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(state.calls[0]).toMatchObject({
      environmentId,
      input: {
        name: "ops room",
        projectId: home,
        runtimeModeCeiling: "approval-required",
      },
    });
  });

  it("disables ceiling options denied by managed policy and clamps the default", async () => {
    setup();
    state.managedPolicy = {
      organization: "Acme",
      lockedSettings: [],
      limits: { maxRuntimeMode: "auto" },
    };
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
        defaultProjectId={home}
      />,
    );
    await expect
      .element(page.getByRole("combobox", { name: "Room permission ceiling" }))
      .toHaveTextContent("Auto");
    await userEvent.click(page.getByRole("combobox", { name: "Room permission ceiling" }));
    const fullAccess = page.getByRole("option", { name: /Full access/ });
    await expect.element(fullAccess).toBeVisible();
    await expect.element(fullAccess).toBeDisabled();
    await expect.element(page.getByText("Acme limits threads to Auto.")).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: "Auto" }));
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "managed room");
    await userEvent.click(page.getByRole("button", { name: "Create room" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(state.calls[0]).toMatchObject({
      environmentId,
      input: {
        name: "managed room",
        runtimeModeCeiling: "auto",
      },
    });
  });

  it("defaults collaboration mode to Coordinator-led and allows switching to Free form or Round robin", async () => {
    setup();
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
        defaultProjectId={home}
      />,
    );
    await expect
      .element(page.getByRole("radio", { name: /Coordinator-led/ }))
      .toHaveAttribute("aria-checked", "true");
    await userEvent.click(page.getByRole("radio", { name: /Free form/ }));
    await expect
      .element(page.getByRole("radio", { name: /Free form/ }))
      .toHaveAttribute("aria-checked", "true");
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "free room");
    await userEvent.click(page.getByRole("button", { name: "Create room" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(state.calls[0]).toMatchObject({
      environmentId,
      input: {
        name: "free room",
        orchestration: {
          mode: "group_engine",
          engineMode: "free_form",
          moderatorInstanceId: null,
          maxTurnsPerRound: 4,
        },
      },
    });
  });

  it("allows selecting a Codex Bot as Team Lead without warning and warns for unsupported Lead providers", async () => {
    setup();
    const cursorProvider = provider("cursor", "Cursor", [{ slug: "cursor-fast", name: "Fast" }]);
    state.providers = [n9Provider, codexProvider, cursorProvider];
    state.bots = [
      {
        botId: "bot:cursor",
        name: "CursorBot",
        status: "active",
        baseline: { defaultModel: { instanceId: "cursor", model: "cursor-fast" } },
        overrides: {},
      },
      {
        botId: "bot:codex",
        name: "CodexBot",
        status: "active",
        baseline: { defaultModel: { instanceId: "codex", model: "deepseek-chat" } },
        overrides: {},
      },
    ];
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
        defaultProjectId={home}
      />,
    );
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "codex lead room");

    // Selecting only an unsupported Cursor bot shows the isolated moderator guidance.
    await userEvent.click(page.getByRole("button", { name: "CursorBot" }));
    await expect
      .element(page.getByText(/does not support isolated Coordinator-led mode/i))
      .toBeVisible();

    // Unselecting CursorBot and picking CodexBot clears the warning and creates cleanly with Codex as Lead.
    await userEvent.click(page.getByRole("button", { name: /CursorBot/ }));
    await userEvent.click(page.getByRole("button", { name: "CodexBot" }));
    await expect
      .element(page.getByText(/does not support isolated Coordinator-led mode/i))
      .not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Create room" }));
    await expect.poll(() => state.calls.length).toBe(1);
    await expect.poll(() => state.addBotCalls.length).toBe(1);
    expect(state.calls[0]).toMatchObject({
      environmentId,
      input: {
        name: "codex lead room",
        orchestration: {
          mode: "group_engine",
          engineMode: "moderated",
          moderatorInstanceId: null,
          maxTurnsPerRound: 4,
        },
      },
    });
    expect(state.addBotCalls[0]).toMatchObject({
      environmentId,
      input: { roomId: "room:new", botId: "bot:codex" },
    });
  });
});
