// oxlint-disable n9code/no-mock-soup-in-tests -- 本切片要求以最小原子/命令替身验证成员编辑器 pinned baseline 展示，隔离 WebSocket 运行时。
// 职责：验证成员实例编辑器的 pinned baseline 默认模型摘要与继承标签不跟随模板 head 漂移。
// 边界：以最小原子/命令替身隔离 WebSocket 运行时，只渲染成员编辑器组件。
import {
  BotId,
  BotTemplateId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RoomId,
  RoomMemberId,
  RoomMemberInstanceId,
  ThreadId,
  type BotTemplate,
  type BotTemplateSpec,
  type ManagedPolicySummary,
  type RuntimeMode,
  type ServerProvider,
} from "@n9tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  providers: [] as ReadonlyArray<ServerProvider>,
  settings: null as unknown,
  projects: [] as ReadonlyArray<{
    readonly id: ProjectId;
    readonly title: string;
    readonly workspaceRoot?: string;
  }>,
  threads: [] as ReadonlyArray<{ readonly id: ThreadId; readonly runtimeMode: RuntimeMode }>,
  calls: [] as Array<{ readonly command: string; readonly value: unknown }>,
  managedPolicy: undefined as ManagedPolicySummary | undefined,
}));

vi.mock(
  import("../../state/shell"),
  () =>
    ({
      environmentSnapshotAtom: () =>
        Atom.make({ projects: state.projects, threads: state.threads }),
    }) as never,
);
vi.mock(
  import("../../hooks/useSettings"),
  () =>
    ({
      useEnvironmentSettings: () => state.settings,
    }) as never,
);
vi.mock(
  import("../../state/managedPolicy"),
  () =>
    ({
      useManagedPolicy: () => state.managedPolicy,
    }) as never,
);
vi.mock(import("../../state/server"), async () => {
  const { Atom: AtomModule } = await import("effect/reactivity");
  return {
    serverEnvironment: {
      providersValueAtom: () => AtomModule.make(state.providers),
    },
  } as never;
});
vi.mock(
  import("../../state/use-atom-command"),
  () =>
    ({
      useAtomCommand:
        (command: { readonly __key?: string }) =>
        (value: unknown): Promise<AsyncResult.AsyncResult<unknown, never>> => {
          state.calls.push({ command: command.__key ?? "unknown", value });
          return Promise.resolve(AsyncResult.success(undefined));
        },
    }) as never,
);
vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      roomEnvironment: {
        updateMemberInstance: {
          __key: "updateMemberInstance",
          permissionAtom: () => Atom.make(true),
        },
        upgradeMemberInstance: {
          __key: "upgradeMemberInstance",
          permissionAtom: () => Atom.make(true),
        },
        updateOrchestration: {
          __key: "updateOrchestration",
          permissionAtom: () => Atom.make(true),
        },
      },
      botTemplateEnvironment: {
        getVersion: () => ({ __key: "version" }),
      },
    }) as never,
);
vi.mock(
  import("./roomContextAtoms"),
  () =>
    ({
      roomContextEnvironment: {
        rotateMemberSession: {
          __key: "rotateMemberSession",
          permissionAtom: () => Atom.make(true),
        },
      },
    }) as never,
);

import "~/index.css";
import { render } from "../../../test/render";
import { MemberInstanceEditor } from "./MemberInstanceEditor";

const environmentId = EnvironmentId.make("env");
const roomId = RoomId.make("room:1");
const projectId = ProjectId.make("project:1");
const n9 = ProviderInstanceId.make("n9");
const pinnedModel = { instanceId: n9, model: "pinned-model" };
const headModel = { instanceId: n9, model: "head-model" };
const template: BotTemplate = {
  templateId: BotTemplateId.make("tpl:reviewer"),
  name: "Reviewer",
  status: "active",
  headVersion: 2,
  spec: {
    persona: "new head persona",
    defaultModel: headModel,
    runtimeModeLimit: "approval-required",
    allowMcp: true,
    skills: [],
    seedNotes: [],
  } satisfies BotTemplateSpec,
  contentHash: "hash-2",
  source: { kind: "manual" },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  deletedAt: null,
};
const room = {
  id: roomId,
  projectId,
  folders: [projectId],
  mountedFolders: [
    {
      projectId,
      access: "read-write" as const,
      mountedAt: "2026-01-01T00:00:00.000Z",
      sortOrder: 0,
    },
  ],
  isZeroFolder: false,
  projectBinding: "project" as const,
  replyPolicy: "mentions" as const,
  handoffLimit: 4,
};
const baseMember = {
  roomId,
  memberId: RoomMemberId.make("bot:red"),
  kind: "bot" as const,
  botId: BotId.make("bot-red"),
  instanceId: RoomMemberInstanceId.make("rmi:red"),
  templateId: template.templateId,
  pinnedVersion: 1,
  status: "active" as const,
  folderAccess: { kind: "all_mounted" as const },
  threadId: ThreadId.make("thread:bot"),
  name: "red",
  threads: [],
  joinedAt: "2026-01-01T00:00:00.000Z",
  defaultModel: pinnedModel,
  baselineDefaultModel: pinnedModel,
};

