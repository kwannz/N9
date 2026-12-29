// 职责：定义 Wave 1 group-engine 轮次模式、主持人裁决与只读隔离会话策略契约。
// 边界：纯 Schema 定义，不依赖数据库或运行时服务。
// 不变量：IsolatedReadOnlyPolicy 强制 mcpAllowed 为字面量 false，结构性阻断隔离回合访问 MCP。
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { RoomGroupEngineMode, RoomMemberInstanceId } from "./roomAccess.ts";

export { RoomGroupEngineMode };

export const ModeratorDecisionSpeakerTarget = Schema.Struct({
  instanceId: RoomMemberInstanceId,
  instruction: Schema.optional(Schema.String),
});
export type ModeratorDecisionSpeakerTarget = typeof ModeratorDecisionSpeakerTarget.Type;

export const ModeratorDecision = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("next_speaker"),
    instanceId: RoomMemberInstanceId,
    instruction: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("next_speakers"),
    speakers: Schema.Array(ModeratorDecisionSpeakerTarget).check(Schema.isMinLength(1)),
  }),
  Schema.Struct({
    kind: Schema.Literal("conclude"),
    summary: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("needs_user"),
    question: Schema.String,
  }),
]);
export type ModeratorDecision = typeof ModeratorDecision.Type;

export const IsolatedReadOnlyPolicy = Schema.Struct({
  mode: Schema.Literals(["reply_only", "read_only_scoped"]),
  mcpAllowed: Schema.Literal(false),
  allowedReadRoots: Schema.Array(TrimmedNonEmptyString),
});
export type IsolatedReadOnlyPolicy = typeof IsolatedReadOnlyPolicy.Type;

/** Provider drivers certified for launch-enforced isolated read-only moderator turns. */
export const CERTIFIED_ISOLATED_MODERATOR_DRIVERS = ["claudeAgent", "codex"] as const;
export type CertifiedIsolatedModeratorDriver =
  (typeof CERTIFIED_ISOLATED_MODERATOR_DRIVERS)[number];

export const isCertifiedIsolatedModeratorDriver = (
  driver: string,
): driver is CertifiedIsolatedModeratorDriver =>
  (CERTIFIED_ISOLATED_MODERATOR_DRIVERS as ReadonlyArray<string>).includes(driver);
