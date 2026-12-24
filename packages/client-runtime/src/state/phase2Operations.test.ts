// 职责：验证 Phase 2 房间与模板命令的真实 RPC 接线执行。
// 边界：以最小 RpcSession/权限替身隔离 WebSocket 传输层。
// oxlint-disable n9code/no-mock-soup-in-tests -- 本切片要求验证命令载荷与刷新接线，隔离 WebSocket 运行时。
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RoomId,
  RoomMemberInstanceId,
  WS_METHODS,
  type AuthSessionState,
  type BotTemplate,
  type BotTemplateSpec,
  type RoomMemberInstance,
  type RoomOrchestrationPolicy,
  type RoomSummary,
} from "@n9tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";

vi.mock(
  import("./session.ts"),
  () =>
    ({
      createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
    }) as never,
);

const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.initial()),
);

import { createBotTemplateEnvironmentAtoms } from "./botTemplates.ts";
import { createRoomEnvironmentAtoms } from "./rooms.ts";

const environmentId = EnvironmentId.make("test-env");
const roomId = RoomId.make("room:1");
const projectId = ProjectId.make("project:1");
const instanceId = RoomMemberInstanceId.make("rmi:1");
const target = new PrimaryConnectionTarget({
  environmentId,
  label: "Test environment",
  httpBaseUrl: "https://test.example",
  wsBaseUrl: "wss://test.example",
});

const spec: BotTemplateSpec = {
  persona: "Reviewer",
  defaultModel: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
  runtimeModeLimit: "approval-required",
  allowMcp: true,
  allowedTools: null,
  skills: [],
  seedNotes: [],
};
const template: BotTemplate = {
  templateId: "tpl:reviewer" as never,
  name: "Reviewer",
  status: "active",
  headVersion: 1,
  spec,
  contentHash: "hash",
  source: { kind: "manual" },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
};
const instance: RoomMemberInstance = {
  roomId,
  instanceId,
  templateId: template.templateId,
  pinnedVersion: 1,
  baseline: spec,
  overrides: {},
  displayName: "Reviewer",
  folderAccess: { kind: "all_mounted" },
  capabilities: ["room.read_timeline"],
  status: "active",
  currentThreadId: null,
  threads: [],
  joinedAt: "2026-01-01T00:00:00.000Z",
  removedAt: null,
} as RoomMemberInstance;

function grant(): AuthSessionState {
  const scopes = [
    AuthOrchestrationReadScope,
    AuthOrchestrationOperateScope,
    AuthProvidersManageScope,
  ];
  return {
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "test",
    },
    scopes,
    permissions: scopes,
  } as AuthSessionState;
}

