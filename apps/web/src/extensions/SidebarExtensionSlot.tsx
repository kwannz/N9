import { Fragment, useSyncExternalStore } from "react";

import {
  getSidebarSlotContributions,
  subscribeSidebarSlots,
  type SidebarSlotId,
} from "./sidebarSlotRegistry";

export function SidebarExtensionSlot(props: { readonly slot: SidebarSlotId }) {
  const { slot } = props;
  const contributions = useSyncExternalStore(
    subscribeSidebarSlots,
    () => getSidebarSlotContributions(slot),
    () => getSidebarSlotContributions(slot),
  );
  if (contributions.length === 0) return null;
  return (
    <>
      {contributions.map((entry) => (
        <Fragment key={entry.id}>{entry.render()}</Fragment>
      ))}
    </>
  );
}
