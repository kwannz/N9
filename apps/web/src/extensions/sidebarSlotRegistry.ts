import type { ReactNode } from "react";

export type SidebarSlotId = "top-nav" | "bottom-nav";

export interface SidebarSlotContribution {
  readonly id: string;
  readonly slot: SidebarSlotId;
  readonly order?: number | undefined;
  readonly render: () => ReactNode;
}

interface RegisteredContributionEntry {
  readonly contribution: SidebarSlotContribution;
  refCount: number;
}

const EMPTY_CONTRIBUTIONS: ReadonlyArray<SidebarSlotContribution> = [];

const contributionsByKey = new Map<string, RegisteredContributionEntry>();
const cachedBySlot = new Map<SidebarSlotId, ReadonlyArray<SidebarSlotContribution>>();
const listeners = new Set<() => void>();

function slotKey(slot: SidebarSlotId, id: string): string {
  return `${slot}\u0000${id}`;
}

function rebuildSlotCache(slot: SidebarSlotId): void {
  const entries = [...contributionsByKey.values()]
    .map((entry) => entry.contribution)
    .filter((entry) => entry.slot === slot)
    .toSorted((left, right) => (left.order ?? 0) - (right.order ?? 0));
  if (entries.length === 0) {
    cachedBySlot.delete(slot);
  } else {
    cachedBySlot.set(slot, entries);
  }
}

function notifyListeners(slot: SidebarSlotId): void {
  rebuildSlotCache(slot);
  for (const listener of listeners) {
    listener();
  }
}

export function registerSidebarSlot(contribution: SidebarSlotContribution): () => void {
  const key = slotKey(contribution.slot, contribution.id);
  const existing = contributionsByKey.get(key);
  if (
    existing !== undefined &&
    existing.contribution.order === contribution.order &&
    existing.contribution.render === contribution.render
  ) {
    existing.refCount += 1;
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const current = contributionsByKey.get(key);
      if (current !== existing) return;
      current.refCount -= 1;
      if (current.refCount <= 0) {
        contributionsByKey.delete(key);
        notifyListeners(contribution.slot);
      }
    };
  }
  const entry: RegisteredContributionEntry = { contribution, refCount: 1 };
  contributionsByKey.set(key, entry);
  notifyListeners(contribution.slot);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const current = contributionsByKey.get(key);
    if (current !== entry) return;
    current.refCount -= 1;
    if (current.refCount <= 0) {
      contributionsByKey.delete(key);
      notifyListeners(contribution.slot);
    }
  };
}

export function getSidebarSlotContributions(
  slot: SidebarSlotId,
): ReadonlyArray<SidebarSlotContribution> {
  return cachedBySlot.get(slot) ?? EMPTY_CONTRIBUTIONS;
}

export function subscribeSidebarSlots(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export { SidebarExtensionSlot } from "./SidebarExtensionSlot";
