// 职责：声明 room 成员线程使用的 8 个 Context Hub 类型化工具。
// 边界：principal 由服务端会话绑定，不属于工具参数；可见性由 handler 与 ContextHubService 强制。
import { OrchestratorMcpFailure, TrimmedNonEmptyString } from "@n9tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ContextHubService from "../../../contextHub/ContextHubService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ContextHubService.ContextHubService,
  ThreadManagementService.ThreadManagementService,
];

const ContextHubFailure = Schema.Union([ContextHubService.ContextHubError, OrchestratorMcpFailure]);

const SectionSchema = Schema.Struct({
  index: Schema.Number,
  level: Schema.Number,
  heading: Schema.String,
  start: Schema.Number,
  end: Schema.Number,
  chars: Schema.Number,
});

const DirectoryFields = {
  sections: Schema.Array(SectionSchema),
  total_sections: Schema.Number,
  sections_truncated: Schema.Boolean,
};

const EntryMetadataFields = {
  handle: Schema.String,
  scope: Schema.String,
  key: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  char_count: Schema.Number,
  section_count: Schema.Number,
  author_instance_id: Schema.NullOr(Schema.String),
  author_bot: Schema.NullOr(Schema.String),
  item_ref: Schema.NullOr(Schema.String),
  expires_at: Schema.NullOr(Schema.String),
  created_at: Schema.String,
  updated_at: Schema.String,
};

const PageFields = {
  offset: Schema.Number,
  selected_section: Schema.NullOr(SectionSchema),
  section_chars: Schema.Number,
  total_chars: Schema.Number,
  text: Schema.String,
  returned_chars: Schema.Number,
  truncated: Schema.Boolean,
  next_offset: Schema.NullOr(Schema.Number),
  preview: Schema.Boolean,
};

const SectionSelector = Schema.Union([Schema.String, Schema.Number]);

const ssotViewSchema = Schema.Struct({
  scope: Schema.String,
  version: Schema.Number,
  exists: Schema.Boolean,
  updated_at: Schema.NullOr(Schema.String),
  goal_chars: Schema.Number,
  decision_count: Schema.Number,
  constraint_count: Schema.Number,
  open_question_count: Schema.Number,
  goal: Schema.String,
  decisions: Schema.Array(Schema.String),
  constraints: Schema.Array(Schema.String),
  open_questions: Schema.Array(Schema.String),
  list_offset: Schema.Number,
  next_offset: Schema.NullOr(Schema.Number),
  truncated_by_budget: Schema.Boolean,
});

const shared = {
  failure: ContextHubFailure,
  failureMode: "return" as const,
  dependencies,
};

const CtxPutTool = Tool.make("ctx_put", {
  ...shared,
  description:
    "Store or replace Markdown in this room's Context Hub by scope and key. Returns a ctx:// handle. Use skill:session:<your-instance-id> for a private session skill.",
  parameters: Schema.Struct({
    scope: TrimmedNonEmptyString,
    key: TrimmedNonEmptyString,
    title: TrimmedNonEmptyString,
    summary: Schema.String,
    content: Schema.String,
    item_ref: Schema.optional(TrimmedNonEmptyString),
    itemRef: Schema.optional(TrimmedNonEmptyString),
    expires_at: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
    expiresAt: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  }),
  success: Schema.Struct({
    ...EntryMetadataFields,
    ...DirectoryFields,
  }),
})
  .annotate(Tool.Title, "Store Context Hub entry")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessRoomMember);

const CtxGetTool = Tool.make("ctx_get", {
  ...shared,
  description:
    "Read a ctx:// handle or (scope, key) from this room's Context Hub. Pass next_offset as offset to continue; pass section for a heading text or number and full=true to bypass the large-document preview.",
  parameters: Schema.Struct({
    handle: Schema.optional(TrimmedNonEmptyString),
    scope: Schema.optional(TrimmedNonEmptyString),
    key: Schema.optional(TrimmedNonEmptyString),
    section: Schema.optional(SectionSelector),
    offset: Schema.optional(Schema.Number),
    max_chars: Schema.optional(Schema.Number),
    maxChars: Schema.optional(Schema.Number),
    full: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    ...EntryMetadataFields,
    ...DirectoryFields,
    ...PageFields,
  }),
})
  .annotate(Tool.Title, "Read Context Hub entry")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessRoomMember);

const CtxIndexTool = Tool.make("ctx_index", {
  ...shared,
  description:
    "List this room's visible Context Hub entries, optionally by scope. Continue with offset.",
  parameters: Schema.Struct({
    scope: Schema.optional(TrimmedNonEmptyString),
    limit: Schema.optional(Schema.Number),
    offset: Schema.optional(Schema.Number),
  }),
  success: Schema.Struct({
    scope: Schema.NullOr(Schema.String),
    offset: Schema.Number,
    total_count: Schema.Number,
    count: Schema.Number,
    has_more: Schema.Boolean,
    next_offset: Schema.NullOr(Schema.Number),
    truncated_by_budget: Schema.Boolean,
    entries: Schema.Array(
      Schema.Struct({
        ...EntryMetadataFields,
      }),
    ),
  }),
})
  .annotate(Tool.Title, "List Context Hub entries")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessRoomMember);

