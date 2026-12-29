// 职责：管理独立 BotTemplate 的版本化生命周期（CRUD、CAS 更新、克隆、软/硬删除、恢复与一次性目录导入导出）。
// 边界：所有公开方法经 RoomManagementGuard fail-closed 鉴权；所有写操作在单事务内同时写入 room_command_receipts 保证幂等与冲突拦截；目录导入/导出经进程内串行锁保护回执与磁盘 I/O。
// 不变量：活跃模板 name_key 全局唯一；update 受 expectedHeadVersion CAS 保护；hard 删除在存在 room_member_instances 引用时失败关闭；同 commandId 异 payload 一律报 conflict。
// oxlint-disable effecttsgo/node-builtin-import -- Uses node:crypto randomUUID and node:path resolve for deterministic template IDs and canonical request hashes.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import {
  BOT_TEMPLATE_WS_METHODS,
  BotTemplate,
  BotTemplateError,
  BotTemplateId,
  BotTemplateSource,
  BotTemplateSpec,
  BotTemplateStatus,
  BotTemplateVersion,
  botTemplateSpecContentHash,
  canonicalJsonDigest,
  type BotTemplateCloneInput,
  type BotTemplateCreateInput,
  type BotTemplateExportDirectoryInput,
  type BotTemplateExportDirectoryResult,
  type BotTemplateGetInput,
  type BotTemplateGetVersionInput,
  type BotTemplateImportDirectoryInput,
  type BotTemplateImportDirectoryResult,
  type BotTemplateListInput,
  type BotTemplateListResult,
  type BotTemplateListVersionsInput,
  type BotTemplateListVersionsResult,
  type BotTemplateRemoveInput,
  type BotTemplateRemoveMode,
  type BotTemplateRemoveResult,
  type BotTemplateRestoreInput,
  type BotTemplateUpdateInput,
} from "@n9tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { authorizeBotTemplateAction } from "../rooms/access/RoomManagementGuard.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import { exportBotBundleDirectory, importBotBundleDirectory } from "./botBundleAdapter.ts";
import { modelSelectionsEqual } from "@n9tools/shared/model";
import {
  loadModelValidationContext,
  resolveEnvironmentDefaultModel,
  validateModelSelection,
  type ModelValidationDependencies,
} from "../rooms/modelValidation.ts";
import type { ModelSelection } from "@n9tools/contracts";

interface TemplateJoinedRow {
  readonly template_id: string;
  readonly name: string;
  readonly name_key: string;
  readonly status: string;
  readonly head_version: number;
  readonly source_json: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly deleted_at: string | null;
  readonly spec_json: string;
  readonly content_hash: string;
}

interface TemplateVersionRow {
  readonly template_id: string;
  readonly version: number;
  readonly spec_json: string;
  readonly content_hash: string;
  readonly change_note: string | null;
  readonly created_at: string;
}

interface CommandReceiptRow {
  readonly domain: string;
  readonly scope_id: string;
  readonly action: string;
  readonly request_hash: string;
  readonly result_json: string;
}

const SpecJson = Schema.fromJsonString(BotTemplateSpec);
const SourceJson = Schema.fromJsonString(BotTemplateSource);
const UnknownJson = Schema.fromJsonString(Schema.Unknown);

const decodeSpecJson = Schema.decodeUnknownSync(SpecJson);
const encodeSpecJson = Schema.encodeSync(SpecJson);
const decodeSourceJson = Schema.decodeUnknownSync(SourceJson);
const encodeSourceJson = Schema.encodeSync(SourceJson);
const decodeUnknownJson = Schema.decodeUnknownSync(UnknownJson);
const encodeUnknownJson = Schema.encodeSync(UnknownJson);
const decodeStatus = Schema.decodeUnknownSync(BotTemplateStatus);
const decodeTemplate = Schema.decodeUnknownSync(BotTemplate);
const decodeTemplateVersion = Schema.decodeUnknownSync(BotTemplateVersion);
const isBotTemplateError = Schema.is(BotTemplateError);

const normalizeNameKey = (name: string): string => name.trim().toLowerCase();

const mapSqlError = (error: SqlError.SqlError): BotTemplateError =>
  new BotTemplateError({
    code: "internal",
    message: error.message,
  });

const mapDecodeError = (context: string, error: unknown): BotTemplateError =>
  new BotTemplateError({
    code: "internal",
    message: `Failed to decode ${context}: ${error instanceof Error ? error.message : String(error)}`,
  });

const decodeTemplateRow = (row: TemplateJoinedRow): Effect.Effect<BotTemplate, BotTemplateError> =>
  Effect.try({
    try: () =>
      decodeTemplate({
        templateId: row.template_id,
        name: row.name,
        status: decodeStatus(row.status),
        headVersion: Number(row.head_version),
        spec: decodeSpecJson(row.spec_json),
        contentHash: row.content_hash,
        source: decodeSourceJson(row.source_json),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        deletedAt: row.deleted_at,
      }),
    catch: (error) => mapDecodeError(`bot template '${row.template_id}'`, error),
  });

