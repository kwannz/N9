import {
  type CustomModelSetting,
  type ModelCapabilities,
  ProviderDriverKind,
  type ProviderOptionDescriptor,
} from "@n9tools/contracts";
import {
  type CustomModelDefinition,
  createModelCapabilities,
  normalizeCustomModelSlug,
  readCustomModelEntries,
  toCustomModelSetting,
} from "@n9tools/shared/model";
import { mFallback, msg, type M, type Msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

export interface EditorChoice {
  readonly key: string;
  readonly id: string;
  readonly label: string;
  readonly isDefault: boolean;
  readonly description?: string;
}

export interface EditorDescriptor {
  readonly key: string;
  readonly type: "select" | "boolean";
  readonly id: string;
  readonly label: string;
  readonly choices: ReadonlyArray<EditorChoice>;
  readonly currentBooleanValue?: boolean | undefined;
  readonly description?: string | undefined;
}

export interface CustomModelDraft {
  readonly slug: string;
  readonly name: string;
  /** Raw text from the editor; empty means the provider's own window. */
  readonly contextWindow: string;
  readonly descriptors: ReadonlyArray<EditorDescriptor>;
  readonly supportsTextGeneration?: boolean | undefined;
}

/**
 * A custom model plus the token window the web editor owns. The shared read/serialize helpers
 * predate `CustomModelEntry.contextWindow`, so the web reads and writes it around them.
 */
export interface CustomModelWithWindow extends CustomModelDefinition {
  readonly contextWindow?: number;
}

export interface ContextWindowParse {
  /** The positive whole number of tokens, or null for "use the provider's window". */
  readonly value: number | null;
  readonly valid: boolean;
}

export function parseContextWindowInput(text: string): ContextWindowParse {
  const trimmed = text.trim();
  if (trimmed === "") return { value: null, valid: true };
  if (!/^[0-9]+$/u.test(trimmed)) return { value: null, valid: false };
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value > 0
    ? { value, valid: true }
    : { value: null, valid: false };
}

const contextWindowOf = (value: unknown): number | null => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return null;
  return value;
};

/** Reads the stored list and keeps each entry's positive `contextWindow`, if it has one. */
export function readCustomModelsWithWindow(value: unknown): CustomModelWithWindow[] {
  const entries = readCustomModelEntries(value);
  if (!Array.isArray(value) || entries.length === 0) return entries;
  const windows = new Map<string, number>();
  for (const raw of value) {
    if (raw === null || typeof raw !== "object") continue;
    const record = raw as { readonly slug?: unknown; readonly contextWindow?: unknown };
    const slug = normalizeCustomModelSlug(typeof record.slug === "string" ? record.slug : null);
    if (slug === null || windows.has(slug)) continue;
    const window = contextWindowOf(record.contextWindow);
    if (window !== null) windows.set(slug, window);
  }
  return entries.map((entry) => {
    const window = windows.get(entry.slug);
    return window === undefined ? entry : { ...entry, contextWindow: window };
  });
}

/** Writes an entry back to the stored setting, keeping the optional window. */
export function toCustomModelSettingWithWindow(entry: CustomModelWithWindow): CustomModelSetting {
  const setting = toCustomModelSetting(entry);
  if (entry.contextWindow === undefined) return setting;
  return typeof setting === "string"
    ? { slug: setting, contextWindow: entry.contextWindow }
    : { ...setting, contextWindow: entry.contextWindow };
}

/** `32k` for exact thousands, the plain count otherwise; the row adds the localized wording. */
export function formatContextWindow(tokens: number): string {
  const value = Math.floor(tokens);
  return value >= 1000 && value % 1000 === 0 ? `${value / 1000}k` : String(value);
}

/** `Label` is `string` once the labels are resolved; the table below holds `msg()` messages. */
export interface DescriptorPreset<Label = string> {
  readonly id: string;
  readonly label: Label;
  readonly type: "select" | "boolean";
  readonly choices?: ReadonlyArray<{ id: string; label: Label; isDefault?: boolean }>;
}

const EFFORT_CHOICES = [
  { id: "low", label: msg({ context: "reasoning level" })`Low` },
  { id: "medium", label: msg({ context: "reasoning level" })`Medium`, isDefault: true },
  { id: "high", label: msg({ context: "reasoning level" })`High` },
  { id: "xhigh", label: msg({ context: "reasoning level" })`Extra High` },
] as const;

const PI_THINKING_CHOICES = [
  { id: "off", label: msg({ context: "reasoning level" })`Off` },
  { id: "minimal", label: msg({ context: "reasoning level" })`Minimal` },
  { id: "low", label: msg({ context: "reasoning level" })`Low` },
  { id: "medium", label: msg({ context: "reasoning level" })`Medium`, isDefault: true },
  { id: "high", label: msg({ context: "reasoning level" })`High` },
  { id: "xhigh", label: msg({ context: "reasoning level" })`Extra High` },
  { id: "max", label: msg({ context: "reasoning level" })`Max` },
] as const;

