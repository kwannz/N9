import type { EnvironmentId, ScopedThreadRef } from "@n9tools/contracts";
import type { ComponentType } from "react";

import type { RightPanelSurface } from "../../rightPanelStore";

export type RightPanelExtensionSurface = Extract<RightPanelSurface, { kind: "extension" }>;

export interface ExtensionPanelProps {
  readonly surface: RightPanelExtensionSurface;
  readonly threadRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly visible: boolean;
  readonly onClose: () => void;
}

export interface RightPanelExtensionDefinition {
  readonly id: string;
  readonly title: string;
  readonly icon?: ComponentType<{ readonly className?: string }> | undefined;
  readonly component: ComponentType<ExtensionPanelProps>;
}

const extensions = new Map<string, RightPanelExtensionDefinition>();
const listeners = new Set<() => void>();
let cachedList: ReadonlyArray<RightPanelExtensionDefinition> = [];

function notifyListeners(): void {
  cachedList = [...extensions.values()];
  for (const listener of listeners) {
    listener();
  }
}

export function registerRightPanelExtension(definition: RightPanelExtensionDefinition): () => void {
  const existing = extensions.get(definition.id);
  if (
    existing !== undefined &&
    existing.title === definition.title &&
    existing.icon === definition.icon &&
    existing.component === definition.component
  ) {
    return () => {
      if (extensions.get(definition.id) === existing) {
        extensions.delete(definition.id);
        notifyListeners();
      }
    };
  }
  extensions.set(definition.id, definition);
  notifyListeners();
  return () => {
    if (extensions.get(definition.id) === definition) {
      extensions.delete(definition.id);
      notifyListeners();
    }
  };
}

export function getRightPanelExtension(
  extensionId: string,
): RightPanelExtensionDefinition | undefined {
  return extensions.get(extensionId);
}

export function listRightPanelExtensions(): ReadonlyArray<RightPanelExtensionDefinition> {
  return cachedList;
}

export function subscribeRightPanelExtensions(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export { RightPanelExtensionHost } from "./RightPanelExtensionHost";