const decodeVersionRow = (
  row: TemplateVersionRow,
): Effect.Effect<BotTemplateVersion, BotTemplateError> =>
  Effect.try({
    try: () =>
      decodeTemplateVersion({
        templateId: row.template_id,
        version: Number(row.version),
        spec: decodeSpecJson(row.spec_json),
        contentHash: row.content_hash,
        changeNote: row.change_note,
        createdAt: row.created_at,
      }),
    catch: (error) =>
      mapDecodeError(`bot template version '${row.template_id}@v${row.version}'`, error),
  });

const decodeSpecFromRow = (
  templateId: string,
  specJson: string,
): Effect.Effect<BotTemplateSpec, BotTemplateError> =>
  Effect.try({
    try: () => decodeSpecJson(specJson),
    catch: (error) => mapDecodeError(`spec for bot template '${templateId}'`, error),
  });

const decodeSourceFromRow = (
  templateId: string,
  sourceJson: string,
): Effect.Effect<BotTemplateSource, BotTemplateError> =>
  Effect.try({
    try: () => decodeSourceJson(sourceJson),
    catch: (error) => mapDecodeError(`source for bot template '${templateId}'`, error),
  });

export interface BotTemplateServiceShape {
  readonly list: (
    input: BotTemplateListInput,
  ) => Effect.Effect<BotTemplateListResult, BotTemplateError>;
  readonly get: (input: BotTemplateGetInput) => Effect.Effect<BotTemplate, BotTemplateError>;
  readonly getVersion: (
    input: BotTemplateGetVersionInput,
  ) => Effect.Effect<BotTemplateVersion, BotTemplateError>;
  readonly listVersions: (
    input: BotTemplateListVersionsInput,
  ) => Effect.Effect<BotTemplateListVersionsResult, BotTemplateError>;
  readonly create: (input: BotTemplateCreateInput) => Effect.Effect<BotTemplate, BotTemplateError>;
  readonly update: (input: BotTemplateUpdateInput) => Effect.Effect<BotTemplate, BotTemplateError>;
  readonly clone: (input: BotTemplateCloneInput) => Effect.Effect<BotTemplate, BotTemplateError>;
  readonly remove: (
    input: BotTemplateRemoveInput,
  ) => Effect.Effect<BotTemplateRemoveResult, BotTemplateError>;
  readonly restore: (
    input: BotTemplateRestoreInput,
  ) => Effect.Effect<BotTemplate, BotTemplateError>;
  readonly importDirectory: (
    input: BotTemplateImportDirectoryInput,
  ) => Effect.Effect<BotTemplateImportDirectoryResult, BotTemplateError>;
  readonly exportDirectory: (
    input: BotTemplateExportDirectoryInput,
  ) => Effect.Effect<BotTemplateExportDirectoryResult, BotTemplateError>;
}

export class BotTemplateService extends Context.Service<
  BotTemplateService,
  BotTemplateServiceShape
>()("n9/bots/BotTemplateService") {}

