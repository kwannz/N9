// oxlint-disable n9code/no-mock-soup-in-tests -- 本切片要求验证组件在最小 query/command 原子替身下的布局、载荷与门控，隔离 WebSocket 运行时。
// 职责：验证房间目录权限切换、任意目录可移除与 0 目录空态。
// 边界：以最小 query/command 替身隔离 WebSocket 运行时。
import { EnvironmentId, ProjectId, type Room } from "@n9tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  projects: [] as ReadonlyArray<{ readonly id: ProjectId; readonly title: string }>,
  calls: [] as Array<{ readonly command: string; readonly value: unknown }>,
}));

vi.mock(
  import("../../state/shell"),
  () =>
    ({
      environmentSnapshotAtom: () => Atom.make({ projects: state.projects }),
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

vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      roomEnvironment: {
        addFolder: { __key: "addFolder", permissionAtom: () => Atom.make(true) },
        removeFolder: { __key: "removeFolder", permissionAtom: () => Atom.make(true) },
        setFolderAccess: { __key: "setFolderAccess", permissionAtom: () => Atom.make(true) },
      },
    }) as never,
);

import "~/index.css";
import { render } from "../../../test/render";
import { RoomFoldersSection } from "./RoomFoldersSection";

const environmentId = EnvironmentId.make("env");
const home = ProjectId.make("project:home");
const api = ProjectId.make("project:api");

function room(
  overrides: Partial<Pick<Room, "mountedFolders" | "isZeroFolder" | "hostThreadId">> = {},
): Pick<Room, "id" | "projectId" | "folders" | "mountedFolders" | "isZeroFolder"> & {
  readonly hostThreadId?: Room["hostThreadId"] | null;
} {
  return {
    id: "room:1" as Room["id"],
    projectId: home,
    folders: [home, api],
    mountedFolders: [
      {
        projectId: home,
        access: "read-only",
        mountedAt: "2026-01-01T00:00:00.000Z",
        sortOrder: 0,
      },
      {
        projectId: api,
        access: "read-write",
        mountedAt: "2026-01-01T00:00:00.000Z",
        sortOrder: 1,
      },
    ],
    isZeroFolder: false,
    hostThreadId: null,
    ...overrides,
  };
}

describe("RoomFoldersSection", () => {
  it("removes any mounted folder including the last one and switches access", async () => {
    state.projects = [
      { id: home, title: "Home app" },
      { id: api, title: "API" },
    ];
    state.calls = [];
    await using screen = await render(
      <RoomFoldersSection environmentId={environmentId} room={room()} canEdit />,
    );
    expect(screen).toBeDefined();
    await userEvent.click(page.getByRole("combobox", { name: "Folder access: Home app" }));
    await expect.element(page.getByRole("option", { name: "Read-write" })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: "Read-write" }));
    await expect
      .poll(() =>
        state.calls.find(
          (call) =>
            call.command === "setFolderAccess" &&
            (call.value as { readonly input?: { readonly projectId?: string } }).input
              ?.projectId === home,
        ),
      )
      .toBeDefined();

    await userEvent.click(page.getByRole("button", { name: "Remove folder: Home app" }));
    await expect
      .poll(() =>
        state.calls.find(
          (call) =>
            call.command === "removeFolder" &&
            (call.value as { readonly input?: { readonly projectId?: string } }).input
              ?.projectId === home,
        ),
      )
      .toBeDefined();
    expect(screen).toBeDefined();
    await userEvent.click(page.getByRole("button", { name: "Remove folder: API" }));
    await expect
      .poll(() => state.calls.filter((call) => call.command === "removeFolder"))
      .toHaveLength(2);
  });

  it("disables removing the host-bound home folder but removes other folders", async () => {
    state.projects = [
      { id: home, title: "Home app" },
      { id: api, title: "API" },
    ];
    state.calls = [];
    await using screen = await render(
      <RoomFoldersSection
        environmentId={environmentId}
        room={room({ hostThreadId: "thread:host" as Room["hostThreadId"] })}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    expect(page.getByRole("button", { name: "Remove folder: Home app" })).toBeDisabled();
    expect(page.getByRole("button", { name: "Remove folder: API" })).toBeEnabled();
    await userEvent.click(page.getByRole("button", { name: "Remove folder: API" }));
    await expect
      .poll(() =>
        state.calls.find(
          (call) =>
            call.command === "removeFolder" &&
            (call.value as { readonly input?: { readonly projectId?: string } }).input
              ?.projectId === api,
        ),
      )
      .toBeDefined();
  });

  it("shows the chat-only empty state and keeps Add folder available", async () => {
    state.projects = [
      { id: home, title: "Home app" },
      { id: api, title: "API" },
    ];
    state.calls = [];
    await using screen = await render(
      <RoomFoldersSection
        environmentId={environmentId}
        room={{
          id: "room:2" as Room["id"],
          projectId: ProjectId.make("__chat__"),
          folders: [],
          mountedFolders: [],
          isZeroFolder: true,
        }}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await expect
      .element(page.getByText("No folders mounted. This is a chat-only room."))
      .toBeVisible();
    await expect.element(page.getByRole("combobox", { name: "Add folder" })).toBeVisible();
  });

  it("toggles access for a single-folder room", async () => {
    state.projects = [{ id: home, title: "Home app" }];
    state.calls = [];
    await using screen = await render(
      <RoomFoldersSection
        environmentId={environmentId}
        room={{
          id: "room:3" as Room["id"],
          projectId: home,
          folders: [home],
          mountedFolders: [
            {
              projectId: home,
              access: "read-only",
              mountedAt: "2026-01-01T00:00:00.000Z",
              sortOrder: 0,
            },
          ],
          isZeroFolder: false,
        }}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await userEvent.click(page.getByRole("combobox", { name: "Folder access: Home app" }));
    await expect.element(page.getByRole("option", { name: "Read-write" })).toBeVisible();
  });
});
