// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小 query/command/ChatView 替身隔离 WebSocket 运行时，验证 Bot 复用 ChatView、首条懒建线程防双发与迁移、壳就绪加载态、live readOnly、多 Tab 关闭与 scope 隔离。
import { scopeThreadRef } from "@n9tools/client-runtime/environment";
import {
  BotId,
  BotTemplateId,
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  ThreadId,
  type Bot,
  type BotNote,
} from "@n9tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  bot: null as Bot | null,
  botError: null as string | null,
  botPending: false,
  notes: [] as ReadonlyArray<BotNote>,
  calls: [] as Array<{ readonly command: string; readonly value: unknown }>,
  links: [] as Array<{ readonly to: unknown; readonly params: unknown; readonly search: unknown }>,
  sendFailure: null as string | null,
  onSendCreateThreadId: null as ThreadId | null,
  sendDeferred: null as {
    readonly promise: Promise<void>;
    readonly resolve: () => void;
  } | null,
  readyThreadIds: new Set<string>(),
  botSubscribers: new Set<() => void>(),
  lastAdapter: null as {
    readonly onSendMessage?:
      | ((payload: {
          readonly environmentId: EnvironmentId;
          readonly threadId: ThreadId;
          readonly text: string;
        }) => Promise<string | null | void>)
      | undefined;
    readonly capabilities?: {
      readonly branchToolbar?: boolean | undefined;
      readonly revert?: boolean | undefined;
      readonly modelPicker?: boolean | undefined;
    };
  } | null,
}));

vi.mock(import("../../state/entities"), async () => {
  const React = await import("react");
  return {
    useQuietThreadShell: (ref: { readonly threadId: string } | null) => {
      const [, setTick] = React.useState(0);
      React.useEffect(() => {
        const listener = () => setTick((version) => version + 1);
        state.botSubscribers.add(listener);
        return () => {
          state.botSubscribers.delete(listener);
        };
      }, []);
      if (ref === null) return null;
      return state.readyThreadIds.has(ref.threadId) ? { id: ref.threadId } : null;
    },
    useQuietThreadProjection: () => null,
  } as never;
});

vi.mock(import("../../state/query"), async () => {
  const React = await import("react");
  return {
    useEnvironmentQuery: (atom: { readonly __key?: string } | null) => {
      const [, refresh] = React.useState(0);
      React.useEffect(() => {
        const listener = () => refresh((version) => version + 1);
        state.botSubscribers.add(listener);
        return () => {
          state.botSubscribers.delete(listener);
        };
      }, []);
      if (atom?.__key === "bot-get") {
        return {
          data: state.bot,
          dataUpdatedAt: 0,
          error: state.botError,
          failure: null,
          isPending: state.botPending,
          isSuccess: state.bot !== null,
          refresh: () => refresh((version) => version + 1),
        };
      }
      if (atom?.__key === "bot-notes") {
        return {
          data: { notes: state.notes },
          dataUpdatedAt: 0,
          error: null,
          failure: null,
          isPending: false,
          isSuccess: true,
          refresh: () => refresh((version) => version + 1),
        };
      }
      return {
        data: null,
        dataUpdatedAt: 0,
        error: null,
        failure: null,
        isPending: false,
        isSuccess: false,
        refresh: () => {},
      };
    },
  } as never;
});

vi.mock(
  import("../../state/use-atom-command"),
  () =>
    ({
      useAtomCommand:
        (command: { readonly __key: string }) =>
        async (value: unknown): Promise<AsyncResult.AsyncResult<unknown, never>> => {
          state.calls.push({ command: command.__key, value });
          if (command.__key === "sendMessage" && state.sendDeferred !== null) {
            await state.sendDeferred.promise;
          }
          if (command.__key === "sendMessage" && state.sendFailure !== null) {
            return AsyncResult.failure(
              Cause.fail(new Error(state.sendFailure)),
            ) as AsyncResult.AsyncResult<unknown, never>;
          }
          if (
            command.__key === "sendMessage" &&
            state.onSendCreateThreadId !== null &&
            state.bot !== null
          ) {
            const threadId = state.onSendCreateThreadId;
            return AsyncResult.success({
              botId: state.bot.botId,
              threadId,
              messageId: MessageId.make("msg:1"),
            });
          }
          return AsyncResult.success(undefined);
        },
    }) as never,
);

