// 职责：dispatch 私有输入的纯规则（32KiB 预算、1h TTL、required-first、2048 code-unit 分页、digest/pointer）与事务内选择/封存 helper。
// 边界：只处理输入行与策略校验；不直接对外暴露 HTTP/MCP，不记录明文日志。
// oxlint-disable effecttsgo/node-builtin-import -- Uses node:crypto sha256 for deterministic content digests.
import {
  DISPATCH_INPUT_BUDGET,
  DISPATCH_INPUT_PAGE_CODE_UNITS,
  type DispatchBindingState,
  type DispatchLease,
  type DispatchNodePlan,
} from "@n9tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { InputAvailability } from "./model.ts";
import { DispatchRefusal, hash, requireDispatch } from "./model.ts";

export function contentDigest(text: string): string {
  return NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function inputScope(
  root: { readonly roomId: string; readonly bindingId: string },
  owner: string,
): string {
  return hash([root.roomId, root.bindingId, owner]);
}

export function inputPointer(
  scope: string,
  task: string,
  digest: string,
  required: boolean,
): string {
  return `ctx://input_${hash([scope, task, digest, required])}`;
}

export function validateInputContent(
  content: string,
):
  | { readonly ok: true; readonly bytes: number; readonly digest: string }
  | { readonly ok: false; readonly code: string } {
  if (typeof content !== "string" || content.length === 0) {
    return { ok: false, code: "input_missing" };
  }
  if (content.includes("\0") || !content.isWellFormed() || content.trim().length === 0) {
    return { ok: false, code: "input_digest_changed" };
  }
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes <= 0 || bytes > DISPATCH_INPUT_BUDGET) {
    return { ok: false, code: "input_budget_exceeded" };
  }
  return { ok: true, bytes, digest: contentDigest(content) };
}

export function sliceAtCodeUnitLimit(text: string, limit: number): string {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  let end = limit;
  const last = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return text.slice(0, end);
}

export interface DispatchInputRow {
  readonly grant_id: string;
  readonly version: number;
  readonly run: string | null;
  readonly reader: string;
  readonly digest: string;
  readonly required: number;
  readonly bytes: number;
  readonly expires_at: string;
  readonly content: string | null;
  readonly dispatch_id: string | null;
  readonly next_offset: number;
  readonly previous_offset: number | null;
}

export function pageAtOffset(
  row: Pick<DispatchInputRow, "next_offset" | "previous_offset">,
  content: string,
  offset: number,
): { readonly text: string; readonly next: number | null; readonly advances: boolean } {
  requireDispatch(
    Number.isSafeInteger(offset) &&
      offset >= 0 &&
      offset < content.length &&
      (row.next_offset === offset || row.previous_offset === offset),
    "input_invalid_offset",
  );
  const text = sliceAtCodeUnitLimit(content.slice(offset), DISPATCH_INPUT_PAGE_CODE_UNITS);
  const next = offset + text.length;
  return {
    text,
    next: next === content.length ? null : next,
    advances: row.next_offset === offset,
  };
}

function expiresMillis(expiresAt: string): number | undefined {
  const parsed = Date.parse(expiresAt);
  return Number.isFinite(parsed) ? parsed : undefined;
}

type RowFailure =
  | "input_missing"
  | "input_expired"
  | "input_revoked"
  | "input_reader_denied"
  | "input_version_changed"
  | "input_attempt_changed"
  | "input_digest_changed"
  | "input_budget_exceeded";

