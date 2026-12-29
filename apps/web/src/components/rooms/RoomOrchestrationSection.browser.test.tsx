// 职责：验证 group_engine 编排配置的读取与保存载荷。
// 边界：以最小 command 替身隔离 WebSocket 运行时。
// oxlint-disable n9code/no-mock-soup-in-tests -- 本切片要求验证编排配置组件的保存载荷，隔离 WebSocket 运行时。
import { type ManagedPolicySummary } from "@n9tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  calls: [] as Array<{ readonly environmentId: string; readonly input: unknown }>,
  canUpdate: true,
  managedPolicy: undefined as ManagedPolicySummary | undefined,
  providers: [] as ReadonlyArray<unknown>,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom: AtomModule } = await import("effect/reactivity");
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providersValueAtom: () => AtomModule.make(state.providers),
    },
  } as never;
});

vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      roomEnvironment: {
        updateOrchestration: {
          __key: "updateOrchestration",
          permissionAtom: () => Atom.make(state.canUpdate),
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

vi.mock(
  import("../../state/managedPolicy"),
  () =>
    ({
      useManagedPolicy: () => state.managedPolicy,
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
    state.canUpdate = true;
    await using screen = await render(
      <RoomOrchestrationSection
        environmentId={environmentId}
        room={{
          id: roomId,
          replyPolicy: "mentions",
          handoffLimit: 8,
          projectBinding: "project",
        }}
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
    const save = page.getByRole("button", { name: "Save orchestration" });
    await expect.element(save).toBeEnabled();
    await userEvent.click(save);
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

  it("disables editing when the orchestration permission is missing", async () => {
    state.calls = [];
    state.canUpdate = false;
    await using screen = await render(
      <RoomOrchestrationSection
        environmentId={environmentId}
        room={{
          id: roomId,
          replyPolicy: "mentions",
          handoffLimit: 8,
          projectBinding: "project",
        }}
        members={[red as never]}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await expect.element(page.getByRole("combobox", { name: "Orchestration mode" })).toBeDisabled();
    await expect.element(page.getByRole("spinbutton", { name: "Handoff limit" })).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "Save orchestration" })).toBeDisabled();
    state.canUpdate = true;
  });

  it("blocks a removed moderator until an active member is selected", async () => {
    state.calls = [];
    state.canUpdate = true;
    const removedRoom = {
      id: roomId,
      replyPolicy: "mentions" as const,
      handoffLimit: 8,
      projectBinding: "project" as const,
      orchestration: {
        mode: "group_engine" as const,
        engineMode: "moderated" as const,
        moderatorInstanceId: "rmi:gone" as never,
        maxTurnsPerRound: 4,
      },
    };
    await using screen = await render(
      <RoomOrchestrationSection
        environmentId={environmentId}
        room={removedRoom}
        members={[red as never]}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await expect.element(page.getByText("Removed member")).toBeVisible();
    await expect.element(page.getByText("No moderator")).not.toBeInTheDocument();
    const maxTurns = page.getByRole("spinbutton", { name: "Max turns per round" });
    await userEvent.clear(maxTurns);
    await userEvent.type(maxTurns, "6");
    await expect.element(page.getByRole("button", { name: "Save orchestration" })).toBeDisabled();
    await userEvent.click(page.getByRole("combobox", { name: "Moderator" }));
    await expect.element(page.getByRole("option", { name: "red", exact: true })).toBeVisible();
    await expect.element(page.getByRole("option", { name: "red", exact: true })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: "red", exact: true }));
    await expect
      .element(page.getByRole("combobox", { name: "Moderator" }))
      .toHaveTextContent("red");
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

  it("clears the moderator when leaving moderated mode", async () => {
    state.calls = [];
    state.canUpdate = true;
    await using screen = await render(
      <RoomOrchestrationSection
        environmentId={environmentId}
        room={{
          id: roomId,
          replyPolicy: "mentions",
          handoffLimit: 8,
          projectBinding: "project",
          orchestration: {
            mode: "group_engine",
            engineMode: "moderated",
            moderatorInstanceId: "rmi:red" as never,
            maxTurnsPerRound: 4,
          },
        }}
        members={[red as never]}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await userEvent.click(page.getByRole("combobox", { name: "Engine mode" }));
    await userEvent.click(page.getByRole("option", { name: "Free form" }));
    await userEvent.click(page.getByRole("button", { name: "Save orchestration" }));
    await expect
      .poll(() => state.calls[0])
      .toEqual({
        environmentId,
        input: {
          roomId,
          orchestration: {
            mode: "group_engine",
            engineMode: "free_form",
            moderatorInstanceId: null,
            maxTurnsPerRound: 4,
          },
        },
      });
  });

  it("validates only active mode fields and clears draft after save", async () => {
    state.calls = [];
    state.canUpdate = true;
    await using screen = await render(
      <RoomOrchestrationSection
        environmentId={environmentId}
        room={{
          id: roomId,
          replyPolicy: "mentions",
          handoffLimit: 8,
          projectBinding: "project",
        }}
        members={[red as never]}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await userEvent.click(page.getByRole("combobox", { name: "Orchestration mode" }));
    await userEvent.click(page.getByRole("option", { name: "Group engine" }));
    const maxTurns = page.getByRole("spinbutton", { name: "Max turns per round" });
    await userEvent.clear(maxTurns);
    const save = page.getByRole("button", { name: "Save orchestration" });
    await expect.element(save).toBeDisabled();
    await userEvent.click(page.getByRole("combobox", { name: "Orchestration mode" }));
    await userEvent.click(page.getByRole("option", { name: "Router" }));
    await expect.element(save).toBeEnabled();
    await userEvent.click(save);
    await expect
      .poll(() => state.calls[0])
      .toEqual({
        environmentId,
        input: {
          roomId,
          orchestration: {
            mode: "router",
            replyPolicy: "mentions",
            handoffLimit: 8,
          },
        },
      });
    await expect.element(save).toBeDisabled();
  });

  it("rejects malformed handoff limits", async () => {
    state.calls = [];
    state.canUpdate = true;
    await using screen = await render(
      <RoomOrchestrationSection
        environmentId={environmentId}
        room={{
          id: roomId,
          replyPolicy: "mentions",
          handoffLimit: 8,
          projectBinding: "project",
        }}
        members={[red as never]}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    const handoff = page.getByRole("spinbutton", { name: "Handoff limit" });
    await userEvent.clear(handoff);
    await userEvent.type(handoff, "1.5");
    await expect.element(page.getByRole("button", { name: "Save orchestration" })).toBeDisabled();
  });

  it("clears dirty state after a successful router save", async () => {
    state.calls = [];
    state.canUpdate = true;
    await using screen = await render(
      <RoomOrchestrationSection
        environmentId={environmentId}
        room={{
          id: roomId,
          replyPolicy: "mentions",
          handoffLimit: 8,
          projectBinding: "project",
        }}
        members={[red as never]}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    const handoff = page.getByRole("spinbutton", { name: "Handoff limit" });
    await userEvent.clear(handoff);
    await userEvent.type(handoff, "12");
    const save = page.getByRole("button", { name: "Save orchestration" });
    await userEvent.click(save);
    await expect
      .poll(() => state.calls[0])
      .toEqual({
        environmentId,
        input: {
          roomId,
          orchestration: {
            mode: "router",
            replyPolicy: "mentions",
            handoffLimit: 12,
          },
        },
      });
    await expect.element(save).toBeDisabled();
  });

  it("disables orchestration editing and explains binding for a legacy room", async () => {
    state.calls = [];
    state.canUpdate = true;
    await using screen = await render(
      <RoomOrchestrationSection
        environmentId={environmentId}
        room={{
          id: roomId,
          replyPolicy: "mentions",
          handoffLimit: 8,
          projectBinding: "legacy",
        }}
        members={[red as never]}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await expect.element(page.getByText(/not bound to a project yet/)).toBeVisible();
    await expect.element(page.getByRole("combobox", { name: "Orchestration mode" })).toBeDisabled();
    await expect.element(page.getByRole("spinbutton", { name: "Handoff limit" })).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "Save orchestration" })).toBeDisabled();
  });

  it("saves a changed room permission ceiling through updateOrchestration", async () => {
    state.calls = [];
    state.canUpdate = true;
    await using screen = await render(
      <RoomOrchestrationSection
        environmentId={environmentId}
        room={{
          id: roomId,
          replyPolicy: "mentions",
          handoffLimit: 8,
          projectBinding: "project",
          runtimeModeCeiling: "full-access",
        }}
        members={[red as never]}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await userEvent.click(page.getByRole("combobox", { name: "Room permission ceiling" }));
    await expect.element(page.getByRole("option", { name: "Supervised" })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: "Supervised" }));
    await userEvent.click(page.getByRole("button", { name: "Save orchestration" }));
    await expect
      .poll(() => state.calls[0])
      .toEqual({
        environmentId,
        input: {
          roomId,
          orchestration: {
            mode: "router",
            replyPolicy: "mentions",
            handoffLimit: 8,
          },
          runtimeModeCeiling: "approval-required",
        },
      });
  });

  it("disables ceiling options denied by managed policy", async () => {
    state.calls = [];
    state.canUpdate = true;
    state.managedPolicy = {
      organization: "Acme",
      lockedSettings: [],
      limits: { maxRuntimeMode: "auto" },
    };
    await using screen = await render(
      <RoomOrchestrationSection
        environmentId={environmentId}
        room={{
          id: roomId,
          replyPolicy: "mentions",
          handoffLimit: 8,
          projectBinding: "project",
          runtimeModeCeiling: "auto",
        }}
        members={[red as never]}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await userEvent.click(page.getByRole("combobox", { name: "Room permission ceiling" }));
    const fullAccess = page.getByRole("option", { name: /Full access/ });
    await expect.element(fullAccess).toBeVisible();
    await expect.element(fullAccess).toBeDisabled();
    await expect.element(page.getByText("Acme limits threads to Auto.")).toBeVisible();
    state.managedPolicy = undefined;
  });

  it("allows selecting a Codex moderator cleanly and shows guidance for unsupported providers", async () => {
    state.calls = [];
    state.canUpdate = true;
    state.providers = [
      { instanceId: "codex", driver: "codex", displayName: "Codex" },
      { instanceId: "cursor", driver: "cursor", displayName: "Cursor" },
    ];
    const codexMember = {
      ...red,
      memberId: "rmi:codex" as never,
      instanceId: "rmi:codex" as never,
      name: "CodexLead",
      defaultModel: { instanceId: "codex" as never, model: "gpt-5.4" },
    };
    const cursorMember = {
      ...red,
      memberId: "rmi:cursor" as never,
      instanceId: "rmi:cursor" as never,
      name: "CursorBot",
      defaultModel: { instanceId: "cursor" as never, model: "cursor-fast" },
    };
    await using screen = await render(
      <RoomOrchestrationSection
        environmentId={environmentId}
        room={{
          id: roomId,
          replyPolicy: "mentions",
          handoffLimit: 8,
          projectBinding: "project",
          orchestration: {
            mode: "group_engine",
            engineMode: "moderated",
            moderatorInstanceId: "rmi:cursor" as never,
            maxTurnsPerRound: 4,
          },
        }}
        members={[cursorMember as never, codexMember as never]}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await expect
      .element(page.getByText(/does not support isolated Coordinator-led mode/i))
      .toBeVisible();

    await userEvent.click(page.getByRole("combobox", { name: "Moderator" }));
    await expect.element(page.getByRole("option", { name: "CodexLead" })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: "CodexLead" }));
    await expect
      .element(page.getByText(/does not support isolated Coordinator-led mode/i))
      .not.toBeInTheDocument();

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
            moderatorInstanceId: "rmi:codex",
            maxTurnsPerRound: 4,
          },
        },
      });
    state.providers = [];
  });
});
