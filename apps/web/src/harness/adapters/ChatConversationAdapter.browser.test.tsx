// oxlint-disable n9code/no-mock-soup-in-tests -- swaps only the WebSocket connection driver to drive real ChatView end-to-end without a live server.
import "~/index.css";

import { scopeThreadRef } from "@n9tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@n9tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import ChatView, { type ChatConversationAdapter } from "~/components/ChatView";
import { registerRightPanelExtension } from "~/harness/registries/rightPanelRegistry";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  ENVIRONMENT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("intercepts sends, renders context banner, hides disabled controls, and hosts extension tabs in real ChatView", async () => {
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };
  const thread = threadWithHistory("thread-adapter-seam", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const sentPayloads: Array<{ readonly text: string; readonly threadId: string }> = [];
  const adapter: ChatConversationAdapter = {
    onSendMessage: async (payload) => {
      sentPayloads.push({ text: payload.text, threadId: payload.threadId });
      return null;
    },
    renderContextBanner: () => <div data-testid="adapter-context-banner">Bot context active</div>,
    capabilities: {
      branchToolbar: false,
      revert: false,
      modelPicker: false,
    },
  };

  const extensionId = "test:chatview-seam-ext";
  const disposeExtension = registerRightPanelExtension({
    id: extensionId,
    title: "Seam Panel",
    component: ({ surface }) => (
      <div data-testid="chatview-extension-panel">Param: {surface.params.botId}</div>
    ),
  });
  using _cleanupExtension = { [Symbol.dispose]: disposeExtension };

  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  useRightPanelStore.getState().removeThread(threadRef);
  using _cleanupPanel = {
    [Symbol.dispose]: () => useRightPanelStore.getState().removeThread(threadRef),
  };

  await using _screen = await render(
    <div className="flex h-screen w-screen">
      <ChatView
        environmentId={ENVIRONMENT_ID}
        threadId={thread.id}
        routeKind="server"
        reserveTitleBarControlInset={false}
        conversationAdapter={adapter}
      />
    </div>,
    { router: `/${ENVIRONMENT_ID}/${thread.id}` },
  );

  await expect.element(page.getByText("Answer 0 for thread-adapter-seam.")).toBeVisible();
  await expect.element(page.getByTestId("adapter-context-banner")).toBeVisible();
  expect(page.getByRole("button", { name: "GPT-5.4", exact: true }).elements()).toHaveLength(0);

  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await userEvent.click(editor);
  await cdp().send("Input.insertText", { text: "hello through adapter" });
  await userEvent.keyboard("{Enter}");

  await expect
    .poll(() => sentPayloads)
    .toEqual([{ text: "hello through adapter", threadId: thread.id }]);
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("message.dispatch");

  useRightPanelStore.getState().openExtensionSurface(threadRef, {
    id: "ext:test:chatview-seam-ext",
    extensionId,
    title: "Seam Panel",
    params: { botId: "bot:seam" },
  });
  await expect.element(page.getByTestId("chatview-extension-panel")).toBeVisible();
  await expect.element(page.getByText("Param: bot:seam")).toBeVisible();
});
