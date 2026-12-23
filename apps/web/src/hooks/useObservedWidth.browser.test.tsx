import { describe, expect, it } from "vite-plus/test";

import { act, render, stubGlobal } from "../../test/render";
import { useObservedWidth } from "./useObservedWidth";

class FakeResizeObserver {
  static instances: Array<FakeResizeObserver> = [];
  readonly targets = new Set<Element>();
  readonly callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    FakeResizeObserver.instances.push(this);
  }

  observe(target: Element) {
    this.targets.add(target);
  }

  unobserve(target: Element) {
    this.targets.delete(target);
  }

  disconnect() {
    this.targets.clear();
  }
}

function emit(observers: ReadonlyArray<FakeResizeObserver>, target: Element, width: number) {
  for (const observer of observers) {
    if (!observer.targets.has(target)) continue;
    observer.callback(
      [{ target, contentRect: { width, height: 20 } } as ResizeObserverEntry],
      observer as never,
    );
  }
}

describe("useObservedWidth", () => {
  it("only re-renders when the width crosses the threshold", async () => {
    using _fake = stubGlobal("ResizeObserver", FakeResizeObserver);
    FakeResizeObserver.instances = [];
    let renders = 0;
    function CountedProbe() {
      renders += 1;
      const [ref, compact] = useObservedWidth<HTMLDivElement>(800);
      return <div ref={ref} data-compact={String(compact)} style={{ width: 1000, height: 20 }} />;
    }
    await using screen = await render(<CountedProbe />, { router: false });
    expect(renders).toBe(2);
    const target = screen.container.firstElementChild!;
    await act(() => {
      emit(FakeResizeObserver.instances, target, 600);
    });
    expect(renders).toBe(3);
    expect(target).toHaveAttribute("data-compact", "true");
    await act(() => {
      emit(FakeResizeObserver.instances, target, 620);
      emit(FakeResizeObserver.instances, target, 700);
      emit(FakeResizeObserver.instances, target, 799);
    });
    expect(renders).toBe(3);
    await act(() => {
      emit(FakeResizeObserver.instances, target, 800);
    });
    expect(renders).toBe(4);
    expect(target).toHaveAttribute("data-compact", "false");
    await act(() => {
      emit(FakeResizeObserver.instances, target, 820);
    });
    expect(renders).toBe(4);
    await act(() => {
      emit(FakeResizeObserver.instances, target, 799);
    });
    expect(renders).toBe(5);
  });
});
