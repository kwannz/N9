// oxlint-disable n9code/no-mock-soup-in-tests -- 本切片要求验证组件在最小 query/command 原子替身下的布局、载荷与门控，隔离 WebSocket 运行时。
// 职责：验证 BotTemplateEditorDialog 的 hidden 字段载荷、异步默认模型选择与权限门控。
// 边界：以最小命令替身隔离 WebSocket 运行时。
import {
  BotTemplateId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type BotTemplate,
} from "@n9tools/contracts";
import { AsyncResult } from "effect/reactivity";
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

vi.mock(import("./roomAtoms"), async () => {
  const { Atom: AtomModule } = await import("effect/reactivity");
  return {
    botTemplateEnvironment: {
      create: { __key: "create", permissionAtom: () => AtomModule.make(state.canCreate) },
      update: { __key: "update", permissionAtom: () => AtomModule.make(state.canUpdate) },
    },
  } as never;
});

vi.mock(
  import("../../hooks/useSettings"),
  () =>
    ({
      useEnvironmentSettings: () => DEFAULT_SERVER_SETTINGS,
    }) as never,
);

vi.mock(
  import("../../providerInstances"),
  () =>
    ({
      providerInstanceEntriesFor: () => state.entries,
      resolveProjectDefaultProviderModelSelection: () => null,
    }) as never,
);

vi.mock(
  import("../../state/managedPolicy"),
  () =>
    ({
      useManagedPolicy: () => undefined,
    }) as never,
);

vi.mock(import("../../state/server"), async () => {
  const { Atom: AtomModule } = await import("effect/reactivity");
  return { serverEnvironment: { providersValueAtom: () => AtomModule.make([]) } } as never;
});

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
  it("creates with blank hidden fields preserved and auto-selects the default model", async () => {
    state.entries = [
      {
        instanceId: ProviderInstanceId.make("n9"),
        driverKind: ProviderDriverKind.make("n9"),
        displayName: "N9",
        enabled: true,
        isAvailable: true,
        models: [{ slug: "deepseek-chat", name: "DeepSeek Chat" }],
      },
    ];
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

  it("preserves hidden avatar, allowed tools, and skills when editing a template", async () => {
    const hiddenTemplate: BotTemplate = {
      ...template,
      templateId: BotTemplateId.make("tpl:hidden"),
      name: "Hidden Reviewer",
      spec: {
        ...template.spec,
        avatar: "robot.png",
        allowedTools: ["read", "search"],
        skills: [{ name: "strict-review", content: "Review carefully", description: "Strict" }],
      },
    };
    state.entries = [providerEntry];
    state.calls = [];
    state.canCreate = true;
    state.canUpdate = true;
    await using screen = await render(
      <BotTemplateEditorDialog
        environmentId={environmentId}
        template={hiddenTemplate}
        onClose={() => {}}
      />,
    );
    expect(screen).toBeDefined();
    expect(page.getByRole("textbox", { name: "Avatar" }).elements()).toHaveLength(0);
    expect(page.getByRole("textbox", { name: "Allowed tools" }).elements()).toHaveLength(0);
    const name = page.getByRole("textbox", { name: "Name" });
    await userEvent.clear(name);
    await userEvent.type(name, "Reviewer Edited");
    await userEvent.click(page.getByRole("button", { name: "Save template" }));
    await expect
      .poll(() => state.calls[0]?.value)
      .toEqual({
        environmentId,
        input: {
          templateId: "tpl:hidden",
          expectedHeadVersion: 2,
          name: "Reviewer Edited",
          spec: {
            persona: "Reviewer",
            defaultModel: model,
            runtimeModeLimit: "approval-required",
            avatar: "robot.png",
            systemPrompt: null,
            specialty: null,
            allowMcp: true,
            allowedTools: ["read", "search"],
            skills: [{ name: "strict-review", content: "Review carefully", description: "Strict" }],
            seedNotes: [],
          },
        },
      });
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
    state.canUpdate = true;
    await using screen = await render(
      <BotTemplateEditorDialog environmentId={environmentId} template={null} onClose={() => {}} />,
    );
    expect(screen).toBeDefined();
    await userEvent.type(page.getByRole("textbox", { name: "Name" }), "Reviewer");
    await expect.element(page.getByRole("button", { name: "Save template" })).toBeDisabled();
    state.canCreate = true;
  });
});
