import { EnvironmentId, RuntimeRequestId, ThreadId } from "@n9tools/contracts";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { OwnerWindowContext } from "~/lib/ownerWindow";
import { act, render } from "../../../test/render";
import type { PendingUserInput } from "../../session-logic";
import type { ChatComposerHandle } from "./ChatComposer";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import { useChatShortcuts } from "./useChatShortcuts";

const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

const prompt: PendingUserInput = {
  requestId: RuntimeRequestId.make("question-shortcuts"),
  createdAt: "2026-10-31T00:00:00.000Z",
  dismissible: false,
  responseCapability: "live",
  questions: [
    {
      id: "question",
      header: "Rollout",
      question: "How should this ship?",
      options: [{ label: "Incremental", description: "One module at a time" }],
      multiSelect: true,
    },
  ],
};

function panel(onToggleOption: (questionId: string, optionValue: string) => boolean) {
  return (
    <ComposerPendingUserInputPanel
      pendingUserInputs={[prompt]}
      cwd={undefined}
      threadRef={threadRef}
      respondingRequestIds={[]}
      answers={{}}
      questionIndex={0}
      onToggleOption={onToggleOption}
      onAdvance={vi.fn()}
      onDismiss={vi.fn()}
    />
  );
}

it.each<{ focus: string; control: ReactNode; toggles: boolean }>([
  { focus: "a page button", control: <button type="button" aria-label="Focused" />, toggles: true },
  {
    focus: "a dialog",
    control: (
      <div role="dialog">
        <button type="button" aria-label="Focused" />
      </div>
    ),
    toggles: false,
  },
])(
  "digit shortcut with focus in $focus toggles an option: $toggles",
  async ({ control, toggles }) => {
    const onToggleOption = vi.fn(() => true);
    await using screen = await render(
      <>
        {control}
        {panel(onToggleOption)}
      </>,
    );
    await expect.element(screen.getByText("Incremental")).toBeVisible();
    screen.getByLabelText("Focused").element().focus();

    await userEvent.keyboard("1");

    expect(onToggleOption.mock.calls).toEqual(toggles ? [["question", "Incremental"]] : []);
  },
);

it("picks an option with Alt+1 from the answer box while keeping bare digits typing", async () => {
  const onToggleOption = vi.fn(() => true);
  await using screen = await render(
    <>
      <button type="button" aria-label="Outside" />
      <div contentEditable data-testid="composer-editor" role="textbox" aria-label="Answer" />
      {panel(onToggleOption)}
    </>,
  );
  const optionButton = screen.getByRole("button", { name: /Incremental/ });
  await expect.element(optionButton.getByText(/^1$/)).toBeVisible();

  screen.getByLabelText("Answer").element().focus();
  await expect.element(optionButton.getByText(/^(?:⌥|Alt\+)1$/)).toBeVisible();

  await userEvent.keyboard("{Alt>}1{/Alt}");
  expect(onToggleOption.mock.calls).toEqual([["question", "Incremental"]]);
  expect(screen.getByLabelText("Answer").element().textContent).toBe("");

  await userEvent.keyboard("{Meta>}1{/Meta}{Alt>}{Shift>}1{/Shift}{/Alt}1");
  expect(onToggleOption.mock.calls).toEqual([["question", "Incremental"]]);
  expect(screen.getByLabelText("Answer").element().textContent).toBe("1");

  screen.getByLabelText("Outside").element().focus();
  await expect.element(optionButton.getByText(/^1$/)).toBeVisible();
});

it.each<{ focus: string; html: string; nested?: boolean; typed: string; toggles: boolean }>([
  {
    focus: "a file editor",
    html: '<div data-focus contenteditable="true"></div>',
    typed: "1",
    toggles: false,
  },
])(
  "digit shortcut with focus in $focus inside a shadow root toggles an option: $toggles",
  async ({ html, nested, typed, toggles }) => {
    const onToggleOption = vi.fn(() => true);
    await using screen = await render(
      <>
        <div data-testid="shadow-host" />
        {panel(onToggleOption)}
      </>,
    );
    await expect.element(screen.getByText("Incremental")).toBeVisible();
    let root = screen.getByTestId("shadow-host").element().attachShadow({ mode: "open" });
    if (nested)
      root = root.appendChild(document.createElement("div")).attachShadow({ mode: "open" });
    root.innerHTML = html;
    const focused = root.querySelector<HTMLElement>("[data-focus]")!;
    focused.focus();

    await userEvent.keyboard("1");

    expect(onToggleOption.mock.calls).toEqual(toggles ? [["question", "Incremental"]] : []);
    expect("value" in focused ? focused.value : focused.textContent).toBe(typed);
  },
);