const harness = Effect.gen(function* () {
  const rpcCalls: Array<{ readonly method: string; readonly input: unknown }> = [];
  const record =
    <A>(method: string, result: (input: never) => A) =>
    (input: never) => {
      rpcCalls.push({ method, input });
      return Effect.succeed(result(input));
    };
  const note = {
    noteId: "note-1",
    roomId,
    instanceId,
    text: "note",
    source: "person" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const client = {
    [WS_METHODS.botTemplatesCreate]: record("botTemplates.create", () => template),
    [WS_METHODS.botTemplatesUpdate]: record("botTemplates.update", () => template),
    [WS_METHODS.botTemplatesGet]: record("botTemplates.get", () => template),
    [WS_METHODS.botTemplatesList]: record("botTemplates.list", () => ({ templates: [template] })),
    [WS_METHODS.botTemplatesClone]: record("botTemplates.clone", () => template),
    [WS_METHODS.botTemplatesRemove]: record("botTemplates.remove", () => ({
      templateId: template.templateId,
      mode: "soft" as const,
      deletedAt: "2026-01-02T00:00:00.000Z",
    })),
    [WS_METHODS.botTemplatesRestore]: record("botTemplates.restore", () => template),
    [WS_METHODS.roomsSetFolderAccess]: record("rooms.setFolderAccess", () => ({}) as RoomSummary),
    [WS_METHODS.roomsBindProject]: record("rooms.bindProject", () => ({}) as RoomSummary),
    [WS_METHODS.roomsUpdateOrchestration]: record(
      "rooms.updateOrchestration",
      () => ({}) as RoomSummary,
    ),
    [WS_METHODS.roomsInstantiateMember]: record("rooms.instantiateMember", () => instance),
    [WS_METHODS.roomsPreviewMemberUpgrade]: record("rooms.previewMemberUpgrade", () => ({
      changedFields: [],
      autoAppliedFields: [],
      conflicts: [],
      willClampThreads: false,
      willRevokeMcp: false,
    })),
    [WS_METHODS.roomsUpgradeMemberInstance]: record("rooms.upgradeMemberInstance", () => instance),
    [WS_METHODS.roomsUpdateMemberInstance]: record("rooms.updateMemberInstance", () => instance),
    [WS_METHODS.roomsRemoveMemberInstance]: record(
      "rooms.removeMemberInstance",
      () => ({}) as RoomSummary,
    ),
    [WS_METHODS.roomsListMemberNotes]: record("rooms.listMemberNotes", () => ({ notes: [] })),
    [WS_METHODS.roomsAddMemberNote]: record("rooms.addMemberNote", () => note),
    [WS_METHODS.roomsUpdateMemberNote]: record("rooms.updateMemberNote", () => note),
    [WS_METHODS.roomsRemoveMemberNote]: record("rooms.removeMemberNote", () => true),
  };
  const rpcSession = { client } as unknown as RpcSession.RpcSession;
  const supervisorState = yield* SubscriptionRef.make<SupervisorConnectionState>({
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: "online" as const,
    phase: "connected" as const,
    attempt: 1,
    generation: 1,
  });
  const supervisorSession = yield* SubscriptionRef.make(Option.some(rpcSession));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target,
    state: supervisorState,
    session: supervisorSession,
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run: (_id: EnvironmentId, effect: Effect.Effect<unknown>) =>
      Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    followStream: (_id: EnvironmentId, stream: Stream.Stream<unknown>) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    stateChanges: () => SubscriptionRef.changes(supervisorState),
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const runtime = Atom.runtime(
    Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
  );
  const registry = AtomRegistry.make();
  registry.set(sessions(environmentId), AsyncResult.success(grant()));
  const rooms = createRoomEnvironmentAtoms(runtime);
  const templates = createBotTemplateEnvironmentAtoms(runtime);
  return { rpcCalls, registry, rooms, templates };
});

describe("phase 2 RPC operations", () => {
  it.effect("calls botTemplates.create/update with the contract payload", () =>
    Effect.gen(function* () {
      const { rpcCalls, registry, templates } = yield* harness;
      yield* templates.create.run(registry, {
        environmentId,
        input: { name: "Reviewer", spec },
      });
      yield* templates.update.run(registry, {
        environmentId,
        input: { templateId: template.templateId, expectedHeadVersion: 1, name: "Reviewer 2" },
      });
      expect(rpcCalls.map((call) => call.method)).toEqual([
        "botTemplates.create",
        "botTemplates.update",
      ]);
      expect(rpcCalls[0]?.input).toEqual({ name: "Reviewer", spec });
      expect(rpcCalls[1]?.input).toEqual({
        templateId: template.templateId,
        expectedHeadVersion: 1,
        name: "Reviewer 2",
      });
    }),
  );

  it.effect("calls folder, orchestration, instance, upgrade, and note operations", () =>
    Effect.gen(function* () {
      const { rpcCalls, registry, rooms } = yield* harness;
      const orchestration: RoomOrchestrationPolicy = {
        mode: "group_engine",
        engineMode: "moderated",
        moderatorInstanceId: instanceId,
        maxTurnsPerRound: 4,
      };
      yield* rooms.setFolderAccess.run(registry, {
        environmentId,
        input: { roomId, projectId, access: "read-only" },
      });
      yield* rooms.updateOrchestration.run(registry, {
        environmentId,
        input: { roomId, orchestration },
      });
      yield* rooms.instantiateMember.run(registry, {
        environmentId,
        input: { roomId, templateId: template.templateId },
      });
      yield* rooms.previewMemberUpgrade.run(registry, {
        environmentId,
        input: { roomId, instanceId },
      });
      yield* rooms.upgradeMemberInstance.run(registry, {
        environmentId,
        input: { roomId, instanceId, expectedPinnedVersion: 1 },
      });
      yield* rooms.addMemberNote.run(registry, {
        environmentId,
        input: { roomId, instanceId, text: "remember" },
      });
      expect(rpcCalls.map((call) => call.method)).toEqual([
        "rooms.setFolderAccess",
        "rooms.updateOrchestration",
        "rooms.instantiateMember",
        "rooms.previewMemberUpgrade",
        "rooms.upgradeMemberInstance",
        "rooms.addMemberNote",
      ]);
      expect(rpcCalls[0]?.input).toEqual({ roomId, projectId, access: "read-only" });
      expect(rpcCalls[1]?.input).toEqual({ roomId, orchestration });
      expect(rpcCalls[4]?.input).toEqual({ roomId, instanceId, expectedPinnedVersion: 1 });
      expect(rpcCalls[5]?.input).toEqual({ roomId, instanceId, text: "remember" });
    }),
  );
  it.effect("calls botTemplates.clone/remove/restore and refreshes the detail cache", () =>
    Effect.gen(function* () {
      const { rpcCalls, registry, templates } = yield* harness;
      const refresh = vi.spyOn(registry, "refresh");
      const getAtom = templates.get({
        environmentId,
        input: { templateId: template.templateId },
      });
      yield* templates.clone.run(registry, {
        environmentId,
        input: {
          sourceTemplateId: template.templateId,
          sourceVersion: 1,
          name: "Reviewer copy",
        },
      });
      yield* templates.remove.run(registry, {
        environmentId,
        input: { templateId: template.templateId, mode: "soft" },
      });
      yield* templates.restore.run(registry, {
        environmentId,
        input: { templateId: template.templateId },
      });
      expect(rpcCalls.map((call) => call.method)).toEqual([
        "botTemplates.clone",
        "botTemplates.remove",
        "botTemplates.restore",
      ]);
      expect(rpcCalls[0]?.input).toEqual({
        sourceTemplateId: template.templateId,
        sourceVersion: 1,
        name: "Reviewer copy",
      });
      expect(rpcCalls[1]?.input).toEqual({ templateId: template.templateId, mode: "soft" });
      expect(rpcCalls[2]?.input).toEqual({ templateId: template.templateId });
      expect(refresh).toHaveBeenCalledWith(getAtom);
      refresh.mockRestore();
    }),
  );

  it.effect("calls member instance update, remove, and note update/remove operations", () =>
    Effect.gen(function* () {
      const { rpcCalls, registry, rooms } = yield* harness;
      yield* rooms.updateMemberInstance.run(registry, {
        environmentId,
        input: {
          roomId,
          instanceId,
          displayName: "Reviewer Two",
          folderAccess: { kind: "none" },
          overrides: { allowMcp: { mode: "override", value: true } },
        },
      });
      yield* rooms.removeMemberInstance.run(registry, {
        environmentId,
        input: { roomId, instanceId },
      });
      yield* rooms.updateMemberNote.run(registry, {
        environmentId,
        input: { roomId, instanceId, noteId: "note-1", text: "updated" },
      });
      yield* rooms.removeMemberNote.run(registry, {
        environmentId,
        input: { roomId, instanceId, noteId: "note-1" },
      });
      expect(rpcCalls.map((call) => call.method)).toEqual([
        "rooms.updateMemberInstance",
        "rooms.removeMemberInstance",
        "rooms.updateMemberNote",
        "rooms.removeMemberNote",
      ]);
    }),
  );

  it.effect("refreshes room queries and the shell after bindProject succeeds", () =>
    Effect.gen(function* () {
      const { rpcCalls, registry, rooms } = yield* harness;
      const refresh = vi.spyOn(registry, "refresh");
      const update = vi.spyOn(registry, "update");
      yield* rooms.bindProject.run(registry, {
        environmentId,
        input: { roomId, projectId },
      });
      expect(rpcCalls.map((call) => call.method)).toEqual(["rooms.bindProject"]);
      expect(refresh).toHaveBeenCalledWith(rooms.get({ environmentId, input: { roomId } }));
      expect(refresh).toHaveBeenCalledWith(rooms.timeline({ environmentId, input: { roomId } }));
      expect(refresh).toHaveBeenCalledWith(rooms.list({ environmentId, input: {} }));
      expect(update).toHaveBeenCalledTimes(1);
      refresh.mockRestore();
      update.mockRestore();
    }),
  );

  it.effect("lists member notes through the RPC query atom", () =>
    Effect.gen(function* () {
      const { rpcCalls, registry, rooms } = yield* harness;
      const atom = rooms.memberNotes({
        environmentId,
        input: { roomId, instanceId },
      });
      yield* AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });
      expect(rpcCalls.map((call) => call.method)).toContain("rooms.listMemberNotes");
    }),
  );
});