export const DESCRIPTOR_PRESETS_BY_KIND: Partial<
  Record<ProviderDriverKind, ReadonlyArray<DescriptorPreset<string | Msg>>>
> = {
  [ProviderDriverKind.make("codex")]: [
    {
      id: "reasoningEffort",
      label: msg({ context: "model option name" })`Reasoning`,
      type: "select",
      choices: EFFORT_CHOICES,
    },
    {
      id: "serviceTier",
      label: msg({ context: "model option name" })`Speed`,
      type: "select",
      choices: [
        { id: "default", label: msg({ context: "speed tier" })`Standard`, isDefault: true },
        { id: "fast", label: msg({ context: "speed tier" })`Fast` },
      ],
    },
  ],
  [ProviderDriverKind.make("claudeAgent")]: [
    {
      id: "effort",
      label: msg({ context: "model option name" })`Reasoning`,
      type: "select",
      choices: [
        { id: "low", label: msg({ context: "reasoning level" })`Low` },
        { id: "medium", label: msg({ context: "reasoning level" })`Medium` },
        { id: "high", label: msg({ context: "reasoning level" })`High`, isDefault: true },
        { id: "xhigh", label: msg({ context: "reasoning level" })`Extra High` },
        { id: "max", label: msg({ context: "reasoning level" })`Max` },
      ],
    },
    { id: "fastMode", label: msg({ context: "model option name" })`Fast Mode`, type: "boolean" },
    { id: "thinking", label: msg({ context: "model option name" })`Thinking`, type: "boolean" },
  ],
  [ProviderDriverKind.make("cursor")]: [
    {
      id: "reasoning",
      label: msg({ context: "model option name" })`Reasoning`,
      type: "select",
      choices: EFFORT_CHOICES,
    },
    { id: "fastMode", label: msg({ context: "model option name" })`Fast Mode`, type: "boolean" },
    { id: "thinking", label: msg({ context: "model option name" })`Thinking`, type: "boolean" },
  ],
  [ProviderDriverKind.make("pi")]: [
    {
      id: "thinking",
      label: msg({ context: "model option name" })`Thinking`,
      type: "select",
      choices: PI_THINKING_CHOICES,
    },
  ],
  [ProviderDriverKind.make("n9")]: [
    {
      id: "thinking",
      label: msg({ context: "model option name" })`Thinking`,
      type: "select",
      choices: PI_THINKING_CHOICES,
    },
  ],
  [ProviderDriverKind.make("opencode")]: [
    {
      id: "variant",
      label: msg({ context: "model option name" })`Reasoning`,
      type: "select",
      choices: EFFORT_CHOICES,
    },
    {
      id: "agent",
      label: msg({ context: "model option name" })`Agent`,
      type: "select",
      choices: [
        { id: "build", label: msg({ context: "OpenCode agent name" })`Build`, isDefault: true },
        { id: "plan", label: msg({ context: "OpenCode agent name" })`Plan` },
      ],
    },
  ],
};

let nextKey = 0;
function newEditorKey(): string {
  nextKey += 1;
  return `k${nextKey}`;
}

/** A preset with its labels in the UI language, which is what the editor copies into a model. */
export function resolveDescriptorPreset(
  preset: DescriptorPreset<string | Msg>,
  resolve: M = mFallback,
): DescriptorPreset {
  const { choices, ...rest } = preset;
  return {
    ...rest,
    label: resolve(preset.label),
    ...(choices
      ? { choices: choices.map((choice) => ({ ...choice, label: resolve(choice.label) })) }
      : {}),
  };
}

export function choiceFromPreset(choice: {
  id: string;
  label: string;
  isDefault?: boolean;
}): EditorChoice {
  return { key: newEditorKey(), id: choice.id, label: choice.label, isDefault: !!choice.isDefault };
}

export function descriptorFromPreset(preset: DescriptorPreset): EditorDescriptor {
  return {
    key: newEditorKey(),
    type: preset.type,
    id: preset.id,
    label: preset.label,
    choices: (preset.choices ?? []).map(choiceFromPreset),
  };
}

export function emptyEditorDescriptor(): EditorDescriptor {
  return { key: newEditorKey(), type: "select", id: "", label: "", choices: [] };
}

export function emptyEditorChoice(): EditorChoice {
  return { key: newEditorKey(), id: "", label: "", isDefault: false };
}

/** Custom entries lack runtime profiles for prompt-injected choices, so do not store them as ordinary
 * options. */