function checkRow(input: {
  readonly row: DispatchInputRow | undefined;
  readonly pointer: string;
  readonly digest: string;
  readonly required: boolean;
  readonly lease: DispatchLease;
  readonly binding: DispatchBindingState;
  readonly node: DispatchNodePlan;
  readonly scope: string;
  readonly now: number;
  readonly remaining: number;
  readonly placed: boolean;
}):
  | { readonly failure: RowFailure }
  | { readonly bytes: number; readonly expires: number; readonly content: string } {
  const { row, pointer, digest, required, lease, binding, node, scope, now, remaining, placed } =
    input;
  if (row === undefined) return { failure: "input_missing" };
  const expires = expiresMillis(row.expires_at);
  if (expires === undefined || !(expires > now)) return { failure: "input_expired" };
  if (typeof row.content !== "string") return { failure: "input_revoked" };
  if (row.reader !== lease.worker) return { failure: "input_reader_denied" };
  if (placed) {
    if (row.run !== binding.run) return { failure: "input_version_changed" };
  } else if (
    row.run !== binding.run ||
    !Number.isSafeInteger(row.version) ||
    row.version < 1 ||
    row.version > binding.version
  ) {
    return { failure: "input_version_changed" };
  }
  if (placed ? row.dispatch_id !== lease.dispatchId : row.dispatch_id !== null) {
    return { failure: "input_attempt_changed" };
  }
  const bytes = Buffer.byteLength(row.content, "utf8");
  if (
    bytes <= 0 ||
    bytes !== row.bytes ||
    row.digest !== digest ||
    row.required !== Number(required) ||
    digest !== contentDigest(row.content) ||
    pointer !== inputPointer(scope, node.task, digest, required)
  ) {
    return { failure: "input_digest_changed" };
  }
  if (bytes > remaining) return { failure: "input_budget_exceeded" };
  return { bytes, expires, content: row.content };
}

export const selectLaunchInputs = Effect.fn("DispatchInput.selectLaunchInputs")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly binding: DispatchBindingState;
    readonly node: DispatchNodePlan;
    readonly lease: DispatchLease;
    readonly now: number;
    readonly scope: string;
  },
) {
  const { binding, node, lease, now, scope } = input;
  const inputs: InputAvailability[] = [];
  const grants: string[] = [];
  const missing: string[] = [];
  let remaining = DISPATCH_INPUT_BUDGET;
  let validUntil = Number.MAX_SAFE_INTEGER;
  const ordered = [...node.inputs].sort((a, b) => Number(b.required) - Number(a.required));
  for (const { pointer, digest, required } of ordered) {
    const rows = yield* sql<DispatchInputRow>`
        SELECT grant_id, version, run, reader, digest, required, bytes, expires_at, content,
          dispatch_id, next_offset, previous_offset
        FROM room_dispatch_inputs
        WHERE scope = ${scope} AND task_id = ${node.task} AND plan = ${binding.plan}
          AND pointer = ${pointer} AND epoch = ${lease.epoch}
        ORDER BY expires_at DESC, rowid DESC
        LIMIT 1
      `;
    const checked = checkRow({
      row: rows[0],
      pointer,
      digest,
      required,
      lease,
      binding,
      node,
      scope,
      now,
      remaining,
      placed: false,
    });
    if ("failure" in checked) {
      if (required) return yield* new DispatchRefusal({ code: checked.failure });
      missing.push(pointer);
      continue;
    }
    remaining -= checked.bytes;
    if (required) validUntil = Math.min(validUntil, checked.expires);
    grants.push(rows[0]!.grant_id);
    inputs.push({
      pointer,
      digest,
      reader: lease.worker,
      storage: "restricted",
      accessible: true,
      expires: checked.expires,
      bytes: checked.bytes,
    });
  }
  return { inputs, grants, missing, validUntil };
});

export const sealLaunchInputs = Effect.fn("DispatchInput.sealLaunchInputs")(function* (
  sql: SqlClient.SqlClient,
  input: { readonly dispatchId: string; readonly grants: readonly string[] },
) {
  for (const grantId of input.grants) {
    const rows = yield* sql<{ readonly grant_id: string }>`
      UPDATE room_dispatch_inputs
      SET dispatch_id = ${input.dispatchId}
      WHERE grant_id = ${grantId}
        AND dispatch_id IS NULL
        AND content IS NOT NULL
      RETURNING grant_id
    `;
    requireDispatch(rows.length === 1, "input_grant_changed");
  }
});
