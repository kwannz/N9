// oxlint-disable n9code/no-mock-soup-in-tests -- 本切片要求验证组件在最小 query/command 原子替身下的布局、载荷与门控，隔离 WebSocket 运行时。
// 职责：验证绑定房间的单项目/访问权限切换、legacy 房间只读提示与绑定项目对话框。
// 边界：以最小 query/command 替身隔离 WebSocket 运行时。
import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ProjectId, type Room } from "@n9tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  projects: [] as ReadonlyArray<{
    readonly id: ProjectId;
    readonly title: string;
    readonly workspaceRoot?: string;
    readonly archivedAt?: string | null;
  }>,
  calls: [] as Array<{ readonly command: string; readonly value: unknown }>,
  bindFailure: null as string | null,
  bindFailureCode: null as string | null,
  stopFailure: null as string | null,
  stopFailureCode: null as string | null,
  canBind: true,
  config: null as unknown,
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
          if (command.__key === "stop" && state.stopFailure !== null) {
            const failure =
              state.stopFailureCode === null
                ? new Error(state.stopFailure)
                : Object.assign(new Error(state.stopFailure), { code: state.stopFailureCode });
            return Promise.resolve(AsyncResult.failure(Cause.fail(failure as never)));
          }
          if (command.__key === "bindProject" && state.bindFailure !== null) {
            const failure =
              state.bindFailureCode === null
                ? new Error(state.bindFailure)
                : Object.assign(new Error(state.bindFailure), { code: state.bindFailureCode });
            return Promise.resolve(AsyncResult.failure(Cause.fail(failure as never)));
          }
          return Promise.resolve(AsyncResult.success({ room: { id: "room-new" } } as never));
        },
    }) as never,
);

vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      roomEnvironment: {
        setFolderAccess: { __key: "setFolderAccess", permissionAtom: () => Atom.make(true) },
        stop: { __key: "stop", permissionAtom: () => Atom.make(true) },
        bindProject: {
          __key: "bindProject",
          permissionAtom: () => Atom.make(state.canBind),
        },
      },
    }) as never,
);

vi.mock(
  import("../../hooks/useSettings"),
  () =>
    ({
      useEnvironmentSettings: () => DEFAULT_SERVER_SETTINGS,
    }) as never,
);

vi.mock(import("../../state/server"), async () => {
  const { Atom: AtomModule } = await import("effect/reactivity");
  return {
    serverEnvironment: {
      providersValueAtom: () => AtomModule.make([testProvider]),
      configValueAtom: () => AtomModule.make(state.config),
    },
  } as never;
});

import "~/index.css";
import { render } from "../../../test/render";
import { RoomFoldersSection } from "./RoomFoldersSection";

