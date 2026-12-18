import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ProjectId, ThreadId } from "./baseSchemas.ts";
import { BotTemplateId, BotTemplateSpec } from "./botTemplate.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { BotId, RoomId, RoomMessageAuthor } from "./room.ts";
import {
  ROOM_MEMBER_UPGRADE_FIELDS,
  RoomInstanceNote,
  RoomInstanceThread,
  RoomInstanceThreadBindingKind,
  RoomInstanceThreadBindingStatus,
  RoomMemberInstance,
  RoomMemberInstanceId,
  RoomMemberOverrides,
  RoomMemberStatus,
  RoomMemberUpgradeConflict,
  RoomMemberUpgradeField,
  RoomMemberUpgradePreview,
  RoomMemberUpgradeResolution,
  RoomMemberUpgradeResolutionChoice,
  RoomOrchestrationPolicy,
  RoomStopReceipt,
  makeOverrideEntrySchema,
} from "./roomInstance.ts";
import { IsolatedReadOnlyPolicy, ModeratorDecision, RoomGroupEngineMode } from "./roomRound.ts";

const decodeInstanceId = Schema.decodeUnknownSync(RoomMemberInstanceId);
const decodeOverrides = Schema.decodeUnknownSync(RoomMemberOverrides);
const decodeAuthor = Schema.decodeUnknownSync(RoomMessageAuthor);
const decodeInstance = Schema.decodeUnknownSync(RoomMemberInstance);
const decodeNote = Schema.decodeUnknownSync(RoomInstanceNote);
const decodePolicy = Schema.decodeUnknownSync(RoomOrchestrationPolicy);
const decodeStopReceipt = Schema.decodeUnknownSync(RoomStopReceipt);
const decodeModeratorDecision = Schema.decodeUnknownSync(ModeratorDecision);
const decodeIsolatedPolicy = Schema.decodeUnknownSync(IsolatedReadOnlyPolicy);
const decodePreview = Schema.decodeUnknownSync(RoomMemberUpgradePreview);
const decodeResolution = Schema.decodeUnknownSync(RoomMemberUpgradeResolution);
const decodeSpec = Schema.decodeSync(BotTemplateSpec);
const decodeThread = Schema.decodeSync(RoomInstanceThread);
const decodeConflict = Schema.decodeSync(RoomMemberUpgradeConflict);
const decodeCustomNullStringOverride = Schema.decodeUnknownSync(
  makeOverrideEntrySchema(Schema.NullOr(Schema.String)),
);

