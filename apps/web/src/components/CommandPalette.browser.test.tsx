import { EnvironmentId, ProjectId, ThreadId } from "@n9tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { LAST_USED_PROJECT_STORAGE_KEY } from "../hooks/useHandleNewThread";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import { makeThreadFixture } from "../test-fixtures";
import type { Project, Thread } from "../types";
import { CommandPalette } from "./CommandPalette";
import { closeBotCreateDialog, useBotCreateDialogRequest } from "./rooms/botCreateDialogStore";

const entities = vi.hoisted(() => ({
  projects: [] as ReadonlyArray<Project>,
  threads: [] as ReadonlyArray<Thread>,
  activeThread: undefined as Thread | undefined,
  handleNewThread: vi.fn(async () => undefined),
}));
const palette = vi.hoisted(() => ({
  canCreateBot: false,
  canCreateTemplate: false,
  primaryEnvironmentId: null as EnvironmentId | null,
}));
vi.mock("../state/environments", async (original) => {
  const actual = await original<typeof import("../state/environments")>();
  return {
    ...actual,
    usePrimaryEnvironmentId: () => palette.primaryEnvironmentId,
  } as never;
});
vi.mock("./rooms/roomAtoms", async (original) => {
  const actual = await original<typeof import("./rooms/roomAtoms")>();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    botEnvironment: {
      ...actual.botEnvironment,
      create: {
        ...actual.botEnvironment.create,
        permissionAtom: () => Atom.make(palette.canCreateBot),
      },
    },
    botTemplateEnvironment: {
      ...actual.botTemplateEnvironment,
      create: {
        ...actual.botTemplateEnvironment.create,
        permissionAtom: () => Atom.make(palette.canCreateTemplate),
      },
    },
  } as never;
});
vi.mock("../state/server", async (original) => {
  const actual = await original<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@n9tools/shared/keybindings");
  const { THREAD_JUMP_KEYBINDING_COMMANDS } = await import("@n9tools/contracts");
  // The default jump bindings are desktop-only; these hold in the browser too.
  const jumpBindings = compileResolvedKeybindingsConfig(
    THREAD_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
      key: `mod+${index + 1}`,
      command,
    })),
  );
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(jumpBindings) };
});
vi.mock("../hooks/useHandleNewThread", async (original) => {
  const actual = await original<typeof import("../hooks/useHandleNewThread")>();
  return {
    ...actual,
    useHandleNewThread: () => ({
      ...actual.useHandleNewThread(),
      activeThread: entities.activeThread,
      handleNewThread: entities.handleNewThread,
    }),
  };
});
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => entities.projects,
  useVisibleThreadShells: () => entities.threads,
}));

function setup(state: Partial<typeof entities> = {}) {
  // Earlier browser test files share this origin's localStorage; a remembered project
  // that is not listed here hides the default "New thread in <project>" row.
  removeLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY);
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  entities.projects = state.projects ?? [];
  entities.threads = state.threads ?? [];
  entities.activeThread = state.activeThread;
  entities.handleNewThread.mockClear();
  palette.canCreateBot = false;
  palette.canCreateTemplate = false;
  palette.primaryEnvironmentId = null;
  closeBotCreateDialog();
}