const setup = () => {
  state.projects = [{ id: projectId, title: "Home app", workspaceRoot: "/workspace/app" }];
  state.settings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      [n9]: { driver: ProviderDriverKind.make("n9"), enabled: true, config: {} },
    },
  };
  state.providers = [
    {
      instanceId: n9,
      driver: ProviderDriverKind.make("n9"),
      displayName: "N9",
      enabled: true,
      installed: true,
      status: "ready",
      availability: "available",
      auth: { status: "authenticated" },
      models: [
        { slug: "pinned-model", name: "Pinned Model", isCustom: false, capabilities: null },
        { slug: "head-model", name: "Head Model", isCustom: false, capabilities: null },
        {
          slug: "reasoned-model",
          name: "Reasoned Model",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select",
                options: [
                  { id: "low", label: "Low" },
                  { id: "high", label: "High" },
                ],
                currentValue: "low",
              },
            ],
          },
        },
      ],
      slashCommands: [],
      skills: [],
    } as unknown as ServerProvider,
  ];
  state.calls = [];
  state.threads = [];
  state.managedPolicy = undefined;
};

describe("MemberInstanceEditor", () => {
  it("shows the pinned baseline model instead of the template head for an inheriting member", async () => {
    setup();
    await using screen = await render(
      <MemberInstanceEditor
        environmentId={environmentId}
        roomId={roomId}
        room={room}
        member={baseMember as never}
        template={template}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await expect
      .element(document.querySelector("[data-member-model-summary]") as HTMLElement)
      .toHaveTextContent("N9 · Pinned Model (n9)");
    await expect
      .element(page.getByRole("combobox", { name: "Default model" }))
      .toHaveTextContent("Template default · N9 · Pinned Model (n9)");
    expect(document.querySelector("[data-member-model-summary]")?.textContent).not.toContain(
      "Head Model",
    );
  });

  it("keeps the pinned baseline as the inherit choice while showing a local override", async () => {
    setup();
    const member = {
      ...baseMember,
      defaultModel: headModel,
      overrides: { defaultModel: { mode: "override" as const, value: headModel } },
    };
    await using screen = await render(
      <MemberInstanceEditor
        environmentId={environmentId}
        roomId={roomId}
        room={room}
        member={member as never}
        template={template}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await expect
      .element(document.querySelector("[data-member-model-summary]") as HTMLElement)
      .toHaveTextContent("N9 · Head Model (n9)");
    await userEvent.click(page.getByRole("combobox", { name: "Default model" }));
    await expect
      .element(page.getByRole("option", { name: "Template default · N9 · Pinned Model (n9)" }))
      .toBeVisible();
  });

  it("shows effective runtime mode and warns when the override exceeds the room ceiling", async () => {
    setup();
    const member = {
      ...baseMember,
      baselineRuntimeModeLimit: "approval-required" as const,
      overrides: {
        runtimeModeLimit: { mode: "override" as const, value: "full-access" as const },
      },
    };
    await using screen = await render(
      <MemberInstanceEditor
        environmentId={environmentId}
        roomId={roomId}
        room={{ ...room, runtimeModeCeiling: "approval-required" }}
        member={member as never}
        template={template}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await expect
      .element(document.querySelector("[data-member-effective-runtime-mode]") as HTMLElement)
      .toHaveTextContent("Effective permission: Supervised");
    await expect
      .element(document.querySelector("[data-member-runtime-mode-ceiling]") as HTMLElement)
      .toHaveTextContent("Limited by the room permission ceiling to Supervised.");
  });

  it("includes managed policy in the effective runtime mode hint", async () => {
    setup();
    state.managedPolicy = {
      organization: "Acme",
      lockedSettings: [],
      limits: { maxRuntimeMode: "auto" },
    };
    const member = {
      ...baseMember,
      baselineRuntimeModeLimit: "full-access" as const,
      overrides: {
        runtimeModeLimit: { mode: "override" as const, value: "full-access" as const },
      },
    };
    await using screen = await render(
      <MemberInstanceEditor
        environmentId={environmentId}
        roomId={roomId}
        room={{ ...room, runtimeModeCeiling: "full-access" }}
        member={member as never}
        template={template}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await expect
      .element(document.querySelector("[data-member-effective-runtime-mode]") as HTMLElement)
      .toHaveTextContent("Effective permission: Auto");
    await expect
      .element(document.querySelector("[data-member-runtime-mode-policy]") as HTMLElement)
      .toHaveTextContent("Acme limits threads to Auto.");
  });

  it("keeps effective permission supervised for read-only and zero-folder scratch members", async () => {
    setup();
    const member = {
      ...baseMember,
      baselineRuntimeModeLimit: "full-access" as const,
      folderAccess: {
        kind: "subset" as const,
        folders: [{ projectId, access: "read-only" as const }],
      },
    };
    await using screen = await render(
      <MemberInstanceEditor
        environmentId={environmentId}
        roomId={roomId}
        room={{
          ...room,
          runtimeModeCeiling: "full-access",
          mountedFolders: [
            {
              projectId,
              access: "read-only" as const,
              mountedAt: "2026-01-01T00:00:00.000Z",
              sortOrder: 0,
            },
          ],
        }}
        member={member as never}
        template={template}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await expect
      .element(document.querySelector("[data-member-effective-runtime-mode]") as HTMLElement)
      .toHaveTextContent("Effective permission: Supervised");
    await expect
      .element(document.querySelector("[data-member-runtime-mode-folder-limit]") as HTMLElement)
      .toHaveTextContent("Read-only folders and scratch threads stay at Supervised.");
  });

  it("keeps effective permission supervised for zero-folder scratch members", async () => {
    setup();
    const member = {
      ...baseMember,
      baselineRuntimeModeLimit: "full-access" as const,
      folderAccess: { kind: "none" as const },
    };
    await using screen = await render(
      <MemberInstanceEditor
        environmentId={environmentId}
        roomId={roomId}
        room={{
          ...room,
          runtimeModeCeiling: "full-access",
          isZeroFolder: true,
          folders: [],
          mountedFolders: [],
        }}
        member={member as never}
        template={template}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await expect
      .element(document.querySelector("[data-member-effective-runtime-mode]") as HTMLElement)
      .toHaveTextContent("Effective permission: Supervised");
    await expect
      .element(document.querySelector("[data-member-runtime-mode-folder-limit]") as HTMLElement)
      .toHaveTextContent("Read-only folders and scratch threads stay at Supervised.");
  });

  it("shows a host thread mode hint when the host thread caps the effective permission", async () => {
    setup();
    const member = {
      ...baseMember,
      baselineRuntimeModeLimit: "full-access" as const,
      overrides: {
        runtimeModeLimit: { mode: "override" as const, value: "full-access" as const },
      },
    };
    await using screen = await render(
      <MemberInstanceEditor
        environmentId={environmentId}
        roomId={roomId}
        room={{
          ...room,
          runtimeModeCeiling: "full-access",
          hostThreadRuntimeMode: "approval-required",
        }}
        member={member as never}
        template={template}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await expect
      .element(document.querySelector("[data-member-effective-runtime-mode]") as HTMLElement)
      .toHaveTextContent("Effective permission: Supervised");
    await expect
      .element(document.querySelector("[data-member-runtime-mode-host]") as HTMLElement)
      .toHaveTextContent("Limited by the host thread's runtime mode to Supervised.");
    expect(document.querySelector("[data-member-runtime-mode-ceiling]")).toBeNull();
    expect(document.querySelector("[data-member-runtime-mode-policy]")).toBeNull();
  });

  it("deduplicates tied room and managed policy ceiling hints", async () => {
    setup();
    state.managedPolicy = {
      organization: "Acme",
      lockedSettings: [],
      limits: { maxRuntimeMode: "auto" },
    };
    const member = {
      ...baseMember,
      baselineRuntimeModeLimit: "full-access" as const,
      overrides: {
        runtimeModeLimit: { mode: "override" as const, value: "full-access" as const },
      },
    };
    await using screen = await render(
      <MemberInstanceEditor
        environmentId={environmentId}
        roomId={roomId}
        room={{
          ...room,
          runtimeModeCeiling: "auto",
          hostThreadRuntimeMode: "auto",
        }}
        member={member as never}
        template={template}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await expect
      .element(document.querySelector("[data-member-runtime-mode-ceiling]") as HTMLElement)
      .toHaveTextContent("Limited by the room permission ceiling to Auto.");
    expect(document.querySelector("[data-member-runtime-mode-policy]")).toBeNull();
    expect(document.querySelector("[data-member-runtime-mode-host]")).toBeNull();
  });

  it("saves a changed reasoning level on the same model and shows it in the summary", async () => {
    setup();
    const reasonedModel = { instanceId: n9, model: "reasoned-model" };
    const member = {
      ...baseMember,
      defaultModel: reasonedModel,
      baselineDefaultModel: reasonedModel,
      overrides: {
        defaultModel: {
          mode: "override" as const,
          value: { ...reasonedModel, options: [{ id: "effort", value: "low" as const }] },
        },
      },
    };
    await using screen = await render(
      <MemberInstanceEditor
        environmentId={environmentId}
        roomId={roomId}
        room={room}
        member={member as never}
        template={template}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await expect
      .element(document.querySelector("[data-member-model-summary]") as HTMLElement)
      .toHaveTextContent("N9 · Reasoned Model (n9) · Low");
    await userEvent.click(page.getByRole("combobox", { name: "Reasoning level" }));
    await userEvent.click(page.getByRole("option", { name: "High" }));
    await expect
      .element(document.querySelector("[data-member-model-summary]") as HTMLElement)
      .toHaveTextContent("N9 · Reasoned Model (n9) · High");
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect
      .poll(() => state.calls[0])
      .toEqual({
        command: "updateMemberInstance",
        value: {
          environmentId,
          input: {
            roomId,
            instanceId: baseMember.instanceId,
            folderAccess: { kind: "all_mounted" },
            overrides: {
              defaultModel: {
                mode: "override",
                value: {
                  instanceId: n9,
                  model: "reasoned-model",
                  options: [{ id: "effort", value: "high" }],
                },
              },
            },
          },
        },
      });
  });
  it("shows the Bot effective default as inherit and clears a local override", async () => {
    setup();
    const botDefault = {
      instanceId: n9,
      model: "reasoned-model",
      options: [{ id: "effort", value: "high" as const }],
    };
    const member = {
      ...baseMember,
      sourceBotId: BotId.make("bot:scout"),
      origin: "bot_member" as const,
      defaultModel: { instanceId: n9, model: "head-model" },
      baselineDefaultModel: botDefault,
      overrides: {
        defaultModel: {
          mode: "override" as const,
          value: { instanceId: n9, model: "head-model" },
        },
      },
    };
    await using screen = await render(
      <MemberInstanceEditor
        environmentId={environmentId}
        roomId={roomId}
        room={room}
        member={member as never}
        template={template}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await userEvent.click(page.getByRole("combobox", { name: "Default model" }));
    const inheritOption = page.getByRole("option", {
      name: "Bot default · N9 · Reasoned Model (n9) · High",
    });
    await expect.element(inheritOption).toBeVisible();
    await userEvent.click(inheritOption);
    await expect
      .element(document.querySelector("[data-member-model-summary]") as HTMLElement)
      .toHaveTextContent("N9 · Reasoned Model (n9) · High");
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect
      .poll(() => state.calls[0])
      .toEqual({
        command: "updateMemberInstance",
        value: {
          environmentId,
          input: {
            roomId,
            instanceId: baseMember.instanceId,
            folderAccess: { kind: "all_mounted" },
            overrides: { defaultModel: { mode: "inherit" } },
          },
        },
      });
  });

  it("lifts the room's ceiling from the settings of the member it holds back", async () => {
    setup();
    const member = {
      ...baseMember,
      overrides: { runtimeModeLimit: { mode: "override" as const, value: "full-access" as const } },
    };
    await using screen = await render(
      <MemberInstanceEditor
        environmentId={environmentId}
        roomId={roomId}
        room={{ ...room, runtimeModeCeiling: "approval-required" }}
        member={member as never}
        template={template}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await userEvent.click(page.getByRole("button", { name: "Allow Full access in this room" }));
    expect(state.calls).toContainEqual({
      command: "updateOrchestration",
      value: {
        environmentId,
        input: {
          roomId,
          runtimeModeCeiling: "full-access",
        },
      },
    });
  });

  it("hides the room ceiling lift button for read-only folders, zero-folder scratch, and host-capped rooms", async () => {
    setup();
    const member = {
      ...baseMember,
      overrides: { runtimeModeLimit: { mode: "override" as const, value: "full-access" as const } },
    };
    {
      await using screen = await render(
        <MemberInstanceEditor
          environmentId={environmentId}
          roomId={roomId}
          room={{
            ...room,
            runtimeModeCeiling: "approval-required",
            mountedFolders: [
              {
                projectId,
                access: "read-only" as const,
                mountedAt: "2026-01-01T00:00:00.000Z",
                sortOrder: 0,
              },
            ],
          }}
          member={member as never}
          template={template}
          canEdit
        />,
      );
      expect(screen).toBeDefined();
      expect(page.getByRole("button", { name: /Allow .* in this room/ }).elements()).toHaveLength(
        0,
      );
    }
    {
      await using screen = await render(
        <MemberInstanceEditor
          environmentId={environmentId}
          roomId={roomId}
          room={{
            ...room,
            runtimeModeCeiling: "approval-required",
            isZeroFolder: true,
            folders: [],
            mountedFolders: [],
          }}
          member={member as never}
          template={template}
          canEdit
        />,
      );
      expect(screen).toBeDefined();
      expect(page.getByRole("button", { name: /Allow .* in this room/ }).elements()).toHaveLength(
        0,
      );
    }
    {
      await using screen = await render(
        <MemberInstanceEditor
          environmentId={environmentId}
          roomId={roomId}
          room={{
            ...room,
            runtimeModeCeiling: "approval-required",
            hostThreadRuntimeMode: "approval-required",
          }}
          member={member as never}
          template={template}
          canEdit
        />,
      );
      expect(screen).toBeDefined();
      expect(page.getByRole("button", { name: /Allow .* in this room/ }).elements()).toHaveLength(
        0,
      );
    }
    {
      await using screen = await render(
        <MemberInstanceEditor
          environmentId={environmentId}
          roomId={roomId}
          room={{
            ...room,
            runtimeModeCeiling: "approval-required",
            hostThreadRuntimeMode: "auto",
          }}
          member={member as never}
          template={template}
          canEdit
        />,
      );
      expect(screen).toBeDefined();
      await userEvent.click(page.getByRole("button", { name: "Allow Auto in this room" }));
      expect(state.calls).toContainEqual({
        command: "updateOrchestration",
        value: {
          environmentId,
          input: {
            roomId,
            runtimeModeCeiling: "auto",
          },
        },
      });
    }
  });

  it("shows sessionBehind when the thread lags effective permission and hides it on unsaved folderAccess edits", async () => {
    setup();
    state.threads = [{ id: baseMember.threadId, runtimeMode: "approval-required" }];
    const member = {
      ...baseMember,
      overrides: { runtimeModeLimit: { mode: "override" as const, value: "full-access" as const } },
    };
    await using screen = await render(
      <MemberInstanceEditor
        environmentId={environmentId}
        roomId={roomId}
        room={{ ...room, runtimeModeCeiling: "full-access" }}
        member={member as never}
        template={template}
        canEdit
      />,
    );
    expect(screen).toBeDefined();
    await expect
      .element(document.querySelector("[data-member-session-behind]") as HTMLElement)
      .toHaveTextContent(
        "This member's session still uses Supervised. It changes when its current work ends. If it was lowered by hand, raise it in the member session.",
      );

    await userEvent.click(page.getByRole("combobox", { name: "Folder access" }));
    await userEvent.click(page.getByRole("option", { name: "Selected folders" }));
    expect(document.querySelector("[data-member-session-behind]")).toBeNull();
  });
});