describe("roomInstance and roomRound contracts", () => {
  it("validates RoomMemberInstanceId branding and rejects non-rmi prefixes", () => {
    expect(decodeInstanceId("rmi:1234")).toBe("rmi:1234");
    expect(() => decodeInstanceId("tpl:1234")).toThrow();
    expect(() => decodeInstanceId("rmi:has space")).toThrow();
  });

  it("distinguishes inherit vs explicit override-to-null in tri-state RoomMemberOverrides", () => {
    expect(decodeCustomNullStringOverride({ mode: "inherit" })).toEqual({ mode: "inherit" });
    expect(decodeCustomNullStringOverride({ mode: "override", value: null })).toEqual({
      mode: "override",
      value: null,
    });

    const overrides = decodeOverrides({
      avatar: { mode: "override", value: null },
      allowedTools: { mode: "override", value: null },
      systemPrompt: { mode: "inherit" },
      allowMcp: { mode: "override", value: false },
    });
    expect(overrides.avatar).toEqual({ mode: "override", value: null });
    expect(overrides.allowedTools).toEqual({ mode: "override", value: null });
    expect(overrides.systemPrompt).toEqual({ mode: "inherit" });
    expect(overrides.allowMcp).toEqual({ mode: "override", value: false });
  });

  it("decodes both new RoomMemberInstance snapshots and legacy botId RoomMessageAuthor payloads", () => {
    const human = decodeAuthor({ kind: "human", name: "Alice" });
    expect(human).toEqual({ kind: "human", name: "Alice" });

    const snapshot = decodeAuthor({
      kind: "bot",
      instanceId: "rmi:abc",
      templateId: "tpl:xyz",
      name: "Builder",
      legacyBotId: "bot:legacy",
    });
    expect(snapshot.kind).toBe("bot");
    expect("instanceId" in snapshot && snapshot.instanceId).toBe("rmi:abc");

    const legacy = decodeAuthor({
      kind: "bot",
      botId: BotId.make("bot:old"),
      name: "LegacyBot",
    });
    expect(legacy).toEqual({
      kind: "bot",
      botId: BotId.make("bot:old"),
      name: "LegacyBot",
    });
  });

  it("excludes seedNotes from ROOM_MEMBER_UPGRADE_FIELDS and validates instance, round, and stop contracts", () => {
    expect(ROOM_MEMBER_UPGRADE_FIELDS).not.toContain("seedNotes");
    expect(RoomMemberUpgradeField.literals).toEqual(ROOM_MEMBER_UPGRADE_FIELDS);
    expect(RoomMemberStatus.literals).toEqual(["active", "paused", "removed"]);
    expect(RoomInstanceThreadBindingKind.literals).toEqual(["mounted", "scratch"]);
    expect(RoomInstanceThreadBindingStatus.literals).toEqual(["active", "detached"]);
    expect(RoomMemberUpgradeResolutionChoice.literals).toEqual(["keep_local", "take_template"]);
    expect(RoomGroupEngineMode.literals).toEqual(["free_form", "moderated", "round_robin"]);

    const spec = decodeSpec({
      persona: "Reviewer",
      defaultModel: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
      runtimeModeLimit: "approval-required",
      seedNotes: ["initial note"],
    });
    const thread = decodeThread({
      projectId: ProjectId.make("proj-1"),
      threadId: ThreadId.make("thread-1"),
      bindingKind: "mounted",
      bindingStatus: "active",
      createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    });

    const instance = decodeInstance({
      roomId: RoomId.make("room-1"),
      instanceId: RoomMemberInstanceId.make("rmi:1"),
      templateId: BotTemplateId.make("tpl:1"),
      pinnedVersion: 1,
      baseline: spec,
      overrides: { avatar: { mode: "override", value: null } },
      displayName: "Reviewer",
      folderAccess: { kind: "none" },
      capabilities: ["room.read_timeline", "room.ask"],
      status: "active",
      currentThreadId: thread.threadId,
      threads: [thread],
      joinedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
      removedAt: null,
    });
    expect(instance.status).toBe("active");

    const note = decodeNote({
      noteId: "note-1",
      roomId: RoomId.make("room-1"),
      instanceId: RoomMemberInstanceId.make("rmi:1"),
      text: "Check edge cases",
      source: "seed",
      createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    });
    expect(note.source).toBe("seed");

    const routerPolicy = decodePolicy({
      mode: "router",
      replyPolicy: "mentions",
      handoffLimit: NonNegativeInt.make(8),
    });
    expect(routerPolicy.mode).toBe("router");

    const groupPolicy = decodePolicy({
      mode: "group_engine",
      engineMode: "moderated",
      moderatorInstanceId: RoomMemberInstanceId.make("rmi:1"),
      maxTurnsPerRound: 6,
    });
    expect(groupPolicy.mode).toBe("group_engine");

    const receipt = decodeStopReceipt({
      roomId: RoomId.make("room-1"),
      confirmedThreads: [ThreadId.make("thread-1")],
      confirmedIsolatedSessions: ["iso-1"],
      unconfirmed: [],
    });
    expect(receipt.confirmedThreads).toEqual([ThreadId.make("thread-1")]);

    const decision = decodeModeratorDecision({
      kind: "next_speaker",
      instanceId: RoomMemberInstanceId.make("rmi:1"),
      instruction: "Review diff",
    });
    expect(decision.kind).toBe("next_speaker");

    const isolated = decodeIsolatedPolicy({
      mode: "reply_only",
      mcpAllowed: false,
      allowedReadRoots: [],
    });
    expect(isolated.mcpAllowed).toBe(false);
    expect(() =>
      decodeIsolatedPolicy({ mode: "reply_only", mcpAllowed: true, allowedReadRoots: [] }),
    ).toThrow();

    const conflict = decodeConflict({
      field: "persona",
      baselineValue: "a",
      localOverrideValue: "b",
      targetValue: "c",
    });
    const preview = decodePreview({
      changedFields: ["persona"],
      autoAppliedFields: [],
      conflicts: [conflict],
      willClampThreads: false,
      willRevokeMcp: false,
    });
    expect(preview.conflicts.length).toBe(1);
    expect(decodeResolution({ field: "persona", choice: "keep_local" }).choice).toBe("keep_local");
  });
});
