import { ProviderInstanceId, type BotTemplateSpec } from "@n9tools/contracts";

export interface BotTemplateBundleV1 {
  readonly name: string;
  readonly spec: BotTemplateSpec;
}

const SYNTHETIC_REVIEWER_BUNDLE: BotTemplateBundleV1 = {
  name: "Synthetic Reviewer",
  spec: {
    persona: "You review changes for correctness and safety.",
    defaultModel: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-4-5",
    },
    runtimeModeLimit: "approval-required",
    allowMcp: true,
    skills: [],
    seedNotes: ["review before merge"],
  },
};

const SYNTHETIC_CJK_BUNDLE: BotTemplateBundleV1 = {
  name: "多并行开发者",
  spec: {
    persona: "你负责并行开发。",
    defaultModel: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-4-5",
    },
    runtimeModeLimit: "approval-required",
    allowMcp: true,
    skills: [],
    seedNotes: ["保持并行任务独立"],
  },
};

export const SYNTHETIC_BOT_TEMPLATE_BUNDLES: ReadonlyArray<BotTemplateBundleV1> = [
  SYNTHETIC_REVIEWER_BUNDLE,
  SYNTHETIC_CJK_BUNDLE,
] as const;
