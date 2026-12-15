import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { showThreadUndoNotice } from "../../hooks/showThreadUndoNotice";
import { COYOTE_UNDO_GRACE_MS } from "../../hooks/useCoyoteUndo";
import { act, fakeTimers, render } from "../../../test/render";
import * as ThreadUndo from "@n9tools/client-runtime/state/thread-undo";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";

it("shows a 4s transform-only countdown line without disturbing the h-6 row or its fade target", async () => {
  await using screen = await render(<SidebarThreadUndoNotice />);
  using _timers = fakeTimers();
  const commit = vi.fn();
  await act(() => {
    showThreadUndoNotice({
      action: "Deleted",
      failureTitle: "Failed to delete thread",
      undo: async () => AsyncResult.success(undefined),
      claim: ThreadUndo.begin("delete", "env/thread"),
      commit,
    });
  });
  const line = screen.container.querySelector<HTMLElement>('[data-slot="thread-undo-countdown"]');
  expect(line).not.toBeNull();
  expect(screen.container.textContent).toContain("Deleted,");
  const row = line!.parentElement!;
  expect(row.className).toContain("h-6");
  expect(row.className).toContain("overflow-hidden");
  expect(getComputedStyle(row).position).toBe("relative");
  expect(getComputedStyle(line!).position).toBe("absolute");
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    expect(getComputedStyle(line!).display).toBe("none");
  } else {
    const style = getComputedStyle(line!);
    expect(style.transitionDuration).toBe("4s");
    expect(style.transitionProperty).toBe("transform");
    expect(style.animationName).toBe("none");
  }
  await act(() => {
    line!.dispatchEvent(
      new TransitionEvent("transitionend", { bubbles: true, propertyName: "transform" }),
    );
  });
  expect(screen.container.querySelector('[data-slot="thread-undo-countdown"]')).not.toBeNull();
  expect(screen.container.textContent).toContain("Deleted,");
  await act(() => vi.advanceTimersByTime(COYOTE_UNDO_GRACE_MS));
  expect(commit).toHaveBeenCalledOnce();
  expect(screen.container.querySelector('[data-slot="thread-undo-countdown"]')).toBeNull();
});