const environmentId = EnvironmentId.make("env");
const home = ProjectId.make("project:home");
const api = ProjectId.make("project:api");
const testProvider = {
  instanceId: "codex",
  driver: "claudeAgent",
  displayName: "N9",
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [{ slug: "deepseek-chat", name: "DeepSeek Chat", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
} as never;

function boundRoom(): Pick<
  Room,
  "id" | "projectId" | "folders" | "mountedFolders" | "isZeroFolder" | "projectBinding"
> & {
  readonly hostThreadId?: Room["hostThreadId"] | null;
} {
  return {
    id: "room:1" as Room["id"],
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
    projectBinding: "project",
    hostThreadId: "thread:host" as Room["hostThreadId"],
  };
}

function legacyRoom(paused = true): Pick<
  Room,
  "id" | "projectId" | "folders" | "mountedFolders" | "isZeroFolder" | "projectBinding"
> & {
  readonly hostThreadId?: Room["hostThreadId"] | null;
  readonly paused: boolean;
} {
  return {
    id: "room:legacy" as Room["id"],
    projectId: ProjectId.make("__chat__"),
    folders: [],
    mountedFolders: [],
    isZeroFolder: true,
    projectBinding: "legacy",
    hostThreadId: null,
    paused,
  };
}

describe("RoomFoldersSection", () => {
  it("shows the single bound project with an access switch and no add/remove controls", async () => {
    state.projects = [{ id: home, title: "Home app" }];
    state.calls = [];
    await using screen = await render(
      <RoomFoldersSection environmentId={environmentId} room={boundRoom()} canEdit />,
    );
    expect(screen).toBeDefined();
    await expect.element(page.getByText("Home app")).toBeVisible();
    expect(page.getByRole("button", { name: /Remove folder/ }).elements()).toHaveLength(0);
    expect(page.getByRole("combobox", { name: "Add folder" }).elements()).toHaveLength(0);
    expect(page.getByRole("button", { name: "Bind to project" }).elements()).toHaveLength(0);

    await userEvent.click(page.getByRole("combobox", { name: "Project access: Home app" }));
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
  });

  it("marks an archived bound project", async () => {
    state.projects = [{ id: home, title: "Home app", archivedAt: "2026-01-02T00:00:00.000Z" }];
    await using screen = await render(
      <RoomFoldersSection environmentId={environmentId} room={boundRoom()} canEdit />,
    );
    expect(screen).toBeDefined();
    await expect.element(page.getByText("Archived")).toBeVisible();
  });

  it("shows the legacy notice and binds a legacy room through the dialog", async () => {
    state.projects = [
      { id: home, title: "Home app" },
      { id: api, title: "API" },
    ];
    state.calls = [];
    state.bindFailure = null;
    state.bindFailureCode = null;
    await using screen = await render(
      <RoomFoldersSection environmentId={environmentId} room={legacyRoom()} canEdit />,
    );
    expect(screen).toBeDefined();
    await expect.element(page.getByText(/legacy room from the multi-folder era/)).toBeVisible();
    expect(page.getByRole("button", { name: /Remove folder/ }).elements()).toHaveLength(0);
    expect(page.getByRole("combobox", { name: "Add folder" }).elements()).toHaveLength(0);

    await userEvent.click(page.getByRole("button", { name: "Bind to project" }));
    await userEvent.click(page.getByRole("combobox", { name: "Project" }));
    await userEvent.click(page.getByRole("option", { name: "API" }));
    await userEvent.click(page.getByRole("combobox", { name: "Project access" }));
    await userEvent.click(page.getByRole("option", { name: "Read-only" }));
    await userEvent.click(page.getByRole("button", { name: "Bind project" }));
    await expect
      .poll(() => state.calls.find((call) => call.command === "bindProject"))
      .toEqual({
        command: "bindProject",
        value: {
          environmentId,
          input: {
            roomId: "room:legacy",
            projectId: api,
            access: "read-only",
          },
        },
      });
    expect(state.calls.map((call) => call.command)).toEqual(["bindProject"]);
  });

  it("disables binding when there are no active projects or the permission is missing", async () => {
    state.projects = [];
    state.canBind = true;
    await using screen = await render(
      <RoomFoldersSection environmentId={environmentId} room={legacyRoom()} canEdit />,
    );
    expect(screen).toBeDefined();
    expect(page.getByRole("button", { name: "Bind to project" })).toBeDisabled();
    await screen.unmount();
    state.projects = [{ id: home, title: "Home app" }];
    state.canBind = false;
    await using screen2 = await render(
      <RoomFoldersSection environmentId={environmentId} room={legacyRoom()} canEdit />,
    );
    expect(screen2).toBeDefined();
    expect(page.getByRole("button", { name: "Bind to project" })).toBeDisabled();
  });

  it("localizes a model failure from binding and keeps the dialog open", async () => {
    state.projects = [{ id: home, title: "Home app" }];
    state.canBind = true;
    state.bindFailure = "Choose a default model in Settings before creating a room in this folder.";
    state.bindFailureCode = "default_model_missing";
    state.calls = [];
    await using screen = await render(
      <RoomFoldersSection environmentId={environmentId} room={legacyRoom()} canEdit />,
    );
    expect(screen).toBeDefined();
    await userEvent.click(page.getByRole("button", { name: "Bind to project" }));
    await userEvent.click(page.getByRole("button", { name: "Bind project" }));
    await expect.element(page.getByText(/Choose a default model in Settings/)).toBeVisible();
  });

  it("filters scratch projects and preserves an existing read-only mount access", async () => {
    state.projects = [
      { id: home, title: "Home app", workspaceRoot: "/repo/home" },
      { id: api, title: "No project", workspaceRoot: "/scratch" },
    ];
    state.config = { scratchWorkspaceRoot: "/scratch" } as never;
    state.canBind = true;
    state.bindFailure = null;
    state.bindFailureCode = null;
    state.calls = [];
    const room = {
      ...legacyRoom(),
      projectId: home,
      folders: [home],
      isZeroFolder: false,
      mountedFolders: [
        {
          projectId: home,
          access: "read-only" as const,
          mountedAt: "2026-01-01T00:00:00.000Z",
          sortOrder: 0,
        },
      ],
    };
    await using _screen = await render(
      <RoomFoldersSection environmentId={environmentId} room={room} canEdit />,
    );
    await userEvent.click(page.getByRole("button", { name: "Bind to project" }));
    await userEvent.click(page.getByRole("combobox", { name: "Project" }));
    await expect.element(page.getByRole("option", { name: "Home app" })).toBeVisible();
    expect(page.getByRole("option", { name: "No project" }).elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("option", { name: "Home app" }));
    await expect
      .element(page.getByRole("combobox", { name: "Project access" }))
      .toHaveTextContent("Read-only");
    await userEvent.click(page.getByRole("button", { name: "Bind project" }));
    await expect
      .poll(() => state.calls.find((call) => call.command === "bindProject"))
      .toEqual({
        command: "bindProject",
        value: {
          environmentId,
          input: { roomId: "room:legacy", projectId: home, access: "read-only" },
        },
      });
  });

  it("stops a running legacy room before binding it to a project", async () => {
    state.projects = [{ id: home, title: "Home app" }];
    state.canBind = true;
    state.bindFailure = null;
    state.bindFailureCode = null;
    state.stopFailure = null;
    state.stopFailureCode = null;
    state.calls = [];
    await using _screen = await render(
      <RoomFoldersSection environmentId={environmentId} room={legacyRoom(false)} canEdit />,
    );
    await userEvent.click(page.getByRole("button", { name: "Bind to project" }));
    await expect
      .element(page.getByText("This room is running. Binding stops it first."))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Stop and bind" }));
    await expect
      .poll(() => state.calls)
      .toEqual([
        {
          command: "stop",
          value: { environmentId, input: { roomId: "room:legacy" } },
        },
        {
          command: "bindProject",
          value: {
            environmentId,
            input: { roomId: "room:legacy", projectId: home, access: "read-write" },
          },
        },
      ]);
  });

  it("aborts binding and shows why when stopping the room fails", async () => {
    state.projects = [{ id: home, title: "Home app" }];
    state.canBind = true;
    state.bindFailure = null;
    state.bindFailureCode = null;
    state.stopFailure = "The room could not be stopped.";
    state.stopFailureCode = null;
    state.calls = [];
    await using _screen = await render(
      <RoomFoldersSection environmentId={environmentId} room={legacyRoom(false)} canEdit />,
    );
    await userEvent.click(page.getByRole("button", { name: "Bind to project" }));
    await userEvent.click(page.getByRole("button", { name: "Stop and bind" }));
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("The room could not be stopped.");
    expect(state.calls.map((call) => call.command)).toEqual(["stop"]);
  });

  it("binds an already stopped legacy room without calling stop", async () => {
    state.projects = [{ id: home, title: "Home app" }];
    state.canBind = true;
    state.bindFailure = null;
    state.bindFailureCode = null;
    state.stopFailure = null;
    state.stopFailureCode = null;
    state.calls = [];
    await using _screen = await render(
      <RoomFoldersSection environmentId={environmentId} room={legacyRoom(true)} canEdit />,
    );
    await userEvent.click(page.getByRole("button", { name: "Bind to project" }));
    await userEvent.click(page.getByRole("button", { name: "Bind project" }));
    await expect.poll(() => state.calls.map((call) => call.command)).toEqual(["bindProject"]);
  });
});