const CtxSearchTool = Tool.make("ctx_search", {
  ...shared,
  description:
    "Search this room's Context Hub entries by text. Use ctx_get for the matching section.",
  parameters: Schema.Struct({
    query: TrimmedNonEmptyString,
    scope: Schema.optional(TrimmedNonEmptyString),
    limit: Schema.optional(Schema.Number),
    offset: Schema.optional(Schema.Number),
  }),
  success: Schema.Struct({
    query: Schema.String,
    scope: Schema.NullOr(Schema.String),
    offset: Schema.Number,
    count: Schema.Number,
    hits: Schema.Array(
      Schema.Struct({
        handle: Schema.String,
        scope: Schema.String,
        key: Schema.String,
        title: Schema.String,
        updated_at: Schema.String,
        char_count: Schema.Number,
        matched_section: Schema.NullOr(
          Schema.Struct({ index: Schema.Number, heading: Schema.String }),
        ),
        snippet: Schema.String,
      }),
    ),
    mode: Schema.Literals(["fts5", "literal", "hybrid", "empty"]),
    next_offset: Schema.NullOr(Schema.Number),
    truncated_by_budget: Schema.Boolean,
  }),
})
  .annotate(Tool.Title, "Search Context Hub entries")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessRoomMember);

const CtxSsotGetTool = Tool.make("ctx_ssot_get", {
  ...shared,
  description:
    "Read this room's shared goal, lists and version for a scope. Continue with list_offset.",
  parameters: Schema.Struct({
    scope: TrimmedNonEmptyString,
    list_offset: Schema.optional(Schema.Number),
    list_limit: Schema.optional(Schema.Number),
    listOffset: Schema.optional(Schema.Number),
    listLimit: Schema.optional(Schema.Number),
  }),
  success: ssotViewSchema,
})
  .annotate(Tool.Title, "Read room SSOT")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessRoomMember);

const CtxSsotPatchTool = Tool.make("ctx_ssot_patch", {
  ...shared,
  description:
    "Update this room's shared goal or lists at expected_version. Only the room moderator in moderated mode or a member with explicit room.context.write capability may write. Start at 0, reread on conflict.",
  parameters: Schema.Struct({
    scope: TrimmedNonEmptyString,
    expected_version: Schema.optional(Schema.Number),
    expectedVersion: Schema.optional(Schema.Number),
    goal: Schema.optional(Schema.String),
    add_decisions: Schema.optional(Schema.Array(Schema.String)),
    remove_decisions: Schema.optional(Schema.Array(Schema.String)),
    add_constraints: Schema.optional(Schema.Array(Schema.String)),
    remove_constraints: Schema.optional(Schema.Array(Schema.String)),
    add_open_questions: Schema.optional(Schema.Array(Schema.String)),
    remove_open_questions: Schema.optional(Schema.Array(Schema.String)),
  }),
  success: ssotViewSchema,
})
  .annotate(Tool.Title, "Patch room SSOT")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessRoomMember);

const SkillSearchTool = Tool.make("skill_search", {
  ...shared,
  description:
    "Find available skills in this room by name, description or content. Session takes priority over role, global, and builtin.",
  parameters: Schema.Struct({
    query: TrimmedNonEmptyString,
    layer: Schema.optional(Schema.Literals(["session", "role", "global", "builtin", "all"])),
    limit: Schema.optional(Schema.Number),
    offset: Schema.optional(Schema.Number),
  }),
  success: Schema.Struct({
    query: Schema.String,
    layer: Schema.NullOr(Schema.Literals(["session", "role", "global", "builtin"])),
    count: Schema.Number,
    skills: Schema.Array(
      Schema.Struct({
        skill_id: Schema.String,
        layer: Schema.Literals(["session", "role", "global", "builtin"]),
        name: Schema.String,
        description: Schema.String,
        char_count: Schema.Number,
        updated_at: Schema.String,
        sections: Schema.Array(SectionSchema),
      }),
    ),
    offset: Schema.Number,
    next_offset: Schema.NullOr(Schema.Number),
    truncated_by_budget: Schema.Boolean,
  }),
})
  .annotate(Tool.Title, "Search room skills")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessRoomMember);

const SkillGetTool = Tool.make("skill_get", {
  ...shared,
  description:
    "Read a skill_id from skill_search in this room. Pass next_offset as offset to continue; pass section for a heading text or number and full=true to bypass the large-document preview.",
  parameters: Schema.Struct({
    skill_id: TrimmedNonEmptyString,
    section: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
    offset: Schema.optional(Schema.Number),
    max_chars: Schema.optional(Schema.Number),
    maxChars: Schema.optional(Schema.Number),
    full: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    skill_id: Schema.String,
    name: Schema.String,
    layer: Schema.Literals(["session", "role", "global", "builtin"]),
    description: Schema.String,
    char_count: Schema.Number,
    updated_at: Schema.String,
    ...DirectoryFields,
    ...PageFields,
  }),
})
  .annotate(Tool.Title, "Read room skill")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessRoomMember);

export const ContextHubToolkit = Toolkit.make(
  CtxPutTool,
  CtxGetTool,
  CtxIndexTool,
  CtxSearchTool,
  CtxSsotGetTool,
  CtxSsotPatchTool,
  SkillSearchTool,
  SkillGetTool,
);
