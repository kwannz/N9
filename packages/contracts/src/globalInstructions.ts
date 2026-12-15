// 职责：全局指令文件（Codex 的 AGENTS.md、Claude Code 的 CLAUDE.md）读写的线路契约。
// 边界：只描述报文；路径解析与磁盘读写都在服务端完成。
// 不变量：etag 只由服务端根据文件字节算出；写入必须带上读到的 etag（文件不存在时为 null）。
import * as Schema from "effect/Schema";

/** UTF-8 字节上限；字符数上限同值，先在解码时挡住超大报文。 */
export const GLOBAL_INSTRUCTIONS_MAX_BYTES = 256 * 1024;

export const GlobalInstructionsKind = Schema.Literals(["agents", "claude"]);
export type GlobalInstructionsKind = typeof GlobalInstructionsKind.Type;

export const GlobalInstructionsFile = Schema.Struct({
  kind: GlobalInstructionsKind,
  path: Schema.String,
  /** null 表示文件不存在。 */
  content: Schema.NullOr(Schema.String),
  etag: Schema.NullOr(Schema.String),
});
export type GlobalInstructionsFile = typeof GlobalInstructionsFile.Type;

export const GlobalInstructionsResult = Schema.Struct({
  agents: GlobalInstructionsFile,
  claude: GlobalInstructionsFile,
});
export type GlobalInstructionsResult = typeof GlobalInstructionsResult.Type;

export const GlobalInstructionsWriteInput = Schema.Struct({
  which: GlobalInstructionsKind,
  content: Schema.String.check(Schema.isMaxLength(GLOBAL_INSTRUCTIONS_MAX_BYTES)),
  expectedEtag: Schema.NullOr(Schema.String),
});
export type GlobalInstructionsWriteInput = typeof GlobalInstructionsWriteInput.Type;

export const GlobalInstructionsFailureReason = Schema.Literals(["conflict", "too_large", "io"]);
export type GlobalInstructionsFailureReason = typeof GlobalInstructionsFailureReason.Type;

export class GlobalInstructionsError extends Schema.TaggedError<GlobalInstructionsError>()(
  "GlobalInstructionsError",
  {
    reason: GlobalInstructionsFailureReason,
    path: Schema.String,
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "conflict":
        return `'${this.path}' changed since it was read. Reload it before saving.`;
      case "too_large":
        return `'${this.path}' is larger than ${GLOBAL_INSTRUCTIONS_MAX_BYTES} bytes.`;
      case "io":
        return `Could not access '${this.path}'${this.detail ? `: ${this.detail}` : "."}`;
    }
  }
}
