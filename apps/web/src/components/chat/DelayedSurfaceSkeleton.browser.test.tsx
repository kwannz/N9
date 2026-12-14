// 职责：验证延迟骨架在 150ms 阈值前不闪烁、超时后静态显示且无 400ms 强制滞留。
// 边界：只覆盖 DelayedSurfaceSkeleton 与 Suspense 交互；不加载真实右侧面板懒模块。
// 不变量：定时器挂在 ownerWindow 上并在卸载时清理；骨架不带动画类名。
import { Suspense, use } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { act, fakeTimers, render } from "../../../test/render";
import { DelayedSurfaceSkeleton } from "./DelayedSurfaceSkeleton";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function Suspending({ promise }: { promise: Promise<void> }) {
  use(promise);
  return <div data-testid="resolved-surface">Resolved surface</div>;
}

describe("DelayedSurfaceSkeleton", () => {
  it("waits 150ms on the owner window, shows a static skeleton, and removes it immediately", async () => {
    using _timers = fakeTimers();
    const view = {
      setTimeout: vi.fn((callback: () => void, delay: number) =>
        window.setTimeout(callback, delay),
      ),
      clearTimeout: vi.fn((timer: number) => window.clearTimeout(timer)),
    } as unknown as Window;

    await using screen = await render(
      <OwnerWindowContext value={view}>
        <DelayedSurfaceSkeleton />
      </OwnerWindowContext>,
    );
    expect(view.setTimeout).toHaveBeenCalledWith(expect.any(Function), 150);
    expect(screen.container.querySelector("[data-delayed-surface-skeleton]")).toBeNull();
    expect(
      screen.container.querySelector(".animate-pulse, .animate-spin, .animate-skeleton"),
    ).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(149);
    });
    expect(screen.container.querySelector("[data-delayed-surface-skeleton]")).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    const skeleton = screen.container.querySelector("[data-delayed-surface-skeleton]");
    expect(skeleton).not.toBeNull();
    expect(skeleton?.className).not.toMatch(/animate-/u);

    await screen.rerender(<OwnerWindowContext value={view}>{null}</OwnerWindowContext>);
    expect(screen.container.querySelector("[data-delayed-surface-skeleton]")).toBeNull();
  });

  it("shows resolved content with no skeleton flicker when a suspension finishes under 150ms", async () => {
    using _timers = fakeTimers();
    const pending = deferred();
    await using screen = await render(
      <Suspense fallback={<DelayedSurfaceSkeleton />}>
        <Suspending promise={pending.promise} />
      </Suspense>,
      { router: false },
    );
    expect(screen.container.querySelector("[data-delayed-surface-skeleton]")).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(149);
    });
    expect(screen.container.querySelector("[data-delayed-surface-skeleton]")).toBeNull();
    await act(async () => {
      pending.resolve();
      await pending.promise;
    });
    await expect.element(screen.getByTestId("resolved-surface")).toBeVisible();
    expect(screen.container.querySelector("[data-delayed-surface-skeleton]")).toBeNull();
  });

  it("reveals a skeleton after 150ms and drops it as soon as content resolves without a 400ms hold", async () => {
    using _timers = fakeTimers();
    const pending = deferred();
    await using screen = await render(
      <Suspense fallback={<DelayedSurfaceSkeleton />}>
        <Suspending promise={pending.promise} />
      </Suspense>,
      { router: false },
    );
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    expect(screen.container.querySelector("[data-delayed-surface-skeleton]")).not.toBeNull();
    await act(async () => {
      pending.resolve();
      await pending.promise;
    });
    await expect.element(screen.getByTestId("resolved-surface")).toBeVisible();
    expect(screen.container.querySelector("[data-delayed-surface-skeleton]")).toBeNull();
  });
});
