// 职责：验证 BotTemplate 状态接线与 Phase 2 Room 操作的作用域对齐。
import { describe, expect, it } from "vite-plus/test";
import * as Layer from "effect/Layer";
import { Atom } from "effect/reactivity";

import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  ProviderInstanceId,
  type BotTemplate,
} from "@n9tools/contracts";

import {
  activeBotTemplates,
  createBotTemplateEnvironmentAtoms,
  memberUpgradeAvailable,
  templateHeadById,
} from "./botTemplates.ts";
import { createRoomEnvironmentAtoms } from "./rooms.ts";

const runtime = Atom.runtime(Layer.empty) as never;
const templates = createBotTemplateEnvironmentAtoms(runtime);
const rooms = createRoomEnvironmentAtoms(runtime);

const template: BotTemplate = {
  templateId: "tpl:reviewer" as never,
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

describe("bot template atoms", () => {
  it("exposes every botTemplates query and command with contract scopes", () => {
    expect(templates.list).toBeTypeOf("function");
    expect(templates.get).toBeTypeOf("function");
    expect(templates.getVersion).toBeTypeOf("function");
    expect(templates.listVersions).toBeTypeOf("function");
    for (const command of [
      templates.create,
      templates.update,
      templates.clone,
      templates.remove,
      templates.restore,
      templates.importDirectory,
      templates.exportDirectory,
    ]) {
      expect(command).toHaveProperty("run");
      expect(command).toHaveProperty("permissionAtom");
    }

    expect(templates.create.requiredScopes()).toEqual([AuthProvidersManageScope]);
    expect(templates.update.requiredScopes()).toEqual([AuthProvidersManageScope]);
    expect(templates.clone.requiredScopes()).toEqual([AuthProvidersManageScope]);
    expect(templates.remove.requiredScopes()).toEqual([AuthProvidersManageScope]);
    expect(templates.restore.requiredScopes()).toEqual([AuthProvidersManageScope]);
    expect(templates.importDirectory.requiredScopes()).toEqual([
      AuthProvidersManageScope,
      AuthFilesystemReadScope,
    ]);
    expect(templates.exportDirectory.requiredScopes()).toEqual([
      AuthProvidersManageScope,
      AuthFilesystemWriteScope,
    ]);
  });

  it("filters active templates and detects upgrade availability", () => {
    const deleted = {
      ...template,
      templateId: "tpl:deleted" as never,
      status: "deleted" as const,
      deletedAt: "2026-01-02T00:00:00.000Z",
    };
    expect(activeBotTemplates([template, deleted])).toEqual([template]);
    expect(memberUpgradeAvailable(1, 2)).toBe(true);
    expect(memberUpgradeAvailable(2, 2)).toBe(false);
    expect(templateHeadById([template, deleted]).get(template.templateId)).toBe(template);
  });

  it("exposes Phase 2 room operations", () => {
    for (const command of [
      rooms.setFolderAccess,
      rooms.updateOrchestration,
      rooms.instantiateMember,
      rooms.updateMemberInstance,
      rooms.previewMemberUpgrade,
      rooms.upgradeMemberInstance,
      rooms.removeMemberInstance,
      rooms.addMemberNote,
      rooms.updateMemberNote,
      rooms.removeMemberNote,
    ]) {
      expect(command).toHaveProperty("run");
    }
    expect(rooms.memberNotes).toBeTypeOf("function");
    expect(rooms.bindProject).toHaveProperty("run");
    expect(rooms.bindProject.requiredScopes()).toEqual([AuthProvidersManageScope]);
    expect(rooms.updateOrchestration.requiredScopes()).toEqual([AuthProvidersManageScope]);
    expect(rooms.removeMemberInstance.requiredScopes()).toEqual([AuthProvidersManageScope]);
    expect(rooms.addMemberNote.requiredScopes()).toEqual([AuthOrchestrationOperateScope]);
    expect(rooms.updateMemberNote.requiredScopes()).toEqual([AuthOrchestrationOperateScope]);
    expect(rooms.removeMemberNote.requiredScopes()).toEqual([AuthOrchestrationOperateScope]);
  });
});
