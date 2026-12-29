// 职责：dispatch 效果的确定性 effect_id、合成 outbox 调度 lane 与 source/fact 确定性标识。
// 边界：合成 ThreadId 仅作为 outbox 调度键，不写入 orchestration_v2_events/projection，也不作为客户端可见线程。
// oxlint-disable effecttsgo/node-builtin-import -- Uses node:crypto sha256 for deterministic dispatch stream/fact identifiers.
import {
  CommandId,
  ThreadId,
  type DispatchBindingId,
  type DispatchFact,
  type DispatchRoot,
  type DispatchRoute,
  type DispatchSourceRecord,
} from "@n9tools/contracts";
import * as NodeCrypto from "node:crypto";
import { hash } from "./model.ts";

export const dispatchBootId = `dispatch-boot:${typeof process !== "undefined" ? process.pid : "test"}:${NodeCrypto.randomUUID()}`;

export const dispatchAttemptEffectId = (dispatchId: string, epoch: number) =>
  `dispatch:place:${dispatchId}:${epoch}`;

export const dispatchForwardEffectId = (dispatchId: string, epoch: number, question: string) =>
  `dispatch:forward:${encodeURIComponent(dispatchId)}:${epoch}:${encodeURIComponent(question)}`;

export const dispatchPublishEffectId = (factEvent: string, target: "timeline" | "hub") =>
  `dispatch:publish:${factEvent}:${target}`;

export const dispatchNoticeEffectId = (
  dispatchId: string,
  epoch: number,
  subject: "question" | "report" | "deadline",
  ref: string,
) =>
  `dispatch:notice:${encodeURIComponent(dispatchId)}:${epoch}:${encodeURIComponent(subject)}:${encodeURIComponent(ref)}`;

export const dispatchCleanupEffectId = (dispatchId: string, epoch: number, generation = 0) => {
  // Escape the id segment so colons inside dispatch ids cannot collide with epoch/generation.
  const segment = encodeURIComponent(dispatchId);
  return generation <= 0
    ? `dispatch:cleanup:${segment}:${epoch}`
    : `dispatch:cleanup:${segment}:${epoch}:${generation}`;
};

const GIT_REF_SAFE_CHAR = /^[A-Za-z0-9_-]$/;
// Git locks refs through `.git/refs/heads/dispatch/<component>.lock`, so a component near
// NAME_MAX fails even when `git check-ref-format` accepts it.
const DISPATCH_BRANCH_COMPONENT_MAX_LENGTH = 200;
const DISPATCH_BRANCH_HASH_LENGTH = 16;
// Literal `.` never appears in encoded output (it becomes `%2E`), so the truncated form
// cannot collide with the untruncated namespace.
const DISPATCH_BRANCH_TRUNCATED_SEPARATOR = ".";

// Git rejects `:` and `..`/trailing-dot refs; percent-encode every other byte so legal
// dispatch ids like `att:1` map to deterministic, collision-free branch names.
export const dispatchBranchName = (dispatchId: string) => {
  const encoded = Array.from(new TextEncoder().encode(dispatchId), (byte) => {
    const char = String.fromCharCode(byte);
    return GIT_REF_SAFE_CHAR.test(char)
      ? char
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }).join("");
  if (encoded.length <= DISPATCH_BRANCH_COMPONENT_MAX_LENGTH) return `dispatch/${encoded}`;
  const hash = NodeCrypto.createHash("sha256")
    .update(dispatchId)
    .digest("hex")
    .slice(0, DISPATCH_BRANCH_HASH_LENGTH);
  const prefix = encoded.slice(
    0,
    DISPATCH_BRANCH_COMPONENT_MAX_LENGTH -
      DISPATCH_BRANCH_HASH_LENGTH -
      DISPATCH_BRANCH_TRUNCATED_SEPARATOR.length,
  );
  return `dispatch/${prefix}${DISPATCH_BRANCH_TRUNCATED_SEPARATOR}${hash}`;
};

export const dispatchThreadId = (dispatchId: string) =>
  ThreadId.make(`dispatch-thread:${dispatchId}`);

export const attemptLane = (dispatchId: string) => ThreadId.make(`dispatch-attempt:${dispatchId}`);

export const publishLane = (
  bindingId: DispatchBindingId,
  source: string,
  target: "timeline" | "hub",
) => ThreadId.make(`dispatch-publish:${bindingId}:${source}:${target}`);

export const noticeLane = (bindingId: DispatchBindingId) =>
  ThreadId.make(`dispatch-notice:${bindingId}`);

export const dispatchDestination = (target: "timeline" | "hub", roomId: string) =>
  target === "timeline" ? `room:${roomId}` : `hub:${roomId}`;

export const dispatchFactSourceId = (root: DispatchRoot, route: DispatchRoute | null | undefined) =>
  hash([
    "dispatch.source.v1",
    root.roomId,
    root.bindingId,
    route?.roomId ?? "",
    route?.routeGeneration ?? 0,
  ]);

export const dispatchFactEventId = (fact: Pick<DispatchFact, "dispatchId" | "epoch" | "status">) =>
  `dispatch:fact:${fact.dispatchId}:${fact.epoch}:${fact.status}`;

export const dispatchFactSeal = (record: DispatchSourceRecord) =>
  hash([
    "dispatch.v1",
    record.root.roomId,
    record.root.bindingId,
    record.dispatchId,
    record.route?.roomId ?? "",
    record.route?.threadId ?? "",
    record.route?.routeGeneration ?? 0,
    record.event,
    record.sequence,
    record.status,
  ]);

export const dispatchGapEventId = (source: string, sequence: number) => `gap:${source}:${sequence}`;

export type DispatchPendingEffect = {
  readonly id: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly request: import("../orchestration-v2/EffectOutbox.ts").OrchestrationEffectRequestV2;
  readonly availableAt?: import("effect/DateTime").Utc;
};

export const pendingDispatchEffect = (
  id: string,
  lane: ThreadId,
  request: DispatchPendingEffect["request"],
): DispatchPendingEffect => ({
  id,
  commandId: CommandId.make(id),
  threadId: lane,
  request,
});