function PanelWithChatShortcuts({
  composerKeys,
  onToggleOption,
}: {
  composerKeys: string[];
  onToggleOption: (questionId: string, optionValue: string) => boolean;
}) {
  useChatShortcuts({
    enabled: true,
    keybindings: [],
    scriptKeybindings: [],
    getShortcutContext: () => ({
      terminalFocus: false,
      terminalOpen: false,
      previewFocus: false,
      previewOpen: false,
      isWeb: true,
      isDesktop: false,
      modelPickerOpen: false,
    }),
    threadFindActive: false,
    composerRef: {
      current: {
        insertTextAtEnd: (key: string) => {
          composerKeys.push(key);
          return true;
        },
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => {},
    commands: {},
    fallback: () => undefined,
  });
  return (
    <>
      <div tabIndex={0} aria-label="Timeline">
        Timeline
      </div>
      {panel(onToggleOption)}
    </>
  );
}

it("lets active option digits answer the question before type-to-focus types into the composer", async () => {
  const composerKeys: string[] = [];
  const onToggleOption = vi.fn(() => true);
  await using screen = await render(
    <PanelWithChatShortcuts composerKeys={composerKeys} onToggleOption={onToggleOption} />,
  );
  await expect.element(screen.getByText("Incremental")).toBeVisible();

  await userEvent.click(screen.getByLabelText("Timeline"));
  await userEvent.keyboard("12a");

  expect(onToggleOption.mock.calls).toEqual([["question", "Incremental"]]);
  expect(composerKeys).toEqual(["2", "a"]);

  await userEvent.click(screen.getByTitle("Hide the question and its options"));
  await userEvent.click(screen.getByLabelText("Timeline"));
  await userEvent.keyboard("1");

  expect(onToggleOption.mock.calls).toEqual([["question", "Incremental"]]);
  expect(composerKeys).toEqual(["2", "a", "1"]);
});

it("keeps auto-advance timers on the popout owner window and clears them on switch and unmount", async () => {
  let nextTimerId = 1;
  const makeOwner = () => {
    const timers = new Map<number, () => void>();
    const setTimeoutSpy = vi.fn((callback: () => void, delay?: number) => {
      expect(delay).toBe(200);
      const id = nextTimerId++;
      timers.set(id, () => {
        timers.delete(id);
        callback();
      });
      return id;
    });
    const clearTimeoutSpy = vi.fn((id: number) => {
      timers.delete(id);
    });
    return {
      window: {
        document,
        setTimeout: setTimeoutSpy,
        clearTimeout: clearTimeoutSpy,
      } as unknown as Window,
      timers,
      setTimeoutSpy,
      clearTimeoutSpy,
    };
  };
  const first = makeOwner();
  const second = makeOwner();
  const onAdvance = vi.fn();
  const onToggleOption = vi.fn(() => true);
  const singleSelectPrompt: PendingUserInput = {
    ...prompt,
    requestId: RuntimeRequestId.make("question-owner-window"),
    questions: [{ ...prompt.questions[0]!, multiSelect: false }],
  };
  const view = (ownerWindow: Window) => (
    <OwnerWindowContext value={ownerWindow}>
      <ComposerPendingUserInputPanel
        pendingUserInputs={[singleSelectPrompt]}
        cwd={undefined}
        threadRef={threadRef}
        respondingRequestIds={[]}
        answers={{}}
        questionIndex={0}
        onToggleOption={onToggleOption}
        onAdvance={onAdvance}
        onDismiss={vi.fn()}
      />
    </OwnerWindowContext>
  );
  const hostSetTimeout = vi.spyOn(window, "setTimeout");
  try {
    await using screen = await render(view(first.window));
    await screen.getByRole("button", { name: /Incremental/ }).click();
    expect(first.setTimeoutSpy).toHaveBeenCalledOnce();
    expect(hostSetTimeout.mock.calls.filter(([, delay]) => delay === 200)).toEqual([]);
    const [firstId, firstCallback] = [...first.timers][0]!;
    expect(firstId).toBeDefined();
    await act(() => {
      firstCallback!();
    });
    expect(onAdvance).toHaveBeenCalledOnce();
    expect(first.timers.size).toBe(0);

    await screen.getByRole("button", { name: /Incremental/ }).click();
    const [secondId, secondCallback] = [...first.timers][0]!;
    expect(secondCallback).not.toBe(firstCallback);
    await screen.rerender(view(second.window));
    expect(first.clearTimeoutSpy).toHaveBeenCalledWith(secondId);
    expect(first.timers.size).toBe(0);
    expect(second.setTimeoutSpy).not.toHaveBeenCalled();
    expect(onAdvance).toHaveBeenCalledOnce();

    await screen.getByRole("button", { name: /Incremental/ }).click();
    expect(second.setTimeoutSpy).toHaveBeenCalledOnce();
    const [liveId] = [...second.timers][0]!;
    await screen.unmount();
    expect(second.clearTimeoutSpy).toHaveBeenCalledWith(liveId);
    expect(second.timers.size).toBe(0);
    expect(onAdvance).toHaveBeenCalledOnce();
  } finally {
    hostSetTimeout.mockRestore();
  }
});