function makeProject(title: string): Project {
  return {
    id: ProjectId.make(title),
    environmentId: EnvironmentId.make("local"),
    title,
    workspaceRoot: `/work/${title}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("CommandPalette open intents", () => {
  it("opens a searched project's latest listed thread, not a newer subagent, delegated task, or parked thread", async () => {
    const environmentId = EnvironmentId.make("local");
    const projectId = ProjectId.make("acme");
    const parentId = ThreadId.make("parent");
    const delegatedId = ThreadId.make("delegated");
    setup({
      projects: [
        {
          id: projectId,
          environmentId,
          title: "Acme",
          workspaceRoot: "/work/acme",
          repositoryIdentity: null,
          defaultModelSelection: null,
          createdAt: "2026-03-01T00:00:00.000Z",
          updatedAt: "2026-03-01T00:00:00.000Z",
          scripts: [],
        },
      ],
      threads: [
        makeThreadFixture({
          id: parentId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-02T00:00:00.000Z",
        }),
        makeThreadFixture({
          id: ThreadId.make("subagent"),
          environmentId,
          projectId,
          updatedAt: "2026-03-03T00:00:00.000Z",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        }),
        makeThreadFixture({
          id: delegatedId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-04T00:00:00.000Z",
          delegatedFrom: {
            environmentId,
            threadId: parentId,
            title: "Parent",
          },
        }),
        makeThreadFixture({
          id: ThreadId.make("settled"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-05T00:00:00.000Z",
          settledOverride: "settled",
        }),
        makeThreadFixture({
          id: ThreadId.make("snoozed"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-06T00:00:00.000Z",
          snoozedUntil: "2999-01-01T00:00:00.000Z",
        }),
      ],
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "Acme" });
    await page.getByRole("option", { name: /Acme/ }).first().click();

    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/parent"));
  });

  it("numbers filtered New thread in... rows from 1 and jumps to them", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    setup({ projects: [makeProject("server"), makeProject("lima")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });
    await userEvent.fill(page.getByPlaceholder("Search..."), "li");
    await expect.element(page.getByRole("option", { name: /server/ })).not.toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: /lima/ })).toMatchTextContent("Ctrl1");
    await userEvent.keyboard("{Control>}1{/Control}");

    await vi.waitFor(() =>
      expect(entities.handleNewThread).toHaveBeenCalledWith({
        environmentId: EnvironmentId.make("local"),
        projectId: ProjectId.make("lima"),
      }),
    );
  });

  it("lets Shift+Home and Shift+End select text in the search input", async () => {
    setup({ projects: [makeProject("server"), makeProject("lima")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "lima" });
    const input = page.getByRole("combobox");
    await expect.element(input).toHaveValue("lima");
    await expect.element(page.getByRole("option", { name: /lima/ }).first()).toBeVisible();
    const element = input.element() as HTMLInputElement;
    element.setSelectionRange(4, 4);

    await userEvent.keyboard("{Shift>}{Home}{/Shift}");
    expect([element.selectionStart, element.selectionEnd]).toEqual([0, 4]);

    element.setSelectionRange(0, 0);
    await userEvent.keyboard("{Shift>}{End}{/Shift}");
    expect([element.selectionStart, element.selectionEnd]).toEqual([0, 4]);
  });

  it("shows the environment label on scratch threads without a project", async () => {
    const environmentId = EnvironmentId.make("remote");
    setup({
      projects: [],
      threads: [
        makeThreadFixture({
          id: ThreadId.make("scratch-thread"),
          environmentId,
          projectId: ProjectId.make("missing-scratch-project"),
          title: "Scratchpad investigation",
          branch: null,
        }),
      ],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "Scratchpad" });

    const option = page.getByRole("option", { name: /Scratchpad investigation/ });
    await expect.element(option).toBeVisible();
    await expect.element(option.getByText("Remote")).toBeVisible();
  });

  it("offers New Bot and Open bot templates actions under N9 Bots", async () => {
    setup();
    palette.primaryEnvironmentId = EnvironmentId.make("env:primary");
    palette.canCreateBot = true;
    palette.canCreateTemplate = true;
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "new bot" });
    await expect.element(page.getByText("New Bot")).toBeVisible();

    openCommandPalette({ query: "open bot templates" });
    await expect.element(page.getByRole("option", { name: /Open bot templates/ })).toBeVisible();

    openCommandPalette({ query: "new bot template" });
    await expect.element(page.getByRole("option", { name: /New bot template/ })).toBeVisible();
  });

  it("gates New bot template on the template create permission", async () => {
    setup();
    palette.primaryEnvironmentId = EnvironmentId.make("env:primary");
    palette.canCreateBot = true;
    palette.canCreateTemplate = false;
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({ query: "new bot template" });
    expect(page.getByRole("option", { name: /New bot template/ }).elements()).toHaveLength(0);

    palette.canCreateTemplate = true;
    await screen.unmount();
    await using second = await render(<CommandPalette>{null}</CommandPalette>);
    const navigate = vi.spyOn(second.router!, "navigate").mockResolvedValue(undefined);
    openCommandPalette({ query: "new bot template" });
    await expect.element(page.getByRole("option", { name: /New bot template/ })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: /New bot template/ }));
    await vi.waitFor(() =>
      expect(navigate).toHaveBeenCalledWith({
        to: "/bot-templates",
        search: { env: EnvironmentId.make("env:primary"), new: "1" },
      }),
    );
  });

  it("gates New Bot on the primary environment's create permission", async () => {
    setup();
    palette.primaryEnvironmentId = EnvironmentId.make("env:primary");
    palette.canCreateBot = false;
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({ query: "new bot" });
    await expect.element(page.getByText("New Bot")).toBeVisible();
    expect(page.getByRole("option", { name: /New Bot/ }).elements()).toHaveLength(0);
    await userEvent.keyboard("{Enter}");
    expect(useBotCreateDialogRequest.getState().request).toBeNull();

    palette.canCreateBot = true;
    await screen.unmount();
    await using _second = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({ query: "new bot" });
    await expect.element(page.getByRole("option", { name: /New Bot/ })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: /New Bot/ }));
    expect(useBotCreateDialogRequest.getState().request).toMatchObject({
      environmentId: "env:primary",
    });
    closeBotCreateDialog();
  });
});
