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
} from "./newRoomForm.logic.ts";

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
