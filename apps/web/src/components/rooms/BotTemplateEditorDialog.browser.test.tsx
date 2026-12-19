// oxlint-disable n9code/no-mock-soup-in-tests -- 本切片要求验证组件在最小 query/command 原子替身下的布局、载荷与门控，隔离 WebSocket 运行时。
// 职责：验证 BotTemplateEditorDialog 的 allowedTools 载荷与异步默认模型选择。
// 边界：以最小命令替身隔离 WebSocket 运行时。
import {
  BotTemplateId,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type BotTemplate,
} from "@n9tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const model = { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" };
const providerEntry = {
  instanceId: ProviderInstanceId.make("n9"),
  driverKind: ProviderDriverKind.make("n9"),
  displayName: "N9",
  enabled: true,
  isAvailable: true,
  models: [{ slug: "deepseek-chat", name: "DeepSeek Chat" }],
};

const template: BotTemplate = {
  templateId: BotTemplateId.make("tpl:reviewer"),
  name: "Reviewer",
  status: "active",
  headVersion: 2,
  spec: {
    persona: "Reviewer",
    defaultModel: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
    runtimeModeLimit: "approval-required",
    allowMcp: true,
    allowedTools: null,
    skills: [],
    seedNotes: [],
  },
  contentHash: "hash-2",
  source: { kind: "manual" },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  deletedAt: null,
};

const state = vi.hoisted(() => ({
  entries: [] as ReadonlyArray<unknown>,
  calls: [] as Array<{ readonly command: string; readonly value: unknown }>,
  canCreate: true,
  canUpdate: true,
}));

vi.mock(
  import("../../hooks/useSettings"),
  () =>
    ({
      useEnvironmentSettings: () => ({}),
    }) as never,
);

vi.mock(
  import("../../providerInstances"),
  () =>
    ({
      providerInstanceEntriesFor: () => state.entries,
    }) as never,
);

vi.mock(
  import("../../state/server"),
  () =>
    ({
      serverEnvironment: {
        providersValueAtom: () => Atom.make([]),
      },
    }) as never,
);

vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      botTemplateEnvironment: {
        create: {
          __key: "create",
          permissionAtom: () => Atom.make(state.canCreate),
        },
        update: {
          __key: "update",
          permissionAtom: () => Atom.make(state.canUpdate),
        },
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

import "~/index.css";
import { render } from "../../../test/render";
import { BotTemplateEditorDialog } from "./BotTemplateEditorDialog";

const environmentId = EnvironmentId.make("env");

describe("BotTemplateEditorDialog", () => {
  it("creates with blank allowedTools as null and auto-selects the first model", async () => {
    state.entries = [providerEntry];
    state.calls = [];
    state.canCreate = true;
    state.canUpdate = true;
    await using screen = await render(
      <BotTemplateEditorDialog environmentId={environmentId} template={null} onClose={() => {}} />,
    );
    expect(screen).toBeDefined();
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "Reviewer");
    await userEvent.click(page.getByRole("button", { name: "Save template" }));
    await expect
      .poll(() => state.calls[0]?.value)
      .toEqual({
        environmentId,
        input: {
          name: "Reviewer",
          spec: {
            persona: "",
            defaultModel: model,
            runtimeModeLimit: "approval-required",
            avatar: null,
            systemPrompt: null,
            specialty: null,
            allowMcp: true,
            allowedTools: null,
            skills: [],
            seedNotes: [],
          },
        },
      });
  });

  it("sends allowedTools as an array when non-empty", async () => {
    state.entries = [providerEntry];
    state.calls = [];
    await using screen = await render(
      <BotTemplateEditorDialog environmentId={environmentId} template={null} onClose={() => {}} />,
    );
    expect(screen).toBeDefined();
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "Reviewer");
    await userEvent.type(page.getByRole("textbox", { name: "Allowed tools" }), "read, search");
    await userEvent.click(page.getByRole("button", { name: "Save template" }));
    await expect
      .poll(() => state.calls[0]?.value)
      .toMatchObject({ input: { spec: { allowedTools: ["read", "search"] } } });
  });

  it("keeps null allowedTools when editing an existing template", async () => {
    state.entries = [providerEntry];
    state.calls = [];
    await using screen = await render(
      <BotTemplateEditorDialog
        environmentId={environmentId}
        template={template}
        onClose={() => {}}
      />,
    );
    expect(screen).toBeDefined();
    const name = page.getByRole("textbox", { name: "Name" });
    await userEvent.clear(name);
    await userEvent.type(name, "Reviewer Edited");
    await userEvent.click(page.getByRole("button", { name: "Save template" }));
    await expect
      .poll(() => state.calls[0]?.value)
      .toMatchObject({ input: { spec: { allowedTools: null } } });
  });

  it("enables save when async provider choices arrive", async () => {
    state.entries = [];
    state.calls = [];
    await using screen = await render(
      <BotTemplateEditorDialog environmentId={environmentId} template={null} onClose={() => {}} />,
    );
    expect(screen).toBeDefined();
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "Reviewer");
    const save = page.getByRole("button", { name: "Save template" });
    await expect.element(save).toBeDisabled();
    state.entries = [providerEntry];
    await screen.rerender(
      <BotTemplateEditorDialog environmentId={environmentId} template={null} onClose={() => {}} />,
    );
    await expect.element(save).toBeEnabled();
    await userEvent.click(save);
    await expect
      .poll(() => state.calls[0]?.value)
      .toMatchObject({ input: { spec: { allowedTools: null } } });
  });

  it("gates saving on the create permission", async () => {
    state.entries = [providerEntry];
    state.calls = [];
    state.canCreate = false;
    await using screen = await render(
      <BotTemplateEditorDialog environmentId={environmentId} template={null} onClose={() => {}} />,
    );
    expect(screen).toBeDefined();
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "Reviewer");
    await expect.element(page.getByRole("button", { name: "Save template" })).toBeDisabled();
    state.canCreate = true;
  });
});