const makeBotTemplateService = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const modelValidationDeps: ModelValidationDependencies = {
    settings: serverSettings,
    providerRegistry,
  };
  // Serializes directory import/export receipt checks + filesystem I/O without coupling to room locks.
  const ioLock = yield* Semaphore.make(1);

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const normalizeTemplateModel = Effect.fn("BotTemplateService.normalizeTemplateModel")(function* (
    spec: BotTemplateSpec,
    previousDefaultModel?: ModelSelection | undefined,
  ) {
    if (
      previousDefaultModel !== undefined &&
      modelSelectionsEqual(previousDefaultModel, spec.defaultModel)
    ) {
      return spec;
    }
    const context = yield* loadModelValidationContext(modelValidationDeps);
    const check = validateModelSelection(context, spec.defaultModel, {
      projectId: null,
      allowProjectEnabled: true,
    });
    if (!check.ok || check.normalizedSelection === null) {
      return yield* new BotTemplateError({
        code: check.issue?.code ?? "invalid_request",
        message: check.issue?.message ?? "Invalid model selection.",
      });
    }
    return { ...spec, defaultModel: check.normalizedSelection };
  });

  const loadTemplateRow = (
    templateId: string,
  ): Effect.Effect<TemplateJoinedRow | undefined, BotTemplateError> =>
    sql<TemplateJoinedRow>`
      SELECT
        t.template_id,
        t.name,
        t.name_key,
        t.status,
        t.head_version,
        t.source_json,
        t.created_at,
        t.updated_at,
        t.deleted_at,
        v.spec_json,
        v.content_hash
      FROM bot_templates t
      JOIN bot_template_versions v
        ON v.template_id = t.template_id AND v.version = t.head_version
      WHERE t.template_id = ${templateId}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => rows[0]),
      Effect.mapError(mapSqlError),
    );

  const assertActiveNameAvailable = (
    name: string,
    excludeTemplateId?: string,
  ): Effect.Effect<void, BotTemplateError> => {
    const nameKey = normalizeNameKey(name);
    const query =
      excludeTemplateId === undefined
        ? sql<{ readonly template_id: string }>`
            SELECT template_id
            FROM bot_templates
            WHERE name_key = ${nameKey} AND status <> 'deleted'
            LIMIT 1
          `
        : sql<{ readonly template_id: string }>`
            SELECT template_id
            FROM bot_templates
            WHERE name_key = ${nameKey}
              AND status <> 'deleted'
              AND template_id <> ${excludeTemplateId}
            LIMIT 1
          `;
    return query.pipe(
      Effect.mapError(mapSqlError),
      Effect.flatMap((rows) =>
        rows.length > 0
          ? Effect.fail(
              new BotTemplateError({
                code: "conflict",
                message: `An active bot template named '${name}' already exists.`,
              }),
            )
          : Effect.void,
      ),
    );
  };

  const checkReceipt = <A>(params: {
    readonly commandId: string;
    readonly scopeId: string;
    readonly action: string;
    readonly requestHash: string;
  }): Effect.Effect<A | undefined, BotTemplateError> =>
    sql<CommandReceiptRow>`
      SELECT domain, scope_id, action, request_hash, result_json
      FROM room_command_receipts
      WHERE command_id = ${params.commandId}
      LIMIT 1
    `.pipe(
      Effect.mapError(mapSqlError),
      Effect.flatMap((rows) => {
        const existing = rows[0];
        if (existing === undefined) return Effect.undefined;
        if (
          existing.domain === "bot_template" &&
          existing.scope_id === params.scopeId &&
          existing.action === params.action &&
          existing.request_hash === params.requestHash
        ) {
          return Effect.try({
            try: () => decodeUnknownJson(existing.result_json) as A,
            catch: () =>
              new BotTemplateError({
                code: "internal",
                message: `Stored receipt for command '${params.commandId}' is malformed.`,
              }),
          });
        }
        return Effect.fail(
          new BotTemplateError({
            code: "conflict",
            message: `Command id '${params.commandId}' was already used for a different request.`,
          }),
        );
      }),
    );

  const saveReceipt = (params: {
    readonly commandId: string;
    readonly scopeId: string;
    readonly action: string;
    readonly requestHash: string;
    readonly result: unknown;
    readonly createdAt: string;
  }): Effect.Effect<void, BotTemplateError> =>
    sql`
      INSERT INTO room_command_receipts (
        command_id,
        domain,
        scope_id,
        action,
        request_hash,
        result_json,
        created_at
      )
      VALUES (
        ${params.commandId},
        'bot_template',
        ${params.scopeId},
        ${params.action},
        ${params.requestHash},
        ${encodeUnknownJson(params.result)},
        ${params.createdAt}
      )
    `.pipe(Effect.asVoid, Effect.mapError(mapSqlError));

  const withIdempotentTransaction = <A>(params: {
    readonly commandId: string | undefined;
    readonly scopeId: string;
    readonly action: string;
    readonly requestHash: string;
    readonly execute: (now: string) => Effect.Effect<A, BotTemplateError>;
  }): Effect.Effect<A, BotTemplateError> =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          if (params.commandId !== undefined) {
            const replayed = yield* checkReceipt<A>({
              commandId: params.commandId,
              scopeId: params.scopeId,
              action: params.action,
              requestHash: params.requestHash,
            });
            if (replayed !== undefined) return replayed;
          }
          const now = yield* nowIso;
          const result = yield* params.execute(now);
          if (params.commandId !== undefined) {
            yield* saveReceipt({
              commandId: params.commandId,
              scopeId: params.scopeId,
              action: params.action,
              requestHash: params.requestHash,
              result,
              createdAt: now,
            });
          }
          return result;
        }),
      )
      .pipe(
        Effect.catchIf(
          (error): error is SqlError.SqlError => !isBotTemplateError(error),
          (error) => Effect.fail(mapSqlError(error)),
        ),
      );

  const list: BotTemplateServiceShape["list"] = Effect.fn("BotTemplateService.list")(
    function* (input) {
      yield* authorizeBotTemplateAction(BOT_TEMPLATE_WS_METHODS.botTemplatesList);
      const rows = yield* (
        input.includeDeleted
          ? sql<TemplateJoinedRow>`
              SELECT
                t.template_id,
                t.name,
                t.name_key,
                t.status,
                t.head_version,
                t.source_json,
                t.created_at,
                t.updated_at,
                t.deleted_at,
                v.spec_json,
                v.content_hash
              FROM bot_templates t
              JOIN bot_template_versions v
                ON v.template_id = t.template_id AND v.version = t.head_version
              WHERE CASE WHEN json_valid(t.source_json) THEN json_extract(t.source_json, '$.kind') END IS NOT 'bot_snapshot'
              ORDER BY t.updated_at DESC, t.template_id ASC
            `
          : sql<TemplateJoinedRow>`
              SELECT
                t.template_id,
                t.name,
                t.name_key,
                t.status,
                t.head_version,
                t.source_json,
                t.created_at,
                t.updated_at,
                t.deleted_at,
                v.spec_json,
                v.content_hash
              FROM bot_templates t
              JOIN bot_template_versions v
                ON v.template_id = t.template_id AND v.version = t.head_version
              WHERE t.status = 'active'
                AND CASE WHEN json_valid(t.source_json) THEN json_extract(t.source_json, '$.kind') END IS NOT 'bot_snapshot'
              ORDER BY t.updated_at DESC, t.template_id ASC
            `
      ).pipe(Effect.mapError(mapSqlError));
      const templates = yield* Effect.forEach(rows, decodeTemplateRow);
      return { templates };
    },
  );

  const get: BotTemplateServiceShape["get"] = Effect.fn("BotTemplateService.get")(
    function* (input) {
      yield* authorizeBotTemplateAction(BOT_TEMPLATE_WS_METHODS.botTemplatesGet);
      const row = yield* loadTemplateRow(input.templateId);
      if (row === undefined) {
        return yield* new BotTemplateError({
          code: "not_found",
          message: `Bot template '${input.templateId}' was not found.`,
        });
      }
      return yield* decodeTemplateRow(row);
    },
  );

  const getVersion: BotTemplateServiceShape["getVersion"] = Effect.fn(
    "BotTemplateService.getVersion",
  )(function* (input) {
    yield* authorizeBotTemplateAction(BOT_TEMPLATE_WS_METHODS.botTemplatesGetVersion);
    const rows = yield* sql<TemplateVersionRow>`
      SELECT template_id, version, spec_json, content_hash, change_note, created_at
      FROM bot_template_versions
      WHERE template_id = ${input.templateId} AND version = ${input.version}
      LIMIT 1
    `.pipe(Effect.mapError(mapSqlError));
    const row = rows[0];
    if (row === undefined) {
      return yield* new BotTemplateError({
        code: "not_found",
        message: `Version ${input.version} of bot template '${input.templateId}' was not found.`,
      });
    }
    return yield* decodeVersionRow(row);
  });

  const listVersions: BotTemplateServiceShape["listVersions"] = Effect.fn(
    "BotTemplateService.listVersions",
  )(function* (input) {
    yield* authorizeBotTemplateAction(BOT_TEMPLATE_WS_METHODS.botTemplatesListVersions);
    const existing = yield* loadTemplateRow(input.templateId);
    if (existing === undefined) {
      return yield* new BotTemplateError({
        code: "not_found",
        message: `Bot template '${input.templateId}' was not found.`,
      });
    }
    const rows = yield* sql<TemplateVersionRow>`
      SELECT template_id, version, spec_json, content_hash, change_note, created_at
      FROM bot_template_versions
      WHERE template_id = ${input.templateId}
      ORDER BY version DESC
    `.pipe(Effect.mapError(mapSqlError));
    const versions = yield* Effect.forEach(rows, decodeVersionRow);
    return { versions };
  });

  const create: BotTemplateServiceShape["create"] = Effect.fn("BotTemplateService.create")(
    function* (input) {
      yield* authorizeBotTemplateAction(BOT_TEMPLATE_WS_METHODS.botTemplatesCreate);
      const trimmedName = input.name.trim();
      const requestHash = canonicalJsonDigest({
        name: trimmedName,
        spec: input.spec,
        changeNote: input.changeNote ?? null,
      });
      return yield* withIdempotentTransaction({
        commandId: input.commandId,
        scopeId: "global",
        action: BOT_TEMPLATE_WS_METHODS.botTemplatesCreate,
        requestHash,
        execute: Effect.fnUntraced(function* (now) {
          yield* assertActiveNameAvailable(trimmedName);
          const templateId = BotTemplateId.make(`tpl:${NodeCrypto.randomUUID()}`);
          const spec = yield* normalizeTemplateModel(input.spec);
          const contentHash = botTemplateSpecContentHash(spec);
          const source: BotTemplateSource = { kind: "manual" };

          yield* sql`
            INSERT INTO bot_templates (
              template_id,
              name,
              name_key,
              status,
              head_version,
              source_json,
              created_at,
              updated_at,
              deleted_at
            )
            VALUES (
              ${templateId},
              ${trimmedName},
              ${normalizeNameKey(trimmedName)},
              'active',
              1,
              ${encodeSourceJson(source)},
              ${now},
              ${now},
              NULL
            )
          `.pipe(Effect.mapError(mapSqlError));

          yield* sql`
            INSERT INTO bot_template_versions (
              template_id,
              version,
              spec_json,
              content_hash,
              change_note,
              created_at
            )
            VALUES (
              ${templateId},
              1,
              ${encodeSpecJson(spec)},
              ${contentHash},
              ${input.changeNote ?? null},
              ${now}
            )
          `.pipe(Effect.mapError(mapSqlError));

          return decodeTemplate({
            templateId,
            name: trimmedName,
            status: "active",
            headVersion: 1,
            spec,
            contentHash,
            source,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
          });
        }),
      });
    },
  );

  const update: BotTemplateServiceShape["update"] = Effect.fn("BotTemplateService.update")(
    function* (input) {
      yield* authorizeBotTemplateAction(BOT_TEMPLATE_WS_METHODS.botTemplatesUpdate);
      const trimmedInputName = input.name?.trim();
      const requestHash = canonicalJsonDigest({
        templateId: input.templateId,
        expectedHeadVersion: input.expectedHeadVersion,
        name: trimmedInputName ?? null,
        spec: input.spec ?? null,
        changeNote: input.changeNote ?? null,
      });
      return yield* withIdempotentTransaction({
        commandId: input.commandId,
        scopeId: input.templateId,
        action: BOT_TEMPLATE_WS_METHODS.botTemplatesUpdate,
        requestHash,
        execute: Effect.fnUntraced(function* (now) {
          const current = yield* loadTemplateRow(input.templateId);
          if (current === undefined) {
            return yield* new BotTemplateError({
              code: "not_found",
              message: `Bot template '${input.templateId}' was not found.`,
            });
          }
          if (current.status === "deleted") {
            return yield* new BotTemplateError({
              code: "conflict",
              message: `Bot template '${input.templateId}' is deleted and must be restored before updating.`,
            });
          }
          if (Number(current.head_version) !== input.expectedHeadVersion) {
            return yield* new BotTemplateError({
              code: "conflict",
              message: `Expected headVersion ${input.expectedHeadVersion}, but template '${input.templateId}' is at version ${current.head_version}.`,
            });
          }

          const nextName = (trimmedInputName ?? current.name).trim();
          if (normalizeNameKey(nextName) !== current.name_key) {
            yield* assertActiveNameAvailable(nextName, input.templateId);
          }

          const currentSpec = yield* decodeSpecFromRow(input.templateId, current.spec_json);
          const rawNextSpec = input.spec ?? currentSpec;
          const nextSpec = yield* normalizeTemplateModel(rawNextSpec, currentSpec.defaultModel);
          const source = yield* decodeSourceFromRow(input.templateId, current.source_json);
          const nextVersion = Number(current.head_version) + 1;
          const nextContentHash = botTemplateSpecContentHash(nextSpec);

          yield* sql`
            INSERT INTO bot_template_versions (
              template_id,
              version,
              spec_json,
              content_hash,
              change_note,
              created_at
            )
            VALUES (
              ${input.templateId},
              ${nextVersion},
              ${encodeSpecJson(nextSpec)},
              ${nextContentHash},
              ${input.changeNote ?? null},
              ${now}
            )
          `.pipe(Effect.mapError(mapSqlError));

          yield* sql`
            UPDATE bot_templates
            SET
              name = ${nextName},
              name_key = ${normalizeNameKey(nextName)},
              head_version = ${nextVersion},
              updated_at = ${now}
            WHERE template_id = ${input.templateId}
          `.pipe(Effect.mapError(mapSqlError));

          return decodeTemplate({
            templateId: input.templateId,
            name: nextName,
            status: "active",
            headVersion: nextVersion,
            spec: nextSpec,
            contentHash: nextContentHash,
            source,
            createdAt: current.created_at,
            updatedAt: now,
            deletedAt: null,
          });
        }),
      });
    },
  );

  const clone: BotTemplateServiceShape["clone"] = Effect.fn("BotTemplateService.clone")(
    function* (input) {
      yield* authorizeBotTemplateAction(BOT_TEMPLATE_WS_METHODS.botTemplatesClone);
      const trimmedName = input.name.trim();
      const requestHash = canonicalJsonDigest({
        sourceTemplateId: input.sourceTemplateId,
        sourceVersion: input.sourceVersion ?? null,
        name: trimmedName,
      });
      return yield* withIdempotentTransaction({
        commandId: input.commandId,
        scopeId: input.sourceTemplateId,
        action: BOT_TEMPLATE_WS_METHODS.botTemplatesClone,
        requestHash,
        execute: Effect.fnUntraced(function* (now) {
          const sourceRow = yield* loadTemplateRow(input.sourceTemplateId);
          if (sourceRow === undefined) {
            return yield* new BotTemplateError({
              code: "not_found",
              message: `Source bot template '${input.sourceTemplateId}' was not found.`,
            });
          }
          const resolvedSourceVersion = input.sourceVersion ?? Number(sourceRow.head_version);
          const versionRows = yield* sql<TemplateVersionRow>`
            SELECT template_id, version, spec_json, content_hash, change_note, created_at
            FROM bot_template_versions
            WHERE template_id = ${input.sourceTemplateId} AND version = ${resolvedSourceVersion}
            LIMIT 1
          `.pipe(Effect.mapError(mapSqlError));
          const versionRow = versionRows[0];
          if (versionRow === undefined) {
            return yield* new BotTemplateError({
              code: "not_found",
              message: `Version ${resolvedSourceVersion} of source bot template '${input.sourceTemplateId}' was not found.`,
            });
          }

          yield* assertActiveNameAvailable(trimmedName);
          const clonedSpec = yield* normalizeTemplateModel(
            yield* decodeSpecFromRow(input.sourceTemplateId, versionRow.spec_json),
          );
          const templateId = BotTemplateId.make(`tpl:${NodeCrypto.randomUUID()}`);
          const contentHash = botTemplateSpecContentHash(clonedSpec);
          const source: BotTemplateSource = {
            kind: "cloned",
            sourceTemplateId: input.sourceTemplateId,
            sourceVersion: resolvedSourceVersion,
          };

          yield* sql`
            INSERT INTO bot_templates (
              template_id,
              name,
              name_key,
              status,
              head_version,
              source_json,
              created_at,
              updated_at,
              deleted_at
            )
            VALUES (
              ${templateId},
              ${trimmedName},
              ${normalizeNameKey(trimmedName)},
              'active',
              1,
              ${encodeSourceJson(source)},
              ${now},
              ${now},
              NULL
            )
          `.pipe(Effect.mapError(mapSqlError));

          yield* sql`
            INSERT INTO bot_template_versions (
              template_id,
              version,
              spec_json,
              content_hash,
              change_note,
              created_at
            )
            VALUES (
              ${templateId},
              1,
              ${encodeSpecJson(clonedSpec)},
              ${contentHash},
              ${`Cloned from ${input.sourceTemplateId}@v${resolvedSourceVersion}`},
              ${now}
            )
          `.pipe(Effect.mapError(mapSqlError));

          return decodeTemplate({
            templateId,
            name: trimmedName,
            status: "active",
            headVersion: 1,
            spec: clonedSpec,
            contentHash,
            source,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
          });
        }),
      });
    },
  );

  const remove: BotTemplateServiceShape["remove"] = Effect.fn("BotTemplateService.remove")(
    function* (input) {
      yield* authorizeBotTemplateAction(BOT_TEMPLATE_WS_METHODS.botTemplatesRemove);
      const mode: BotTemplateRemoveMode = input.mode ?? "soft";
      const requestHash = canonicalJsonDigest({
        templateId: input.templateId,
        mode,
      });
      return yield* withIdempotentTransaction<BotTemplateRemoveResult>({
        commandId: input.commandId,
        scopeId: input.templateId,
        action: BOT_TEMPLATE_WS_METHODS.botTemplatesRemove,
        requestHash,
        execute: Effect.fnUntraced(function* (now) {
          const current = yield* loadTemplateRow(input.templateId);
          if (current === undefined) {
            return yield* new BotTemplateError({
              code: "not_found",
              message: `Bot template '${input.templateId}' was not found.`,
            });
          }

          if (mode === "soft") {
            if (current.status === "deleted") {
              return {
                templateId: input.templateId,
                mode: "soft",
                deletedAt: current.deleted_at,
              };
            }
            yield* sql`
              UPDATE bot_templates
              SET status = 'deleted', deleted_at = ${now}, updated_at = ${now}
              WHERE template_id = ${input.templateId}
            `.pipe(Effect.mapError(mapSqlError));
            return {
              templateId: input.templateId,
              mode: "soft",
              deletedAt: now,
            };
          }

          // Hard delete is forbidden if any room_member_instances row (including tombstones) references this template.
          const instancesTable = yield* sql<{ readonly name: string }>`
            SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'room_member_instances'
          `.pipe(Effect.mapError(mapSqlError));
          if (instancesTable.length > 0) {
            const refs = yield* sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count
              FROM room_member_instances
              WHERE template_id = ${input.templateId}
            `.pipe(Effect.mapError(mapSqlError));
            if ((refs[0]?.count ?? 0) > 0) {
              return yield* new BotTemplateError({
                code: "in_use",
                message: `Bot template '${input.templateId}' is still referenced by room member instances and cannot be hard-deleted.`,
              });
            }
          }

          const botsTable = yield* sql<{ readonly name: string }>`
            SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'bots'
          `.pipe(Effect.mapError(mapSqlError));
          if (botsTable.length > 0) {
            const botRefs = yield* sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count FROM bots
              WHERE template_id = ${input.templateId}
            `.pipe(Effect.mapError(mapSqlError));
            if ((botRefs[0]?.count ?? 0) > 0) {
              return yield* new BotTemplateError({
                code: "in_use",
                message: `Bot template '${input.templateId}' is still referenced by Bot instances and cannot be hard-deleted.`,
              });
            }
          }

          yield* sql`
            DELETE FROM bot_templates WHERE template_id = ${input.templateId}
          `.pipe(Effect.mapError(mapSqlError));
          return {
            templateId: input.templateId,
            mode: "hard",
            deletedAt: now,
          };
        }),
      });
    },
  );

  const restore: BotTemplateServiceShape["restore"] = Effect.fn("BotTemplateService.restore")(
    function* (input) {
      yield* authorizeBotTemplateAction(BOT_TEMPLATE_WS_METHODS.botTemplatesRestore);
      const trimmedNewName = input.newName?.trim();
      const requestHash = canonicalJsonDigest({
        templateId: input.templateId,
        newName: trimmedNewName ?? null,
      });
      return yield* withIdempotentTransaction({
        commandId: input.commandId,
        scopeId: input.templateId,
        action: BOT_TEMPLATE_WS_METHODS.botTemplatesRestore,
        requestHash,
        execute: Effect.fnUntraced(function* (now) {
          const current = yield* loadTemplateRow(input.templateId);
          if (current === undefined) {
            return yield* new BotTemplateError({
              code: "not_found",
              message: `Bot template '${input.templateId}' was not found.`,
            });
          }
          if (current.status === "active") {
            if (
              trimmedNewName === undefined ||
              normalizeNameKey(trimmedNewName) === current.name_key
            ) {
              return yield* decodeTemplateRow(current);
            }
            return yield* new BotTemplateError({
              code: "conflict",
              message: `Bot template '${input.templateId}' is already active.`,
            });
          }

          const targetName = (trimmedNewName ?? current.name).trim();
          yield* assertActiveNameAvailable(targetName, input.templateId);
          const spec = yield* decodeSpecFromRow(input.templateId, current.spec_json);
          const source = yield* decodeSourceFromRow(input.templateId, current.source_json);

          yield* sql`
            UPDATE bot_templates
            SET
              status = 'active',
              deleted_at = NULL,
              name = ${targetName},
              name_key = ${normalizeNameKey(targetName)},
              updated_at = ${now}
            WHERE template_id = ${input.templateId}
          `.pipe(Effect.mapError(mapSqlError));

          return decodeTemplate({
            templateId: input.templateId,
            name: targetName,
            status: "active",
            headVersion: Number(current.head_version),
            spec,
            contentHash: current.content_hash,
            source,
            createdAt: current.created_at,
            updatedAt: now,
            deletedAt: null,
          });
        }),
      });
    },
  );

  const importDirectory: BotTemplateServiceShape["importDirectory"] = Effect.fn(
    "BotTemplateService.importDirectory",
  )(function* (input) {
    yield* authorizeBotTemplateAction(BOT_TEMPLATE_WS_METHODS.botTemplatesImportDirectory);
    const trimmedOverrideName = input.name?.trim();
    const requestHash = canonicalJsonDigest({
      directoryPath: NodePath.resolve(input.directoryPath),
      name: trimmedOverrideName ?? null,
    });

    return yield* ioLock.withPermits(1)(
      Effect.gen(function* () {
        // Check receipt BEFORE touching disk so idempotent replay works even if disk changed,
        // and cross-action / mismatched commandId fails closed immediately.
        if (input.commandId !== undefined) {
          const replayed = yield* checkReceipt<BotTemplateImportDirectoryResult>({
            commandId: input.commandId,
            scopeId: "global",
            action: BOT_TEMPLATE_WS_METHODS.botTemplatesImportDirectory,
            requestHash,
          });
          if (replayed !== undefined) return replayed;
        }

        const imported = yield* importBotBundleDirectory(input.directoryPath, trimmedOverrideName);
        const importedName = imported.name.trim();
        let importedSpec: BotTemplateSpec;
        if (imported.defaultModelProvided && imported.spec.defaultModel !== undefined) {
          importedSpec = yield* normalizeTemplateModel({
            ...imported.spec,
            defaultModel: imported.spec.defaultModel,
          } as BotTemplateSpec);
        } else {
          const resolved = resolveEnvironmentDefaultModel(
            yield* loadModelValidationContext(modelValidationDeps),
            {
              projectId: null,
              allowProjectEnabled: true,
            },
          );
          if (resolved.selection === null) {
            return yield* new BotTemplateError({
              code: "invalid_request",
              message: `Unable to resolve a default model for imported Bot template '${importedName}': ${resolved.issue ?? "No available text model is configured."}`,
            });
          }
          importedSpec = { ...imported.spec, defaultModel: resolved.selection } as BotTemplateSpec;
        }
        const contentHash = botTemplateSpecContentHash(importedSpec);

        return yield* withIdempotentTransaction<BotTemplateImportDirectoryResult>({
          commandId: input.commandId,
          scopeId: "global",
          action: BOT_TEMPLATE_WS_METHODS.botTemplatesImportDirectory,
          requestHash,
          execute: Effect.fnUntraced(function* (now) {
            yield* assertActiveNameAvailable(importedName);
            const templateId = BotTemplateId.make(`tpl:${NodeCrypto.randomUUID()}`);
            const source: BotTemplateSource = {
              kind: "imported_directory",
              sourcePath: imported.canonicalRoot,
            };

            yield* sql`
              INSERT INTO bot_templates (
                template_id,
                name,
                name_key,
                status,
                head_version,
                source_json,
                created_at,
                updated_at,
                deleted_at
              )
              VALUES (
                ${templateId},
                ${importedName},
                ${normalizeNameKey(importedName)},
                'active',
                1,
                ${encodeSourceJson(source)},
                ${now},
                ${now},
                NULL
              )
            `.pipe(Effect.mapError(mapSqlError));

            yield* sql`
              INSERT INTO bot_template_versions (
                template_id,
                version,
                spec_json,
                content_hash,
                change_note,
                created_at
              )
              VALUES (
                ${templateId},
                1,
                ${encodeSpecJson(importedSpec)},
                ${contentHash},
                ${`Imported from ${imported.canonicalRoot}`},
                ${now}
              )
            `.pipe(Effect.mapError(mapSqlError));

            const template = decodeTemplate({
              templateId,
              name: importedName,
              status: "active",
              headVersion: 1,
              spec: importedSpec,
              contentHash,
              source,
              createdAt: now,
              updatedAt: now,
              deletedAt: null,
            });
            return { template, warnings: imported.warnings };
          }),
        });
      }),
    );
  });

  const exportDirectory: BotTemplateServiceShape["exportDirectory"] = Effect.fn(
    "BotTemplateService.exportDirectory",
  )(function* (input) {
    yield* authorizeBotTemplateAction(BOT_TEMPLATE_WS_METHODS.botTemplatesExportDirectory);
    const requestHash = canonicalJsonDigest({
      templateId: input.templateId,
      version: input.version ?? null,
      directoryPath: NodePath.resolve(input.directoryPath),
      overwrite: input.overwrite ?? false,
    });

    return yield* ioLock.withPermits(1)(
      Effect.gen(function* () {
        if (input.commandId !== undefined) {
          const replayed = yield* checkReceipt<BotTemplateExportDirectoryResult>({
            commandId: input.commandId,
            scopeId: input.templateId,
            action: BOT_TEMPLATE_WS_METHODS.botTemplatesExportDirectory,
            requestHash,
          });
          if (replayed !== undefined) return replayed;
        }

        const current = yield* loadTemplateRow(input.templateId);
        if (current === undefined) {
          return yield* new BotTemplateError({
            code: "not_found",
            message: `Bot template '${input.templateId}' was not found.`,
          });
        }
        const targetVersion = input.version ?? Number(current.head_version);
        const versionRows = yield* sql<TemplateVersionRow>`
          SELECT template_id, version, spec_json, content_hash, change_note, created_at
          FROM bot_template_versions
          WHERE template_id = ${input.templateId} AND version = ${targetVersion}
          LIMIT 1
        `.pipe(Effect.mapError(mapSqlError));
        const versionRow = versionRows[0];
        if (versionRow === undefined) {
          return yield* new BotTemplateError({
            code: "not_found",
            message: `Version ${targetVersion} of bot template '${input.templateId}' was not found.`,
          });
        }

        const spec = yield* decodeSpecFromRow(input.templateId, versionRow.spec_json);
        const exported = yield* exportBotBundleDirectory({
          directoryPath: input.directoryPath,
          name: current.name,
          spec,
          overwrite: input.overwrite ?? false,
        });

        const result: BotTemplateExportDirectoryResult = {
          templateId: input.templateId,
          version: targetVersion,
          directoryPath: exported.canonicalRoot,
          filesWritten: exported.filesWritten,
        };

        if (input.commandId !== undefined) {
          yield* withIdempotentTransaction<BotTemplateExportDirectoryResult>({
            commandId: input.commandId,
            scopeId: input.templateId,
            action: BOT_TEMPLATE_WS_METHODS.botTemplatesExportDirectory,
            requestHash,
            execute: () => Effect.succeed(result),
          });
        }

        return result;
      }),
    );
  });

  return {
    list,
    get,
    getVersion,
    listVersions,
    create,
    update,
    clone,
    remove,
    restore,
    importDirectory,
    exportDirectory,
  } satisfies BotTemplateServiceShape;
});

export const layer = Layer.effect(BotTemplateService, makeBotTemplateService);