vi.mock(import("@tanstack/react-router"), async (original) => {
  const actual = await original<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useNavigate: () => () => Promise.resolve(),
    Link: ({
      children,
      to,
      params,
      search,
      ...rest
    }: {
      readonly children?: unknown;
      readonly to?: unknown;
      readonly params?: unknown;
      readonly search?: unknown;
      readonly [key: string]: unknown;
    }) => {
      state.links.push({ to, params, search });
      return (
        <a href={String(to ?? "#")} {...rest}>
          {children as never}
        </a>
      );
    },
  } as never;
});

vi.mock(import("../../confirmDialog"), () => ({
  requestConfirmDialog: async () => true,
}));

vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      botEnvironment: {
        get: (input: unknown) => ({ __key: "bot-get", input }),
        listNotes: (input: unknown) => ({ __key: "bot-notes", input }),
        sendMessage: { __key: "sendMessage", permissionAtom: () => Atom.make(true) },
        addNote: { __key: "addNote", permissionAtom: () => Atom.make(true) },
        updateNote: { __key: "updateNote", permissionAtom: () => Atom.make(true) },
        removeNote: { __key: "removeNote", permissionAtom: () => Atom.make(true) },
        remove: { __key: "removeBot", permissionAtom: () => Atom.make(true) },
        restore: { __key: "restoreBot", permissionAtom: () => Atom.make(true) },
      },
      roomEnvironment: {
        list: () => ({ __key: "rooms-list" }),
      },
    }) as never,
);

vi.mock(import("../ChatView"), async () => {
  const React = await import("react");
  const { selectActiveRightPanelSurface, useRightPanelStore } =
    await import("../../rightPanelStore");
  const { RightPanelExtensionHost } = await import("../../extensions/rightPanelRegistry");
  const { scopeThreadRef: makeRef } = await import("@n9tools/client-runtime/environment");

  return {
    default: (props: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly routeKind: "server" | "draft";
      readonly composerDisabledReason?: string | null;
      readonly conversationAdapter?: {
        readonly onSendMessage?:
          | ((payload: {
              readonly environmentId: EnvironmentId;
              readonly threadId: ThreadId;
              readonly text: string;
            }) => Promise<string | null | void>)
          | undefined;
        readonly capabilities?: {
          readonly branchToolbar?: boolean | undefined;
          readonly revert?: boolean | undefined;
          readonly modelPicker?: boolean | undefined;
        };
      };
    }) => {
      state.lastAdapter = props.conversationAdapter ?? null;
      const [draft, setDraft] = React.useState("");
      const [error, setError] = React.useState<string | null>(null);
      const threadRef = makeRef(props.environmentId, props.threadId);
      const activeSurface = useRightPanelStore((store) =>
        selectActiveRightPanelSurface(store.byThreadKey, threadRef),
      );
      return (
        <div
          data-testid="reused-chat-view"
          data-thread={props.threadId}
          data-route-kind={props.routeKind}
          data-composer-disabled={props.composerDisabledReason ?? ""}
        >
          {error === null ? null : <p role="alert">{error}</p>}
          <input
            aria-label="ChatView composer"
            disabled={Boolean(props.composerDisabledReason)}
            value={draft}
            onChange={(event) => setDraft(event.currentTarget.value)}
          />
          <button
            type="button"
            disabled={Boolean(props.composerDisabledReason)}
            onClick={async () => {
              const failure = await props.conversationAdapter?.onSendMessage?.({
                environmentId: props.environmentId,
                threadId: props.threadId,
                text: draft,
              });
              if (typeof failure === "string" && failure.length > 0) {
                setError(failure);
              } else {
                setError(null);
                setDraft("");
              }
            }}
          >
            Send via adapter
          </button>
          {activeSurface?.kind === "extension" ? (
            <div
              data-testid="right-panel-extension-slot"
              data-extension-id={activeSurface.extensionId}
            >
              <RightPanelExtensionHost
                surface={activeSurface}
                threadRef={threadRef}
                environmentId={props.environmentId}
                visible
                onClose={() =>
                  useRightPanelStore.getState().closeSurface(threadRef, activeSurface.id)
                }
              />
            </div>
          ) : null}
        </div>
      );
    },
  } as never;
});

