import "~/index.css";

import { scopeThreadRef } from "@n9tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@n9tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  RightPanelExtensionHost,
  registerRightPanelExtension,
  type ExtensionPanelProps,
  type RightPanelExtensionSurface,
} from "./rightPanelRegistry";

const environmentId = EnvironmentId.make("env-local");
const threadRef = scopeThreadRef(environmentId, ThreadId.make("thread-1"));

function EchoPanel(props: ExtensionPanelProps) {
  return (
    <div data-testid="echo-extension-panel">
      <span>{props.surface.params.botId}</span>
      <span>{props.visible ? "visible" : "hidden"}</span>
    </div>
  );
}

describe("RightPanelExtensionHost", () => {
  it("renders a registered extension component with surface params and visibility", async () => {
    const extensionId = "test:echo-browser-panel";
    const dispose = registerRightPanelExtension({
      id: extensionId,
      title: "Echo",
      component: EchoPanel,
    });
    using _cleanup = { [Symbol.dispose]: dispose };

    const surface: RightPanelExtensionSurface = {
      id: "ext:test:echo-browser-panel",
      kind: "extension",
      extensionId,
      title: "Echo",
      params: { botId: "bot:alpha" },
    };

    await using _screen = await render(
      <RightPanelExtensionHost
        surface={surface}
        threadRef={threadRef}
        environmentId={environmentId}
        visible
        onClose={() => {}}
      />,
      { router: false }, // Renders standalone panel host without router links.
    );

    await expect.element(page.getByTestId("echo-extension-panel")).toBeVisible();
    await expect.element(page.getByText("bot:alpha")).toBeVisible();
    await expect.element(page.getByText("visible")).toBeVisible();
  });

  it("renders a graceful fallback when extensionId is not registered and wires Close", async () => {
    const onClose = vi.fn();
    const surface: RightPanelExtensionSurface = {
      id: "ext:missing:panel",
      kind: "extension",
      extensionId: "harness:does-not-exist",
      title: "Missing",
      params: {},
    };

    await using _screen = await render(
      <RightPanelExtensionHost
        surface={surface}
        threadRef={threadRef}
        environmentId={environmentId}
        visible
        onClose={onClose}
      />,
      { router: false }, // Renders standalone fallback without router links.
    );

    const fallback = page.getByTestId("right-panel-extension-unavailable");
    await expect.element(fallback).toBeVisible();
    await expect.element(page.getByText("Extension panel unavailable")).toBeVisible();
    await expect
      .element(page.getByText("No panel is registered for harness:does-not-exist."))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps rendering cleanly after idempotent re-registration", async () => {
    const extensionId = "test:re-register-panel";
    const disposeA = registerRightPanelExtension({
      id: extensionId,
      title: "Echo",
      component: EchoPanel,
    });
    const disposeB = registerRightPanelExtension({
      id: extensionId,
      title: "Echo",
      component: EchoPanel,
    });
    using _cleanup = {
      [Symbol.dispose]: () => {
        disposeB();
        disposeA();
      },
    };

    const surface: RightPanelExtensionSurface = {
      id: "ext:test:re-register-panel",
      kind: "extension",
      extensionId,
      title: "Echo",
      params: { botId: "bot:beta" },
    };

    await using _screen = await render(
      <RightPanelExtensionHost
        surface={surface}
        threadRef={threadRef}
        environmentId={environmentId}
        visible={false}
        onClose={() => {}}
      />,
      { router: false }, // Renders standalone panel host without router links.
    );

    await expect.element(page.getByText("bot:beta")).toBeVisible();
    await expect.element(page.getByText("hidden")).toBeVisible();
  });
});
