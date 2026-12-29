import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type ServerConfig,
  type ServerSettings,
} from "@n9tools/contracts";
import type { EnvironmentProject } from "@n9tools/client-runtime/state/shell";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_MODEL_ROOM_ERROR,
  isDefaultModelRoomError,
  roomFormModelField,
  roomFormModelState,
  roomModelMenuItems,
} from "./newRoomForm.logic.ts";
import { serverConfigForCwd, type ModelOption } from "../modelPicker/modelOptions.ts";

const provider = (
  instanceId: string,
  models: ReadonlyArray<string>,
): ServerConfig["providers"][number] =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName: instanceId,
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    models: models.map((slug) => ({ slug, name: slug, capabilities: null })),
  }) as unknown as ServerConfig["providers"][number];

const fixture = (
  input: {
    readonly defaultModelSelection?: ModelSelection | null;
    readonly fallbackModelSelection?: ModelSelection | null;
    readonly projectSettingsOverrides?: Partial<ServerSettings>;
    readonly providers?: ReadonlyArray<ServerConfig["providers"][number]>;
  } = {},
): ServerConfig =>
  ({
    environment: {} as ServerConfig["environment"],
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      ...(input.defaultModelSelection === undefined
        ? {}
        : { defaultModelSelection: input.defaultModelSelection }),
      ...(input.fallbackModelSelection === undefined
        ? {}
        : { fallbackModelSelection: input.fallbackModelSelection }),
      ...(input.projectSettingsOverrides === undefined
        ? {}
        : { projectSettingsOverrides: input.projectSettingsOverrides }),
    },
    providers: input.providers ?? [],
    managedPolicy: undefined,
  }) as unknown as ServerConfig;

const projectId = "project:one" as EnvironmentProject["id"];

describe("roomFormModelState", () => {
  it("omits explicit modelSelection when the user chose nothing", () => {
    const state = roomFormModelState(fixture(), null, null);
    expect(state.explicitSelection).toBeNull();
    expect(state.selectedOption).toBeNull();
  });

  it("resolves the first folder's project default instead of the global default", () => {
    const context = fixture({
      defaultModelSelection: {
        instanceId: ProviderInstanceId.make("n9"),
        model: "deepseek-chat",
      },
      projectSettingsOverrides: {
        [projectId]: {
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-room",
            options: [{ id: "reasoning_effort", value: "high" }],
          },
        } as never,
      },
      providers: [provider("n9", ["deepseek-chat"]), provider("codex", ["gpt-room", "gpt-other"])],
    });
    const state = roomFormModelState(context, { id: projectId } as EnvironmentProject, null);
    expect(state.options.map((option) => option.key)).toEqual([
      "codex:gpt-room",
      "codex:gpt-other",
    ]);
    expect(state.defaultSelection).toMatchObject({
      instanceId: "codex",
      model: "gpt-room",
      options: [{ id: "reasoning_effort", value: "high" }],
    });
    expect(state.explicitSelection).toBeNull();
  });

  it("sends an explicit pick when there is no default model", () => {
    const context = fixture({
      providers: [provider("codex", ["gpt-room", "gpt-other"])],
    });
    const state = roomFormModelState(context, { id: projectId } as EnvironmentProject, {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-other",
    });
    expect(state.explicitSelection).toEqual({ instanceId: "codex", model: "gpt-other" });
  });

  it("omits explicit modelSelection when the pick matches the project default", () => {
    const context = fixture({
      providers: [provider("codex", ["gpt-room", "gpt-other"])],
      projectSettingsOverrides: {
        [projectId]: {
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-room",
            options: [{ id: "reasoning_effort", value: "high" }],
          },
        } as never,
      },
    });
    const state = roomFormModelState(context, { id: projectId } as EnvironmentProject, {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-room",
    });
    expect(state.explicitSelection).toBeNull();
  });
});

describe("isDefaultModelRoomError", () => {
  it("matches only the server's missing-default-model message", () => {
    expect(isDefaultModelRoomError(DEFAULT_MODEL_ROOM_ERROR)).toBe(true);
    expect(isDefaultModelRoomError("Something else")).toBe(false);
    expect(isDefaultModelRoomError(null)).toBe(false);
  });
});

describe("roomFormModelField", () => {
  it("omits modelSelection when unset and sends the explicit pick otherwise", () => {
    expect("modelSelection" in roomFormModelField(null)).toBe(false);
    const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-other" };
    expect(roomFormModelField(selection)).toEqual({ modelSelection: selection });
  });
});