import "~/index.css";
import {
  BOT_MEMORY_EXTENSION_ID,
  botMemorySurfaceId,
} from "../../harness/inspector/BotMemoryPanel";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { act, render } from "../../../test/render";
import { BotConversationView } from "./BotConversationView";

const environmentId = EnvironmentId.make("env");
const botId = "bot:scout";
const existingThreadId = ThreadId.make("thread:one");

const scout: Bot = {
  botId: BotId.make(botId),
  name: "Scout",
  status: "active",
  templateId: BotTemplateId.make("tpl:1"),
  pinnedVersion: 1 as Bot["pinnedVersion"],
  baseline: {
    persona: "Disciplined engineer",
    defaultModel: { instanceId: ProviderInstanceId.make("n9"), model: "m1" },
    runtimeModeLimit: "approval-required",
    allowMcp: true,
    skills: [],
    seedNotes: [],
  },
  overrides: {},
  standaloneThreadId: existingThreadId,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
};

const note: BotNote = {
  noteId: "note:1",
  botId: BotId.make(botId),
  text: "keep this",
  source: "person",
  createdAt: "2026-01-01T00:00:00.000Z",
};

function notifyBotState() {
  for (const listener of state.botSubscribers) listener();
}

function setup(bot: Bot | null = scout, readyThreads: ReadonlyArray<string> = [existingThreadId]) {
  state.bot = bot;
  state.botError = null;
  state.botPending = false;
  state.notes = [note];
  state.calls = [];
  state.links = [];
  state.sendFailure = null;
  state.onSendCreateThreadId = null;
  state.sendDeferred = null;
  state.readyThreadIds = new Set(readyThreads);
  state.lastAdapter = null;
  useRightPanelStore.getState().removeThread(scopeThreadRef(environmentId, existingThreadId));
}

