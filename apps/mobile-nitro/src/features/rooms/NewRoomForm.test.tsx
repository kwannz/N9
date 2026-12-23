// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小原子替身隔离 Nitro 运行时，验证模型默认解析与错误本地化。
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProjectId,
  RoomError,
  type ModelSelection,
  type ServerConfig,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { act } from "react";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  snapshot: null as unknown,
  config: null as unknown,
  createResult: null as unknown,
  createCalls: [] as Array<{ readonly environmentId: string; readonly input: unknown }>,
  createProjectCalls: [] as Array<{ readonly environmentId: string; readonly input: unknown }>,
  projectCreateResult: null as unknown,
  instantiateCalls: [] as Array<unknown>,
  navigationCalls: [] as Array<unknown>,
}));

vi.mock("../../i18n/messages.ts", () => ({
  useMessages: () => (text: unknown) => (typeof text === "string" ? text : String(text)),
}));
vi.mock("nitro-ui-navigation", () => ({
  useNavigation: () => ({ navigate: (route: unknown) => state.navigationCalls.push(route) }),
}));
vi.mock("nitro-ui-renderer", () => ({
  View: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { readonly children?: ReactNode }) => <span>{children}</span>,
  TextInput: ({
    placeholder,
    onTextChanged,
  }: {
    readonly placeholder?: string;
    readonly onTextChanged?: (change: { readonly text: string }) => void;
  }) => (
    <input
      placeholder={placeholder}
      onChange={(event) => onTextChanged?.({ text: event.currentTarget.value })}
    />
  ),
}));
vi.mock("../../ui/MenuChips.tsx", () => ({
  FilterMenuChip: ({
    label,
    items,
    onSelect,
  }: {
    readonly label: string;
    readonly items: ReadonlyArray<{
      readonly id: string;
      readonly title: string;
      readonly group: string;
      readonly on: boolean;
      readonly disabled: boolean;
    }>;
    readonly onSelect: (id: string) => void;
  }) => (
    <div>
      <span>{label}</span>
      {items.map((item) => (
        <button
          key={item.id}
          data-menu-id={item.id}
          data-menu-group={item.group}
          data-menu-on={String(item.on)}
          onClick={() => onSelect(item.id)}
        />
      ))}
    </div>
  ),
}));
vi.mock("../../ui/Pressable.tsx", () => ({
  Pressable: ({
    children,
    onPress,
  }: {
    readonly children?: ReactNode;
    readonly onPress: () => void;
  }) => (
    <button type="button" onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("../../ui/Button.tsx", () => ({
  Button: ({
    label,
    onPress,
    disabled,
  }: {
    readonly label: string;
    readonly onPress: () => void;
    readonly disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../ui/theme.ts", () => ({
  useTheme: () =>
    new Proxy<Record<string, string>>(
      {},
      { get: (_target, key) => (typeof key === "string" ? `#${key}` : "#000") },
    ),
}));
vi.mock("@effect/atom-react", async () => {
  const { AsyncResult } = await import("effect/reactivity");
  return {
    useAtomValue: (atom: { readonly __key?: string } | null) => {
      if (atom?.__key === "snapshot") return state.snapshot;
      if (atom?.__key === "config") return state.config;
      if (atom?.__key === "templates") return AsyncResult.success({ templates: [] });
      if (atom?.__key === "canCreateProject") return true;
      return null;
    },
  } as never;
});
vi.mock("../../state/environments.ts", () => ({
  environmentSnapshotAtom: () => ({ __key: "snapshot" }),
}));
vi.mock("../../state/server.ts", () => ({
  serverEnvironment: { configValueAtom: () => ({ __key: "config" }) },
}));
vi.mock("../../state/projects.ts", () => ({
  projectEnvironment: {
    createNew: {
      __key: "createProject",
      permissionAtom: () => ({ __key: "canCreateProject" }),
    },
  },
}));
vi.mock("../../state/registry.ts", () => ({
  appAtomRegistry: {},
}));
vi.mock("./roomAtoms.ts", () => ({
  roomEnvironment: {
    create: { __key: "create" },
    instantiateMember: { __key: "instantiateMember" },
  },
  botTemplateEnvironment: {
    list: () => ({ __key: "templates" }),
  },
}));
vi.mock("@n9tools/client-runtime/state/runtime", async () => {
  const { AsyncResult } = await import("effect/reactivity");
  return {
    runAtomCommand: async (
      _registry: unknown,
      command: { readonly __key: string },
      input: unknown,
    ) => {
      if (command.__key === "create") {
        state.createCalls.push(input as never);
        return state.createResult ?? AsyncResult.success({ room: { id: "room:new" } });
      }
      if (command.__key === "createProject") {
        state.createProjectCalls.push(input as never);
        return (
          state.projectCreateResult ??
          AsyncResult.success({
            projectId: ProjectId.make("project:new"),
            workspaceRoot: "/repo/new",
          })
        );
      }
      state.instantiateCalls.push(input);
      return AsyncResult.success(undefined);
    },
  } as never;
});
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({
    navigate: (route: unknown) => state.navigationCalls.push(route),
  }),
}));

import { NewRoomForm } from "./NewRoomForm.tsx";

const environmentId = EnvironmentId.make("env");
const projectId = ProjectId.make("project:home");

function provider(models: ReadonlyArray<string>) {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    status: "ready",
    availability: "available",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: models.map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
  };
}

function configure(defaultModelSelection: ModelSelection): void {
  state.createResult = null;
  state.createCalls = [];
  state.createProjectCalls = [];
  state.projectCreateResult = null;
  state.instantiateCalls = [];
  state.navigationCalls = [];
  state.snapshot = {
    projects: [{ id: projectId, title: "Home app", workspaceRoot: "/repo/home", archivedAt: null }],
  };
  state.config = {
    environment: {},
    managedPolicy: undefined,
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection,
      projectSettingsOverrides: {},
    },
    providers: [provider(["gpt-room", "gpt-other"])],
  } as unknown as ServerConfig;
}

function renderForm() {
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() =>
    root.render(
      <NewRoomForm environmentId={environmentId} onCancel={() => {}} onCreated={() => {}} />,
    ),
  );
  return {
    container,
    dispose: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function clickText(container: HTMLElement, text: string) {
  act(() => {
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === text)
      ?.click();
  });
}

describe("NewRoomForm", () => {
  afterEach(() => {
    state.createResult = null;
  });

  it("offers the project default exclusively and sends an explicit modelSelection", async () => {
    configure({ instanceId: ProviderInstanceId.make("codex"), model: "gpt-room" });
    const rendered = renderForm();
    try {
      clickText(rendered.container, "Home app");
      const defaultRow = rendered.container.querySelector<HTMLElement>(
        '[data-menu-id="__room_default__"]',
      );
      const defaultModelRow = rendered.container.querySelector<HTMLElement>(
        '[data-menu-id="codex:gpt-room"]',
      );
      const otherModelRow = rendered.container.querySelector<HTMLElement>(
        '[data-menu-id="codex:gpt-other"]',
      );
      expect(defaultRow?.dataset.menuOn).toBe("true");
      expect(defaultRow?.dataset.menuGroup).toBe("Default");
      expect(rendered.container.querySelector('[data-menu-group="room-model"]')).toBeNull();
      expect(defaultModelRow?.dataset.menuOn).toBe("false");
      expect(otherModelRow?.dataset.menuOn).toBe("false");

      act(() => {
        otherModelRow?.click();
      });
      expect(
        rendered.container.querySelector<HTMLElement>('[data-menu-id="__room_default__"]')?.dataset
          .menuOn,
      ).toBe("false");
      expect(
        rendered.container.querySelector<HTMLElement>('[data-menu-id="codex:gpt-other"]')?.dataset
          .menuOn,
      ).toBe("true");

      const input = rendered.container.querySelector("input");
      expect(input).not.toBeNull();
      await act(async () => {
        setInputValue(input!, "ops room");
      });
      clickText(rendered.container, "Create");
      await vi.waitFor(() => expect(state.createCalls).toHaveLength(1));
      expect(state.createCalls[0]).toEqual({
        environmentId,
        input: {
          name: "ops room",
          projectId,
          mountedFolders: [{ projectId, access: "read-write" }],
          replyPolicy: "mentions",
          handoffLimit: 8,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-other",
          },
        },
      });
    } finally {
      rendered.dispose();
    }
  });

  it("switches the bound project access and creates a project inline", async () => {
    configure({ instanceId: ProviderInstanceId.make("codex"), model: "gpt-room" });
    const rendered = renderForm();
    try {
      clickText(rendered.container, "Read-write");
      expect(rendered.container.textContent).toContain("Read-only");
      clickText(rendered.container, "New project");
      const projectInput = [...rendered.container.querySelectorAll("input")].find(
        (input) => input.placeholder === "New project name",
      );
      expect(projectInput).toBeDefined();
      await act(async () => {
        setInputValue(projectInput!, "Fresh Repo");
      });
      clickText(rendered.container, "Create project");
      await vi.waitFor(() => expect(state.createProjectCalls).toHaveLength(1));
      expect(state.createProjectCalls[0]).toEqual({
        environmentId,
        input: { name: "Fresh Repo" },
      });
      await vi.waitFor(() => expect(rendered.container.textContent).toContain("Fresh Repo"));
      const nameInput = rendered.container.querySelector<HTMLInputElement>(
        'input[placeholder="Name"]',
      );
      await act(async () => {
        setInputValue(nameInput!, "new repo room");
      });
      clickText(rendered.container, "Create");
      await vi.waitFor(() => expect(state.createCalls).toHaveLength(1));
      expect(state.createCalls[0]).toEqual({
        environmentId,
        input: {
          name: "new repo room",
          projectId: ProjectId.make("project:new"),
          mountedFolders: [{ projectId: ProjectId.make("project:new"), access: "read-only" }],
          replyPolicy: "mentions",
          handoffLimit: 8,
        },
      });
    } finally {
      rendered.dispose();
    }
  });

  it("localizes model failures and offers the provider settings route", async () => {
    configure({ instanceId: ProviderInstanceId.make("codex"), model: "gpt-room" });
    state.createResult = AsyncResult.failure(
      Cause.fail(
        new RoomError({
          code: "provider_disabled",
          message: "Provider instance 'codex' is disabled for this project.",
        }),
      ),
    );
    const rendered = renderForm();
    try {
      clickText(rendered.container, "Home app");
      const input = rendered.container.querySelector("input");
      expect(input).not.toBeNull();
      await act(async () => {
        setInputValue(input!, "ops room");
      });
      clickText(rendered.container, "Create");
      await vi.waitFor(() =>
        expect(rendered.container.textContent).toContain(
          "The selected provider is disabled for this project. Choose another model or update its project settings.",
        ),
      );
      expect(rendered.container.textContent).not.toContain(
        "Provider instance 'codex' is disabled for this project.",
      );
      clickText(rendered.container, "Open provider settings");
      expect(state.navigationCalls).toEqual(["Providers"]);
    } finally {
      rendered.dispose();
    }
  });

  it("filters the scratch project from the project choice and auto-selection", async () => {
    configure({ instanceId: ProviderInstanceId.make("codex"), model: "gpt-room" });
    const scratchId = ProjectId.make("project:scratch");
    state.snapshot = {
      projects: [
        { id: projectId, title: "Home app", workspaceRoot: "/repo/home", archivedAt: null },
        { id: scratchId, title: "No project", workspaceRoot: "/scratch", archivedAt: null },
      ],
    };
    state.config = {
      ...(state.config as Record<string, unknown>),
      scratchWorkspaceRoot: "/scratch",
    };
    const rendered = renderForm();
    try {
      expect(rendered.container.textContent).not.toContain("No project");
      const nameInput = [...rendered.container.querySelectorAll("input")].find(
        (input) => input.placeholder !== "New project name",
      );
      await act(async () => {
        setInputValue(nameInput!, "scratch filtered room");
      });
      clickText(rendered.container, "Create");
      await vi.waitFor(() => expect(state.createCalls).toHaveLength(1));
      expect(state.createCalls[0]).toMatchObject({
        environmentId,
        input: {
          name: "scratch filtered room",
          projectId,
          mountedFolders: [{ projectId, access: "read-write" }],
        },
      });
    } finally {
      rendered.dispose();
    }
  });
});
