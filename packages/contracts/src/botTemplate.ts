// 职责：定义独立 BotTemplate、版本快照、来源、安全导入导出告警与全部 botTemplates.* RPC 契约。
// 边界：纯 Schema 与纯函数，不依赖数据库、文件系统或 Effect 服务；BotTemplateSpec 严禁包含 admin 或房间权限字段。
// 不变量：templateId 必须以 tpl: 开头；版本号为正整数；所有写操作入参支持可选 commandId 幂等键。
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { canonicalJsonDigest } from "./canonicalDigest.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";

export const BotTemplateId = TrimmedNonEmptyString.check(Schema.isPattern(/^tpl:[^\s]+$/u)).pipe(
  Schema.brand("BotTemplateId"),
);
export type BotTemplateId = typeof BotTemplateId.Type;

export const BotTemplateVersionNumber = Schema.Int.check(Schema.isGreaterThan(0));
export type BotTemplateVersionNumber = typeof BotTemplateVersionNumber.Type;

export const BotTemplateStatus = Schema.Literals(["active", "deleted"]);
export type BotTemplateStatus = typeof BotTemplateStatus.Type;

export const BotSkillRef = Schema.Struct({
  name: TrimmedNonEmptyString,
  content: Schema.String,
  description: Schema.optional(Schema.String),
});
export type BotSkillRef = typeof BotSkillRef.Type;

/**
 * Portable bot persona and defaults. Never carries `admin` or room-level folder/tool grants:
 * authority is always granted per room member instance.
 */
export const BotTemplateSpec = Schema.Struct({
  persona: Schema.String,
  defaultModel: ModelSelection,
  runtimeModeLimit: RuntimeMode,
  avatar: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  systemPrompt: Schema.optional(Schema.NullOr(Schema.String)),
  specialty: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  allowMcp: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  allowedTools: Schema.optional(Schema.NullOr(Schema.Array(TrimmedNonEmptyString))),
  skills: Schema.Array(BotSkillRef).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /** Copied into instance notes on instantiate only when `copySeedNotes === true`; excluded from 3-way upgrades. */
  seedNotes: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
});
export type BotTemplateSpec = typeof BotTemplateSpec.Type;

export function botTemplateSpecContentHash(spec: BotTemplateSpec): string {
  return canonicalJsonDigest(spec);
}

export const BotTemplateVersion = Schema.Struct({
  templateId: BotTemplateId,
  version: BotTemplateVersionNumber,
  spec: BotTemplateSpec,
  contentHash: TrimmedNonEmptyString,
  changeNote: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
});
export type BotTemplateVersion = typeof BotTemplateVersion.Type;

export const BotTemplateSource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("manual") }),
  Schema.Struct({
    kind: Schema.Literal("cloned"),
    sourceTemplateId: BotTemplateId,
    sourceVersion: BotTemplateVersionNumber,
  }),
  Schema.Struct({
    kind: Schema.Literal("imported_directory"),
    sourcePath: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    kind: Schema.Literal("legacy_bot"),
    legacyBotId: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    kind: Schema.Literal("bot_snapshot"),
  }),
]);
export type BotTemplateSource = typeof BotTemplateSource.Type;

