// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小状态/命令替身隔离重型房间页，验证模型默认解析与错误本地化。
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
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  snapshot: null as unknown,
  config: null as unknown,
  createResult: null as unknown,
  createCalls: [] as Array<{ readonly environmentId: string; readonly input: unknown }>,
  instantiateCalls: [] as Array<unknown>,
  navigationCalls: [] as Array<unknown>,
}));

vi.mock("react-native", () => ({
  View: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    disabled,
    onPress,
    accessibilityLabel,
  }: {
    readonly children?: ReactNode;
    readonly disabled?: boolean;
    readonly onPress?: () => void;
    readonly accessibilityLabel?: string;
  }) => (
    <button type="button" disabled={disabled} aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
}));

vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { readonly children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    value,
    onChangeText,
    placeholder,
  }: {
    readonly value?: string;
    readonly onChangeText?: (text: string) => void;
    readonly placeholder?: string;
  }) => (
    <input
      value={value}
      placeholder={placeholder}
      onChange={(event) => onChangeText?.(event.currentTarget.value)}
    />
  ),
}));

vi.mock("../../components/ui/Menu", () => ({
  Menu: ({
    accessibilityLabel,
    actions,
    onPressAction,
    children,
  }: {
    readonly accessibilityLabel?: string;
    readonly actions: ReadonlyArray<{
      readonly id: string;
      readonly title: string;
      readonly state?: string;
      readonly subactions?: ReadonlyArray<{
        readonly id: string;
        readonly title: string;
        readonly state?: string;
      }>;
    }>;
    readonly onPressAction?: (input: { readonly nativeEvent: { readonly event: string } }) => void;
    readonly children?: ReactNode;
  }) => (
    <div data-testid="model-menu">
      <span>{accessibilityLabel}</span>
      {children}
      {actions.flatMap((action) =>
        action.subactions === undefined
          ? [
              <button
                key={action.id}
                type="button"
                data-menu-action={action.id}
                data-menu-state={action.state}
                onClick={() => onPressAction?.({ nativeEvent: { event: action.id } })}
              >
                {action.title}
              </button>,
            ]
          : action.subactions.map((subaction) => (
              <button
                key={subaction.id}
                type="button"
                data-menu-action={subaction.id}
                data-menu-state={subaction.state}
                onClick={() => onPressAction?.({ nativeEvent: { event: subaction.id } })}
              >
                {subaction.title}
              </button>
            )),
      )}
    </div>
  ),
}));

vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({
    navigate: (route: unknown) => state.navigationCalls.push(route),
  }),
}));

vi.mock("@effect/atom-react", async () => {
  const { AsyncResult } = await import("effect/reactivity");
  return {
    useAtomValue: (atom: { readonly __key?: string } | null) => {
      if (atom?.__key === "snapshot") return state.snapshot;
      if (atom?.__key === "config") return state.config;
      if (atom?.__key === "templates") return AsyncResult.success({ templates: [] });
      return null;
    },
  } as never;
});

vi.mock("../../state/shell", () => ({
  environmentSnapshotAtom: () => ({ __key: "snapshot" }),
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: { configValueAtom: () => ({ __key: "config" }) },
}));

vi.mock("./roomAtoms", () => ({
  roomEnvironment: {
    create: { __key: "create" },
    instantiateMember: { __key: "instantiateMember" },
  },
  botTemplateEnvironment: {
    list: () => ({ __key: "templates" }),
  },
}));

vi.mock("../../state/use-atom-command", async () => {
  const { AsyncResult } = await import("effect/reactivity");
  return {
    useAtomCommand: (command: { readonly __key: string }) => async (input: unknown) => {
      if (command.__key === "create") {
        state.createCalls.push(input as never);
        return state.createResult ?? AsyncResult.success({ room: { id: "room:new" } });
      }
      state.instantiateCalls.push(input);
      return AsyncResult.success(undefined);
    },
  } as never;
});

import { act } from "react";
import { createRoot } from "react-dom/client";
import { NewRoomForm } from "./NewRoomForm";

const environmentId = EnvironmentId.make("env");
const projectId = ProjectId.make("project:home");

function provider(
  models: ReadonlyArray<{ readonly slug: string; readonly aliases?: ReadonlyArray<string> }>,
) {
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
    models: models.map((model) => ({
      slug: model.slug,
      name: model.slug,
      isCustom: false,
      capabilities: null,
      ...(model.aliases === undefined ? {} : { aliases: model.aliases }),
    })),
    slashCommands: [],
    skills: [],
  };
}

function configure(defaultModelSelection: ModelSelection): void {
  state.createResult = null;
  state.createCalls = [];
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
    providers: [provider([{ slug: "gpt-room" }, { slug: "gpt-other" }])],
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

  it("keeps the default row and model selection exclusive and sends an explicit modelSelection", async () => {
    configure({ instanceId: ProviderInstanceId.make("codex"), model: "gpt-room" });
    const rendered = renderForm();
    try {
      clickText(rendered.container, "Home app");
      const defaultRow = rendered.container.querySelector<HTMLElement>(
        '[data-menu-action="__room_default__"]',
      );
      const defaultModelRow = rendered.container.querySelector<HTMLElement>(
        '[data-menu-action="codex:gpt-room"]',
      );
      const otherModelRow = rendered.container.querySelector<HTMLElement>(
        '[data-menu-action="codex:gpt-other"]',
      );
      expect(defaultRow?.dataset.menuState).toBe("on");
      expect(defaultModelRow?.dataset.menuState).toBe("off");
      expect(otherModelRow?.dataset.menuState).toBe("off");

      act(() => {
        otherModelRow?.click();
      });
      expect(
        rendered.container.querySelector<HTMLElement>('[data-menu-action="__room_default__"]')
          ?.dataset.menuState,
      ).toBe("off");
      expect(
        rendered.container.querySelector<HTMLElement>('[data-menu-action="codex:gpt-other"]')
          ?.dataset.menuState,
      ).toBe("on");

      const nameInput = rendered.container.querySelector("input");
      expect(nameInput).not.toBeNull();
      await act(async () => {
        setInputValue(nameInput!, "ops room");
      });
      clickText(rendered.container, "Create");
      await vi.waitFor(() => expect(state.createCalls).toHaveLength(1));
      expect(state.createCalls[0]).toEqual({
        environmentId,
        input: {
          name: "ops room",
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
      const nameInput = rendered.container.querySelector("input");
      expect(nameInput).not.toBeNull();
      await act(async () => {
        setInputValue(nameInput!, "ops room");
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
      expect(state.navigationCalls).toEqual(["SettingsProviderAccounts"]);
    } finally {
      rendered.dispose();
    }
  });
});
