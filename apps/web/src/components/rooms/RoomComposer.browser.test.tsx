// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小 command 替身隔离 WebSocket 运行时，验证 @ 补全与空接收人提示。
import {
  BotId,
  BotTemplateId,
  EnvironmentId,
  RoomId,
  RoomMemberId,
  RoomMemberInstanceId,
  ThreadId,
  type RoomMember,
  type RoomPostMessageResult,
} from "@n9tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  calls: [] as Array<{ readonly environmentId: string; readonly input: unknown }>,
  result: {
    utteranceNumber: 1,
    recipients: [] as ReadonlyArray<string>,
    queued: [] as ReadonlyArray<string>,
    paused: false,
  } as RoomPostMessageResult,
  failure: null as string | null,
  pending: false,
  resolvePending: null as (() => void) | null,
}));

vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      roomEnvironment: {
        postMessage: {
          __key: "postMessage",
          permissionAtom: () => Atom.make(true),
        } as never,
      },
    }) as never,
);

vi.mock(
  import("../../state/use-atom-command"),
  () =>
    ({
      useAtomCommand:
        () => (value: { readonly environmentId: string; readonly input: unknown }) => {
          state.calls.push(value);
          if (state.failure !== null) {
            return Promise.resolve(AsyncResult.failure(Cause.fail(new Error(state.failure))));
          }
          if (state.pending) {
            return new Promise((resolve) => {
              state.resolvePending = () => resolve(AsyncResult.success(state.result as never));
            });
          }
          return Promise.resolve(AsyncResult.success(state.result));
        },
    }) as never,
);

import "~/index.css";
import { useState } from "react";
import { act, render } from "../../../test/render";
import { RoomComposer, type RoomComposerHandle } from "./RoomComposer";

const environmentId = EnvironmentId.make("env");
const roomId = RoomId.make("room:1");
const leadName = "01 Lead（负责人）";
const leadMemberId = RoomMemberId.make("rmi:lead");

const human: RoomMember = {
  roomId,
  memberId: RoomMemberId.make("human:room"),
  kind: "human",
  botId: null,
  threadId: ThreadId.make("thread:host"),
  threads: [],
  name: "You",
  joinedAt: "2026-01-01T00:00:00.000Z",
};

const lead: RoomMember = {
  roomId,
  memberId: leadMemberId,
  kind: "bot",
  botId: BotId.make("tpl:lead"),
  instanceId: RoomMemberInstanceId.make("rmi:lead"),
  templateId: BotTemplateId.make("tpl:lead"),
  pinnedVersion: 1,
  status: "active",
  folderAccess: { kind: "all_mounted" },
  threadId: ThreadId.make("thread:lead"),
  threads: [],
  name: leadName,
  joinedAt: "2026-01-01T00:00:00.000Z",
};

function setup() {
  state.calls = [];
  state.result = {
    utteranceNumber: 1,
    recipients: [leadMemberId],
    queued: [],
    paused: false,
  };
  state.failure = null;
  state.pending = false;
  state.resolvePending = null;
}

interface ComposerOptions {
  readonly replyPolicy?: "mentions" | "all";
  readonly routingMode?: "router" | "group_engine";
  readonly members?: ReadonlyArray<RoomMember>;
  readonly container?: HTMLElement;
  readonly legacy?: boolean;
  readonly canPost?: boolean;
}

async function renderComposer(options: ComposerOptions = {}) {
  const current = {
    replyPolicy: options.replyPolicy ?? ("mentions" as const),
    routingMode: options.routingMode ?? ("router" as const),
    members: options.members ?? [human, lead],
  };
  const onPostStart = vi.fn(() => "local:1");
  const onPostFailed = vi.fn();
  const onPostSettled = vi.fn();
  const ui = (
    replyPolicy: "mentions" | "all" = current.replyPolicy,
    routingMode: "router" | "group_engine" = current.routingMode,
    members: ReadonlyArray<RoomMember> = current.members,
  ) => (
    <RoomComposer
      environmentId={environmentId}
      roomId={roomId}
      members={members}
      routingMode={routingMode}
      replyPolicy={replyPolicy}
      paused={false}
      archived={false}
      legacy={options.legacy === true}
      canPost={options.canPost !== false}
      onPostStart={onPostStart}
      onPostFailed={onPostFailed}
      onPostSettled={onPostSettled}
    />
  );
  const screen = await render(
    ui(),
    options.container === undefined ? undefined : { container: options.container },
  );
  return {
    screen,
    onPostStart,
    onPostFailed,
    onPostSettled,
    rerender: (next: {
      replyPolicy?: "mentions" | "all";
      routingMode?: "router" | "group_engine";
    }) =>
      screen.rerender(
        ui(next.replyPolicy ?? current.replyPolicy, next.routingMode ?? current.routingMode),
      ),
  };
}

