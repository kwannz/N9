import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type ServerProvider,
} from "@n9tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { BotModelChoice } from "../chat/threadN9BotsPanel.logic";
import {
  botRuntimeModeChoices,
  botSpecDraftFromTemplate,
  buildBotSpec,
  defaultBotModelKey,
  emptyBotSpecDraft,
  resolveBotSpecModel,
} from "./botSpecDraft";

const n9 = ProviderInstanceId.make("n9");
const codex = ProviderInstanceId.make("codex");

const choice = (
  instanceId: ProviderInstanceId,
  driverKind: string,
  model: string,
): BotModelChoice => ({
  key: `${instanceId}:${model}`,
  instanceId,
  driverKind: ProviderDriverKind.make(driverKind),
  model,
  label: `${driverKind} · ${model}`,
  enabled: true,
  isAvailable: true,
});

describe("botSpecDraft", () => {
  it("prefers the environment default model, then falls back to the first choice", () => {
    const choices = [choice(n9, "pi", "deepseek-chat"), choice(codex, "codex", "luna")];
    const defaultSelection: ModelSelection = { instanceId: codex, model: "luna" };
    expect(
      defaultBotModelKey(
        [],
        { ...DEFAULT_SERVER_SETTINGS, defaultModelSelection: defaultSelection },
        choices,
      ),
    ).toBe("codex:luna");
    expect(defaultBotModelKey([], DEFAULT_SERVER_SETTINGS, choices)).toBe("n9:deepseek-chat");
  });

  it("disables provider-incompatible and managed-policy-denied runtime modes", () => {
    const provider = {
      instanceId: n9,
      driver: "pi",
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [],
      slashCommands: [],
      supportedRuntimeModes: ["approval-required", "auto-accept-edits"],
    } as unknown as ServerProvider;
    const choices = botRuntimeModeChoices({
      providers: [provider],
      selection: { instanceId: n9, model: "deepseek-chat" },
      managedPolicy: {
        organization: "Acme",
        lockedSettings: [],
        limits: { maxRuntimeMode: "approval-required" },
      },
    });
    const byMode = new Map(choices.map((option) => [option.mode, option]));
    expect(byMode.get("approval-required")?.disabledReason).toBeUndefined();
    expect(byMode.get("auto-accept-edits")?.disabledReason).toBeDefined();
    expect(byMode.get("full-access")?.disabledReason).toBeDefined();
  });

  it("preserves options when resolving a saved model through an n9-harness alias", () => {
    const choices: ReadonlyArray<BotModelChoice> = [
      {
        ...choice(ProviderInstanceId.make("n9-harness"), "n9", "n9-harness/deepseek-flash"),
        aliases: ["deepseek-flash"],
      },
    ];
    const options = [{ id: "effort", value: "high" }];
    const resolved = resolveBotSpecModel(emptyBotSpecDraft(), choices, {
      initialModel: {
        instanceId: ProviderInstanceId.make("n9-harness"),
        model: "deepseek-flash",
        options,
      },
    });
    expect(resolved.key).toBe("n9-harness:n9-harness/deepseek-flash");
    expect(resolved.selection).toEqual({
      instanceId: ProviderInstanceId.make("n9-harness"),
      model: "n9-harness/deepseek-flash",
      options,
    });
  });

  it("preserves hidden fields when building a spec from an existing template draft", () => {
    const draft = botSpecDraftFromTemplate({
      name: "Reviewer",
      spec: {
        persona: "Reviewer",
        defaultModel: { instanceId: n9, model: "deepseek-chat" },
        runtimeModeLimit: "approval-required",
        avatar: "robot.png",
        allowMcp: true,
        allowedTools: ["read", "search"],
        skills: [{ name: "strict", content: "Be careful" }],
        seedNotes: ["keep me"],
      },
    });
    expect(buildBotSpec(draft, { instanceId: n9, model: "deepseek-chat" })).toEqual({
      persona: "Reviewer",
      defaultModel: { instanceId: n9, model: "deepseek-chat" },
      runtimeModeLimit: "approval-required",
      avatar: "robot.png",
      systemPrompt: null,
      specialty: null,
      allowMcp: true,
      allowedTools: ["read", "search"],
      skills: [{ name: "strict", content: "Be careful" }],
      seedNotes: ["keep me"],
    });
  });
});
