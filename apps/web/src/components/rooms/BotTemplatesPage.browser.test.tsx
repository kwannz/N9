// oxlint-disable n9code/no-mock-soup-in-tests -- 本切片要求验证组件在最小 query/command 原子替身下的布局、载荷与门控，隔离 WebSocket 运行时。
// 职责：验证独立 Bot Templates 管理页的列表、软删过滤、操作入口与软删载荷。
// 边界：以最小 hooks/component 替身隔离 WebSocket 运行时。
import {
  BotTemplateId,
  EnvironmentId,
  ProviderInstanceId,
  type BotTemplate,
  type BotTemplateSpec,
} from "@n9tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const model = { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" };
const spec: BotTemplateSpec = {
  persona: "Reviewer",
  defaultModel: model,
  runtimeModeLimit: "approval-required",
  allowMcp: true,
  allowedTools: null,
  skills: [],
  seedNotes: [],
};
const activeTemplate: BotTemplate = {
  templateId: BotTemplateId.make("tpl:reviewer"),
  name: "Reviewer",
  status: "active",
  headVersion: 2,
  spec,
  contentHash: "hash-2",
  source: { kind: "manual" },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  deletedAt: null,
};
const deletedTemplate: BotTemplate = {
  ...activeTemplate,
  templateId: BotTemplateId.make("tpl:old"),
  name: "Old reviewer",
  status: "deleted",
  deletedAt: "2026-01-02T00:00:00.000Z",
};

const state = vi.hoisted(() => ({
  templates: [] as ReadonlyArray<BotTemplate>,
  calls: [] as Array<{ readonly command: string; readonly value: unknown }>,
  search: {} as { readonly env?: string | undefined; readonly new?: string | undefined },
  canCreate: true,
}));

vi.mock(import("@tanstack/react-router"), async (original) => {
  const actual = await original<typeof import("@tanstack/react-router")>();
  return { ...actual, useNavigate: () => () => {}, useSearch: () => state.search } as never;
});

vi.mock(
  import("../../state/environments"),
  () =>
    ({
      useConnectedEnvironmentIds: () => ["env"],
      useEnvironments: () => ({ environments: [{ environmentId: "env", label: "Local" }] }),
      usePrimaryEnvironmentId: () => "env",
    }) as never,
);

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: { readonly __key?: string } | null) => ({
    data: atom?.__key === "templates" ? { templates: state.templates } : null,
    dataUpdatedAt: 0,
    error: null,
    failure: null,
    isPending: false,
    isSuccess: atom?.__key === "templates",
    refresh: () => {},
  })) as never,
}));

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

vi.mock(import("../../confirmDialog"), () => ({
  requestConfirmDialog: async () => true,
}));

vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      botTemplateEnvironment: {
        list: () => ({ __key: "templates" }),
        listVersions: () => ({ __key: "versions" }),
        create: { __key: "create", permissionAtom: () => Atom.make(state.canCreate) },
        update: { __key: "update", permissionAtom: () => Atom.make(true) },
        clone: { __key: "clone", permissionAtom: () => Atom.make(true) },
        remove: { __key: "remove", permissionAtom: () => Atom.make(true) },
        restore: { __key: "restore", permissionAtom: () => Atom.make(true) },
        importDirectory: { __key: "importDirectory", permissionAtom: () => Atom.make(true) },
        exportDirectory: { __key: "exportDirectory", permissionAtom: () => Atom.make(true) },
      },
    }) as never,
);

vi.mock(import("../WorkspacePageHeader"), () => ({
  WorkspacePageHeader: ({ children }: { readonly children?: unknown }) => (
    <header>{children as never}</header>
  ),
}));

vi.mock(import("../ui/sidebar"), () => ({
  SidebarInset: ({ children }: { readonly children?: unknown }) => <div>{children as never}</div>,
}));

import "~/index.css";
import { render } from "../../../test/render";
import { BotTemplatesPage } from "./BotTemplatesPage";

const environmentId = EnvironmentId.make("env");

describe("BotTemplatesPage", () => {
  it("lists active templates, reveals soft-deleted templates on demand, and wires actions", async () => {
    state.templates = [activeTemplate, deletedTemplate];
    state.calls = [];
    await using screen = await render(<BotTemplatesPage />);
    expect(screen).toBeDefined();
    await expect.element(page.getByText("Reviewer", { exact: true }).first()).toBeVisible();
    expect(page.getByText("Old reviewer", { exact: true }).elements()).toHaveLength(0);

    await userEvent.click(page.getByRole("checkbox", { name: "Show deleted" }));
    await expect.element(page.getByText("Old reviewer", { exact: true }).first()).toBeVisible();
    await expect.element(page.getByText("Deleted")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "New template" }));
    await expect
      .element(page.getByRole("dialog").getByText("New template", { exact: true }).first())
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: "Clone" }));
    await expect
      .element(page.getByRole("dialog").getByText("Clone template").first())
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: "Delete" }));
    await expect
      .poll(() => state.calls.find((call) => call.command === "remove")?.value)
      .toEqual({
        environmentId,
        input: { templateId: "tpl:reviewer", mode: "soft" },
      });
  });

  it("omits a blank clone version and rejects malformed versions without RPC", async () => {
    state.templates = [activeTemplate];
    state.calls = [];
    state.search = {};
    state.canCreate = true;
    await using screen = await render(<BotTemplatesPage />);
    expect(screen).toBeDefined();
    await userEvent.click(page.getByRole("button", { name: "Clone" }));
    const dialog = page.getByRole("dialog");
    await userEvent.clear(dialog.getByRole("textbox", { name: "Source version" }));
    await userEvent.click(dialog.getByRole("button", { name: "Clone" }));
    await expect
      .poll(() => state.calls.find((call) => call.command === "clone")?.value)
      .toEqual({
        environmentId,
        input: { sourceTemplateId: "tpl:reviewer", name: "Reviewer copy" },
      });

    await userEvent.click(page.getByRole("button", { name: "Clone" }));
    const invalid = page.getByRole("dialog");
    await userEvent.clear(invalid.getByRole("textbox", { name: "Source version" }));
    await userEvent.type(invalid.getByRole("textbox", { name: "Source version" }), "1e3");
    await expect.element(invalid.getByRole("button", { name: "Clone" })).toBeDisabled();
    expect(state.calls.filter((call) => call.command === "clone")).toHaveLength(1);
  });

  it("opens ?new=1 only when the create permission is granted", async () => {
    state.search = { new: "1" };
    state.canCreate = false;
    await using screen = await render(<BotTemplatesPage />);
    expect(screen).toBeDefined();
    expect(page.getByRole("dialog").elements()).toHaveLength(0);
    state.search = {};
    state.canCreate = true;
  });
});