function descriptorToEditor(descriptor: ProviderOptionDescriptor): EditorDescriptor {
  const promptInjected = new Set(
    descriptor.type === "select" ? (descriptor.promptInjectedValues ?? []) : [],
  );
  const choices =
    descriptor.type === "select"
      ? descriptor.options.filter((option) => !promptInjected.has(option.id))
      : [];
  const defaultChoice =
    choices.find((option) => option.id === descriptor.currentValue) ??
    choices.find((option) => option.isDefault);
  return {
    key: newEditorKey(),
    type: descriptor.type,
    id: descriptor.id,
    label: descriptor.label,
    ...(descriptor.description !== undefined ? { description: descriptor.description } : {}),
    ...(descriptor.type === "boolean" && descriptor.currentValue !== undefined
      ? { currentBooleanValue: descriptor.currentValue }
      : {}),
    choices: choices.map((option) => ({
      key: newEditorKey(),
      id: option.id,
      label: option.label,
      ...(option.description !== undefined ? { description: option.description } : {}),
      isDefault: option === defaultChoice,
    })),
  };
}

export function draftFromDefinition(entry: CustomModelWithWindow): CustomModelDraft {
  return {
    slug: entry.slug,
    name: entry.name === entry.slug ? "" : entry.name,
    contextWindow: entry.contextWindow === undefined ? "" : String(entry.contextWindow),
    descriptors: (entry.capabilities?.optionDescriptors ?? []).map(descriptorToEditor),
    ...(entry.supportsTextGeneration === undefined
      ? {}
      : { supportsTextGeneration: entry.supportsTextGeneration }),
  };
}

/** Claude context choices require runtime suffix mappings that custom entries do not carry. */
export function descriptorsFromCapabilities(
  capabilities: ModelCapabilities | null | undefined,
  driverKind: ProviderDriverKind | null,
): EditorDescriptor[] {
  return (capabilities?.optionDescriptors ?? [])
    .filter((descriptor) => driverKind !== "claudeAgent" || descriptor.id !== "contextWindow")
    .map(descriptorToEditor);
}

export function validateDraft(
  draft: CustomModelDraft,
  resolve: MessageResolver = m,
): string | null {
  if (!parseContextWindowInput(draft.contextWindow).valid) {
    return resolve(msg("Context window must be a positive whole number of tokens."));
  }
  const seenIds = new Set<string>();
  for (const [index, descriptor] of draft.descriptors.entries()) {
    const position = index + 1;
    const id = descriptor.id.trim();
    if (!id) return resolve(msg`Option ${{ position }} needs an id.`);
    if (seenIds.has(id)) return resolve(msg`Option ${{ position }}: id "${{ id }}" is used twice.`);
    seenIds.add(id);
    if (!descriptor.label.trim()) return resolve(msg`Option ${{ position }} needs a label.`);
    if (descriptor.type !== "select") continue;
    if (descriptor.choices.length === 0)
      return resolve(msg`Option ${{ position }} needs at least one choice.`);
    const seenChoices = new Set<string>();
    for (const choice of descriptor.choices) {
      const choiceId = choice.id.trim();
      if (!choiceId) return resolve(msg`Option ${{ position }} has a choice without a value.`);
      if (seenChoices.has(choiceId)) {
        return resolve(msg`Option ${{ position }}: choice "${{ choiceId }}" is used twice.`);
      }
      seenChoices.add(choiceId);
    }
  }
  return null;
}

export function definitionFromDraft(draft: CustomModelDraft): CustomModelWithWindow {
  const descriptors: ProviderOptionDescriptor[] = draft.descriptors.map((descriptor) => {
    const id = descriptor.id.trim();
    const label = descriptor.label.trim();
    if (descriptor.type === "boolean") {
      return {
        id,
        label,
        type: "boolean",
        ...(descriptor.description !== undefined ? { description: descriptor.description } : {}),
        ...(descriptor.currentBooleanValue !== undefined
          ? { currentValue: descriptor.currentBooleanValue }
          : {}),
      };
    }
    const options = descriptor.choices.map((choice) => ({
      id: choice.id.trim(),
      label: choice.label.trim() || choice.id.trim(),
      ...(choice.description !== undefined ? { description: choice.description } : {}),
      ...(choice.isDefault ? { isDefault: true } : {}),
    }));
    const currentValue = options.find((option) => option.isDefault)?.id;
    return {
      id,
      label,
      type: "select",
      ...(descriptor.description !== undefined ? { description: descriptor.description } : {}),
      options,
      ...(currentValue ? { currentValue } : {}),
    };
  });
  const name = draft.name.trim();
  const contextWindow = parseContextWindowInput(draft.contextWindow).value;
  return {
    slug: draft.slug,
    name: name || draft.slug,
    ...(contextWindow === null ? {} : { contextWindow }),
    ...(draft.supportsTextGeneration === undefined
      ? {}
      : { supportsTextGeneration: draft.supportsTextGeneration }),
    capabilities:
      descriptors.length > 0 ? createModelCapabilities({ optionDescriptors: descriptors }) : null,
  };
}
