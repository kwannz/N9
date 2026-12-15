import type {
  ModelCapabilities,
  ModelSelection,
  ProviderInstanceId,
  ProviderOptionDescriptor,
  ProviderOptionSelection,
  ServerProviderModel,
} from "@t4tools/contracts";
import {
  buildProviderOptionSelectionsFromDescriptors,
  getProviderOptionDescriptors,
  withImplicitFastModeDefault,
} from "@t4tools/shared/model";

export function resolveProviderOptionDescriptors(input: {
  readonly capabilities: ModelCapabilities | null | undefined;
  readonly selections: ReadonlyArray<ProviderOptionSelection> | null | undefined;
}): ReadonlyArray<ProviderOptionDescriptor> {
  if (!input.capabilities) {
    return [];
  }
  return getProviderOptionDescriptors({
    caps: input.capabilities,
    selections: withImplicitFastModeDefault(input.capabilities, input.selections),
  });
}

/**
 * A new selection may only offer an N9 Harness endpoint while Labs enables it; a thread already on
 * one keeps it, so hiding the provider never rewrites a conversation.
 */
export function isProviderOffered(input: {
  readonly driver: string;
  readonly instanceId: string;
  readonly t4HarnessEnabled: boolean;
  readonly currentInstanceId?: string | undefined;
  readonly fallbackInstanceId?: string | undefined;
}): boolean {
  if (input.driver !== "t4" || input.t4HarnessEnabled) return true;
  return (
    input.instanceId === input.currentInstanceId || input.instanceId === input.fallbackInstanceId
  );
}

/**
 * P77-2: with Labs → Workflows off, Ultracode has nothing to grant and its switch leaves the
 * sheet. The saved selection keeps the option; only the control is hidden.
 */
export function visibleProviderOptionDescriptors(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  workflowsEnabled: boolean,
): ReadonlyArray<ProviderOptionDescriptor> {
  return workflowsEnabled
    ? descriptors
    : descriptors.filter((descriptor) => descriptor.id !== "ultracode");
}

/** Spells out the Fast off the picker shows, or a provider such as Cursor applies its own default. */
export function withImplicitFastModeSelection(
  selection: ModelSelection,
  providers: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly models: ReadonlyArray<Pick<ServerProviderModel, "slug" | "capabilities">>;
  }>,
): ModelSelection {
  const capabilities = providers
    .find((provider) => provider.instanceId === selection.instanceId)
    ?.models.find((model) => model.slug === selection.model)?.capabilities;
  const options = capabilities
    ? withImplicitFastModeDefault(capabilities, selection.options)
    : selection.options;
  return options === selection.options ? selection : { ...selection, options };
}

export function applyProviderOptionSelection(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  change: ProviderOptionSelection,
): ReadonlyArray<ProviderOptionSelection> | null {
  const descriptor = descriptors.find((candidate) => candidate.id === change.id);
  if (!descriptor) {
    return null;
  }
  if (
    (descriptor.type === "boolean" && typeof change.value !== "boolean") ||
    (descriptor.type === "select" &&
      (typeof change.value !== "string" ||
        !descriptor.options.some((option) => option.id === change.value)))
  ) {
    return null;
  }

  const nextDescriptors = descriptors.map((candidate) =>
    candidate.id === descriptor.id
      ? {
          ...candidate,
          currentValue: change.value,
        }
      : candidate,
  ) as ReadonlyArray<ProviderOptionDescriptor>;

  return buildProviderOptionSelectionsFromDescriptors(nextDescriptors) ?? [];
}
