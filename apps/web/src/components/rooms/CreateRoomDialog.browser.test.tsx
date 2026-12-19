// oxlint-disable n9code/no-mock-soup-in-tests -- 本切片要求验证组件在最小 query/command 原子替身下的布局、载荷与门控，隔离 WebSocket 运行时。
// 职责：验证 CreateRoomDialog 的 0/1/N 目录选择、每目录权限切换与不暴露兼容 projectId。
// 边界：以最小 query/command 替身隔离 WebSocket 运行时。
import { EnvironmentId, ProjectId } from "@n9tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  projects: [] as ReadonlyArray<{ readonly id: ProjectId; readonly title: string }>,
  calls: [] as Array<{ readonly environmentId: string; readonly input: unknown }>,
}));

vi.mock(
  import("../../state/shell"),
  () => ({ environmentSnapshotAtom: () => Atom.make({ projects: state.projects }) }) as never,
);

vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      roomEnvironment: {
        create: { __key: "createRoom", permissionAtom: () => Atom.make(true) } as never,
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
          return Promise.resolve(AsyncResult.success({ room: { id: "room:new" } } as never));
        },
    }) as never,
);

import "~/index.css";
import { render } from "../../../test/render";
import { CreateRoomDialog } from "./CreateRoomDialog";

const environmentId = EnvironmentId.make("env");
const home = ProjectId.make("project:home");
const api = ProjectId.make("project:api");

function setup() {
  state.projects = [
    { id: home, title: "Home app" },
    { id: api, title: "API" },
  ];
  state.calls = [];
}

describe("CreateRoomDialog folders", () => {
  it("defaults to a 0-folder chat room without falling back to projects[0]", async () => {
    setup();
    const onCreated = vi.fn();
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={onCreated}
      />,
    );
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "ops room");
    await userEvent.click(page.getByRole("button", { name: "Create room" }));
    await expect
      .poll(() => state.calls[0])
      .toMatchObject({
        input: {
          name: "ops room",
          mountedFolders: [],
          replyPolicy: "mentions",
          handoffLimit: 8,
        },
      });
    expect("projectId" in (state.calls[0]!.input as object)).toBe(false);
    expect(onCreated).toHaveBeenCalledWith("room:new");
  });

  it("allows one read-only and N folders with per-folder access", async () => {
    setup();
    const onCreated = vi.fn();
    await using _screen = await render(
      <CreateRoomDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        onCreated={onCreated}
      />,
    );
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "delivery");
    await userEvent.click(page.getByRole("checkbox", { name: "Home app" }));
    await userEvent.click(page.getByRole("checkbox", { name: "API" }));
    await userEvent.click(page.getByRole("combobox", { name: "Folder access: Home app" }));
    await expect.element(page.getByRole("option", { name: "Read-only" })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: "Read-only" }));
    await userEvent.click(page.getByRole("button", { name: "Create room" }));
    await expect.poll(() => state.calls.length).toBe(1);
    expect(state.calls[0]).toEqual({
      environmentId,
      input: {
        name: "delivery",
        mountedFolders: [
          { projectId: home, access: "read-only" },
          { projectId: api, access: "read-write" },
        ],
        replyPolicy: "mentions",
        handoffLimit: 8,
      },
    });
    expect(onCreated).toHaveBeenCalledWith("room:new");
  });
});
