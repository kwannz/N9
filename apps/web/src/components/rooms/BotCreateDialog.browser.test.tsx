// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小 query/command 替身隔离 WebSocket 运行时，验证 bots.create 载荷与门控。
import {
  BotTemplateId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type Bot,
} from "@n9tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const model = { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" };
const providerEntry = {
  instanceId: ProviderInstanceId.make("n9"),
  driverKind: ProviderDriverKind.make("n9"),
  displayName: "N9",
  enabled: true,
  isAvailable: true,
  models: [{ slug: "deepseek-chat", name: "DeepSeek Chat" }],
};
const createdBot: Bot = {
  botId: "bot:created",
  name: "Scout",
  status: "active",
  templateId: BotTemplateId.make("tpl:1"),
  pinnedVersion: 1,
  baseline: {
    persona: "Engineer",
    defaultModel: model,
    runtimeModeLimit: "approval-required",
    allowMcp: true,
    skills: [],
    seedNotes: [],
  },
  overrides: {},
  standaloneThreadId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
};

const state = vi.hoisted(() => ({
  templates: [] as ReadonlyArray<unknown>,
  versions: [] as ReadonlyArray<{ readonly version: number }>,
  calls: [] as Array<{ readonly environmentId: string; readonly input: unknown }>,
  canCreate: true,
  managedPolicy: undefined as unknown,
  settings: undefined as unknown,
  entries: [] as ReadonlyArray<unknown>,
  commandMode: "success" as "success" | "deferred" | "failure",
  failure: null as unknown,
  resolveCommand: null as (() => void) | null,
}));

vi.mock(
  import("../../state/query"),
  () =>
    ({
      useEnvironmentQuery: (atom: { readonly kind?: string } | null) => {
        if (atom === null) {
          return { data: null, error: null, isPending: false, refresh: () => {} };
        }
        return {
          data:
            atom.kind === "template-list"
              ? { templates: state.templates }
              : { versions: state.versions },
          error: null,
          isPending: false,
          refresh: () => {},
        };
      },
    }) as never,
);

vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      botEnvironment: {
        create: { __key: "createBot", permissionAtom: () => Atom.make(state.canCreate) },
      },
      botTemplateEnvironment: {
        list: (input: unknown) => ({ kind: "template-list", input }),
        listVersions: (input: unknown) => ({ kind: "template-versions", input }),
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

vi.mock(
  import("../../state/use-atom-command"),
  () =>
    ({
      useAtomCommand:
        () => (value: { readonly environmentId: string; readonly input: unknown }) => {
          state.calls.push(value);
          if (state.commandMode === "deferred") {
            return new Promise<AsyncResult.AsyncResult<Bot, never>>((resolve) => {
              state.resolveCommand = () => resolve(AsyncResult.success(createdBot));
            });
          }
          if (state.commandMode === "failure") {
            return Promise.resolve(AsyncResult.failure(Cause.fail(state.failure as Error)));
          }
          return Promise.resolve(AsyncResult.success(createdBot));
        },
    }) as never,
);

vi.mock(import("../../providerInstances"), async (original) => {
  const actual = await original<typeof import("../../providerInstances")>();
  return {
    ...actual,
    providerInstanceEntriesFor: () => state.entries,
    resolveProjectDefaultProviderModelSelection: () => null,
  } as never;
});

vi.mock(import("../../state/server"), async () => {
  const { Atom: AtomModule } = await import("effect/reactivity");
  return { serverEnvironment: { providersValueAtom: () => AtomModule.make([]) } } as never;
});

import "~/index.css";
import { act, render } from "../../../test/render";
import { BotCreateDialogHost } from "../LazyRootDialogs";
import {
  closeBotCreateDialog,
  openBotCreateDialog,
  useBotCreateDialogRequest,
} from "./botCreateDialogStore";
import { BotCreateDialog } from "./BotCreateDialog";

const environmentId = EnvironmentId.make("env");

function setup() {
  state.templates = [];
  state.versions = [];
  state.calls = [];
  state.entries = [providerEntry];
  state.canCreate = true;
  state.managedPolicy = undefined;
  state.settings = DEFAULT_SERVER_SETTINGS;
  state.commandMode = "success";
  state.failure = null;
  state.resolveCommand = null;
  closeBotCreateDialog();
}

const customSpec = {
  persona: "",
  defaultModel: model,
  runtimeModeLimit: "approval-required",
  avatar: null,
  systemPrompt: null,
  specialty: null,
  allowMcp: true,
  allowedTools: null,
  skills: [],
  seedNotes: [],
};

describe("BotCreateDialog", () => {
  it("defaults to custom mode and creates a Bot from an inline spec without templates", async () => {
    setup();
    await using screen = await render(
      <BotCreateDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
      />,
    );
    expect(screen).toBeDefined();
    expect(page.getByRole("combobox", { name: "Template" }).elements()).toHaveLength(0);
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "Scout");
    await userEvent.type(page.getByRole("textbox", { name: "Persona" }), "Friendly helper");
    await userEvent.click(page.getByRole("button", { name: "More options" }));
    await userEvent.type(page.getByRole("textbox", { name: "System prompt" }), "You are helpful");
    await userEvent.type(page.getByRole("textbox", { name: "Specialty" }), "Research");
    await userEvent.type(page.getByRole("textbox", { name: "Seed notes" }), "note one");
    await userEvent.click(page.getByRole("button", { name: "Create" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(state.calls[0]).toEqual({
      environmentId,
      input: {
        spec: {
          ...customSpec,
          persona: "Friendly helper",
          systemPrompt: "You are helpful",
          specialty: "Research",
          seedNotes: ["note one"],
        },
        name: "Scout",
      },
    });
  });

  it("saves as template using templateName", async () => {
    setup();
    await using _screen = await render(
      <BotCreateDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
      />,
    );
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "Scout");
    await userEvent.click(page.getByRole("checkbox", { name: "Save as template" }));
    const templateName = page.getByRole("textbox", { name: "Template name" });
    await expect.element(templateName).toHaveValue("Scout");
    await userEvent.clear(templateName);
    await userEvent.type(templateName, "Squad");
    await userEvent.click(page.getByRole("button", { name: "Create" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(state.calls[0]).toEqual({
      environmentId,
      input: {
        spec: {
          persona: "",
          defaultModel: model,
          runtimeModeLimit: "approval-required",
          avatar: null,
          systemPrompt: null,
          specialty: null,
          allowMcp: true,
          allowedTools: null,
          skills: [],
          seedNotes: [],
        },
        name: "Scout",
        saveAsTemplate: true,
        templateName: "Squad",
      },
    });
  });

  it("creates from the chosen template version when From template is selected", async () => {
    setup();
    state.templates = [
      {
        templateId: "tpl:1",
        name: "Builder",
        status: "active",
        headVersion: 1,
        spec: {
          persona: "Engineer",
          defaultModel: model,
          runtimeModeLimit: "approval-required",
          allowMcp: true,
          skills: [],
          seedNotes: [],
        },
        contentHash: "hash-1",
        source: { kind: "manual" },
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        deletedAt: null,
      },
    ];
    state.versions = [{ version: 1 }];
    const onCreated = vi.fn();
    await using _screen = await render(
      <BotCreateDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={onCreated}
      />,
    );
    await userEvent.click(page.getByRole("button", { name: "From template" }));
    await userEvent.click(page.getByRole("combobox", { name: "Template" }));
    await userEvent.click(page.getByRole("option", { name: "Builder" }));
    const name = page.getByRole("textbox", { name: "Name" });
    await userEvent.clear(name);
    await userEvent.type(name, "Scout");
    await userEvent.click(page.getByRole("button", { name: "Create" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(state.calls[0]).toEqual({
      environmentId,
      input: {
        templateId: "tpl:1",
        pinnedVersion: 1,
        name: "Scout",
      },
    });
    expect(onCreated).toHaveBeenCalledWith(createdBot);
  });

  it("disables custom creation when no model is available", async () => {
    setup();
    state.entries = [];
    await using _screen = await render(
      <BotCreateDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
      />,
    );
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "Scout");
    await expect.element(page.getByText("No model available")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Create" })).toBeDisabled();
  });

  it("gates creation on the create permission", async () => {
    setup();
    state.canCreate = false;
    await using _screen = await render(
      <BotCreateDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
      />,
    );
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "Scout");
    await expect.element(page.getByRole("button", { name: "Create" })).toBeDisabled();
  });

  it("navigates to the new Bot session after creating a Bot", async () => {
    setup();
    await using screen = await render(<BotCreateDialogHost />);
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    await act(() => {
      openBotCreateDialog(environmentId);
    });
    const name = page.getByRole("textbox", { name: "Name" });
    await expect.element(name).toBeVisible();
    await userEvent.type(name, "Scout");
    await userEvent.click(page.getByRole("button", { name: "Create" }));
    await expect
      .poll(() => state.calls[0])
      .toEqual({
        environmentId,
        input: {
          spec: expect.objectContaining({
            persona: "",
            defaultModel: model,
            runtimeModeLimit: "approval-required",
            avatar: null,
            systemPrompt: null,
            specialty: null,
            allowMcp: true,
            allowedTools: null,
            skills: [],
            seedNotes: [],
          }),
          name: "Scout",
        },
      });
    expect(navigate).toHaveBeenCalledWith({
      to: "/bots/$botId",
      params: { botId: createdBot.botId },
      search: { env: environmentId },
    });
  });

  it("validates the template name case-insensitively before submitting", async () => {
    setup();
    state.templates = [
      {
        templateId: "tpl:existing",
        name: "Squad",
        status: "active",
        headVersion: 1,
        spec: {
          persona: "Existing",
          defaultModel: model,
          runtimeModeLimit: "approval-required",
          allowMcp: true,
          skills: [],
          seedNotes: [],
        },
        contentHash: "hash-existing",
        source: { kind: "manual" },
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        deletedAt: null,
      },
    ];
    await using _screen = await render(
      <BotCreateDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
      />,
    );
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "Scout");
    await userEvent.click(page.getByRole("checkbox", { name: "Save as template" }));
    const templateName = page.getByRole("textbox", { name: "Template name" });
    await userEvent.clear(templateName);
    await userEvent.type(templateName, "squad");
    await expect
      .element(
        page.getByText("An active template with this name already exists. Choose another name."),
      )
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Create" })).toBeDisabled();
    await userEvent.clear(templateName);
    await expect.element(page.getByText("Leave blank to use the Bot name.")).toBeVisible();
    await userEvent.type(templateName, "Squad Two");
    await expect.element(page.getByRole("button", { name: "Create" })).toBeEnabled();
    await userEvent.click(page.getByRole("button", { name: "Create" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(state.calls[0]).toEqual({
      environmentId,
      input: {
        spec: {
          persona: "",
          defaultModel: model,
          runtimeModeLimit: "approval-required",
          avatar: null,
          systemPrompt: null,
          specialty: null,
          allowMcp: true,
          allowedTools: null,
          skills: [],
          seedNotes: [],
        },
        name: "Scout",
        saveAsTemplate: true,
        templateName: "Squad Two",
      },
    });
  });

  it("shows localized server conflict errors inside the form and keeps input", async () => {
    setup();
    state.commandMode = "failure";
    state.failure = new Error("An active bot template named 'Squad' already exists.");
    await using _screen = await render(
      <BotCreateDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
      />,
    );
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "Scout");
    await userEvent.click(page.getByRole("checkbox", { name: "Save as template" }));
    const templateName = page.getByRole("textbox", { name: "Template name" });
    await userEvent.clear(templateName);
    await userEvent.type(templateName, "Squad");
    await userEvent.click(page.getByRole("button", { name: "Create" }));
    await expect
      .element(
        page.getByText("An active template with this name already exists. Choose another name."),
      )
      .toBeVisible();
    await expect.element(page.getByRole("textbox", { name: "Name" })).toHaveValue("Scout");
    await expect.element(page.getByRole("textbox", { name: "Template name" })).toHaveValue("Squad");
    await expect.element(page.getByRole("button", { name: "Create" })).toBeEnabled();
  });

  it("locks all controls and blocks closing while submitting", async () => {
    setup();
    state.commandMode = "deferred";
    const onOpenChange = vi.fn();
    await using _screen = await render(
      <BotCreateDialog
        environmentId={environmentId}
        open
        onOpenChange={onOpenChange}
        onCreated={vi.fn()}
      />,
    );
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "Scout");
    await userEvent.click(page.getByRole("button", { name: "More options" }));
    await userEvent.click(page.getByRole("button", { name: "Create" }));
    await expect.poll(() => state.calls.length).toBe(1);
    await expect.element(page.getByRole("button", { name: "Creating…" })).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "More options" })).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "From template" })).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(page.getByRole("button", { name: "Close" }));
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});

describe("BotCreateDialog extras", () => {
  it("closes the global dialog before navigating to provider settings", async () => {
    setup();
    state.entries = [];
    await using screen = await render(<BotCreateDialogHost />);
    await act(() => {
      openBotCreateDialog(environmentId);
    });
    await expect.element(page.getByText("No model available")).toBeVisible();
    await userEvent.click(page.getByRole("link", { name: "Manage providers" }));
    await expect.poll(() => useBotCreateDialogRequest.getState().request).toBeNull();
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe("/settings/providers"),
    );
  });

  it("shows the selected version in the template version trigger", async () => {
    setup();
    state.templates = [
      {
        templateId: "tpl:1",
        name: "Builder",
        status: "active",
        headVersion: 2,
        spec: {
          persona: "Engineer",
          defaultModel: model,
          runtimeModeLimit: "approval-required",
          allowMcp: true,
          skills: [],
          seedNotes: [],
        },
        contentHash: "hash-1",
        source: { kind: "manual" },
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        deletedAt: null,
      },
    ];
    state.versions = [{ version: 2 }, { version: 1 }];
    await using _screen = await render(
      <BotCreateDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={vi.fn()}
      />,
    );
    await userEvent.click(page.getByRole("button", { name: "From template" }));
    await userEvent.click(page.getByRole("combobox", { name: "Template" }));
    await userEvent.click(page.getByRole("option", { name: "Builder" }));
    const trigger = page.getByRole("combobox", { name: "Version" });
    await expect.element(trigger).toHaveTextContent("v2");
    await userEvent.click(trigger);
    await userEvent.click(page.getByRole("option", { name: "v1" }));
    await expect.element(trigger).toHaveTextContent("v1");
    await userEvent.clear(page.getByRole("textbox", { name: "Name" }));
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "Scout");
    await userEvent.click(page.getByRole("button", { name: "Create" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(state.calls[0]).toEqual({
      environmentId,
      input: { templateId: "tpl:1", pinnedVersion: 1, name: "Scout" },
    });
  });
});
