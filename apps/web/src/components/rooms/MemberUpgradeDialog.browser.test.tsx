// oxlint-disable n9code/no-mock-soup-in-tests -- 本切片要求验证组件在最小 query/command 原子替身下的布局、载荷与门控，隔离 WebSocket 运行时。
// 职责：验证成员实例手动三方升级 diff UI 与冲突裁决载荷。
// 边界：以最小 query/command 替身隔离 WebSocket 运行时。
import {
  BotTemplateId,
  EnvironmentId,
  ProviderInstanceId,
  RoomId,
  RoomMemberInstanceId,
  type BotTemplate,
  type BotTemplateSpec,
  type RoomMemberUpgradePreview,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import { Atom, AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const model = { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" };
const baseSpec: BotTemplateSpec = {
  persona: "old persona",
  defaultModel: model,
  runtimeModeLimit: "approval-required",
  allowMcp: true,
  allowedTools: null,
  skills: [],
  seedNotes: [],
};
const targetSpec: BotTemplateSpec = {
  ...baseSpec,
  persona: "new persona",
  allowMcp: false,
};
const template: BotTemplate = {
  templateId: BotTemplateId.make("tpl:reviewer"),
  name: "Reviewer",
  status: "active",
  headVersion: 2,
  spec: targetSpec,
  contentHash: "hash-2",
  source: { kind: "manual" },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  deletedAt: null,
};
const preview: RoomMemberUpgradePreview = {
  changedFields: ["persona", "allowMcp"],
  autoAppliedFields: ["allowMcp"],
  conflicts: [
    {
      field: "persona",
      baselineValue: "old persona",
      localOverrideValue: "my override",
      targetValue: "new persona",
    },
  ],
  willClampThreads: true,
  willRevokeMcp: true,
};

const state = vi.hoisted(() => ({
  calls: [] as Array<{ readonly command: string; readonly value: unknown }>,
  preview: null as RoomMemberUpgradePreview | null,
  upgradeFailure: null as string | null,
}));

vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      roomEnvironment: {
        previewMemberUpgrade: { __key: "previewMemberUpgrade" },
        upgradeMemberInstance: {
          __key: "upgradeMemberInstance",
          permissionAtom: () => Atom.make(true),
        },
      },
      botTemplateEnvironment: {
        getVersion: () => ({ __key: "version" }),
      },
    }) as never,
);

vi.mock(import("../../state/use-atom-command"), () => {
  const commands = new Map<
    string,
    (value: unknown) => Promise<AsyncResult.AsyncResult<unknown, unknown>>
  >();
  return {
    useAtomCommand: (command: { readonly __key: string }) => {
      let fn = commands.get(command.__key);
      if (fn === undefined) {
        fn = (value: unknown) => {
          state.calls.push({ command: command.__key, value });
          if (command.__key === "upgradeMemberInstance" && state.upgradeFailure !== null) {
            return Promise.resolve(
              AsyncResult.failure(Cause.fail(new Error(state.upgradeFailure) as never)),
            );
          }
          return Promise.resolve(
            AsyncResult.success(
              command.__key === "previewMemberUpgrade" ? state.preview : undefined,
            ),
          );
        };
        commands.set(command.__key, fn);
      }
      return fn;
    },
  } as never;
});

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: { readonly __key?: string } | null) => ({
    data: atom?.__key === "version" ? { spec: baseSpec } : null,
    dataUpdatedAt: 0,
    error: null,
    failure: null,
    isPending: false,
    isSuccess: atom?.__key === "version",
    refresh: () => {},
  })) as never,
}));

import "~/index.css";
import { render } from "../../../test/render";
import { MemberUpgradeDialog } from "./MemberUpgradeDialog";

const environmentId = EnvironmentId.make("env");
const roomId = RoomId.make("room:1");
const instanceId = RoomMemberInstanceId.make("rmi:member");
const otherInstanceId = RoomMemberInstanceId.make("rmi:other");

