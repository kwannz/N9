import type { EnvironmentId, ScopedThreadRef } from "@n9tools/contracts";
import type { Msg } from "gt-react";
import type { ComponentType } from "react";

import type { RightPanelSurface } from "../rightPanelStore";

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
  /** Translatable message descriptor created with msg(...); resolve via useMessages() or m() when rendering. */
  readonly title: string | Msg;
  readonly icon?: ComponentType<{ readonly className?: string }> | undefined;
  readonly component: ComponentType<ExtensionPanelProps>;
}

interface RegisteredExtensionEntry {
  readonly definition: RightPanelExtensionDefinition;
  refCount: number;
}

const extensions = new Map<string, RegisteredExtensionEntry>();
const listeners = new Set<() => void>();
let cachedList: ReadonlyArray<RightPanelExtensionDefinition> = [];

function notifyListeners(): void {
  cachedList = [...extensions.values()].map((entry) => entry.definition);
  for (const listener of listeners) {
    listener();
  }
}

export function registerRightPanelExtension(definition: RightPanelExtensionDefinition): () => void {
  const existing = extensions.get(definition.id);
  if (
    existing !== undefined &&
    existing.definition.title === definition.title &&
    existing.definition.icon === definition.icon &&
    existing.definition.component === definition.component
  ) {
    existing.refCount += 1;
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const current = extensions.get(definition.id);
      if (current !== existing) return;
      current.refCount -= 1;
      if (current.refCount <= 0) {
        extensions.delete(definition.id);
        notifyListeners();
      }
    };
  }
  const entry: RegisteredExtensionEntry = { definition, refCount: 1 };
  extensions.set(definition.id, entry);
  notifyListeners();
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const current = extensions.get(definition.id);
    if (current !== entry) return;
    current.refCount -= 1;
    if (current.refCount <= 0) {
      extensions.delete(definition.id);
      notifyListeners();
    }
  };
}

export function getRightPanelExtension(
  extensionId: string,
): RightPanelExtensionDefinition | undefined {
  return extensions.get(extensionId)?.definition;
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
