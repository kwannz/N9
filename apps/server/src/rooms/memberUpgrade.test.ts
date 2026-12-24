import {
  ProviderInstanceId,
  type BotTemplateSpec,
  type RoomMemberOverrides,
} from "@n9tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  ROOM_DEFAULT_RUNTIME_MODE_CEILING,
  applyUpgradeResolutions,
  diffTemplateUpgrade,
  effectiveMemberThreadRuntimeLimit,
  memberThreadRuntimeCeiling,
  minRuntimeMode,
  resolveEffectiveMemberConfig,
  runtimeModeRank,
  threadAllowsElevatedRuntimeMode,
  threadRuntimeModeTransition,
} from "./memberUpgrade.ts";

const baseSpec: BotTemplateSpec = {
  persona: "Careful architect",
  defaultModel: {
    instanceId: ProviderInstanceId.make("n9"),
    model: "deepseek-chat",
  },
  runtimeModeLimit: "full-access",
  avatar: "avatar-v1",
  systemPrompt: "Be concise.",
  specialty: "architecture",
  allowMcp: true,
  allowedTools: ["read_file", "grep"],
  skills: [],
  seedNotes: ["Original seed note"],
};

describe("memberUpgrade", () => {
  it("orders and clamps all 4 RuntimeMode values and defaults missing room ceiling to approval-required", () => {
    expect(runtimeModeRank("approval-required")).toBe(0);
    expect(runtimeModeRank("auto-accept-edits")).toBe(1);
    expect(runtimeModeRank("auto")).toBe(2);
    expect(runtimeModeRank("full-access")).toBe(3);

    expect(minRuntimeMode("full-access", "auto", "auto-accept-edits")).toBe("auto-accept-edits");
    expect(minRuntimeMode("auto", undefined, "approval-required")).toBe("approval-required");

    const defaultClamped = resolveEffectiveMemberConfig(baseSpec, {});
    expect(ROOM_DEFAULT_RUNTIME_MODE_CEILING).toBe("approval-required");
    expect(defaultClamped.rawRuntimeModeLimit).toBe("full-access");
    expect(defaultClamped.effectiveRuntimeModeLimit).toBe("approval-required");

    const orgClamped = resolveEffectiveMemberConfig(
      baseSpec,
      { runtimeModeLimit: { mode: "override", value: "auto" } },
      "full-access",
      "auto-accept-edits",
    );
    expect(orgClamped.effectiveRuntimeModeLimit).toBe("auto-accept-edits");
  });

  it("distinguishes explicit override-to-null from inherit and excludes seedNotes from 3-way diff", () => {
    const target: BotTemplateSpec = {
      ...baseSpec,
      avatar: "avatar-v2",
      allowedTools: ["read_file"],
      seedNotes: ["Completely different seed note"],
    };
    const overrides: RoomMemberOverrides = {
      avatar: { mode: "override", value: null },
      allowedTools: { mode: "inherit" },
    };

    const preview = diffTemplateUpgrade(baseSpec, target, overrides, {
      roomCeiling: "full-access",
    });
    // seedNotes changed in target, but must NOT appear in changedFields or conflicts.
    expect(preview.changedFields).toEqual(["avatar", "allowedTools"]);
    expect(preview.autoAppliedFields).toEqual(["allowedTools"]);
    expect(preview.conflicts).toEqual([
      {
        field: "avatar",
        baselineValue: "avatar-v1",
        localOverrideValue: null,
        targetValue: "avatar-v2",
      },
    ]);
  });

  it("detects willClampThreads and willRevokeMcp when template narrows permissions", () => {
    const target: BotTemplateSpec = {
      ...baseSpec,
      runtimeModeLimit: "auto-accept-edits",
      allowMcp: false,
    };

    const preview = diffTemplateUpgrade(baseSpec, target, {}, { roomCeiling: "full-access" });
    expect(preview.conflicts).toEqual([]);
    expect(preview.willClampThreads).toBe(true);
    expect(preview.willRevokeMcp).toBe(true);
  });

  it.effect(
    "fails closed on unresolved conflicts and applies keep_local vs take_template cleanly",
    () =>
      Effect.gen(function* () {
        const target: BotTemplateSpec = {
          ...baseSpec,
          persona: "Updated architect",
          defaultModel: {
            instanceId: ProviderInstanceId.make("n9"),
            model: "gpt-5.4",
          },
          allowMcp: false,
        };
        const overrides: RoomMemberOverrides = {
          persona: { mode: "override", value: "Local persona" },
          defaultModel: {
            mode: "override",
            value: { instanceId: ProviderInstanceId.make("n9"), model: "claude-sonnet" },
          },
          allowMcp: { mode: "override", value: true },
        };

        const missingError = yield* applyUpgradeResolutions(
          baseSpec,
          target,
          overrides,
          [{ field: "persona", choice: "keep_local" }],
          { roomCeiling: "full-access" },
        ).pipe(Effect.flip);
        expect(missingError.missingFields).toEqual(["defaultModel", "allowMcp"]);

        const duplicateError = yield* applyUpgradeResolutions(
          baseSpec,
          target,
          overrides,
          [
            { field: "persona", choice: "keep_local" },
            { field: "persona", choice: "take_template" },
            { field: "defaultModel", choice: "take_template" },
            { field: "allowMcp", choice: "take_template" },
          ],
          { roomCeiling: "full-access" },
        ).pipe(Effect.flip);
        expect(duplicateError.duplicateFields).toEqual(["persona"]);

        const applied = yield* applyUpgradeResolutions(
          baseSpec,
          target,
          overrides,
          [
            { field: "persona", choice: "keep_local" },
            { field: "defaultModel", choice: "take_template" },
            { field: "allowMcp", choice: "take_template" },
          ],
          { roomCeiling: "full-access" },
        );

        expect(applied.nextBaseline).toEqual(target);
        expect(applied.nextOverrides.persona).toEqual({ mode: "override", value: "Local persona" });
        expect(applied.nextOverrides.defaultModel).toEqual({ mode: "inherit" });
        expect(applied.nextOverrides.allowMcp).toEqual({ mode: "inherit" });
        expect(applied.willRevokeMcp).toBe(true);

        const effective = resolveEffectiveMemberConfig(
          applied.nextBaseline,
          applied.nextOverrides,
          "full-access",
        );
        expect(effective.persona).toBe("Local persona");
        expect(effective.defaultModel.model).toBe("gpt-5.4");
        expect(effective.allowMcp).toBe(false);
      }),
  );

  it("computes upward and downward thread runtime mode transitions", () => {
    expect(threadAllowsElevatedRuntimeMode("mounted", "read-write")).toBe(true);
    expect(threadAllowsElevatedRuntimeMode("scratch", "read-write")).toBe(false);
    expect(threadAllowsElevatedRuntimeMode("mounted", "read-only")).toBe(false);

    expect(
      threadRuntimeModeTransition({
        currentRuntimeMode: "approval-required",
        previousCeiling: "approval-required",
        nextCeiling: "full-access",
        elevated: true,
      }),
    ).toBe("full-access");
    expect(
      threadRuntimeModeTransition({
        currentRuntimeMode: "full-access",
        previousCeiling: "full-access",
        nextCeiling: "auto",
        elevated: true,
      }),
    ).toBe("auto");
    expect(
      threadRuntimeModeTransition({
        currentRuntimeMode: "approval-required",
        previousCeiling: "approval-required",
        nextCeiling: "full-access",
        elevated: false,
      }),
    ).toBeNull();
    expect(
      threadRuntimeModeTransition({
        currentRuntimeMode: "auto",
        previousCeiling: "approval-required",
        nextCeiling: "full-access",
        elevated: true,
      }),
    ).toBeNull();
    expect(
      threadRuntimeModeTransition({
        currentRuntimeMode: "approval-required",
        previousCeiling: "approval-required",
        nextCeiling: "full-access",
        elevated: true,
        allowRaise: false,
      }),
    ).toBeNull();
    expect(
      threadRuntimeModeTransition({
        currentRuntimeMode: "full-access",
        previousCeiling: "approval-required",
        nextCeiling: "auto",
        elevated: true,
        allowRaise: false,
      }),
    ).toBe("auto");
    expect(memberThreadRuntimeCeiling("full-access", "approval-required", "auto")).toBe(
      "approval-required",
    );
    expect(memberThreadRuntimeCeiling(undefined, undefined, "auto")).toBe("approval-required");
    expect(
      effectiveMemberThreadRuntimeLimit({
        baseline: baseSpec,
        overrides: { runtimeModeLimit: { mode: "override", value: "full-access" } },
        roomCeiling: "full-access",
        hostThreadRuntimeMode: "auto",
        orgCeiling: "auto-accept-edits",
      }),
    ).toBe("auto-accept-edits");
  });
});