describe("BotConversationView", () => {
  it("reuses ChatView for an existing standaloneThreadId and routes sends through conversationAdapter", async () => {
    setup(scout);
    await using _screen = await render(
      <BotConversationView environmentId={environmentId} botId={botId} />,
    );

    const chatView = page.getByTestId("reused-chat-view");
    await expect.element(chatView).toBeVisible();
    await expect.element(chatView).toHaveAttribute("data-thread", existingThreadId);
    await expect.element(chatView).toHaveAttribute("data-route-kind", "server");
    expect(state.lastAdapter?.capabilities).toEqual({
      branchToolbar: false,
      revert: false,
      modelPicker: false,
    });

    await userEvent.type(
      page.getByRole("textbox", { name: "ChatView composer" }),
      "hello via adapter",
    );
    await userEvent.click(page.getByRole("button", { name: "Send via adapter" }));
    await expect
      .poll(() => state.calls.find((call) => call.command === "sendMessage")?.value)
      .toEqual({ environmentId, input: { botId, text: "hello via adapter" } });

    expect(state.links).toContainEqual({
      to: "/bots/$botId/settings",
      params: { botId },
      search: { env: environmentId },
    });
  });

  it("prevents same-frame double-send, uses returned threadId, migrates pre-thread memory panel, and waits for thread shell before mounting ChatView", async () => {
    const createdThreadId = ThreadId.make("thread:created");
    const createdThreadRef = scopeThreadRef(environmentId, createdThreadId);
    useRightPanelStore.getState().removeThread(createdThreadRef);
    setup({ ...scout, standaloneThreadId: null }, []);
    state.onSendCreateThreadId = createdThreadId;

    let releaseSend = () => {};
    state.sendDeferred = {
      promise: new Promise<void>((resolve) => {
        releaseSend = resolve;
      }),
      resolve: () => releaseSend(),
    };

    await using _screen = await render(
      <BotConversationView environmentId={environmentId} botId={botId} />,
    );

    await expect.element(page.getByTestId("bot-initial-composer")).toBeVisible();
    // Open Bot notes before sending first message.
    await userEvent.click(page.getByRole("button", { name: "Bot notes" }));
    await expect.element(page.getByTestId("bot-memory-extension-panel")).toBeVisible();

    const input = page.getByRole("textbox", { name: "Message Scout" });
    await userEvent.type(input, "first message");

    // Trigger Enter + Send button synchronously in the same frame before React disables controls.
    const sendButton = page.getByRole("button", { name: "Send" }).element() as HTMLButtonElement;
    input.element().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    sendButton.click();

    await expect
      .poll(() => state.calls.filter((call) => call.command === "sendMessage").length)
      .toBe(1);

    releaseSend();

    // Immediately transitions out of initial composer into thread loading state using returned threadId.
    await expect.element(page.getByTestId("bot-thread-loading")).toBeVisible();
    expect(page.getByTestId("bot-initial-composer").elements()).toHaveLength(0);

    // Pre-thread memory panel must have migrated into rightPanelStore for the new threadRef.
    const migratedPanel = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      createdThreadRef,
    );
    expect(migratedPanel.isOpen).toBe(true);
    expect(migratedPanel.activeSurfaceId).toBe(botMemorySurfaceId(botId));
    await expect.element(page.getByTestId("bot-memory-extension-panel")).toBeVisible();

    // Once the thread shell arrives, ChatView mounts seamlessly with the migrated memory tab open.
    await act(() => {
      state.readyThreadIds.add(createdThreadId);
      notifyBotState();
    });
    await expect.element(page.getByTestId("reused-chat-view")).toBeVisible();
    await expect
      .element(page.getByTestId("reused-chat-view"))
      .toHaveAttribute("data-thread", createdThreadId);
    await expect.element(page.getByTestId("bot-memory-extension-panel")).toBeVisible();
  });

  it("renders send failures and keeps the draft on the initial composer", async () => {
    setup({ ...scout, standaloneThreadId: null });
    state.sendFailure = "ThreadManagementService is not available on this server.";

    await using _screen = await render(
      <BotConversationView environmentId={environmentId} botId={botId} />,
    );

    const input = page.getByRole("textbox", { name: "Message Scout" });
    await userEvent.type(input, "keep me");
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("ThreadManagementService is not available on this server.");
    await expect.element(input).toHaveValue("keep me");
  });

  it("opens Bot notes, syncs live readOnly on Bot delete/restore, and closes only the Bot notes tab when sibling tabs exist", async () => {
    setup(scout);
    const threadRef = scopeThreadRef(environmentId, existingThreadId);
    useRightPanelStore.getState().open(threadRef, "files");

    await using _screen = await render(
      <BotConversationView environmentId={environmentId} botId={botId} />,
    );

    const toggle = page.getByRole("button", { name: "Bot notes" });
    await userEvent.click(toggle);

    const panelState = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      threadRef,
    );
    expect(panelState.isOpen).toBe(true);
    expect(panelState.activeSurfaceId).toBe(botMemorySurfaceId(botId));
    expect(panelState.surfaces).toContainEqual({
      id: botMemorySurfaceId(botId),
      kind: "extension",
      extensionId: BOT_MEMORY_EXTENSION_ID,
      title: "Bot notes",
      params: { botId, environmentId },
    });

    await expect.element(page.getByTestId("bot-memory-extension-panel")).toBeVisible();
    await expect.element(page.getByTestId("bot-memory-budget")).toBeVisible();
    await expect.element(page.getByRole("textbox", { name: "New Bot note" })).toBeVisible();

    // Deleting the Bot while the panel is open flips BotMemoryPanel to read-only immediately.
    await act(() => {
      state.bot = { ...scout, status: "deleted", deletedAt: "2026-01-02T00:00:00.000Z" };
      notifyBotState();
    });
    expect(page.getByRole("textbox", { name: "New Bot note" }).elements()).toHaveLength(0);

    // Restoring the Bot immediately re-enables editing without reopening the tab.
    await act(() => {
      state.bot = scout;
      notifyBotState();
    });
    await expect.element(page.getByRole("textbox", { name: "New Bot note" })).toBeVisible();

    await userEvent.type(page.getByRole("textbox", { name: "New Bot note" }), "remember");
    await userEvent.click(page.getByRole("button", { name: "Add note" }));
    await expect
      .poll(() => state.calls.find((call) => call.command === "addNote")?.value)
      .toEqual({ environmentId, input: { botId, text: "remember" } });

    await userEvent.click(page.getByRole("button", { name: "Edit" }));
    const editBox = page.getByRole("textbox", { name: "Edit Bot note" });
    await userEvent.clear(editBox);
    await userEvent.type(editBox, "updated memory");
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    expect(state.calls).toContainEqual({
      command: "updateNote",
      value: { environmentId, input: { botId, noteId: note.noteId, text: "updated memory" } },
    });

    await userEvent.click(page.getByRole("button", { name: "Delete" }));
    await expect
      .poll(() => state.calls.find((call) => call.command === "removeNote")?.value)
      .toEqual({ environmentId, input: { botId, noteId: note.noteId } });

    // Toggling Bot notes off when a sibling `files` tab exists must close only the Bot notes tab.
    await userEvent.click(toggle);
    const afterToggle = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      threadRef,
    );
    expect(afterToggle.isOpen).toBe(true);
    expect(afterToggle.activeSurfaceId).toBe("files");
    expect(afterToggle.surfaces.map((surface) => surface.id)).toEqual(["files"]);
  });

  it("resets scope-isolated pre-thread memory state when switching botId", async () => {
    setup({ ...scout, standaloneThreadId: null });
    await using screen = await render(
      <BotConversationView environmentId={environmentId} botId={botId} />,
    );
    await userEvent.click(page.getByRole("button", { name: "Bot notes" }));
    await expect.element(page.getByTestId("bot-memory-extension-panel")).toBeVisible();

    state.bot = {
      ...scout,
      botId: BotId.make("bot:other"),
      name: "Other",
      standaloneThreadId: null,
    };
    await screen.rerender(<BotConversationView environmentId={environmentId} botId="bot:other" />);
    expect(page.getByTestId("bot-memory-extension-panel").elements()).toHaveLength(0);
  });

  it("shows deleted-bot banner, disables ChatView composer, and supports Restore", async () => {
    setup({ ...scout, status: "deleted", deletedAt: "2026-01-02T00:00:00.000Z" });
    await using _screen = await render(
      <BotConversationView environmentId={environmentId} botId={botId} />,
    );

    await expect.element(page.getByTestId("deleted-bot-banner")).toBeVisible();
    await expect
      .element(page.getByTestId("reused-chat-view"))
      .toHaveAttribute("data-composer-disabled", "Restore this Bot to send a message.");
    await userEvent.click(page.getByRole("button", { name: "Restore" }));
    expect(state.calls).toContainEqual({
      command: "restoreBot",
      value: { environmentId, input: { botId } },
    });
  });

  it("recovers from a bot load error through Retry", async () => {
    setup(null);
    state.botError = "Could not load Scout.";
    await using _screen = await render(
      <BotConversationView environmentId={environmentId} botId={botId} />,
    );

    await expect.element(page.getByRole("alert")).toHaveTextContent("Could not load Scout.");
    state.bot = scout;
    state.botError = null;
    await userEvent.click(page.getByRole("button", { name: "Retry" }));
    await expect.element(page.getByTestId("reused-chat-view")).toBeVisible();
  });
});
