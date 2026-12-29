// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小 query/command 替身隔离 WebSocket 运行时，验证 Bot 会话历史、发送与记事载荷。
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
import * as Option from "effect/Option";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  bot: null as unknown,
  botError: null as string | null,
  botPending: false,
  notes: [] as ReadonlyArray<BotNote>,
  messages: [] as ReadonlyArray<unknown>,
  calls: [] as Array<{ readonly command: string; readonly value: unknown }>,
  sendFailure: null as string | null,
}));

vi.mock(import("../../state/query"), async () => {
  const React = await import("react");
  return {
    useEnvironmentQuery: (atom: { readonly __key?: string } | null) => {
      const [, refresh] = React.useState(0);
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

vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original<typeof import("../../state/threads")>();
  return {
    ...actual,
    useEnvironmentThread: () => ({
      data: Option.some({ messages: state.messages }),
    }),
  } as never;
});

vi.mock(
  import("../../state/use-atom-command"),
  () =>
    ({
      useAtomCommand:
        (command: { readonly __key: string }) =>
        (value: unknown): Promise<AsyncResult.AsyncResult<unknown, never>> => {
          state.calls.push({ command: command.__key, value });
          if (command.__key === "sendMessage" && state.sendFailure !== null) {
            return Promise.resolve(
              AsyncResult.failure(
                Cause.fail(new Error(state.sendFailure)),
              ) as AsyncResult.AsyncResult<unknown, never>,
            );
          }
          return Promise.resolve(AsyncResult.success(undefined));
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
      ...rest
    }: {
      readonly children?: unknown;
      readonly to?: unknown;
      readonly [key: string]: unknown;
    }) => (
      <a href={String(to ?? "#")} {...rest}>
        {children as never}
      </a>
    ),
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

import "~/index.css";
import { render } from "../../../test/render";
import { BotConversationView } from "./BotConversationView";

const environmentId = EnvironmentId.make("env");
const botId = "bot:scout";

const scout = {
  botId,
  name: "Scout",
  status: "active",
  templateId: BotTemplateId.make("tpl:1"),
  pinnedVersion: 1,
  baseline: {
    persona: "Disciplined engineer",
    defaultModel: { instanceId: ProviderInstanceId.make("n9"), model: "m1" },
    runtimeModeLimit: "approval-required",
    allowMcp: true,
    skills: [],
    seedNotes: [],
  },
  overrides: {},
  standaloneThreadId: ThreadId.make("thread:one"),
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
} satisfies Bot;

const note: BotNote = {
  noteId: "note:1",
  botId: BotId.make(botId),
  text: "keep this",
  source: "person",
  createdAt: "2026-01-01T00:00:00.000Z",
};

describe("BotConversationView", () => {
  it("renders thread history and sends through bots.sendMessage", async () => {
    state.bot = scout;
    state.messages = [
      { id: MessageId.make("m1"), role: "user", text: "hello bot" },
      { id: MessageId.make("m2"), role: "assistant", text: "hello person" },
    ];
    state.calls = [];
    state.sendFailure = null;
    await using screen = await render(
      <BotConversationView environmentId={environmentId} botId={botId} />,
    );
    expect(screen).toBeDefined();
    await expect.element(page.getByText("hello bot")).toBeVisible();
    await expect.element(page.getByText("hello person")).toBeVisible();
    await userEvent.type(page.getByRole("textbox", { name: "Message Scout" }), "hi");
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await expect
      .poll(() => state.calls.find((call) => call.command === "sendMessage")?.value)
      .toEqual({ environmentId, input: { botId, text: "hi" } });
  });

  it("renders send failures and keeps the draft", async () => {
    state.bot = scout;
    state.messages = [];
    state.calls = [];
    state.sendFailure = "ThreadManagementService is not available on this server.";
    try {
      await using screen = await render(
        <BotConversationView environmentId={environmentId} botId={botId} />,
      );
      expect(screen).toBeDefined();
      const input = page.getByRole("textbox", { name: "Message Scout" });
      await userEvent.type(input, "keep me");
      await userEvent.click(page.getByRole("button", { name: "Send" }));
      await expect
        .element(page.getByRole("alert"))
        .toHaveTextContent("ThreadManagementService is not available on this server.");
      await expect.element(input).toHaveValue("keep me");
    } finally {
      state.sendFailure = null;
    }
  });

  it("lists, adds and removes Bot memory notes", async () => {
    state.bot = scout;
    state.messages = [];
    state.notes = [
      {
        noteId: "note:1",
        botId: BotId.make(botId),
        text: "keep this",
        source: "person",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    state.calls = [];
    state.sendFailure = null;
    const previous = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height),
    };
    await using screen = await render(
      <BotConversationView environmentId={environmentId} botId={botId} />,
    );
    expect(screen).toBeDefined();
    await expect.element(page.getByText("keep this")).toBeVisible();
    expect(page.getByRole("button", { name: "Bot notes" }).elements()).toHaveLength(0);
    await userEvent.type(page.getByRole("textbox", { name: "New Bot note" }), "remember");
    await userEvent.click(page.getByRole("button", { name: "Add note" }));
    await expect
      .poll(() => state.calls.find((call) => call.command === "addNote")?.value)
      .toEqual({ environmentId, input: { botId, text: "remember" } });
    await userEvent.click(page.getByRole("button", { name: "Delete" }));
    await expect
      .poll(() => state.calls.find((call) => call.command === "removeNote")?.value)
      .toEqual({ environmentId, input: { botId, noteId: "note:1" } });
  });

  it("collapses Bot notes into a toggleable drawer on narrow containers", async () => {
    state.bot = scout;
    state.messages = [];
    state.notes = [
      {
        noteId: "note:1",
        botId: BotId.make(botId),
        text: "keep this",
        source: "person",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    state.calls = [];
    state.sendFailure = null;
    const previous = { width: window.innerWidth, height: window.innerHeight };
    const container = document.createElement("div");
    container.style.width = "600px";
    container.style.height = "500px";
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height),
    };
    await using screen = await render(
      <BotConversationView environmentId={environmentId} botId={botId} />,
      { container },
    );
    expect(screen).toBeDefined();
    expect(page.getByText("keep this").elements()).toHaveLength(0);
    const toggle = page.getByRole("button", { name: "Bot notes" });
    expect(toggle.element().getAttribute("aria-controls")).toBeNull();
    await userEvent.click(toggle);
    const dialog = page.getByRole("dialog", { name: "Bot notes" });
    await expect.element(dialog).toBeVisible();
    await expect.element(page.getByText("keep this")).toBeVisible();
    const controls = toggle.element().getAttribute("aria-controls");
    expect(controls).toBe(dialog.element().id);
    expect(screen.container.querySelector("[inert]")).not.toBeNull();
    await expect.poll(() => document.activeElement).toBe(dialog.element());
    const focusable = [
      ...dialog
        .element()
        .querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
    ];
    expect(focusable.length).toBeGreaterThan(0);
    const firstFocusable = focusable[0]!;
    const lastFocusable = focusable[focusable.length - 1]!;
    lastFocusable.focus();
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(firstFocusable);
    firstFocusable.focus();
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    expect(document.activeElement).toBe(lastFocusable);
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.poll(() => document.activeElement).toBe(toggle.element());
  });

  it("measures a wide Bot container after the query loads", async () => {
    state.botPending = true;
    state.bot = null;
    state.botError = null;
    state.messages = [];
    state.notes = [note];
    const container = document.createElement("div");
    container.style.width = "1000px";
    container.style.height = "600px";
    await using screen = await render(
      <BotConversationView environmentId={environmentId} botId={botId} />,
      { container },
    );
    expect(screen).toBeDefined();
    await expect.element(page.getByText("Loading Bot…")).toBeVisible();
    state.botPending = false;
    state.bot = scout;
    await screen.rerender(<BotConversationView environmentId={environmentId} botId={botId} />);
    await expect.element(page.getByText("keep this")).toBeVisible();
    expect(page.getByRole("button", { name: "Bot notes" }).elements()).toHaveLength(0);
  });

  it("falls back to the heading when resizing unmounts the notes toggle", async () => {
    state.bot = scout;
    state.botError = null;
    state.botPending = false;
    state.messages = [];
    state.notes = [note];
    const container = document.createElement("div");
    container.style.width = "600px";
    container.style.height = "600px";
    await using _screen = await render(
      <BotConversationView environmentId={environmentId} botId={botId} />,
      { container },
    );
    await userEvent.click(page.getByRole("button", { name: "Bot notes" }));
    const dialog = page.getByRole("dialog", { name: "Bot notes" });
    await expect.element(dialog).toBeVisible();
    container.style.width = "1200px";
    await expect.poll(() => (document.activeElement as HTMLElement | null)?.tagName).toBe("H2");
    expect(page.getByRole("button", { name: "Bot notes" }).elements()).toHaveLength(0);
  });

  it("re-measures a wide container after an error recovers through Retry", async () => {
    state.bot = null;
    state.botError = "Could not load Scout.";
    state.notes = [note];
    const container = document.createElement("div");
    container.style.width = "1000px";
    container.style.height = "600px";
    await using _screen = await render(
      <BotConversationView environmentId={environmentId} botId={botId} />,
      { container },
    );
    await expect.element(page.getByRole("alert")).toHaveTextContent("Could not load Scout.");
    state.bot = scout;
    state.botError = null;
    await userEvent.click(page.getByRole("button", { name: "Retry" }));
    await expect.element(page.getByText("keep this")).toBeVisible();
    expect(page.getByRole("button", { name: "Bot notes" }).elements()).toHaveLength(0);
  });

  it("shows deleted-bot banner, disables composer, and supports Restore/Delete permanently", async () => {
    state.bot = { ...scout, status: "deleted", deletedAt: "2026-01-02T00:00:00.000Z" };
    state.botError = null;
    state.botPending = false;
    state.messages = [];
    state.notes = [note];
    state.calls = [];
    await using _screen = await render(
      <BotConversationView environmentId={environmentId} botId={botId} />,
    );
    await expect.element(page.getByTestId("deleted-bot-banner")).toBeVisible();
    await expect.element(page.getByRole("textbox", { name: "Message Scout" })).toBeDisabled();
    await userEvent.click(page.getByRole("button", { name: "Restore" }));
    expect(state.calls).toContainEqual({
      command: "restoreBot",
      value: { environmentId, input: { botId } },
    });
  });

  it("edits a shared memory note inline and displays the 16KiB budget bar", async () => {
    state.bot = scout;
    state.botError = null;
    state.botPending = false;
    state.messages = [];
    state.notes = [note];
    state.calls = [];
    const container = document.createElement("div");
    container.style.width = "1000px";
    container.style.height = "600px";
    await using _screen = await render(
      <BotConversationView environmentId={environmentId} botId={botId} />,
      { container },
    );
    await expect.element(page.getByTestId("bot-memory-budget")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Edit" }));
    const editBox = page.getByRole("textbox", { name: "Edit Bot note" });
    await userEvent.clear(editBox);
    await userEvent.type(editBox, "updated memory");
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    expect(state.calls).toContainEqual({
      command: "updateNote",
      value: {
        environmentId,
        input: { botId, noteId: note.noteId, text: "updated memory" },
      },
    });
  });
});