describe("nitro room model defaults closure", () => {
  const codex = ProviderInstanceId.make("codex");
  const project = { id: projectId } as EnvironmentProject;
  const effortCaps = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Effort",
        type: "select",
        currentValue: "low",
        options: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
      },
    ],
  };

  it("reads workspace-only defaults and models, and reports loading before config arrives", () => {
    const codex = ProviderInstanceId.make("codex");
    const workspaceRoot = "/workspace/project";
    const config = fixture({
      defaultModelSelection: { instanceId: codex, model: "workspace-model" },
      providers: [
        {
          ...provider("codex", ["global-model"]),
          workspaceSnapshots: [
            {
              cwd: workspaceRoot,
              checkedAt: "2026-01-01T00:00:00.000Z",
              slashCommands: [],
              skills: [],
              models: [{ slug: "workspace-model", name: "Workspace Model", capabilities: null }],
            },
          ],
        } as never,
      ],
    });
    const resolved = roomFormModelState(
      config,
      { id: projectId, workspaceRoot } as EnvironmentProject,
      null,
    );
    expect(resolved.defaultSelection).toEqual({
      instanceId: codex,
      model: "workspace-model",
    });
    expect(resolved.options.map((option) => option.selection.model)).toContain("workspace-model");

    const loading = roomFormModelState(
      null,
      { id: projectId, workspaceRoot } as EnvironmentProject,
      null,
    );
    expect(loading.status).toBe("loading");
    expect(loading.defaultSelection).toBeNull();
    expect(loading.issue).toBeNull();
  });

  it("reuses the workspace-scoped config across renders", () => {
    const base = provider("codex", ["global-model"]);
    const config = fixture({
      providers: [
        {
          ...base,
          workspaceSnapshots: [
            {
              cwd: "/workspace/project",
              checkedAt: "2026-01-01T00:00:00.000Z",
              slashCommands: [],
              skills: [],
              models: [{ slug: "workspace-model", name: "Workspace Model", capabilities: null }],
            },
          ],
        } as never,
      ],
    });
    const first = serverConfigForCwd(config, "/workspace/project");
    const second = serverConfigForCwd(config, "/workspace/project");
    expect(first).toBe(second);
    expect(first).not.toBe(config);
  });

  it("returns the default row to its catalog selection when pick matches alias+options default", () => {
    const config = fixture({
      defaultModelSelection: {
        instanceId: codex,
        model: "Gpt-Alias",
        options: [{ id: "effort", value: "high" }],
      },
      providers: [
        {
          instanceId: codex,
          driver: "codex",
          displayName: "Codex",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [
            {
              slug: "gpt-real",
              name: "GPT Real",
              aliases: ["GPT-Alias"],
              capabilities: effortCaps,
            },
            { slug: "gpt-other", name: "GPT Other", aliases: [], capabilities: null },
          ],
        } as unknown as ServerConfig["providers"][number],
      ],
    });
    const resolved = roomFormModelState(config, project, null);
    expect(resolved.defaultSelection?.model).toBe("Gpt-Alias");
    expect(resolved.defaultOption?.key).toBe("codex:gpt-real");
    const pickedOther = roomFormModelState(config, project, {
      instanceId: codex,
      model: "gpt-other",
    });
    const defaultRow = pickedOther.options.find((option) => option.key === "codex:gpt-real")!;
    const backToDefault = roomFormModelState(config, project, defaultRow.selection);
    expect(backToDefault.defaultOption?.key).toBe("codex:gpt-real");
    expect(backToDefault.explicitSelection).toBeNull();
  });

  it("shows the usable fallback instead of an exhausted default", () => {
    const config = fixture({
      defaultModelSelection: { instanceId: codex, model: "gpt-room" },
      fallbackModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-fb",
      },
      providers: [
        {
          ...provider("codex", ["gpt-room"]),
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
        } as never,
        provider("claudeAgent", ["claude-fb"]),
      ],
    });
    const resolved = roomFormModelState(config, project, null);
    expect(resolved.defaultSelection).toEqual({
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-fb",
    });
    expect(resolved.defaultOption?.key).toBe("claudeAgent:claude-fb");
  });

  it("omits the default when its provider is disabled for the project, or uses a usable fallback", () => {
    const disabledDefault = fixture({
      defaultModelSelection: { instanceId: codex, model: "gpt-room" },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { codex: { enabled: false } } },
      } as never,
      providers: [provider("codex", ["gpt-room"])],
    });
    expect(
      roomFormModelState(disabledDefault, { id: projectId } as EnvironmentProject, null)
        .defaultSelection,
    ).toBeNull();

    const fallback = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-fb",
    };
    const withFallback = fixture({
      defaultModelSelection: { instanceId: codex, model: "gpt-room" },
      fallbackModelSelection: fallback,
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { codex: { enabled: false } } },
      } as never,
      providers: [provider("codex", ["gpt-room"]), provider("claudeAgent", ["claude-fb"])],
    });
    expect(
      roomFormModelState(withFallback, { id: projectId } as EnvironmentProject, null)
        .defaultSelection,
    ).toEqual(fallback);
  });
});

describe("nitro room model menu", () => {
  const makeOption = (key: string, label: string, providerLabel: string): ModelOption =>
    ({
      key,
      label,
      providerLabel,
      selection: { instanceId: ProviderInstanceId.make("codex"), model: key.split(":")[1]! },
    }) as unknown as ModelOption;

  it("uses a localized default group and keeps exactly one row on", () => {
    const options = [
      makeOption("codex:gpt-room", "GPT Room", "Codex"),
      makeOption("codex:gpt-other", "GPT Other", "Codex"),
    ];
    const items = roomModelMenuItems({
      options,
      selectedKey: "codex:gpt-other",
      defaultOptionKey: "codex:gpt-room",
      defaultSelectionExists: true,
      defaultGroup: "Default",
      defaultLabel: "Use project default",
    });
    expect(items.find((item) => item.id === "__room_default__")).toMatchObject({
      group: "Default",
      on: false,
    });
    expect(items.find((item) => item.id === "codex:gpt-other")).toMatchObject({ on: true });
    expect(items.filter((item) => item.on)).toHaveLength(1);
    expect(items.some((item) => item.group === "room-model")).toBe(false);
  });
});
