import {
  getPromptControlledTraits,
  getTraitSelectChange,
} from "@t4tools/client-runtime/model-traits";
import { resolveProviderInstanceDisplayName } from "@t4tools/client-runtime/state/provider-instance-display";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ManagedPolicySummary,
  type ProviderOptionDescriptor,
  type RuntimeMode,
} from "@t4tools/contracts";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  applyProviderOptionSelection,
  isProviderOffered,
  resolveProviderOptionDescriptors,
  visibleProviderOptionDescriptors,
  withImplicitFastModeSelection,
} from "../../lib/providerOptions";
import {
  RUNTIME_MODE_CHOICES,
  resolveNewThreadRuntimeMode,
  runtimeModeChoicesForBoth,
  withManagedRuntimeModeLimits,
} from "./thread-settings-options";

const policy = (organization: string, maxRuntimeMode?: RuntimeMode): ManagedPolicySummary => ({
  organization,
  lockedSettings: [],
  ...(maxRuntimeMode === undefined ? {} : { limits: { maxRuntimeMode } }),
});

describe("managed runtime mode limits", () => {
  it("disables modes above the strictest target's ceiling with that target's reason", () => {
    const choices = withManagedRuntimeModeLimits(RUNTIME_MODE_CHOICES, [
      policy("Wide Corp", "auto"),
      undefined,
      policy("Narrow Corp", "auto-accept-edits"),
    ]);

    expect(choices.map((choice) => [choice.mode, choice.disabledReason])).toEqual([
      ["approval-required", undefined],
      ["auto-accept-edits", undefined],
      ["auto", "Narrow Corp limits threads to Auto-accept edits."],
      ["full-access", "Wide Corp limits threads to Auto."],
    ]);
  });

  it("drops a new thread's draft mode above the ceiling for the default", () => {
    const capped = policy("Corp", "auto");
    expect(resolveNewThreadRuntimeMode("full-access", "auto", capped)).toBe("auto");
    expect(resolveNewThreadRuntimeMode("approval-required", "auto", capped)).toBe(
      "approval-required",
    );
    expect(resolveNewThreadRuntimeMode(undefined, "auto", capped)).toBe("auto");
    expect(resolveNewThreadRuntimeMode("full-access", "auto", undefined)).toBe("full-access");
  });
});

const effortDescriptor: Extract<ProviderOptionDescriptor, { type: "select" }> = {
  id: "effort",
  label: "Reasoning",
  type: "select",
  options: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium", isDefault: true },
    { id: "high", label: "High" },
    { id: "ultrathink", label: "Ultrathink" },
    { id: "ultracode", label: "Ultracode" },
  ],
  currentValue: "high",
  promptInjectedValues: ["ultrathink"],
};

describe("runtime choices while a model is staged", () => {
  it("offers only modes the applied model also takes, with its reasons", () => {
    const choice = (mode: RuntimeMode, disabledReason?: string) => ({
      ...RUNTIME_MODE_CHOICES.find((entry) => entry.mode === mode)!,
      ...(disabledReason === undefined ? {} : { disabledReason }),
    });
    const staged = [choice("approval-required"), choice("auto"), choice("full-access")];
    const applied = [choice("approval-required"), choice("full-access", "Capped by policy")];

    expect(runtimeModeChoicesForBoth(staged, applied)).toEqual([
      choice("approval-required"),
      choice("full-access", "Capped by policy"),
    ]);
  });
});

describe("fast mode switch", () => {
  // regression: #29729 Cursor reports Fast on by default, but its picker shows an unset fastMode as off
  it("shows an unset fast mode as off, saves it as off and turns it on when toggled", () => {
    const capabilities = {
      optionDescriptors: [
        { id: "fastMode", label: "Fast", type: "boolean", currentValue: true } as const,
      ],
    };
    const selection = { instanceId: ProviderInstanceId.make("cursor"), model: "composer-2.5" };
    const descriptors = resolveProviderOptionDescriptors({ capabilities, selections: undefined });
    const shown = descriptors.find((descriptor) => descriptor.id === "fastMode")?.currentValue;

    expect({
      shown,
      saved: withImplicitFastModeSelection(selection, [
        { instanceId: selection.instanceId, models: [{ slug: selection.model, capabilities }] },
      ]).options,
      afterToggle: applyProviderOptionSelection(descriptors, { id: "fastMode", value: !shown }),
    }).toEqual({
      shown: false,
      saved: [{ id: "fastMode", value: false }],
      afterToggle: [{ id: "fastMode", value: true }],
    });
  });
});

