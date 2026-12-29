// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小 hook 替身验证成员线程内 @Bot 消息不被 rooms.summon 拦截。
import { EnvironmentId, RoomId, ThreadId } from "@n9tools/contracts";
import { scopeThreadRef } from "@n9tools/client-runtime/environment";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  calls: [] as Array<{ readonly command: string; readonly value: unknown }>,
  rooms: [] as ReadonlyArray<unknown>,
  bots: [] as ReadonlyArray<{ readonly name: string }>,
  summonCalls: 0,
  done: false,
}));

vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      fetchBotList: { __key: "fetchBotList" },
      fetchInstantiatedBotList: { __key: "fetchInstantiatedBotList" },
      fetchRoomList: { __key: "fetchRoomList" },
      roomEnvironment: { summon: { __key: "summon" } },
    }) as never,
);

vi.mock(
  import("../../state/use-atom-command"),
  () =>
    ({
      useAtomCommand:
        (command: { readonly __key: string }) =>
        async (value: unknown): Promise<AsyncResult.AsyncResult<unknown, never>> => {
          state.calls.push({ command: command.__key, value });
          if (command.__key === "fetchRoomList") {
            return AsyncResult.success({ rooms: state.rooms });
          }
          if (command.__key === "fetchBotList" || command.__key === "fetchInstantiatedBotList") {
            return AsyncResult.success({ bots: state.bots });
          }
          if (command.__key === "summon") {
            state.summonCalls += 1;
            return AsyncResult.success({ room: { room: { id: "room:1" } } });
          }
          return AsyncResult.success(undefined);
        },
    }) as never,
);

import "~/index.css";
import { render } from "../../../test/render";
import { useThreadBotSummon } from "./useThreadBotSummon";

const env = EnvironmentId.make("env");
const memberThread = ThreadId.make("thread:member");
const otherThread = ThreadId.make("thread:other");

function MatchHarness(props: {
  readonly threadId: ThreadId;
  readonly text: string;
  readonly onResult: (result: { readonly name: string } | null) => void;
}) {
  const summon = useThreadBotSummon(scopeThreadRef(env, props.threadId), true);
  return (
    <button
      type="button"
      onClick={() => {
        void summon?.match(props.text).then(props.onResult);
      }}
    >
      match
    </button>
  );
}

describe("useThreadBotSummon", () => {
  it("does not intercept @standalone Bot messages inside a member thread", async () => {
    state.calls = [];
    state.rooms = [
      {
        room: { id: RoomId.make("room:1"), archivedAt: null },
        members: [
          {
            roomId: RoomId.make("room:1"),
            memberId: "rmi:member",
            kind: "bot",
            threadId: memberThread,
            name: "Scout",
            threads: [],
          },
        ],
      },
    ];
    state.bots = [{ name: "Scout" }];
    state.summonCalls = 0;
    state.done = false;
    let observed: { readonly name: string } | null | undefined;
    await using _screen = await render(
      <MatchHarness
        threadId={memberThread}
        text="@Scout hello"
        onResult={(result) => {
          observed = result;
          state.done = true;
        }}
      />,
    );
    await userEvent.click(page.getByRole("button", { name: "match" }));
    await vi.waitFor(() => expect(state.done).toBe(true));
    expect(observed).toBeNull();
    expect(state.summonCalls).toBe(0);
  });

  it("still matches a standalone Bot name outside a member thread", async () => {
    state.calls = [];
    state.rooms = [
      {
        room: { id: RoomId.make("room:1"), archivedAt: null },
        members: [
          {
            roomId: RoomId.make("room:1"),
            memberId: "rmi:member",
            kind: "bot",
            threadId: memberThread,
            name: "Scout",
            threads: [],
          },
        ],
      },
    ];
    state.bots = [{ name: "Scout" }];
    state.summonCalls = 0;
    state.done = false;
    let observed: { readonly name: string } | null | undefined;
    await using _screen = await render(
      <MatchHarness
        threadId={otherThread}
        text="@Scout hello"
        onResult={(result) => {
          observed = result;
          state.done = true;
        }}
      />,
    );
    await userEvent.click(page.getByRole("button", { name: "match" }));
    await vi.waitFor(() => expect(state.done).toBe(true));
    expect(observed).toEqual({ name: "Scout" });
  });
});
