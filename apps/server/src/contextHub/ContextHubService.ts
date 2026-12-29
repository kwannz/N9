// 职责：实现 Room 隔离的 Context Hub 条目、SSOT CAS 写入、大文本指针 TTL 清理与分层 skill 查询。
// 边界：所有操作要求调用方传入服务端绑定的 principal；不信任参数中的 room/owner 名。
// 不变量：任何读写都限定在 principal.roomId；未授权成员不能写 SSOT；CAS 冲突返回 VERSION_CONFLICT。
import {
  BotTemplateSpec,
  RoomId,
  RoomMemberCapability,
  RoomMemberInstanceId,
  RoomMemberOverrides,
  RoomOrchestrationPolicy,
  RuntimeMode,
} from "@n9tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveEffectiveMemberConfig } from "../rooms/memberUpgrade.ts";
import { LEGACY_ROOM_ACCESS_MESSAGE } from "../rooms/access/ThreadAccessPolicyPort.ts";
import { storeLargeTextPointer, type LargeTextPointerSaved } from "./largeTextPointer.ts";
import {
  getSkillRow,
  InvalidSkillSourceError,
  isSkillLayer,
  reconcileSessionSkillRows,
  refreshSkillIndex,
  searchSkillsIndex,
  sessionSkillMetadata,
  type ContextHubPrincipal,
  type ContextHubSkillLayer,
  type ContextHubSkillSearchResult,
  type ContextHubSkillSearchInput,
  type SkillSourceRoot,
} from "./skillIndex.ts";
import { MAX_TOOL_PAYLOAD_BYTES, jsonByteLength } from "./mcpWireBudget.ts";
import {
  directory,
  parseSections,
  readPage,
  resolveSection,
  safeSnippetStart,
  truncateCodeUnits,
} from "./sections.ts";
import type { PageData, Section } from "./sections.ts";

export type {
  ContextHubPrincipal,
  ContextHubSkillLayer,
  ContextHubSkillSearchInput,
  ContextHubSkillSearchResult,
} from "./skillIndex.ts";

export const SESSION_SCOPE_PREFIX = "skill:session:";

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeSpec = Schema.decodeUnknownOption(BotTemplateSpec);
const decodeOverrides = Schema.decodeUnknownOption(RoomMemberOverrides);
const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeMode);
const decodeOrchestration = Schema.decodeUnknownOption(RoomOrchestrationPolicy);
const decodeCapabilities = Schema.decodeUnknownOption(Schema.Array(RoomMemberCapability));
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const ROOM_CONTEXT_WRITE_CAPABILITY: RoomMemberCapability = "room.context.write";
const MAX_SSOT_PATCH_LIST_ITEMS = 50;
const MAX_SSOT_LIST_ITEMS = 200;
const MAX_SSOT_RECORD_BYTES = 64 * 1024;

export interface ContextHubErrorShape {
  readonly code: ContextHubErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>> | undefined;
}

export const ContextHubErrorCode = Schema.Literals([
  "INVALID_PARAMS",
  "NOT_FOUND",
  "SECTION_NOT_FOUND",
  "BUDGET_TOO_SMALL",
  "FORBIDDEN",
  "capability_denied",
  "SSOT_WRITE_FORBIDDEN",
  "VERSION_CONFLICT",
  "room_member_revoked",
  "room_mcp_disabled",
  "INTERNAL",
]);
export type ContextHubErrorCode = typeof ContextHubErrorCode.Type;

export class ContextHubError extends Schema.TaggedError<ContextHubError>()("ContextHubError", {
  code: ContextHubErrorCode,
  message: Schema.String,
  details: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
}) {}

const hubError = (
  code: ContextHubErrorCode,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): ContextHubError =>
  new ContextHubError({
    code,
    message,
    ...(details === undefined ? {} : { details }),
  });