export const BotTemplate = Schema.Struct({
  templateId: BotTemplateId,
  name: TrimmedNonEmptyString,
  status: BotTemplateStatus,
  headVersion: BotTemplateVersionNumber,
  spec: BotTemplateSpec,
  contentHash: TrimmedNonEmptyString,
  source: BotTemplateSource,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type BotTemplate = typeof BotTemplate.Type;

export const BotTemplateErrorCode = Schema.Literals([
  "not_found",
  "conflict",
  "invalid_request",
  "forbidden",
  "in_use",
  "unsafe_path",
  "bundle_limit_exceeded",
  "default_model_missing",
  "provider_disabled",
  "provider_unavailable",
  "model_unavailable",
  "invalid_model_options",
  "internal",
]);
export type BotTemplateErrorCode = typeof BotTemplateErrorCode.Type;

export class BotTemplateError extends Schema.TaggedError<BotTemplateError>()("BotTemplateError", {
  code: BotTemplateErrorCode,
  message: Schema.String,
}) {}

export const BotBundleWarningCode = Schema.Literals([
  "skipped_dotfile",
  "skipped_credential_file",
  "skipped_binary_file",
  "skipped_unknown_file",
  "stripped_admin_field",
]);
export type BotBundleWarningCode = typeof BotBundleWarningCode.Type;

export const BotBundleWarning = Schema.Struct({
  code: BotBundleWarningCode,
  path: Schema.String,
  message: Schema.String,
});
export type BotBundleWarning = typeof BotBundleWarning.Type;

export const BotTemplateListInput = Schema.Struct({
  includeDeleted: Schema.optional(Schema.Boolean),
});
export type BotTemplateListInput = typeof BotTemplateListInput.Type;

export const BotTemplateListResult = Schema.Struct({
  templates: Schema.Array(BotTemplate),
});
export type BotTemplateListResult = typeof BotTemplateListResult.Type;

export const BotTemplateGetInput = Schema.Struct({
  templateId: BotTemplateId,
});
export type BotTemplateGetInput = typeof BotTemplateGetInput.Type;

export const BotTemplateGetVersionInput = Schema.Struct({
  templateId: BotTemplateId,
  version: BotTemplateVersionNumber,
});
export type BotTemplateGetVersionInput = typeof BotTemplateGetVersionInput.Type;

export const BotTemplateListVersionsInput = Schema.Struct({
  templateId: BotTemplateId,
});
export type BotTemplateListVersionsInput = typeof BotTemplateListVersionsInput.Type;

export const BotTemplateListVersionsResult = Schema.Struct({
  versions: Schema.Array(BotTemplateVersion),
});
export type BotTemplateListVersionsResult = typeof BotTemplateListVersionsResult.Type;

export const BotTemplateCreateInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  spec: BotTemplateSpec,
  changeNote: Schema.optional(Schema.String),
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type BotTemplateCreateInput = typeof BotTemplateCreateInput.Type;

export const BotTemplateUpdateInput = Schema.Struct({
  templateId: BotTemplateId,
  expectedHeadVersion: BotTemplateVersionNumber,
  name: Schema.optional(TrimmedNonEmptyString),
  spec: Schema.optional(BotTemplateSpec),
  changeNote: Schema.optional(Schema.String),
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type BotTemplateUpdateInput = typeof BotTemplateUpdateInput.Type;

export const BotTemplateCloneInput = Schema.Struct({
  sourceTemplateId: BotTemplateId,
  sourceVersion: Schema.optional(BotTemplateVersionNumber),
  name: TrimmedNonEmptyString,
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type BotTemplateCloneInput = typeof BotTemplateCloneInput.Type;

export const BotTemplateRemoveMode = Schema.Literals(["soft", "hard"]);
export type BotTemplateRemoveMode = typeof BotTemplateRemoveMode.Type;

export const BotTemplateRemoveInput = Schema.Struct({
  templateId: BotTemplateId,
  mode: Schema.optional(BotTemplateRemoveMode),
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type BotTemplateRemoveInput = typeof BotTemplateRemoveInput.Type;

export const BotTemplateRemoveResult = Schema.Struct({
  templateId: BotTemplateId,
  mode: BotTemplateRemoveMode,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type BotTemplateRemoveResult = typeof BotTemplateRemoveResult.Type;

export const BotTemplateRestoreInput = Schema.Struct({
  templateId: BotTemplateId,
  newName: Schema.optional(TrimmedNonEmptyString),
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type BotTemplateRestoreInput = typeof BotTemplateRestoreInput.Type;

export const BotTemplateImportDirectoryInput = Schema.Struct({
  directoryPath: TrimmedNonEmptyString,
  name: Schema.optional(TrimmedNonEmptyString),
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type BotTemplateImportDirectoryInput = typeof BotTemplateImportDirectoryInput.Type;

export const BotTemplateImportDirectoryResult = Schema.Struct({
  template: BotTemplate,
  warnings: Schema.Array(BotBundleWarning),
});
export type BotTemplateImportDirectoryResult = typeof BotTemplateImportDirectoryResult.Type;

export const BotTemplateExportDirectoryInput = Schema.Struct({
  templateId: BotTemplateId,
  version: Schema.optional(BotTemplateVersionNumber),
  directoryPath: TrimmedNonEmptyString,
  overwrite: Schema.optional(Schema.Boolean),
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type BotTemplateExportDirectoryInput = typeof BotTemplateExportDirectoryInput.Type;

export const BotTemplateExportDirectoryResult = Schema.Struct({
  templateId: BotTemplateId,
  version: BotTemplateVersionNumber,
  directoryPath: TrimmedNonEmptyString,
  filesWritten: Schema.Array(Schema.String),
});
export type BotTemplateExportDirectoryResult = typeof BotTemplateExportDirectoryResult.Type;

export const BOT_TEMPLATE_WS_METHODS = {
  botTemplatesList: "botTemplates.list",
  botTemplatesGet: "botTemplates.get",
  botTemplatesGetVersion: "botTemplates.getVersion",
  botTemplatesListVersions: "botTemplates.listVersions",
  botTemplatesCreate: "botTemplates.create",
  botTemplatesUpdate: "botTemplates.update",
  botTemplatesClone: "botTemplates.clone",
  botTemplatesRemove: "botTemplates.remove",
  botTemplatesRestore: "botTemplates.restore",
  botTemplatesImportDirectory: "botTemplates.importDirectory",
  botTemplatesExportDirectory: "botTemplates.exportDirectory",
} as const;
