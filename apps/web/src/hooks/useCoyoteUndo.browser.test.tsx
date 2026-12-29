import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../test/render";
import { useCoyoteUndo, type CoyoteUndoControls } from "./useCoyoteUndo";

function mountHarness(onCommit: (action: string) => void, graceMs = 4_000) {
  let latest: CoyoteUndoControls<string> | null = null;
  function Harness() {
    latest = useCoyoteUndo<string>(onCommit, graceMs);
    return <span data-status={latest.state.status}>{latest.state.action ?? ""}</span>;
  }
  return {
    Harness,
    controls: () => {
      if (latest === null) throw new Error("useCoyoteUndo harness not mounted");
      return latest;
    },
  };
}

describe("useCoyoteUndo", () => {
  it("flushes the previous armed action once when re-armed with flushPrevious", async () => {
    using _timers = fakeTimers();
    const committed: Array<string> = [];
    const { Harness, controls } = mountHarness((action) => committed.push(action));
    await using _screen = await render(<Harness />);

    await act(() => {
      controls().arm("stop", { flushPrevious: true });
    });
    expect(committed).toEqual([]);
    expect(controls().state).toMatchObject({ status: "armed", action: "stop" });

    await act(() => {
      vi.advanceTimersByTime(1_000);
      controls().arm("remove", { flushPrevious: true });
    });
    expect(committed).toEqual(["stop"]);
    expect(controls().state).toMatchObject({ status: "armed", action: "remove" });

    await act(() => {
      vi.advanceTimersByTime(4_000);
    });
    expect(committed).toEqual(["stop", "remove"]);
    expect(controls().state.status).toBe("committed");
  });

  it("does not double-commit when re-armed immediately after elapse before React re-renders", async () => {
    using _timers = fakeTimers();
    const committed: Array<string> = [];
    const { Harness, controls } = mountHarness((action) => committed.push(action));
    await using _screen = await render(<Harness />);

    await act(() => {
      controls().arm("stop", { flushPrevious: true });
    });
    const staleControls = controls();

    await act(() => {
      vi.advanceTimersByTime(4_000);
      staleControls.arm("remove", { flushPrevious: true });
    });
    expect(committed).toEqual(["stop"]);
    expect(controls().state).toMatchObject({ status: "armed", action: "remove" });
  });

  it("does not commit an undone action when re-armed in the same tick", async () => {
    using _timers = fakeTimers();
    const committed: Array<string> = [];
    const { Harness, controls } = mountHarness((action) => committed.push(action));
    await using _screen = await render(<Harness />);

    await act(() => {
      controls().arm("stop", { flushPrevious: true });
    });
    const staleControls = controls();

    await act(() => {
      expect(staleControls.undo()).toBe("stop");
      staleControls.arm("remove", { flushPrevious: true });
    });
    expect(committed).toEqual([]);
    expect(controls().state).toMatchObject({ status: "armed", action: "remove" });
  });

  it("flushes the first action when armed twice in the same tick", async () => {
    using _timers = fakeTimers();
    const committed: Array<string> = [];
    const { Harness, controls } = mountHarness((action) => committed.push(action));
    await using _screen = await render(<Harness />);

    const initialControls = controls();
    await act(() => {
      initialControls.arm("stop", { flushPrevious: true });
      initialControls.arm("remove", { flushPrevious: true });
    });
    expect(committed).toEqual(["stop"]);
    expect(controls().state).toMatchObject({ status: "armed", action: "remove" });

    await act(() => {
      vi.advanceTimersByTime(4_000);
    });
    expect(committed).toEqual(["stop", "remove"]);
  });

  it("keeps the default arm behavior of replacing without flushing", async () => {
    using _timers = fakeTimers();
    const committed: Array<string> = [];
    const { Harness, controls } = mountHarness((action) => committed.push(action));
    await using _screen = await render(<Harness />);

    await act(() => {
      controls().arm("first");
      controls().arm("second");
    });
    expect(committed).toEqual([]);
    await act(() => {
      vi.advanceTimersByTime(4_000);
    });
    expect(committed).toEqual(["second"]);
  });
});