describe("workflow option visibility", () => {
  it("hides Ultracode while Labs Workflows are off without clearing the saved option", () => {
    const capabilities = {
      optionDescriptors: [
        effortDescriptor,
        { id: "fastMode", label: "Fast", type: "boolean" } as const,
        { id: "ultracode", label: "Ultracode", type: "boolean" } as const,
      ],
    };
    const saved = [{ id: "ultracode", value: true }] as const;
    const descriptors = resolveProviderOptionDescriptors({ capabilities, selections: saved });

    expect(visibleProviderOptionDescriptors(descriptors, false).map((entry) => entry.id)).toEqual([
      "effort",
      "fastMode",
    ]);
    expect(visibleProviderOptionDescriptors(descriptors, true).map((entry) => entry.id)).toEqual([
      "effort",
      "fastMode",
      "ultracode",
    ]);
    expect(saved).toEqual([{ id: "ultracode", value: true }]);
  });

  it("keeps the hidden Ultracode selection when another option changes", () => {
    const capabilities = {
      optionDescriptors: [
        effortDescriptor,
        { id: "fastMode", label: "Fast", type: "boolean" } as const,
        { id: "ultracode", label: "Ultracode", type: "boolean" } as const,
      ],
    };
    const descriptors = resolveProviderOptionDescriptors({
      capabilities,
      selections: [{ id: "ultracode", value: true }],
    });
    const visible = visibleProviderOptionDescriptors(descriptors, false);
    expect(visible.map((entry) => entry.id)).not.toContain("ultracode");

    // The sheet applies changes from every descriptor, so the hidden value survives a pick.
    const next = applyProviderOptionSelection(descriptors, { id: "fastMode", value: true });
    expect(next).toContainEqual({ id: "fastMode", value: true });
    expect(next).toContainEqual({ id: "ultracode", value: true });
  });
});

describe("prompt-controlled reasoning", () => {
  it("removes the prefix when choosing a regular effort and saves Ultracode as an option", () => {
    const descriptors = [effortDescriptor];
    const prompt = "Ultrathink:\nsolve it";
    expect(
      getTraitSelectChange(
        { ...getPromptControlledTraits(descriptors, prompt), descriptors },
        effortDescriptor,
        prompt,
        "ultracode",
      ),
    ).toEqual({ prompt: "solve it", modelOptions: [{ id: "effort", value: "ultracode" }] });
  });
});

describe("N9 Harness provider visibility", () => {
  it("names the driver N9 Harness", () => {
    expect(
      resolveProviderInstanceDisplayName({
        instanceId: ProviderInstanceId.make("t4"),
        driver: ProviderDriverKind.make("t4"),
      }),
    ).toBe("N9 Harness");
  });

  it("only offers t4 while Labs enables it, keeping the current or draft selection", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("t4", "codex", "claudeAgent", "pi", "antigravity"),
        fc.stringMatching(/^[a-z0-9-]{1,8}$/u),
        fc.option(fc.stringMatching(/^[a-z0-9-]{1,8}$/u), { nil: undefined }),
        fc.option(fc.stringMatching(/^[a-z0-9-]{1,8}$/u), { nil: undefined }),
        fc.boolean(),
        (driver, instanceId, currentInstanceId, fallbackInstanceId, t4HarnessEnabled) => {
          const offered = isProviderOffered({
            driver,
            instanceId,
            t4HarnessEnabled,
            ...(currentInstanceId === undefined ? {} : { currentInstanceId }),
            ...(fallbackInstanceId === undefined ? {} : { fallbackInstanceId }),
          });
          if (driver !== "t4") {
            expect(offered).toBe(true);
            return;
          }
          expect(offered).toBe(
            t4HarnessEnabled ||
              instanceId === currentInstanceId ||
              instanceId === fallbackInstanceId,
          );
        },
      ),
    );
  });

  it("keeps Ultracode hidden only while Workflows are off, for every provider", () => {
    const ids = ["effort", "fastMode", "ultracode"] as const;
    fc.assert(
      fc.property(fc.subarray([...ids]), fc.boolean(), (subset, workflowsEnabled) => {
        const list: ReadonlyArray<ProviderOptionDescriptor> = subset.map((id) =>
          id === "effort" ? effortDescriptor : { id, label: id, type: "boolean" },
        );
        const visible = visibleProviderOptionDescriptors(list, workflowsEnabled);
        const expected = workflowsEnabled ? list : list.filter((entry) => entry.id !== "ultracode");
        expect(visible.map((entry) => entry.id)).toEqual(expected.map((entry) => entry.id));
        expect(new Set(visible.map((entry) => entry.id)).size).toBe(visible.length);
      }),
    );
  });
});
