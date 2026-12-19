// 职责：验证 group_engine 编排配置的读取与保存载荷。
// 边界：以最小 command 替身隔离 WebSocket 运行时。
// oxlint-disable n9code/no-mock-soup-in-tests -- 本切片要求验证编排配置组件的保存载荷，隔离 WebSocket 运行时。
import { Atom, AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  calls: [] as Array<{ readonly environmentId: string; readonly input: unknown }>,
}));

vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      roomEnvironment: {
        updateOrchestration: {
          __key: "updateOrchestration",
          permissionAtom: () => Atom.make(true),
        },
      },
    }) as never,
);

vi.mock(
  import("../../state/use-atom-command"),
  () =>
    ({
      useAtomCommand: () => (value: unknown) => {
        state.calls.push(value as { readonly environmentId: string; readonly input: unknown });
        return Promise.resolve(AsyncResult.success(undefined));
      },
    }) as never,
);

import "~/index.css";
import { render } from "../../../test/render";
import { RoomOrchestrationSection } from "./RoomOrchestrationSection";

const environmentId = "env" as never;
const roomId = "room:1" as never;
const red = {
  roomId,
  memberId: "rmi:red" as never,
  instanceId: "rmi:red" as never,
  kind: "bot" as const,
  botId: "tpl:reviewer" as never,
  threadId: "thread:red" as never,
  name: "red",
  threads: [],
  joinedAt: "2026-01-01T00:00:00.000Z",
};

describe("RoomOrchestrationSection", () => {
  it("saves a group_engine orchestration policy from the editor", async () => {
    state.calls = [];
    await using screen = await render(
      <RoomOrchestrationSection
        environmentId={environmentId}
        room={{ id: roomId, replyPolicy: "mentions", handoffLimit: 8 }}
        members={[red as never]}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await userEvent.click(page.getByRole("combobox", { name: "Orchestration mode" }));
    await expect.element(page.getByRole("option", { name: "Group engine" })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: "Group engine" }));
    await userEvent.click(page.getByRole("combobox", { name: "Engine mode" }));
    await expect.element(page.getByRole("option", { name: "Moderated" })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: "Moderated" }));
    await userEvent.click(page.getByRole("combobox", { name: "Moderator" }));
    await expect.element(page.getByRole("option", { name: "red" })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: "red" }));
    const maxTurns = page.getByRole("spinbutton", { name: "Max turns per round" });
    await userEvent.clear(maxTurns);
    await userEvent.type(maxTurns, "6");
    await userEvent.click(page.getByRole("button", { name: "Save orchestration" }));
    await expect
      .poll(() => state.calls[0])
      .toEqual({
        environmentId,
        input: {
          roomId,
          orchestration: {
            mode: "group_engine",
            engineMode: "moderated",
            moderatorInstanceId: "rmi:red",
            maxTurnsPerRound: 6,
          },
        },
      });
  });
});