describe("RoomComposer", () => {
  it("completes a spaced member name and sends it as one mention", async () => {
    setup();
    const rendered = await renderComposer();
    await using _screen = rendered.screen;
    expect(rendered.screen).toBeDefined();
    const input = page.getByRole("textbox", { name: "Message the room" });
    await userEvent.type(input, "@01");
    await expect.element(page.getByRole("list", { name: "Room members to mention" })).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await expect.element(input).toHaveValue(`@${leadName} `);
    await userEvent.type(input, "测试点名");
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(state.calls[0]).toEqual({
      environmentId,
      input: { roomId, text: `@${leadName} 测试点名` },
    });
    expect(page.getByRole("status").elements()).toHaveLength(0);
  });

  it("sends a manually typed spaced member name without completion", async () => {
    setup();
    const rendered = await renderComposer();
    await using _screen = rendered.screen;
    expect(rendered.screen).toBeDefined();
    const input = page.getByRole("textbox", { name: "Message the room" });
    await userEvent.type(input, `@${leadName}  测试点名`);
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(state.calls[0]).toEqual({
      environmentId,
      input: { roomId, text: `@${leadName}  测试点名` },
    });
    expect(page.getByRole("status").elements()).toHaveLength(0);
  });

  it("keeps the message box usable in a narrow room column", async () => {
    setup();
    const container = document.createElement("div");
    container.style.width = "360px";
    const rendered = await renderComposer({ container });
    await using _screen = rendered.screen;
    const input = page.getByRole("textbox", { name: "Message the room" });
    expect(input.element().getBoundingClientRect().width).toBeGreaterThan(220);
  });

  it("warns when a mentions-policy message woke nobody", async () => {
    setup();
    state.result = { utteranceNumber: 1, recipients: [], queued: [], paused: false };
    const rendered = await renderComposer({ replyPolicy: "mentions" });
    await using _screen = rendered.screen;
    expect(rendered.screen).toBeDefined();
    const input = page.getByRole("textbox", { name: "Message the room" });
    await userEvent.type(input, "hello");
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("No member was mentioned. Add @member or @everyone to wake a bot.");
  });

  it("does not warn for an all-replies room with no recipients", async () => {
    setup();
    state.result = { utteranceNumber: 1, recipients: [], queued: [], paused: false };
    const rendered = await renderComposer({ replyPolicy: "all" });
    await using _screen = rendered.screen;
    expect(rendered.screen).toBeDefined();
    const input = page.getByRole("textbox", { name: "Message the room" });
    await userEvent.type(input, "hello");
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(page.getByRole("status").elements()).toHaveLength(0);
  });

  it("does not warn for @everyone", async () => {
    setup();
    state.result = { utteranceNumber: 1, recipients: [], queued: [], paused: false };
    const everyone = await renderComposer({ replyPolicy: "mentions" });
    await using _everyoneScreen = everyone.screen;
    const input = page.getByRole("textbox", { name: "Message the room" });
    await userEvent.type(input, "@everyone hello");
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(page.getByRole("status").elements()).toHaveLength(0);
  });

  it("does not warn in a room with no bot members", async () => {
    setup();
    state.result = { utteranceNumber: 1, recipients: [], queued: [], paused: false };
    const zeroBots = await renderComposer({ members: [human] });
    await using _zeroBotsScreen = zeroBots.screen;
    const input = page.getByRole("textbox", { name: "Message the room" });
    await userEvent.type(input, "hello");
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(page.getByRole("status").elements()).toHaveLength(0);
  });

  it("does not warn under group-engine routing", async () => {
    setup();
    state.result = { utteranceNumber: 1, recipients: [], queued: [], paused: false };
    const groupEngine = await renderComposer({ routingMode: "group_engine" });
    await using _groupEngineScreen = groupEngine.screen;
    const input = page.getByRole("textbox", { name: "Message the room" });
    await userEvent.type(input, "hello");
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(page.getByRole("status").elements()).toHaveLength(0);
  });

  it("drops a late send notice after the policy context changes", async () => {
    setup();
    state.result = { utteranceNumber: 1, recipients: [], queued: [], paused: false };
    state.pending = true;
    const rendered = await renderComposer({ replyPolicy: "mentions" });
    await using _screen = rendered.screen;
    const input = page.getByRole("textbox", { name: "Message the room" });
    await userEvent.type(input, "hello");
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await expect.poll(() => state.resolvePending).not.toBeNull();
    await rendered.rerender({ replyPolicy: "all" });
    await act(async () => {
      state.resolvePending?.();
    });
    expect(page.getByRole("status").elements()).toHaveLength(0);
    await rendered.rerender({ replyPolicy: "mentions" });
    expect(page.getByRole("status").elements()).toHaveLength(0);
  });

  it("clears the warning when the room policy changes and does not restore it", async () => {
    setup();
    state.result = { utteranceNumber: 1, recipients: [], queued: [], paused: false };
    const rendered = await renderComposer({ replyPolicy: "mentions" });
    await using _screen = rendered.screen;
    const input = page.getByRole("textbox", { name: "Message the room" });
    await userEvent.type(input, "hello");
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await expect.element(page.getByRole("status")).toBeVisible();
    await rendered.rerender({ replyPolicy: "all" });
    expect(page.getByRole("status").elements()).toHaveLength(0);
    await rendered.rerender({ replyPolicy: "mentions" });
    expect(page.getByRole("status").elements()).toHaveLength(0);
  });

  it("disables the composer and explains binding for a legacy room", async () => {
    setup();
    const rendered = await renderComposer({ legacy: true, canPost: false });
    await using _screen = rendered.screen;
    await expect.element(page.getByText(/This room is not bound to a project yet/)).toBeVisible();
    await expect.element(page.getByRole("textbox", { name: "Message the room" })).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "Send" })).toBeDisabled();
  });

  it("places caret at the end after insertMention and insertText on a non-empty draft and registers asynchronously via callback ref", async () => {
    setup();
    let registered: RoomComposerHandle | null = null;
    function AsyncMountHarness() {
      const [ready, setReady] = useState(false);
      if (!ready) {
        return (
          <button type="button" onClick={() => setReady(true)}>
            Mount composer
          </button>
        );
      }
      return (
        <RoomComposer
          composerRef={(handle) => {
            registered = handle;
          }}
          environmentId={environmentId}
          roomId={roomId}
          members={[human, lead]}
          routingMode="router"
          replyPolicy="mentions"
          paused={false}
          archived={false}
          canPost
          onPostStart={() => "local:1"}
          onPostFailed={() => {}}
          onPostSettled={() => {}}
        />
      );
    }

    await using screen = await render(<AsyncMountHarness />);
    expect(registered).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Mount composer" }));
    await expect.poll(() => registered).not.toBeNull();

    const input = page.getByRole("textbox", { name: "Message the room" });
    await userEvent.type(input, "Existing note");

    await act(async () => {
      registered!.insertMention("Alpha");
    });
    await expect.element(input).toHaveValue("Existing note @Alpha ");
    const textarea = input.element() as HTMLTextAreaElement;
    await expect.poll(() => textarea.selectionStart).toBe(textarea.value.length);
    await expect.poll(() => textarea.selectionEnd).toBe(textarea.value.length);

    await act(async () => {
      registered!.insertText("terminal snippet");
    });
    await expect.element(input).toHaveValue("Existing note @Alpha\n\nterminal snippet");
    await expect.poll(() => textarea.selectionStart).toBe(textarea.value.length);
    await expect.poll(() => textarea.selectionEnd).toBe(textarea.value.length);
  });
});
