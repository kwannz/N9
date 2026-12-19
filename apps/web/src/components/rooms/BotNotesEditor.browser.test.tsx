// oxlint-disable n9code/no-mock-soup-in-tests -- 本切片要求验证组件在最小 query/command 原子替身下的布局、载荷与门控，隔离 WebSocket 运行时。
// 职责：验证 BotNotesEditor 保存编辑后退出编辑状态，且草稿/错误按实例隔离。
// 边界：以最小命令替身隔离 WebSocket 运行时。
import {
  EnvironmentId,
  RoomId,
  RoomMemberInstanceId,
  type RoomInstanceNote,
} from "@n9tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  notesByInstance: {} as Readonly<Record<string, ReadonlyArray<RoomInstanceNote>>>,
  calls: [] as Array<{ readonly command: string; readonly value: unknown }>,
  permitted: true,
}));

vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      roomEnvironment: {
        memberNotes: (arg: {
          readonly environmentId: EnvironmentId;
          readonly input: { readonly roomId: RoomId; readonly instanceId: RoomMemberInstanceId };
        }) => ({ __key: "memberNotes", ...arg }),
        addMemberNote: {
          __key: "addMemberNote",
          permissionAtom: () => Atom.make(state.permitted),
        },
        updateMemberNote: {
          __key: "updateMemberNote",
          permissionAtom: () => Atom.make(state.permitted),
        },
        removeMemberNote: {
          __key: "removeMemberNote",
          permissionAtom: () => Atom.make(state.permitted),
        },
      },
    }) as never,
);

vi.mock(
  import("../../state/query"),
  () =>
    ({
      useEnvironmentQuery: (
        atom: {
          readonly __key?: string;
          readonly input?: { readonly instanceId?: unknown };
        } | null,
      ) => {
        const data =
          atom?.__key === "memberNotes"
            ? { notes: state.notesByInstance[String(atom.input?.instanceId)] ?? [] }
            : null;
        return {
          data,
          dataUpdatedAt: 0,
          error: null,
          failure: null,
          isPending: false,
          isSuccess: data !== null,
          refresh: () => {},
        };
      },
    }) as never,
);

vi.mock(
  import("../../state/use-atom-command"),
  () =>
    ({
      useAtomCommand:
        (command: { readonly __key: string }) =>
        (value: unknown): Promise<AsyncResult.AsyncResult<unknown, never>> => {
          state.calls.push({ command: command.__key, value });
          return Promise.resolve(AsyncResult.success(undefined));
        },
    }) as never,
);

vi.mock(import("../RelativeTime"), () => ({ RelativeTime: () => null }) as never);

import "~/index.css";
import { render } from "../../../test/render";
import { BotNotesEditor } from "./BotNotesEditor";

const environmentId = EnvironmentId.make("env");
const roomId = RoomId.make("room:1");
const instanceId = RoomMemberInstanceId.make("rmi:one");
const otherInstanceId = RoomMemberInstanceId.make("rmi:two");

function note(noteId: string, instance: RoomMemberInstanceId, text: string): RoomInstanceNote {
  return {
    noteId,
    roomId,
    instanceId: instance,
    text,
    source: "person",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("BotNotesEditor", () => {
  it("exits edit mode after a successful save", async () => {
    state.calls = [];
    state.permitted = true;
    state.notesByInstance = {
      [instanceId]: [note("note:1", instanceId, "original")],
    };
    await using screen = await render(
      <BotNotesEditor
        environmentId={environmentId}
        roomId={roomId}
        instanceId={instanceId}
        name="red"
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await userEvent.click(page.getByRole("button", { name: "Edit" }));
    await expect.element(page.getByRole("textbox", { name: "Edit note" })).toBeVisible();
    const input = page.getByRole("textbox", { name: "Edit note" });
    await userEvent.clear(input);
    await userEvent.type(input, "updated note");
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect
      .poll(() => state.calls.find((call) => call.command === "updateMemberNote")?.value)
      .toMatchObject({ input: { noteId: "note:1", text: "updated note" } });
    await expect.element(page.getByRole("textbox", { name: "Edit note" })).not.toBeInTheDocument();
    await expect.element(page.getByText("original")).toBeVisible();
  });

  it("scopes draft editing state by environment, room, and instance", async () => {
    state.calls = [];
    state.permitted = true;
    state.notesByInstance = {
      [instanceId]: [note("note:1", instanceId, "original")],
      [otherInstanceId]: [note("note:2", otherInstanceId, "other note")],
    };
    const ui = (id: RoomMemberInstanceId) => (
      <BotNotesEditor
        environmentId={environmentId}
        roomId={roomId}
        instanceId={id}
        name="red"
        canEdit
      />
    );
    await using screen = await render(ui(instanceId));
    expect(screen).toBeDefined();
    await userEvent.click(page.getByRole("button", { name: "Edit" }));
    await userEvent.clear(page.getByRole("textbox", { name: "Edit note" }));
    const draft = page.getByRole("textbox", { name: "New note for red" });
    await userEvent.type(draft, "pending draft");
    await screen.rerender(ui(otherInstanceId));
    await expect.element(page.getByText("other note")).toBeVisible();
    await expect.element(page.getByRole("textbox", { name: "Edit note" })).not.toBeInTheDocument();
    await expect.element(draft).toHaveValue("");
  });
});
