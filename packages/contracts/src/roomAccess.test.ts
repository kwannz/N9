import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  mcpClientScopes,
} from "./auth.ts";
import { IsoDateTime, NonNegativeInt, ProjectId } from "./baseSchemas.ts";
import {
  BOT_TEMPLATE_WS_METHODS,
  BotTemplateId,
  BotTemplateSpec,
  botTemplateSpecContentHash,
} from "./botTemplate.ts";
import { BOT_WS_METHODS } from "./bot.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import {
  ROOM_ACTIONS,
  effectiveInstanceFolders,
  effectiveInstanceFoldersForBoundProject,
  memberFolderAccessIncludesProject,
  type RoomFolderMount,
} from "./roomAccess.ts";

const decodeBotTemplateId = Schema.decodeUnknownSync(BotTemplateId);
const decodeBotTemplateSpec = Schema.decodeSync(BotTemplateSpec);

describe("roomAccess and BotTemplate contracts", () => {
  const projectA = ProjectId.make("proj-a");
  const projectB = ProjectId.make("proj-b");
  const projectC = ProjectId.make("proj-c");

  const mounts: ReadonlyArray<RoomFolderMount> = [
    {
      projectId: projectA,
      access: "read-write",
      mountedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
      sortOrder: NonNegativeInt.make(0),
    },
    {
      projectId: projectB,
      access: "read-only",
      mountedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
      sortOrder: NonNegativeInt.make(1),
    },
  ];

  it("computes effectiveInstanceFolders without ever widening access or granting unmounted folders", () => {
    expect(effectiveInstanceFolders(mounts, { kind: "none" })).toEqual([]);
    expect(effectiveInstanceFolders(mounts, { kind: "all_mounted" })).toEqual([
      { projectId: projectA, access: "read-write" },
      { projectId: projectB, access: "read-only" },
    ]);
    expect(
      effectiveInstanceFolders(mounts, {
        kind: "subset",
        folders: [
          { projectId: projectA, access: "read-only" },
          { projectId: projectB, access: "read-write" },
          { projectId: projectC, access: "read-write" },
        ],
      }),
    ).toEqual([
      { projectId: projectA, access: "read-only" },
      { projectId: projectB, access: "read-only" },
    ]);
  });

  it("keeps a bound room's project in effective folders and reports grant inclusion", () => {
    expect(memberFolderAccessIncludesProject({ kind: "all_mounted" }, projectA)).toBe(true);
    expect(memberFolderAccessIncludesProject({ kind: "none" }, projectA)).toBe(false);
    expect(
      memberFolderAccessIncludesProject(
        { kind: "subset", folders: [{ projectId: projectA, access: "read-only" }] },
        projectA,
      ),
    ).toBe(true);
    expect(
      memberFolderAccessIncludesProject(
        { kind: "subset", folders: [{ projectId: projectB, access: "read-write" }] },
        projectA,
      ),
    ).toBe(false);

    expect(effectiveInstanceFoldersForBoundProject(mounts, { kind: "none" }, projectA)).toEqual([
      { projectId: projectA, access: "read-write" },
    ]);
    expect(
      effectiveInstanceFoldersForBoundProject(
        mounts,
        { kind: "none" },
        "project:missing" as typeof projectA,
      ),
    ).toEqual([]);
    expect(
      effectiveInstanceFoldersForBoundProject(
        mounts,
        {
          kind: "subset",
          folders: [{ projectId: projectA, access: "read-only" }],
        },
        projectA,
      ),
    ).toEqual([{ projectId: projectA, access: "read-only" }]);
    expect(ROOM_ACTIONS["rooms.bindProject"].requiredScopes).toEqual([AuthProvidersManageScope]);
    expect(ROOM_ACTIONS["rooms.bindProject"].allowBotCaller).toBe(false);
    expect(clientRpcRequiredScopes("rooms.bindProject", {})).toEqual([AuthProvidersManageScope]);
  });

  it("enforces ROOM_ACTIONS scopes and blocks bot callers on all botTemplates.* actions", () => {
    expect(ROOM_ACTIONS[BOT_TEMPLATE_WS_METHODS.botTemplatesList].requiredScopes).toEqual([
      AuthOrchestrationReadScope,
    ]);
    expect(ROOM_ACTIONS[BOT_TEMPLATE_WS_METHODS.botTemplatesCreate].requiredScopes).toEqual([
      AuthProvidersManageScope,
    ]);
    expect(
      ROOM_ACTIONS[BOT_TEMPLATE_WS_METHODS.botTemplatesImportDirectory].requiredScopes,
    ).toEqual([AuthProvidersManageScope, AuthFilesystemReadScope]);
    expect(
      ROOM_ACTIONS[BOT_TEMPLATE_WS_METHODS.botTemplatesExportDirectory].requiredScopes,
    ).toEqual([AuthProvidersManageScope, AuthFilesystemWriteScope]);

    expect(
      clientRpcRequiredScopes(BOT_TEMPLATE_WS_METHODS.botTemplatesImportDirectory, undefined),
    ).toEqual([AuthProvidersManageScope, AuthFilesystemReadScope]);
    expect(
      clientRpcRequiredScopes(BOT_TEMPLATE_WS_METHODS.botTemplatesExportDirectory, undefined),
    ).toEqual([AuthProvidersManageScope, AuthFilesystemWriteScope]);

    for (const method of Object.values(BOT_TEMPLATE_WS_METHODS)) {
      expect(ROOM_ACTIONS[method].allowBotCaller).toBe(false);
    }

    // providers:manage must remain absent from every MCP client scope tier.
    for (const tier of ["read-only", "auto", "full-access"] as const) {
      expect(mcpClientScopes(tier)).not.toContain(AuthProvidersManageScope);
    }
  });

  it("validates BotTemplateId prefix and canonicalizes BotTemplateSpec hashes", () => {
    expect(decodeBotTemplateId("tpl:1234")).toBe("tpl:1234");
    expect(() => decodeBotTemplateId("bot:1234")).toThrow();

    const spec = decodeBotTemplateSpec({
      persona: "Code reviewer",
      defaultModel: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
      runtimeModeLimit: "approval-required",
    });
    expect(spec.allowMcp).toBe(true);
    expect(spec.skills).toEqual([]);
    expect(spec.seedNotes).toEqual([]);
    expect(botTemplateSpecContentHash(spec)).toMatch(/^[0-9a-f]{16}$/u);
  });

  it("declares bots.* RPC scopes and blocks bot callers", () => {
    expect(ROOM_ACTIONS[BOT_WS_METHODS.botsList].requiredScopes).toEqual([
      AuthOrchestrationReadScope,
    ]);
    expect(ROOM_ACTIONS[BOT_WS_METHODS.botsCreate].requiredScopes).toEqual([
      AuthProvidersManageScope,
    ]);
    expect(ROOM_ACTIONS[BOT_WS_METHODS.botsAddNote].requiredScopes).toEqual([
      AuthOrchestrationOperateScope,
    ]);
    expect(ROOM_ACTIONS[BOT_WS_METHODS.botsUpdateNote].requiredScopes).toEqual([
      AuthOrchestrationOperateScope,
    ]);
    expect(ROOM_ACTIONS[BOT_WS_METHODS.botsPreviewUpgrade].requiredScopes).toEqual([
      AuthOrchestrationReadScope,
    ]);
    expect(ROOM_ACTIONS["rooms.addBotMember"].requiredScopes).toEqual([AuthProvidersManageScope]);
    expect(ROOM_ACTIONS["rooms.wakeMember"].requiredScopes).toEqual([
      AuthOrchestrationOperateScope,
    ]);
    expect(ROOM_ACTIONS["rooms.wakeMember"].allowBotCaller).toBe(false);
    const methods: ReadonlyArray<keyof typeof ROOM_ACTIONS> = [
      ...Object.values(BOT_WS_METHODS),
      "rooms.addBotMember",
    ];
    for (const method of methods) {
      expect(ROOM_ACTIONS[method].allowBotCaller).toBe(false);
    }
    expect(clientRpcRequiredScopes(BOT_WS_METHODS.botsCreate, undefined)).toEqual([
      AuthProvidersManageScope,
    ]);
    expect(ROOM_ACTIONS[BOT_WS_METHODS.botsRemoveNote].destructive).toBe(true);
  });
});
