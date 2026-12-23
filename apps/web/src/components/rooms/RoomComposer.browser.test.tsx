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
          return Promise.resolve(AsyncResult.success(state.result));
        },
    }) as never,
);

import "~/index.css";
import { render } from "../../../test/render";
import { RoomComposer } from "./RoomComposer";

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
}

async function renderComposer(
  replyPolicy: "mentions" | "all" = "mentions",
  container?: HTMLElement,
) {
  const onPostStart = vi.fn(() => "local:1");
  const onPostFailed = vi.fn();
  const onPostSettled = vi.fn();
  const screen = await render(
    <RoomComposer
      environmentId={environmentId}
      roomId={roomId}
      members={[human, lead]}
      replyPolicy={replyPolicy}
      paused={false}
      archived={false}
      canPost
      onPostStart={onPostStart}
      onPostFailed={onPostFailed}
      onPostSettled={onPostSettled}
    />,
    container === undefined ? undefined : { container },
  );
  return { screen, onPostStart, onPostFailed, onPostSettled };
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
    const rendered = await renderComposer("mentions", container);
    await using _screen = rendered.screen;
    const input = page.getByRole("textbox", { name: "Message the room" });
    expect(input.element().getBoundingClientRect().width).toBeGreaterThan(220);
  });

  it("warns when a mentions-policy message woke nobody", async () => {
    setup();
    state.result = { utteranceNumber: 1, recipients: [], queued: [], paused: false };
    const rendered = await renderComposer("mentions");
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
    const rendered = await renderComposer("all");
    await using _screen = rendered.screen;
    expect(rendered.screen).toBeDefined();
    const input = page.getByRole("textbox", { name: "Message the room" });
    await userEvent.type(input, "hello");
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(page.getByRole("status").elements()).toHaveLength(0);
  });
});