describe("MemberUpgradeDialog", () => {
  it("shows the field-by-field diff, warnings, and requires conflict resolutions", async () => {
    state.calls = [];
    state.preview = preview;
    state.upgradeFailure = null;
    await using screen = await render(
      <MemberUpgradeDialog
        environmentId={environmentId}
        roomId={roomId}
        instanceId={instanceId}
        memberName="red"
        pinnedVersion={1}
        template={template}
        open
        onOpenChange={() => {}}
        canUpgrade
      />,
    );
    expect(screen).toBeDefined();
    await expect
      .poll(() => state.calls.find((call) => call.command === "previewMemberUpgrade")?.value)
      .toEqual({
        environmentId,
        input: { roomId, instanceId, targetVersion: 2 },
      });

    const personaField = document.querySelector('[data-upgrade-field="persona"]');
    await expect
      .element(page.getByRole("dialog").getByText("old persona → new persona"))
      .toBeVisible();
    expect(personaField).not.toBeNull();
    await expect
      .element(
        page.getByText(
          "Applying this upgrade will clamp active threads to a narrower runtime mode.",
        ),
      )
      .toBeVisible();
    await expect
      .element(page.getByText("Applying this upgrade will revoke MCP access for this member."))
      .toBeVisible();
    const apply = page.getByRole("button", { name: "Apply upgrade" });
    await expect.element(apply).toBeDisabled();
    await userEvent.click(personaField!.querySelector("input[type=radio]")!);
    await expect.element(apply).toBeEnabled();
    await userEvent.click(apply);
    await expect
      .poll(() => state.calls.find((call) => call.command === "upgradeMemberInstance")?.value)
      .toEqual({
        environmentId,
        input: {
          roomId,
          instanceId,
          targetVersion: 2,
          expectedPinnedVersion: 1,
          resolutions: [{ field: "persona", choice: "keep_local" }],
        },
      });
  });

  it("keeps the diff and conflict controls visible when apply fails", async () => {
    state.calls = [];
    state.preview = preview;
    state.upgradeFailure = "apply failed";
    await using screen = await render(
      <MemberUpgradeDialog
        environmentId={environmentId}
        roomId={roomId}
        instanceId={instanceId}
        memberName="red"
        pinnedVersion={1}
        template={template}
        open
        onOpenChange={() => {}}
        canUpgrade
      />,
    );
    expect(screen).toBeDefined();
    const personaField = document.querySelector('[data-upgrade-field="persona"]');
    const apply = page.getByRole("button", { name: "Apply upgrade" });
    await expect.element(apply).toBeDisabled();
    await userEvent.click(personaField!.querySelector("input[type=radio]")!);
    await expect.element(apply).toBeEnabled();
    await userEvent.click(apply);
    await expect.element(page.getByText("apply failed")).toBeVisible();
    await expect
      .element(page.getByRole("dialog").getByText("old persona → new persona"))
      .toBeVisible();
    expect(personaField!.querySelector("input[type=radio]")).not.toBeNull();
  });

  it("resets preview state when the member changes or the dialog is reopened", async () => {
    const renderDialog = (id: RoomMemberInstanceId, open: boolean) => (
      <MemberUpgradeDialog
        environmentId={environmentId}
        roomId={roomId}
        instanceId={id}
        memberName="red"
        pinnedVersion={1}
        template={template}
        open={open}
        onOpenChange={() => {}}
        canUpgrade
      />
    );
    state.calls = [];
    state.preview = preview;
    state.upgradeFailure = null;
    await using screen = await render(renderDialog(instanceId, true));
    expect(screen).toBeDefined();
    const personaField = document.querySelector('[data-upgrade-field="persona"]');
    const apply = page.getByRole("button", { name: "Apply upgrade" });
    await expect.element(apply).toBeDisabled();
    await userEvent.click(personaField!.querySelector("input[type=radio]")!);
    await expect.element(apply).toBeEnabled();

    state.calls = [];
    await screen.rerender(renderDialog(otherInstanceId, true));
    await expect
      .poll(() => state.calls.find((call) => call.command === "previewMemberUpgrade")?.value)
      .toEqual({
        environmentId,
        input: { roomId, instanceId: otherInstanceId, targetVersion: 2 },
      });
    await expect.element(apply).toBeDisabled();

    state.preview = preview;
    await screen.rerender(renderDialog(otherInstanceId, false));
    await screen.rerender(renderDialog(otherInstanceId, true));
    await expect
      .poll(() => state.calls.filter((call) => call.command === "previewMemberUpgrade"))
      .toHaveLength(2);
    await expect.element(apply).toBeDisabled();
  });
});