function validateField(value: unknown, label: string, min: number, max: number): string {
  if (typeof value !== "string") {
    throw hubError("INVALID_PARAMS", `${label} must be a string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max || !trimmed.isWellFormed()) {
    throw hubError("INVALID_PARAMS", `${label} is invalid.`);
  }
  return trimmed;
}

function validateIdentifier(value: unknown, label: string, max: number): string {
  if (typeof value !== "string") {
    throw hubError("INVALID_PARAMS", `${label} must be a string.`);
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > max ||
    trimmed === "." ||
    trimmed === ".." ||
    !trimmed.isWellFormed()
  ) {
    throw hubError("INVALID_PARAMS", `${label} is invalid.`);
  }
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) {
    throw hubError("INVALID_PARAMS", `${label} contains forbidden characters.`);
  }
  if (trimmed.includes("://") || trimmed.startsWith("room:")) {
    throw hubError("INVALID_PARAMS", `${label} cannot cross rooms.`);
  }
  return trimmed;
}

function validateQuery(value: unknown): string {
  if (typeof value !== "string") {
    throw hubError("INVALID_PARAMS", "query must be a string.");
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 500) {
    throw hubError("INVALID_PARAMS", "query is invalid.");
  }
  if (!trimmed.isWellFormed() || /[\p{Cc}\p{Cs}]/u.test(trimmed.replace(/[\t\n\r]/gu, ""))) {
    throw hubError("INVALID_PARAMS", "query contains forbidden characters.");
  }
  return trimmed;
}

export interface EntryMetadata {
  readonly handle: string;
  readonly scope: string;
  readonly key: string;
  readonly title: string;
  readonly summary: string;
  readonly char_count: number;
  readonly section_count: number;
  readonly author_instance_id: string | null;
  readonly author_bot: string | null;
  readonly item_ref: string | null;
  readonly expires_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface ContextPutInput {
  readonly scope: string;
  readonly key: string;
  readonly title: string;
  readonly summary: string;
  readonly content: string;
  readonly item_ref?: string | undefined;
  readonly itemRef?: string | undefined;
  readonly expires_at?: string | number | undefined;
  readonly expiresAt?: string | number | undefined;
}

export interface ContextPutResult extends EntryMetadata {
  readonly sections: ReadonlyArray<Section>;
  readonly total_sections: number;
  readonly sections_truncated: boolean;
}

export interface ContextGetInput {
  readonly handle?: string | undefined;
  readonly scope?: string | undefined;
  readonly key?: string | undefined;
  readonly section?: string | number | undefined;
  readonly offset?: number | undefined;
  readonly max_chars?: number | undefined;
  readonly maxChars?: number | undefined;
  readonly full?: boolean | undefined;
}

export interface ContextGetResult extends EntryMetadata, PageData {}

export interface ContextIndexInput {
  readonly scope?: string | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}

export interface ContextIndexResult {
  readonly scope: string | null;
  readonly offset: number;
  readonly total_count: number;
  readonly count: number;
  readonly has_more: boolean;
  readonly next_offset: number | null;
  readonly truncated_by_budget: boolean;
  readonly entries: ReadonlyArray<EntryMetadata>;
}

export interface ContextSearchInput {
  readonly query: string;
  readonly scope?: string | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}

export interface ContextSearchHit {
  readonly handle: string;
  readonly scope: string;
  readonly key: string;
  readonly title: string;
  readonly updated_at: string;
  readonly char_count: number;
  readonly matched_section: { readonly index: number; readonly heading: string } | null;
  readonly snippet: string;
}

export interface ContextSearchResult {
  readonly query: string;
  readonly scope: string | null;
  readonly count: number;
  readonly hits: ReadonlyArray<ContextSearchHit>;
  readonly mode: "fts5" | "literal" | "hybrid" | "empty";
  readonly offset: number;
  readonly next_offset: number | null;
  readonly truncated_by_budget: boolean;
}

export interface ContextSsotView {
  readonly scope: string;
  readonly version: number;
  readonly exists: boolean;
  readonly updated_at: string | null;
  readonly goal_chars: number;
  readonly decision_count: number;
  readonly constraint_count: number;
  readonly open_question_count: number;
  readonly goal: string;
  readonly decisions: ReadonlyArray<string>;
  readonly constraints: ReadonlyArray<string>;
  readonly open_questions: ReadonlyArray<string>;
  readonly list_offset: number;
  readonly next_offset: number | null;
  readonly truncated_by_budget: boolean;
}

export interface ContextSsotGetInput {
  readonly scope: string;
  readonly list_offset?: number | undefined;
  readonly list_limit?: number | undefined;
  readonly listOffset?: number | undefined;
  readonly listLimit?: number | undefined;
}

export interface ContextSsotPatchInput {
  readonly scope: string;
  readonly expected_version?: number | undefined;
  readonly expectedVersion?: number | undefined;
  readonly goal?: string | undefined;
  readonly add_decisions?: ReadonlyArray<string> | undefined;
  readonly remove_decisions?: ReadonlyArray<string> | undefined;
  readonly add_constraints?: ReadonlyArray<string> | undefined;
  readonly remove_constraints?: ReadonlyArray<string> | undefined;
  readonly add_open_questions?: ReadonlyArray<string> | undefined;
  readonly remove_open_questions?: ReadonlyArray<string> | undefined;
}

export interface SkillGetInput {
  readonly skill_id: string;
  readonly section?: string | number | undefined;
  readonly offset?: number | undefined;
  readonly max_chars?: number | undefined;
  readonly maxChars?: number | undefined;
  readonly full?: boolean | undefined;
}

export interface LargeTextPointerInput {
  readonly content: string;
  readonly scope?: string | undefined;
  readonly key?: string | undefined;
  readonly messageId?: string | undefined;
  readonly title?: string | undefined;
  readonly summary?: string | undefined;
  readonly history?: boolean | undefined;
  readonly expires_at?: string | number | undefined;
  readonly expiresAt?: string | number | undefined;
  readonly timeout?: Duration.Input | undefined;
}

interface EntryRow {
  readonly id: number;
  readonly room_id: string;
  readonly owner: string;
  readonly scope: string;
  readonly key: string;
  readonly title: string;
  readonly summary: string;
  readonly content: string;
  readonly sections_json: string;
  readonly char_count: number;
  readonly author_instance_id: string | null;
  readonly item_ref: string | null;
  readonly expires_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface SearchRow extends EntryRow {
  readonly score: number | null;
}

interface MemberAuthRow {
  readonly status: string;
  readonly baseline_json: string;
  readonly overrides_json: string;
  readonly capabilities_json: string;
  readonly orchestration_json: string;
  readonly runtime_mode_ceiling: string;
  readonly archived_at: string | null;
  readonly project_binding: string;
}

const parseJsonOrDefault = <A>(
  raw: string,
  decode: (value: unknown) => Option.Option<A>,
  fallback: A,
): A => {
  const parsed = decodeUnknownJson(raw);
  if (Option.isNone(parsed)) return fallback;
  const decoded = decode(parsed.value);
  return Option.isSome(decoded) ? decoded.value : fallback;
};

const nowIso = Effect.fnUntraced(function* () {
  // oxlint-disable-next-line effecttsgo/global-date-in-effect -- TTL expiry compares against wall-clock time, not the test clock.
  return yield* Effect.sync(() => new Date().toISOString());
});

const internalError = () => hubError("INTERNAL", "Context Hub storage operation failed.");

const mapErrors = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, ContextHubError, R> =>
  effect.pipe(Effect.mapError((error) => (isContextHubError(error) ? error : internalError())));

function scopeOwner(
  principal: { readonly roomId: RoomId; readonly instanceId: RoomMemberInstanceId },
  scope: string,
): string {
  if (!scope.startsWith(SESSION_SCOPE_PREFIX)) return "";
  if (scope.slice(SESSION_SCOPE_PREFIX.length).length === 0) {
    throw hubError("INVALID_PARAMS", "Session scope requires a session id.");
  }
  // Any session-visible skill is bound to the calling instance, never another member.
  return principal.instanceId;
}

function parseCapabilities(raw: string): ReadonlyArray<RoomMemberCapability> {
  const parsed = decodeUnknownJson(raw);
  if (Option.isNone(parsed)) return [];
  return Option.getOrElse(decodeCapabilities(parsed.value), () => []);
}

function applyList(
  values: ReadonlyArray<string>,
  add: ReadonlyArray<string> = [],
  remove: ReadonlyArray<string> = [],
): string[] {
  const result = new Set(values);
  for (const value of remove) result.delete(value);
  for (const value of add) result.add(value);
  return [...result];
}

function validateList(value: unknown, label: string): ReadonlyArray<string> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw hubError("INVALID_PARAMS", `${label} must be an array.`);
  if (value.length > MAX_SSOT_PATCH_LIST_ITEMS) {
    throw hubError(
      "INVALID_PARAMS",
      `${label} must have at most ${MAX_SSOT_PATCH_LIST_ITEMS} items.`,
    );
  }
  return value.map((item) => validateField(item, label, 1, 500));
}

function normalizeExpiresAt(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" && typeof value !== "number") {
    throw hubError("INVALID_PARAMS", "expires_at is invalid.");
  }
  const parsed = DateTime.make(value);
  if (Option.isNone(parsed)) throw hubError("INVALID_PARAMS", "expires_at is invalid.");
  return DateTime.formatIso(parsed.value);
}

function validateContent(value: unknown): string {
  if (typeof value !== "string") throw hubError("INVALID_PARAMS", "content must be a string.");
  if (
    value.length === 0 ||
    value.length > 1_000_000 ||
    !value.isWellFormed() ||
    value.includes("\0")
  ) {
    throw hubError("INVALID_PARAMS", "content is invalid.");
  }
  return value;
}

function validateGoal(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    value.length > 2000 ||
    !value.isWellFormed() ||
    value.includes("\0") ||
    /[\p{Cc}\p{Cs}]/u.test(value.replace(/[\t\n\r]/gu, ""))
  ) {
    throw hubError("INVALID_PARAMS", "goal is invalid.");
  }
  return value;
}

function validateExpectedVersion(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw hubError("INVALID_PARAMS", "expected_version must be a non-negative integer.");
  }
  return value;
}

function fitRows<T>(rows: ReadonlyArray<T>, reserved: number): ReadonlyArray<T> {
  const result: T[] = [];
  let size = reserved;
  for (const row of rows) {
    size += jsonByteLength(row) + 1;
    if (size > MAX_TOOL_PAYLOAD_BYTES) break;
    result.push(row);
  }
  return result;
}

function parseStoredSections(_raw: string, content: string): ReadonlyArray<Section> {
  // Persisted sections predate frontmatter-aware parsing; always recompute from content.
  return parseSections(content, { frontmatter: true });
}

function entryMetadata(row: EntryRow): EntryMetadata {
  return {
    handle: `ctx://${row.scope}/${row.key}`,
    scope: row.scope,
    key: row.key,
    title: row.title,
    summary: row.summary,
    char_count: Number(row.char_count),
    section_count: parseStoredSections(row.sections_json, row.content).length,
    author_instance_id: row.author_instance_id,
    author_bot: row.author_instance_id,
    item_ref: row.item_ref,
    expires_at: row.expires_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function literalIndex(content: string, query: string): number {
  const find = (term: string) => content.search(new RegExp(escapeRegExp(term), "iu"));
  const exact = find(query);
  if (exact !== -1) return exact;
  for (const term of query.split(/\s+/u)) {
    if (term.length === 0) continue;
    const found = find(term);
    if (found !== -1) return found;
  }
  return -1;
}

function escapeFtsQuery(raw: string): string {
  return raw
    .trim()
    .split(/\s+/u)
    .filter((term) => term.length > 0)
    .map((term) => `"${term.replaceAll('"', '""')}"`)
    .join(" ");
}

function hashText(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function buildSsotView(
  record: {
    readonly scope: string;
    readonly goal: string;
    readonly decisions: ReadonlyArray<string>;
    readonly constraints: ReadonlyArray<string>;
    readonly open_questions: ReadonlyArray<string>;
    readonly version: number;
    readonly updated_at: string;
  },
  updatedAt: string | null,
  listOffset: number,
  listLimit: number,
): ContextSsotView {
  const maxLength = Math.max(
    record.decisions.length,
    record.constraints.length,
    record.open_questions.length,
  );
  const make = (size: number) => {
    const end = listOffset + size;
    return {
      scope: record.scope,
      version: record.version,
      exists: record.version > 0,
      updated_at: updatedAt,
      goal_chars: record.goal.length,
      decision_count: record.decisions.length,
      constraint_count: record.constraints.length,
      open_question_count: record.open_questions.length,
      goal: record.goal,
      decisions: record.decisions.slice(listOffset, end),
      constraints: record.constraints.slice(listOffset, end),
      open_questions: record.open_questions.slice(listOffset, end),
      list_offset: listOffset,
      next_offset: end < maxLength ? end : null,
      truncated_by_budget: size < listLimit && end < maxLength,
    } satisfies ContextSsotView;
  };
  let size = listLimit;
  let view = make(size);
  while (jsonByteLength(view) > MAX_TOOL_PAYLOAD_BYTES && size > 1) {
    size = Math.floor(size / 2);
    view = make(size);
  }
  return view;
}

const buildEntrySearchQuery = (
  principal: { readonly roomId: RoomId; readonly instanceId: RoomMemberInstanceId },
  input: ContextSearchInput,
  raw: string,
  now: string,
  limit: number,
  offset: number,
  useFts: boolean,
): { readonly query: string; readonly params: ReadonlyArray<unknown> } => {
  const params: unknown[] = [];
  let matchesCte = "";
  let join = "";
  let filter = "";
  let score = "NULL AS score";
  if (useFts) {
    matchesCte =
      "matches AS MATERIALIZED (SELECT rowid, bm25(context_hub_entries_fts) AS score FROM context_hub_entries_fts WHERE context_hub_entries_fts MATCH ?)";
    params.push(escapeFtsQuery(raw));
    join = "LEFT JOIN matches m ON m.rowid = d.id";
    filter =
      "AND (m.rowid IS NOT NULL OR instr(lower(d.title), lower(?)) > 0 OR instr(lower(d.summary), lower(?)) > 0 OR instr(lower(d.content), lower(?)) > 0 OR instr(lower(d.key), lower(?)) > 0)";
    score = "m.score AS score";
  } else {
    filter =
      "AND (instr(lower(d.title), lower(?)) > 0 OR instr(lower(d.summary), lower(?)) > 0 OR instr(lower(d.content), lower(?)) > 0 OR instr(lower(d.key), lower(?)) > 0)";
  }
  params.push(
    principal.roomId,
    principal.instanceId,
    now,
    input.scope ?? null,
    input.scope ?? null,
    raw,
    raw,
    raw,
    raw,
    limit + 1,
    offset,
  );
  const cte = useFts ? `WITH ${matchesCte} ` : "";
  const query = `${cte}SELECT d.id, d.room_id, d.owner, d.scope, d.key, d.title, d.summary,
           d.content, d.sections_json, d.char_count, d.author_instance_id, d.item_ref,
           d.expires_at, d.created_at, d.updated_at, ${score}
    FROM context_hub_entries d ${join}
    WHERE d.room_id = ? AND d.owner IN ('', ?)
      AND (d.expires_at IS NULL OR d.expires_at > ?)
      AND (? IS NULL OR d.scope = ?)
      ${filter}
    ORDER BY ${useFts ? "coalesce(m.score, 0), " : ""}d.updated_at DESC, d.id DESC
    LIMIT ? OFFSET ?`;
  return { query, params };
};

export class ContextHubService extends Context.Service<
  ContextHubService,
  {
    readonly ctxPut: (
      principal: ContextHubPrincipal,
      input: ContextPutInput,
    ) => Effect.Effect<ContextPutResult, ContextHubError>;
    readonly ctxGet: (
      principal: ContextHubPrincipal,
      input: ContextGetInput,
    ) => Effect.Effect<ContextGetResult, ContextHubError>;
    readonly ctxIndex: (
      principal: ContextHubPrincipal,
      input?: ContextIndexInput,
    ) => Effect.Effect<ContextIndexResult, ContextHubError>;
    readonly ctxSearch: (
      principal: ContextHubPrincipal,
      input: ContextSearchInput,
    ) => Effect.Effect<ContextSearchResult, ContextHubError>;
    readonly ctxSsotGet: (
      principal: ContextHubPrincipal,
      input: ContextSsotGetInput,
    ) => Effect.Effect<ContextSsotView, ContextHubError>;
    readonly ctxSsotPatch: (
      principal: ContextHubPrincipal,
      input: ContextSsotPatchInput,
    ) => Effect.Effect<ContextSsotView, ContextHubError>;
    readonly skillSearch: (
      principal: ContextHubPrincipal,
      input: ContextHubSkillSearchInput,
    ) => Effect.Effect<ContextHubSkillSearchResult, ContextHubError>;
    readonly skillGet: (
      principal: ContextHubPrincipal,
      input: SkillGetInput,
    ) => Effect.Effect<SkillGetResult, ContextHubError>;
    readonly refreshSkills: (
      principal: ContextHubPrincipal,
      sources: ReadonlyArray<SkillSourceRoot>,
    ) => Effect.Effect<
      { readonly indexed: number; readonly warnings: ReadonlyArray<string> },
      ContextHubError
    >;
    readonly pruneExpiredEntries: (now?: string | number) => Effect.Effect<number, ContextHubError>;
    readonly putLargeTextPointer: (
      principal: ContextHubPrincipal,
      input: LargeTextPointerInput,
    ) => Effect.Effect<string, never>;
  }
>()("n9/contextHub/ContextHubService") {}

const isContextHubError = Schema.is(ContextHubError);
const isInvalidSkillSourceError = Schema.is(InvalidSkillSourceError);

export type SkillGetResult = {
  readonly skill_id: string;
  readonly name: string;
  readonly layer: ContextHubSkillLayer;
  readonly description: string;
  readonly char_count: number;
  readonly updated_at: string;
} & PageData;

interface SsotRow {
  readonly version: number;
  readonly record_json: string;
  readonly updated_by_instance_id: string | null;
  readonly updated_at: string;
}

interface SsotRecord {
  readonly scope: string;
  readonly goal: string;
  readonly decisions: ReadonlyArray<string>;
  readonly constraints: ReadonlyArray<string>;
  readonly open_questions: ReadonlyArray<string>;
  readonly version: number;
  readonly updated_at: string;
}

function parseSsotRecord(
  raw: string,
  scope: string,
  version: number,
  updatedAt: string,
): SsotRecord {
  const parsed = decodeUnknownJson(raw);
  const value =
    Option.isSome(parsed) &&
    typeof parsed.value === "object" &&
    parsed.value !== null &&
    !Array.isArray(parsed.value)
      ? (parsed.value as Record<string, unknown>)
      : {};
  const list = (field: string): ReadonlyArray<string> =>
    Array.isArray(value[field])
      ? (value[field] as ReadonlyArray<unknown>).filter(
          (item): item is string => typeof item === "string",
        )
      : [];
  return {
    scope: typeof value.scope === "string" ? value.scope : scope,
    goal: typeof value.goal === "string" ? value.goal : "",
    decisions: list("decisions"),
    constraints: list("constraints"),
    open_questions: list("open_questions"),
    version,
    updated_at: updatedAt,
  };
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const ctxPut = Effect.fn("ContextHubService.ctxPut")(function* (
    principal: ContextHubPrincipal,
    input: ContextPutInput,
  ) {
    return yield* mapErrors(
      Effect.gen(function* () {
        const prepared = yield* Effect.try({
          try: () => {
            const scope = validateIdentifier(input.scope, "scope", 128);
            const key = validateIdentifier(input.key, "key", 256);
            const title = validateField(input.title, "title", 1, 256);
            if (
              typeof input.summary !== "string" ||
              input.summary.length > 2000 ||
              !input.summary.isWellFormed() ||
              /[\p{Cc}\p{Cs}]/u.test(input.summary.replace(/[\t\n\r]/gu, ""))
            ) {
              throw hubError("INVALID_PARAMS", "summary is invalid.");
            }
            const content = validateContent(input.content);
            const itemRefRaw = input.item_ref ?? input.itemRef;
            const itemRef =
              itemRefRaw === undefined ? null : validateField(itemRefRaw, "item_ref", 1, 128);
            const expiresAt = normalizeExpiresAt(input.expires_at ?? input.expiresAt);
            const owner = scopeOwner(principal, scope);
            const sections = parseSections(content, { frontmatter: true });
            const sessionSkill =
              owner === principal.instanceId
                ? sessionSkillMetadata(content, key, input.summary)
                : undefined;
            return {
              scope,
              key,
              title,
              summary: input.summary,
              content,
              itemRef,
              expiresAt,
              owner,
              sections,
              sessionSkill,
            };
          },
          catch: (error) =>
            isContextHubError(error) ? error : hubError("INVALID_PARAMS", "Invalid input."),
        });
        const now = yield* nowIso();
        const row = yield* sql.withTransaction(
          Effect.gen(function* () {
            const previousNames = new Set<string>();
            if (prepared.sessionSkill !== undefined) {
              const previousRows = yield* sql<{
                readonly content: string;
                readonly key: string;
                readonly summary: string;
              }>`
                SELECT content, key, summary
                FROM context_hub_entries
                WHERE room_id = ${principal.roomId}
                  AND owner = ${prepared.owner}
                  AND scope = ${prepared.scope}
                  AND key = ${prepared.key}
                LIMIT 1
              `;
              const previous = previousRows[0];
              if (previous !== undefined) {
                previousNames.add(
                  sessionSkillMetadata(previous.content, previous.key, previous.summary).name,
                );
              }
            }
            const inserted = yield* sql<EntryRow>`
              INSERT INTO context_hub_entries (
                room_id, owner, scope, key, title, summary, content, sections_json, char_count,
                author_instance_id, item_ref, expires_at, created_at, updated_at
              ) VALUES (
                ${principal.roomId}, ${prepared.owner}, ${prepared.scope}, ${prepared.key},
                ${prepared.title}, ${prepared.summary}, ${prepared.content},
                ${encodeUnknownJson(prepared.sections)}, ${prepared.content.length},
                ${principal.instanceId}, ${prepared.itemRef}, ${prepared.expiresAt}, ${now}, ${now}
              )
              ON CONFLICT (room_id, owner, scope, key) DO UPDATE SET
                title = excluded.title,
                summary = excluded.summary,
                content = excluded.content,
                sections_json = excluded.sections_json,
                char_count = excluded.char_count,
                author_instance_id = excluded.author_instance_id,
                item_ref = excluded.item_ref,
                expires_at = excluded.expires_at,
                updated_at = excluded.updated_at
              RETURNING *
            `;
            const saved = inserted[0];
            if (saved === undefined) {
              return yield* hubError("INTERNAL", "Context Hub entry write failed.");
            }
            if (prepared.sessionSkill !== undefined) {
              const attached = yield* sql<{ readonly skill_name: string }>`
                SELECT skill_name
                FROM context_hub_skills_index
                WHERE room_id = ${principal.roomId}
                  AND source_layer = 'session'
                  AND owner_instance_id = ${principal.instanceId}
                  AND source_entry_id = ${saved.id}
              `;
              const affected = new Set([
                prepared.sessionSkill.name,
                ...previousNames,
                ...attached.map((attachedRow) => String(attachedRow.skill_name)),
              ]);
              yield* reconcileSessionSkillRows(sql, {
                roomId: principal.roomId,
                ownerInstanceId: principal.instanceId,
                names: [...affected],
                now,
              });
            }
            return saved;
          }),
        );
        return {
          ...entryMetadata(row),
          ...directory(prepared.sections),
        } satisfies ContextPutResult;
      }),
    );
  });

  const ctxGet = Effect.fn("ContextHubService.ctxGet")(function* (
    principal: ContextHubPrincipal,
    input: ContextGetInput,
  ) {
    return yield* mapErrors(
      Effect.gen(function* () {
        const prepared = yield* Effect.try({
          try: () => {
            let scopeRaw: string;
            let keyRaw: string;
            const handle = input.handle?.trim();
            if (handle !== undefined && handle.length > 0) {
              const match = /^ctx:\/\/([^/]+)\/(.+)$/su.exec(handle);
              if (match === null) {
                throw hubError("INVALID_PARAMS", "Expected ctx://<scope>/<key>");
              }
              scopeRaw = match[1]!;
              keyRaw = match[2]!;
              if (input.scope !== undefined) {
                if (validateIdentifier(input.scope, "scope", 128) !== scopeRaw) {
                  throw hubError("INVALID_PARAMS", "handle does not match scope.");
                }
              }
              if (input.key !== undefined) {
                if (validateIdentifier(input.key, "key", 256) !== keyRaw) {
                  throw hubError("INVALID_PARAMS", "handle does not match key.");
                }
              }
            } else {
              if (input.scope === undefined || input.key === undefined) {
                throw hubError("INVALID_PARAMS", "Provide handle or scope and key.");
              }
              scopeRaw = input.scope;
              keyRaw = input.key;
            }
            const scope = validateIdentifier(scopeRaw, "scope", 128);
            const key = validateIdentifier(keyRaw, "key", 256);
            const owner = scopeOwner(principal, scope);
            const maxCharsRaw = input.max_chars ?? input.maxChars;
            if (maxCharsRaw !== undefined && (!Number.isFinite(maxCharsRaw) || maxCharsRaw < 1)) {
              throw hubError("INVALID_PARAMS", "max_chars must be positive.");
            }
            if (
              input.offset !== undefined &&
              (!Number.isFinite(input.offset) || input.offset < 0)
            ) {
              throw hubError("INVALID_PARAMS", "offset must be non-negative.");
            }
            return {
              scope,
              key,
              owner,
              section: input.section,
              offset: input.offset,
              max_chars: maxCharsRaw,
              full: input.full,
            };
          },
          catch: (error) =>
            isContextHubError(error) ? error : hubError("INVALID_PARAMS", "Invalid input."),
        });
        const now = yield* nowIso();
        const rows = yield* sql<EntryRow>`
          SELECT id, room_id, owner, scope, key, title, summary, content, sections_json,
                 char_count, author_instance_id, item_ref, expires_at, created_at, updated_at
          FROM context_hub_entries
          WHERE room_id = ${principal.roomId}
            AND owner = ${prepared.owner}
            AND scope = ${prepared.scope}
            AND key = ${prepared.key}
            AND (expires_at IS NULL OR expires_at > ${now})
          LIMIT 1
        `;
        const row = rows[0];
        if (row === undefined) {
          return yield* hubError("NOT_FOUND", "Entry not found.");
        }
        const sections = parseStoredSections(row.sections_json, row.content);
        if (
          prepared.section !== undefined &&
          resolveSection(sections, prepared.section) === undefined
        ) {
          return yield* hubError("SECTION_NOT_FOUND", "Unknown section.", {
            section: String(prepared.section),
          });
        }
        const metadata = entryMetadata(row);
        return readPage(
          row.content,
          sections,
          {
            ...(prepared.section === undefined ? {} : { section: prepared.section }),
            ...(prepared.offset === undefined ? {} : { offset: prepared.offset }),
            ...(prepared.max_chars === undefined ? {} : { max_chars: prepared.max_chars }),
            ...(prepared.full === undefined ? {} : { full: prepared.full }),
          },
          metadata,
        ) satisfies ContextGetResult;
      }),
    );
  });

  const ctxIndex = Effect.fn("ContextHubService.ctxIndex")(function* (
    principal: ContextHubPrincipal,
    input: ContextIndexInput = {},
  ) {
    return yield* mapErrors(
      Effect.gen(function* () {
        const prepared = yield* Effect.try({
          try: () => {
            let scope: string | null = null;
            if (input.scope !== undefined) {
              const candidate = validateIdentifier(input.scope, "scope", 128);
              scopeOwner(principal, candidate);
              scope = candidate;
            }
            if (input.limit !== undefined && (!Number.isFinite(input.limit) || input.limit < 1)) {
              throw hubError("INVALID_PARAMS", "limit must be positive.");
            }
            if (
              input.offset !== undefined &&
              (!Number.isFinite(input.offset) || input.offset < 0)
            ) {
              throw hubError("INVALID_PARAMS", "offset must be non-negative.");
            }
            return {
              scope,
              limit: clampInt(input.limit, 20, 1, 100),
              offset: Math.max(0, Math.trunc(input.offset ?? 0)),
            };
          },
          catch: (error) =>
            isContextHubError(error) ? error : hubError("INVALID_PARAMS", "Invalid input."),
        });
        const now = yield* nowIso();
        const countRows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM context_hub_entries
          WHERE room_id = ${principal.roomId}
            AND owner IN ('', ${principal.instanceId})
            AND (expires_at IS NULL OR expires_at > ${now})
            AND (${prepared.scope} IS NULL OR scope = ${prepared.scope})
        `;
        const rows = yield* sql<EntryRow>`
          SELECT id, room_id, owner, scope, key, title, summary, content, sections_json,
                 char_count, author_instance_id, item_ref, expires_at, created_at, updated_at
          FROM context_hub_entries
          WHERE room_id = ${principal.roomId}
            AND owner IN ('', ${principal.instanceId})
            AND (expires_at IS NULL OR expires_at > ${now})
            AND (${prepared.scope} IS NULL OR scope = ${prepared.scope})
          ORDER BY updated_at DESC, id DESC
          LIMIT ${prepared.limit + 1} OFFSET ${prepared.offset}
        `;
        const total = Number(countRows[0]?.count ?? 0);
        const mapped = rows.slice(0, prepared.limit).map(entryMetadata);
        const entries = fitRows(mapped, 256 + jsonByteLength(prepared.scope));
        const hasMore = rows.length > prepared.limit || entries.length < mapped.length;
        return {
          scope: prepared.scope,
          offset: prepared.offset,
          total_count: total,
          count: entries.length,
          has_more: hasMore,
          next_offset: hasMore ? prepared.offset + entries.length : null,
          truncated_by_budget: entries.length < mapped.length,
          entries,
        } satisfies ContextIndexResult;
      }),
    );
  });

  const ctxSearch = Effect.fn("ContextHubService.ctxSearch")(function* (
    principal: ContextHubPrincipal,
    input: ContextSearchInput,
  ) {
    return yield* mapErrors(
      Effect.gen(function* () {
        const prepared = yield* Effect.try({
          try: () => {
            const query = validateQuery(input.query);
            let scope: string | null = null;
            if (input.scope !== undefined) {
              const candidate = validateIdentifier(input.scope, "scope", 128);
              scopeOwner(principal, candidate);
              scope = candidate;
            }
            if (input.limit !== undefined && (!Number.isFinite(input.limit) || input.limit < 1)) {
              throw hubError("INVALID_PARAMS", "limit must be positive.");
            }
            if (
              input.offset !== undefined &&
              (!Number.isFinite(input.offset) || input.offset < 0)
            ) {
              throw hubError("INVALID_PARAMS", "offset must be non-negative.");
            }
            return {
              query,
              scope,
              limit: clampInt(input.limit, 20, 1, 100),
              offset: Math.max(0, Math.trunc(input.offset ?? 0)),
            };
          },
          catch: (error) =>
            isContextHubError(error) ? error : hubError("INVALID_PARAMS", "Invalid input."),
        });
        const now = yield* nowIso();
        const normalizedInput: ContextSearchInput = {
          query: prepared.query,
          ...(prepared.scope === null ? {} : { scope: prepared.scope }),
        };
        const ftsPlan = buildEntrySearchQuery(
          principal,
          normalizedInput,
          prepared.query,
          now,
          prepared.limit,
          prepared.offset,
          true,
        );
        const literalPlan = buildEntrySearchQuery(
          principal,
          normalizedInput,
          prepared.query,
          now,
          prepared.limit,
          prepared.offset,
          false,
        );
        const ftsOutcome = yield* sql
          .unsafe<SearchRow>(ftsPlan.query, ftsPlan.params)
          .pipe(Effect.option);
        let rows: ReadonlyArray<SearchRow>;
        let usedLiteralFallback = false;
        if (Option.isSome(ftsOutcome)) {
          rows = ftsOutcome.value;
        } else {
          usedLiteralFallback = true;
          rows = yield* sql.unsafe<SearchRow>(literalPlan.query, literalPlan.params);
        }
        const fetched = rows.slice(0, prepared.limit);
        let anyFts = false;
        let anyLiteral = false;
        const mapped: ContextSearchHit[] = fetched.map((row) => {
          if (row.score !== null) anyFts = true;
          else anyLiteral = true;
          const index = literalIndex(row.content, prepared.query);
          const sections = parseStoredSections(row.sections_json, row.content);
          const match =
            index === -1
              ? undefined
              : sections.find((section) => section.start <= index && index < section.end);
          const snippetStart =
            index === -1 ? 0 : safeSnippetStart(row.content, Math.max(0, index - 100));
          return {
            handle: `ctx://${row.scope}/${row.key}`,
            scope: row.scope,
            key: row.key,
            title: row.title,
            updated_at: row.updated_at,
            char_count: Number(row.char_count),
            matched_section:
              match === undefined
                ? null
                : { index: match.index, heading: truncateCodeUnits(match.heading, 160) },
            snippet: truncateCodeUnits(row.content.slice(snippetStart), 400),
          };
        });
        const hits = fitRows(
          mapped,
          256 + jsonByteLength(prepared.query) + jsonByteLength(prepared.scope),
        );
        const hasMore = rows.length > prepared.limit || hits.length < mapped.length;
        const mode: ContextSearchResult["mode"] = usedLiteralFallback
          ? "literal"
          : hits.length === 0
            ? "empty"
            : anyFts && anyLiteral
              ? "hybrid"
              : anyFts
                ? "fts5"
                : "literal";
        return {
          query: prepared.query,
          scope: prepared.scope,
          count: hits.length,
          hits,
          mode,
          offset: prepared.offset,
          next_offset: hasMore ? prepared.offset + hits.length : null,
          truncated_by_budget: hits.length < mapped.length,
        } satisfies ContextSearchResult;
      }),
    );
  });

  const ctxSsotGet = Effect.fn("ContextHubService.ctxSsotGet")(function* (
    principal: ContextHubPrincipal,
    input: ContextSsotGetInput,
  ) {
    return yield* mapErrors(
      Effect.gen(function* () {
        const prepared = yield* Effect.try({
          try: () => {
            const scope = validateIdentifier(input.scope, "scope", 128);
            scopeOwner(principal, scope);
            const rawOffset = input.list_offset ?? input.listOffset ?? 0;
            const rawLimit = input.list_limit ?? input.listLimit ?? 100;
            if (!Number.isFinite(rawOffset) || rawOffset < 0) {
              throw hubError("INVALID_PARAMS", "list_offset must be non-negative.");
            }
            if (!Number.isFinite(rawLimit) || rawLimit < 1) {
              throw hubError("INVALID_PARAMS", "list_limit must be positive.");
            }
            return {
              scope,
              listOffset: Math.trunc(rawOffset),
              listLimit: clampInt(rawLimit, 100, 1, 100),
            };
          },
          catch: (error) =>
            isContextHubError(error) ? error : hubError("INVALID_PARAMS", "Invalid input."),
        });
        const rows = yield* sql<SsotRow>`
          SELECT version, record_json, updated_by_instance_id, updated_at
          FROM context_hub_ssot
          WHERE room_id = ${principal.roomId} AND scope = ${prepared.scope}
          LIMIT 1
        `;
        const row = rows[0];
        const record =
          row === undefined
            ? {
                scope: prepared.scope,
                goal: "",
                decisions: [],
                constraints: [],
                open_questions: [],
                version: 0,
                updated_at: "",
              }
            : parseSsotRecord(row.record_json, prepared.scope, Number(row.version), row.updated_at);
        return buildSsotView(
          record,
          row?.updated_at ?? null,
          prepared.listOffset,
          prepared.listLimit,
        ) satisfies ContextSsotView;
      }),
    );
  });

  const ctxSsotPatch = Effect.fn("ContextHubService.ctxSsotPatch")(function* (
    principal: ContextHubPrincipal,
    input: ContextSsotPatchInput,
  ) {
    return yield* mapErrors(
      Effect.gen(function* () {
        const prepared = yield* Effect.try({
          try: () => {
            const scope = validateIdentifier(input.scope, "scope", 128);
            scopeOwner(principal, scope);
            const expectedVersion = validateExpectedVersion(
              input.expected_version ?? input.expectedVersion,
            );
            const goal = validateGoal(input.goal);
            const addDecisions = validateList(input.add_decisions, "add_decisions") ?? [];
            const removeDecisions = validateList(input.remove_decisions, "remove_decisions") ?? [];
            const addConstraints = validateList(input.add_constraints, "add_constraints") ?? [];
            const removeConstraints =
              validateList(input.remove_constraints, "remove_constraints") ?? [];
            const addOpenQuestions =
              validateList(input.add_open_questions, "add_open_questions") ?? [];
            const removeOpenQuestions =
              validateList(input.remove_open_questions, "remove_open_questions") ?? [];
            if (
              goal === undefined &&
              addDecisions.length === 0 &&
              removeDecisions.length === 0 &&
              addConstraints.length === 0 &&
              removeConstraints.length === 0 &&
              addOpenQuestions.length === 0 &&
              removeOpenQuestions.length === 0
            ) {
              throw hubError(
                "INVALID_PARAMS",
                "SSOT patch must change the goal or at least one list.",
              );
            }
            return {
              scope,
              expectedVersion,
              goal,
              addDecisions,
              removeDecisions,
              addConstraints,
              removeConstraints,
              addOpenQuestions,
              removeOpenQuestions,
            };
          },
          catch: (error) =>
            isContextHubError(error) ? error : hubError("INVALID_PARAMS", "Invalid input."),
        });
        const now = yield* nowIso();
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            const authRows = yield* sql<MemberAuthRow>`
              SELECT rmi.status, rmi.baseline_json, rmi.overrides_json, rmi.capabilities_json,
                     r.orchestration_json, r.runtime_mode_ceiling, r.archived_at, r.project_binding
              FROM room_member_instances rmi
              JOIN rooms r ON r.room_id = rmi.room_id
              WHERE rmi.room_id = ${principal.roomId}
                AND rmi.instance_id = ${principal.instanceId}
              LIMIT 1
            `;
            const auth = authRows[0];
            if (auth === undefined || auth.status !== "active" || auth.archived_at !== null) {
              let projectBinding = auth?.project_binding;
              if (projectBinding === undefined) {
                const roomRows = yield* sql<{ readonly project_binding: string }>`
                  SELECT project_binding FROM rooms
                  WHERE room_id = ${principal.roomId}
                  LIMIT 1
                `;
                projectBinding = roomRows[0]?.project_binding;
              }
              return yield* hubError(
                "room_member_revoked",
                projectBinding !== undefined && projectBinding !== "project"
                  ? LEGACY_ROOM_ACCESS_MESSAGE
                  : "The calling room member has been removed.",
              );
            }
            const baseline = parseJsonOrDefault<BotTemplateSpec | undefined>(
              auth.baseline_json,
              decodeSpec,
              undefined,
            );
            let allowMcp = false;
            if (baseline !== undefined) {
              const overrides = parseJsonOrDefault<RoomMemberOverrides>(
                auth.overrides_json,
                decodeOverrides,
                {},
              );
              const ceiling = Option.getOrElse(
                decodeRuntimeMode(auth.runtime_mode_ceiling),
                () => "approval-required" as const,
              );
              allowMcp = resolveEffectiveMemberConfig(baseline, overrides, ceiling).allowMcp;
            }
            if (!allowMcp) {
              return yield* hubError(
                "room_mcp_disabled",
                "This room member is not allowed to use N9 MCP tools.",
              );
            }
            const capabilities = parseCapabilities(auth.capabilities_json);
            const orchestration = parseJsonOrDefault<RoomOrchestrationPolicy | undefined>(
              auth.orchestration_json,
              decodeOrchestration,
              undefined,
            );
            const isModerator =
              orchestration?.mode === "group_engine" &&
              orchestration.engineMode === "moderated" &&
              orchestration.moderatorInstanceId === principal.instanceId;
            const explicitWriter = capabilities.includes(ROOM_CONTEXT_WRITE_CAPABILITY);
            if (!isModerator && !explicitWriter) {
              return yield* hubError(
                "SSOT_WRITE_FORBIDDEN",
                "Only the room moderator in moderated mode or a member with explicit room.context.write capability can update SSOT.",
                { reason: "capability_denied" },
              );
            }
            const rows = yield* sql<SsotRow>`
              SELECT version, record_json, updated_by_instance_id, updated_at
              FROM context_hub_ssot
              WHERE room_id = ${principal.roomId} AND scope = ${prepared.scope}
              LIMIT 1
            `;
            const existing = rows[0];
            const currentVersion = existing === undefined ? 0 : Number(existing.version);
            if (currentVersion !== prepared.expectedVersion) {
              return yield* hubError(
                "VERSION_CONFLICT",
                `SSOT version conflict: expected ${prepared.expectedVersion}, current ${currentVersion}.`,
                {
                  scope: prepared.scope,
                  expected_version: prepared.expectedVersion,
                  current_version: currentVersion,
                },
              );
            }
            const oldRecord =
              existing === undefined
                ? {
                    scope: prepared.scope,
                    goal: "",
                    decisions: [],
                    constraints: [],
                    open_questions: [],
                    version: 0,
                    updated_at: "",
                  }
                : parseSsotRecord(
                    existing.record_json,
                    prepared.scope,
                    currentVersion,
                    existing.updated_at,
                  );
            const nextDecisions = applyList(
              oldRecord.decisions,
              prepared.addDecisions,
              prepared.removeDecisions,
            );
            const nextConstraints = applyList(
              oldRecord.constraints,
              prepared.addConstraints,
              prepared.removeConstraints,
            );
            const nextOpenQuestions = applyList(
              oldRecord.open_questions,
              prepared.addOpenQuestions,
              prepared.removeOpenQuestions,
            );
            if (nextDecisions.length > MAX_SSOT_LIST_ITEMS) {
              return yield* hubError(
                "INVALID_PARAMS",
                `decisions must have at most ${MAX_SSOT_LIST_ITEMS} items.`,
              );
            }
            if (nextConstraints.length > MAX_SSOT_LIST_ITEMS) {
              return yield* hubError(
                "INVALID_PARAMS",
                `constraints must have at most ${MAX_SSOT_LIST_ITEMS} items.`,
              );
            }
            if (nextOpenQuestions.length > MAX_SSOT_LIST_ITEMS) {
              return yield* hubError(
                "INVALID_PARAMS",
                `open_questions must have at most ${MAX_SSOT_LIST_ITEMS} items.`,
              );
            }
            const nextRecord: SsotRecord = {
              scope: prepared.scope,
              goal: prepared.goal ?? oldRecord.goal,
              decisions: nextDecisions,
              constraints: nextConstraints,
              open_questions: nextOpenQuestions,
              version: currentVersion + 1,
              updated_at: now,
            };
            const recordJson = encodeUnknownJson(nextRecord);
            if (jsonByteLength(nextRecord) > MAX_SSOT_RECORD_BYTES) {
              return yield* hubError("INVALID_PARAMS", "SSOT record is too large.");
            }
            yield* sql`
              INSERT INTO context_hub_ssot (
                room_id, scope, version, record_json, updated_by_instance_id, updated_at
              ) VALUES (
                ${principal.roomId}, ${prepared.scope}, ${nextRecord.version},
                ${recordJson}, ${principal.instanceId}, ${now}
              )
              ON CONFLICT (room_id, scope) DO UPDATE SET
                version = excluded.version,
                record_json = excluded.record_json,
                updated_by_instance_id = excluded.updated_by_instance_id,
                updated_at = excluded.updated_at
            `;
            return buildSsotView(nextRecord, now, 0, 100);
          }),
        );
      }),
    );
  });

  const skillSearch = Effect.fn("ContextHubService.skillSearch")(function* (
    principal: ContextHubPrincipal,
    input: ContextHubSkillSearchInput,
  ) {
    return yield* mapErrors(
      Effect.gen(function* () {
        const prepared = yield* Effect.try({
          try: () => {
            const query = validateQuery(input.query);
            const layerRaw = input.layer ?? "all";
            if (layerRaw !== "all" && !isSkillLayer(layerRaw)) {
              throw hubError("INVALID_PARAMS", "layer is invalid.");
            }
            if (input.limit !== undefined && (!Number.isFinite(input.limit) || input.limit < 1)) {
              throw hubError("INVALID_PARAMS", "limit must be positive.");
            }
            if (
              input.offset !== undefined &&
              (!Number.isFinite(input.offset) || input.offset < 0)
            ) {
              throw hubError("INVALID_PARAMS", "offset must be non-negative.");
            }
            return {
              query,
              layer: layerRaw,
              limit: clampInt(input.limit, 20, 1, 100),
              offset: Math.max(0, Math.trunc(input.offset ?? 0)),
            };
          },
          catch: (error) =>
            isContextHubError(error) ? error : hubError("INVALID_PARAMS", "Invalid input."),
        });
        const now = yield* nowIso();
        return yield* searchSkillsIndex(sql, principal, prepared, now);
      }),
    );
  });

  const skillGet = Effect.fn("ContextHubService.skillGet")(function* (
    principal: ContextHubPrincipal,
    input: SkillGetInput,
  ) {
    return yield* mapErrors(
      Effect.gen(function* () {
        const prepared = yield* Effect.try({
          try: () => {
            const skillId = validateField(input.skill_id, "skill_id", 1, 256);
            const maxCharsRaw = input.max_chars ?? input.maxChars;
            if (maxCharsRaw !== undefined && (!Number.isFinite(maxCharsRaw) || maxCharsRaw < 1)) {
              throw hubError("INVALID_PARAMS", "max_chars must be positive.");
            }
            if (
              input.offset !== undefined &&
              (!Number.isFinite(input.offset) || input.offset < 0)
            ) {
              throw hubError("INVALID_PARAMS", "offset must be non-negative.");
            }
            return {
              skillId,
              section: input.section,
              offset: input.offset,
              max_chars: maxCharsRaw,
              full: input.full,
            };
          },
          catch: (error) =>
            isContextHubError(error) ? error : hubError("INVALID_PARAMS", "Invalid input."),
        });
        const now = yield* nowIso();
        const record = yield* getSkillRow(sql, principal, prepared.skillId, now);
        if (record === undefined) {
          return yield* hubError("NOT_FOUND", "Skill not found.");
        }
        if (
          prepared.section !== undefined &&
          resolveSection(record.sections, prepared.section) === undefined
        ) {
          return yield* hubError("SECTION_NOT_FOUND", "Unknown section.", {
            section: String(prepared.section),
          });
        }
        const metadata = {
          skill_id: record.skill_id,
          name: record.name,
          layer: record.layer,
          description: record.description,
          char_count: record.row.char_count > 0 ? record.row.char_count : record.content.length,
          updated_at: record.row.updated_at,
        };
        return readPage(
          record.content,
          record.sections,
          {
            ...(prepared.section === undefined ? {} : { section: prepared.section }),
            ...(prepared.offset === undefined ? {} : { offset: prepared.offset }),
            ...(prepared.max_chars === undefined ? {} : { max_chars: prepared.max_chars }),
            ...(prepared.full === undefined ? {} : { full: prepared.full }),
          },
          metadata,
        );
      }),
    );
  });

  const pruneExpiredEntries = Effect.fn("ContextHubService.pruneExpiredEntries")(function* (
    now?: string | number,
  ) {
    return yield* mapErrors(
      Effect.gen(function* () {
        const cutoff =
          now === undefined
            ? yield* nowIso()
            : yield* Effect.try({
                try: () => {
                  const value = normalizeExpiresAt(now);
                  if (value === null) throw hubError("INVALID_PARAMS", "now is invalid.");
                  return value;
                },
                catch: (error) =>
                  isContextHubError(error) ? error : hubError("INVALID_PARAMS", "now is invalid."),
              });
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            const deletedEntries = yield* sql<{
              readonly id: number;
              readonly room_id: string;
              readonly owner: string;
              readonly scope: string;
              readonly key: string;
              readonly summary: string;
              readonly content: string;
            }>`
              DELETE FROM context_hub_entries
              WHERE expires_at IS NOT NULL AND expires_at <= ${cutoff}
              RETURNING id, room_id, owner, scope, key, summary, content
            `;
            const deletedSkills = yield* sql<{
              readonly id: number;
              readonly room_id: string;
              readonly owner_instance_id: string;
              readonly skill_name: string;
              readonly source_layer: string;
            }>`
              DELETE FROM context_hub_skills_index
              WHERE expires_at IS NOT NULL AND expires_at <= ${cutoff}
              RETURNING id, room_id, owner_instance_id, skill_name, source_layer
            `;
            const affected = new Map<
              string,
              {
                readonly roomId: string;
                readonly ownerInstanceId: string;
                readonly names: Set<string>;
              }
            >();
            const addAffected = (roomId: string, ownerInstanceId: string, name: string) => {
              const key = `${roomId}\0${ownerInstanceId}`;
              const group = affected.get(key) ?? {
                roomId,
                ownerInstanceId,
                names: new Set<string>(),
              };
              group.names.add(name);
              affected.set(key, group);
            };
            for (const entry of deletedEntries) {
              if (!String(entry.scope).startsWith(SESSION_SCOPE_PREFIX)) continue;
              const metadata = sessionSkillMetadata(
                String(entry.content),
                String(entry.key),
                String(entry.summary),
              );
              addAffected(String(entry.room_id), String(entry.owner), metadata.name);
            }
            for (const skill of deletedSkills) {
              if (String(skill.source_layer) !== "session") continue;
              addAffected(
                String(skill.room_id),
                String(skill.owner_instance_id),
                String(skill.skill_name),
              );
            }
            for (const group of affected.values()) {
              yield* reconcileSessionSkillRows(sql, {
                roomId: group.roomId,
                ownerInstanceId: group.ownerInstanceId,
                names: [...group.names],
                now: cutoff,
              });
            }
            return deletedEntries.length + deletedSkills.length;
          }),
        );
      }),
    );
  });

  // Ready for Wave 3: exposed service methods for room reply tooling and skill refresh.
  const refreshSkills = Effect.fn("ContextHubService.refreshSkills")(function* (
    principal: ContextHubPrincipal,
    sources: ReadonlyArray<SkillSourceRoot>,
  ) {
    return yield* mapErrors(
      refreshSkillIndex(sql, principal, sources).pipe(
        Effect.mapError((error) =>
          isInvalidSkillSourceError(error) ? hubError("INVALID_PARAMS", error.message) : error,
        ),
      ),
    );
  });

  // Ready for Wave 3: room reply tooling reuses both putLargeTextPointer and refreshSkills.
  const putLargeTextPointer = Effect.fn("ContextHubService.putLargeTextPointer")(function* (
    principal: ContextHubPrincipal,
    input: LargeTextPointerInput,
  ) {
    const key =
      input.key ??
      (input.messageId !== undefined
        ? `msg-${input.messageId}`
        : `reply-${hashText(input.content)}`);
    const scope = input.scope ?? "large-text";
    const title = input.title ?? (input.history === true ? "Quoted room history" : "Room message");
    const summary = input.summary ?? `${input.content.length} characters`;
    const expiresAt = input.expires_at ?? input.expiresAt;
    const write = ctxPut(principal, {
      scope,
      key,
      title,
      summary,
      content: input.content,
      ...(expiresAt === undefined ? {} : { expires_at: expiresAt }),
    }).pipe(
      Effect.map((saved): LargeTextPointerSaved => ({
        handle: saved.handle,
        sections: saved.sections,
        total_sections: saved.total_sections,
      })),
    );
    return yield* storeLargeTextPointer(input.content, write, {
      history: input.history,
      timeout: input.timeout,
      keyHint: key,
    });
  });

  return ContextHubService.of({
    ctxPut,
    ctxGet,
    ctxIndex,
    ctxSearch,
    ctxSsotGet,
    ctxSsotPatch,
    skillSearch,
    skillGet,
    refreshSkills,
    pruneExpiredEntries,
    putLargeTextPointer,
  });
});

export const layer = Layer.effect(ContextHubService, make);
