import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as fc from "fast-check";

import { AssetCreateUrlResult, AttachmentCreateUploadUrlResult } from "./assets.ts";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  clientRpcRequiredScopes,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "./index.ts";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2DispatchCommandResult,
  type OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadLaunchResult,
} from "./orchestrationV2.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

describe("WebSocket RPC contracts", () => {
  it("only accepts asset and upload URLs on their own server routes", () => {
    const decodeAsset = Schema.decodeUnknownExit(AssetCreateUrlResult);
    const decodeUpload = Schema.decodeUnknownExit(AttachmentCreateUploadUrlResult);
    const expiresAt = 10_000;

    expect(
      Exit.isSuccess(
        decodeAsset({ relativeUrl: "/api/assets/token.sig/my%20file.png", expiresAt }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeUpload({
          relativeUrl: "/api/attachments/upload/token.sig",
          expiresAt,
          attachmentId: "attachment",
        }),
      ),
    ).toBe(true);

    for (const relativeUrl of [
      "data:text/plain,hello",
      "file:///tmp/document",
      "https://other.example/document",
      "//other.example/document",
      "/api/assets/token/../../../other",
    ]) {
      expect(Exit.isFailure(decodeAsset({ relativeUrl, expiresAt }))).toBe(true);
      expect(
        Exit.isFailure(decodeUpload({ relativeUrl, expiresAt, attachmentId: "attachment" })),
      ).toBe(true);
    }
  });

  it("rejects server-internal commands sent to dispatchCommand", () => {
    const dispatchCommand = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
    if (dispatchCommand === undefined) throw new Error("dispatchCommand is not registered");
    const decode = Schema.decodeUnknownExit(dispatchCommand.payloadSchema);

    expect(
      Exit.isFailure(
        decode({
          type: "checkpoint.rollback.fail",
          commandId: "forged-rollback-failure",
          threadId: "thread-1",
          requestId: "rollback-1",
          message: "Forged failure.",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decode({
          type: "checkpoint.rollback",
          commandId: "rollback-1",
          threadId: "thread-1",
          scopeId: "scope-1",
          checkpointId: "checkpoint-1",
        }),
      ),
    ).toBe(true);
  });

  it("registers rooms.bindProject and guards project creation on the client", () => {
    expect(WsRpcGroup.requests.has(WS_METHODS.roomsBindProject)).toBe(true);
    expect(clientRpcRequiredScopes(WS_METHODS.roomsBindProject, {})).toEqual([
      AuthProvidersManageScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.projectsCreateNew, {})).toEqual([
      AuthOrchestrationOperateScope,
    ]);
    const bind = WsRpcGroup.requests.get(WS_METHODS.roomsBindProject);
    if (bind === undefined) throw new Error("rooms.bindProject is not registered");
    const decode = Schema.decodeUnknownExit(bind.payloadSchema);
    expect(Exit.isSuccess(decode({ roomId: "room-1", projectId: "project-1" }))).toBe(true);
    expect(Exit.isFailure(decode({ roomId: "room-1" }))).toBe(true);
  });

  it("registers the thin room summary and member session controls behind orchestration operate", () => {
    expect(WsRpcGroup.requests.has(WS_METHODS.roomsRebuildSummary)).toBe(true);
    expect(WsRpcGroup.requests.has(WS_METHODS.roomsRotateMemberSession)).toBe(true);
    expect(clientRpcRequiredScopes(WS_METHODS.roomsRebuildSummary, {})).toEqual([
      AuthOrchestrationOperateScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.roomsRotateMemberSession, {})).toEqual([
      AuthOrchestrationOperateScope,
    ]);
    const rebuild = WsRpcGroup.requests.get(WS_METHODS.roomsRebuildSummary);
    const rotate = WsRpcGroup.requests.get(WS_METHODS.roomsRotateMemberSession);
    if (rebuild === undefined || rotate === undefined) throw new Error("room RPCs missing");
    const decodeRebuild = Schema.decodeUnknownExit(rebuild.payloadSchema);
    const decodeRotate = Schema.decodeUnknownExit(rotate.payloadSchema);
    expect(Exit.isSuccess(decodeRebuild({ roomId: "room-1" }))).toBe(true);
    expect(Exit.isSuccess(decodeRotate({ roomId: "room-1", memberId: "bot-1" }))).toBe(true);
    expect(Exit.isFailure(decodeRotate({ roomId: "room-1" }))).toBe(true);
  });

  it("lets the server pick a new worktree's folder", () => {
    const createWorktree = WsRpcGroup.requests.get(WS_METHODS.vcsCreateWorktree);
    if (createWorktree === undefined) throw new Error("vcs.createWorktree is not registered");
    const decode = Schema.decodeUnknownExit(createWorktree.payloadSchema);
    const request = { cwd: "/repo", refName: "main", newRefName: "feature/x" };

    expect(Exit.isSuccess(decode({ ...request, path: null }))).toBe(true);
    expect(Exit.isFailure(decode({ ...request, path: "/repo/.git/hooks" }))).toBe(true);
  });

  it("preserves routed on launch and dispatch results through JSON", () => {
    const now = DateTime.makeUnsafe("2026-11-01T00:00:00.000Z");
    const threadId = ThreadId.make("thread:rpc-routed");
    const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
    const projection: OrchestrationV2ThreadProjection = {
      thread: {
        id: threadId,
        projectId: ProjectId.make("project:rpc-routed"),
        title: "Routed",
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      runs: [],
      attempts: [],
      nodes: [],
      subagents: [],
      providerSessions: [],
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: [],
      messages: [],
      plans: [],
      turnItems: [],
      checkpointScopes: [],
      checkpoints: [],
      contextHandoffs: [],
      contextTransfers: [],
      visibleTurnItems: [],
      updatedAt: now,
    };
    const LaunchCodec = Schema.toCodecJson(OrchestrationV2ThreadLaunchResult);
    const DispatchCodec = Schema.toCodecJson(OrchestrationV2DispatchCommandResult);
    const encodeLaunch = Schema.encodeSync(LaunchCodec);
    const decodeLaunch = Schema.decodeUnknownSync(LaunchCodec);
    const encodeDispatch = Schema.encodeSync(DispatchCodec);
    const decodeDispatch = Schema.decodeUnknownSync(DispatchCodec);

    fc.assert(
      fc.property(
        fc.option(fc.boolean(), { nil: undefined }),
        fc.boolean(),
        fc.nat({ max: 1_000 }),
        (routed, resumed, sequence) => {
          const routedFields = routed === undefined ? {} : { routed };
          const decodedLaunch = decodeLaunch(
            encodeLaunch({ threadId, projection, resumed, sequence, ...routedFields }),
          );
          expect(decodedLaunch.routed).toBe(routed);
          expect(decodedLaunch.threadId).toBe(threadId);
          expect(decodedLaunch.resumed).toBe(resumed);
          expect(decodedLaunch.sequence).toBe(sequence);

          const decodedDispatch = decodeDispatch(encodeDispatch({ sequence, ...routedFields }));
          expect(decodedDispatch.routed).toBe(routed);
          expect(decodedDispatch.sequence).toBe(sequence);
        },
      ),
    );
  });
});
