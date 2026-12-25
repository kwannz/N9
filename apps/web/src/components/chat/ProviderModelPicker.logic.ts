import type { ProviderDriverKind } from "@n9tools/contracts";

import type { ProviderInstanceEntry } from "../../providerInstances";
import type { ModelEsque } from "./providerIconUtils";

/** Keeps a hidden model visible while its provider is locked or turned off. */
export function retainedModelWhileProviderLocked(
  entry: {
    readonly driverKind: ProviderDriverKind;
    readonly enabled: boolean;
    readonly isAvailable: boolean;
    readonly models: ReadonlyArray<Pick<ModelEsque, "slug" | "name" | "shortName" | "subProvider">>;
  } | null,
  model: string,
): ModelEsque | undefined {
  if (!entry || (entry.enabled && entry.isAvailable) || !model) return undefined;
  if (entry.driverKind === "opencode" || entry.driverKind === "antigravity") return undefined;
  return entry.models.find((candidate) => candidate.slug === model) ?? { slug: model, name: model };
}

type ConversationHome = Pick<
  ProviderInstanceEntry,
  "instanceId" | "driverKind" | "continuationGroupKey"
>;

/**
 * Mirrors the server's `decideProviderSessionTransition`: a session resumes on its own instance and
 * on instances sharing its continuation group; anywhere else it needs a context handoff.
 */
export function needsContextHandoff(from: ConversationHome, to: ConversationHome): boolean {
  if (from.instanceId === to.instanceId) return false;
  return (
    from.driverKind !== to.driverKind ||
    from.continuationGroupKey === undefined ||
    from.continuationGroupKey !== to.continuationGroupKey
  );
}

/** Names an element in full on hover, only while its text is cut off. */
export function titleWhenCutOff(element: HTMLElement, fullText: string): void {
  element.title = element.scrollWidth > element.clientWidth ? fullText : "";
}
