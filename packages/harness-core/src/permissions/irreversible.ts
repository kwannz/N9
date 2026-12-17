// 职责：把工具调用分类为四类不可逆操作：强推共享分支、部署、删数据、对外消息。
// 边界：纯字符串判定，不执行命令、不访问网络；宁可多问，不可漏判。
// 不变量：任何模式下四类操作都要求当次审批；规则、钩子与分类器的 allow 都不能豁免。

export type IrreversibleOperationKind =
  | "force-push"
  | "deploy"
  | "delete-data"
  | "external-message";

export interface IrreversibleOperation {
  readonly kind: IrreversibleOperationKind;
  /** 展示在审批卡里的英文理由。 */
  readonly reason: string;
}

const IRREVERSIBLE_OPERATION_REASONS: Record<IrreversibleOperationKind, string> = {
  "force-push": "This force-pushes or deletes a shared branch.",
  deploy: "This deploys or publishes a release.",
  "delete-data": "This deletes data.",
  "external-message": "This sends a message outside the workspace.",
};

const COMMAND_TOOL_NAMES = new Set([
  "bash",
  "sh",
  "shell",
  "zsh",
  "powershell",
  "pwsh",
  "cmd",
  "exec",
  "execute",
  "run",
  "run_command",
  "terminal",
]);

const COMMAND_PATTERNS: ReadonlyArray<{
  readonly kind: IrreversibleOperationKind;
  readonly pattern: RegExp;
}> = [
  {
    kind: "force-push",
    // git 与 push 之间允许 -C、-c 等参数；push 之后出现 --force*、短选项簇里的 f/d、
    // --delete/--mirror/--prune、或带引号的 +refspec / :refspec（删除远端分支）。
    pattern:
      /\bgit\b[^\n]*?\bpush\b[^\n]*?(?:--force(?:-with-lease|-if-includes)?|(?:^|\s)-[a-z]*[df][a-z]*(?=\s|$)|--delete(?=\s|=|$)|--mirror(?=\s|$)|--prune(?=\s|$)|(?:^|\s)["']?[+:][^\s"'])/i,
  },
  {
    kind: "deploy",
    pattern:
      /\b(?:deploy|kubectl\s+(?:apply|create|replace|delete)|helm\s+(?:upgrade|install|uninstall)|terraform\s+(?:apply|destroy)|vercel(?:\s+deploy|\s+--prod)|netlify\s+deploy|fly(?:ctl)?\s+deploy|npm\s+publish|yarn\s+publish|pnpm\s+publish|cargo\s+publish|gem\s+push|twine\s+upload|poetry\s+publish|dotnet\s+nuget\s+push|docker\s+push|gh\s+release\s+(?:create|upload)|aws\s+[^\n]*\bdeploy|(?:npm|pnpm|yarn|bun)(?:\s+(?:pm|npm))?\s+(?:publish|release)|cargo\s+release|uv\s+publish|pip\s+publish|gem\s+release|dotnet\s+publish)\b/i,
  },
  {
    kind: "delete-data",
    pattern:
      /\brm\b[^\n]*(?:\s-\w*[rf]\w*|\s--recursive|\s--force)|\bgit\s+clean\b[^\n]*\s-\w*[fdx]\w*|\b(?:drop|truncate)\s+(?:database|table|schema)\b|\bdelete\s+from\b|\bfind\b[^\n]*\s-delete(?=\s|$)|\bshred\b|\bdd\b[^\n]*\bof=|\bmkfs\b|\bdiskutil\s+erase|\bsqlite3\b[^\n]*\b(?:drop|delete)\b/i,
  },
  {
    kind: "external-message",
    pattern:
      /\b(?:sendmail|msmtp|mutt)\b|\bgit\s+send-email\b|\bgh\s+(?:issue|pr|release)\s+(?:comment|review)\b|\bgh\s+api\b[^\n]*\/(?:comments|reviews)\b|\bcurl\b[^\n]*(?:hooks\.slack\.com|discord(?:app)?\.com\/api\/webhooks|api\.telegram\.org|api\.sendgrid\.com|api\.mailgun\.net|api\.twilio\.com)|\bwget\b[^\n]*(?:hooks\.slack\.com|discord(?:app)?\.com\/api\/webhooks|api\.telegram\.org)|\b(?:slack|discord)\b[^\n]*\b(?:send|post|message)\b|\btwilio\b[^\n]*\b(?:send|message)\b/i,
  },
];

/**
 * 工具名按分隔符（`_`、`-` 等）与驼峰边界切成小写词，避免只认 snake_case：
 * `mcp__slack__postMessage` 与 `mcp__slack__post_message` 必须同样命中。
 */
export function toolNameWords(toolName: string): ReadonlyArray<string> {
  return toolName
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .split(/[^A-Za-z0-9]+/u)
    .map((word) => word.toLowerCase())
    .filter((word) => word.length > 0);
}

const FORCE_PUSH_SEQUENCES: ReadonlyArray<ReadonlyArray<string>> = [
  ["force", "push"],
  ["forcepush"],
  ["reset", "hard"],
  ["resethard"],
];

const DEPLOY_WORDS: ReadonlySet<string> = new Set(["deploy", "deployment", "release", "publish"]);
const DELETE_DATA_WORDS: ReadonlySet<string> = new Set([
  "delete",
  "drop",
  "truncate",
  "destroy",
  "purge",
]);
const EXTERNAL_MESSAGE_WORDS: ReadonlySet<string> = new Set([
  "send",
  "post",
  "email",
  "message",
  "notify",
  "comment",
  "reply",
]);

const hasWordSequence = (
  words: ReadonlyArray<string>,
  sequence: ReadonlyArray<string>,
): boolean => {
  outer: for (let start = 0; start + sequence.length <= words.length; start += 1) {
    for (let offset = 0; offset < sequence.length; offset += 1) {
      if (words[start + offset] !== sequence[offset]) continue outer;
    }
    return true;
  }
  return false;
};

function toolNameOperation(toolName: string): IrreversibleOperationKind | undefined {
  // N9's own room tools (e.g. n9_room_post) write to the room timeline, not anywhere external.
  if (toolName.startsWith("mcp__n9-code__n9_room_")) return undefined;
  const words = toolNameWords(toolName);
  if (FORCE_PUSH_SEQUENCES.some((sequence) => hasWordSequence(words, sequence))) {
    return "force-push";
  }
  if (words.some((word) => DEPLOY_WORDS.has(word))) return "deploy";
  if (words.some((word) => DELETE_DATA_WORDS.has(word))) return "delete-data";
  if (words.some((word) => EXTERNAL_MESSAGE_WORDS.has(word))) return "external-message";
  return undefined;
}

function commandText(input: unknown): string | undefined {
  if (typeof input === "string") return input;
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  for (const key of ["command", "cmd", "script", "code"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  const args = record["args"];
  if (Array.isArray(args) && args.every((entry) => typeof entry === "string")) {
    return (args as ReadonlyArray<string>).join(" ");
  }
  return undefined;
}

/**
 * 命令类工具只看命令文本；其他工具（含 MCP）按名字判定。
 * 文件工具不参与名字匹配，避免 `write`/`delete_file` 之类被误当成消息或部署。
 */
export function classifyIrreversibleOperation(input: {
  readonly toolName: string;
  readonly input: unknown;
}): IrreversibleOperation | undefined {
  const command = commandText(input.input);
  if (COMMAND_TOOL_NAMES.has(input.toolName) || command !== undefined) {
    if (command !== undefined) {
      // 行继续（`\` + 换行）会把一个命令拆成多行，先拼回一行再匹配。
      const normalized = command.replace(/\\\r?\n/gu, " ");
      for (const entry of COMMAND_PATTERNS) {
        if (entry.pattern.test(normalized)) {
          return { kind: entry.kind, reason: IRREVERSIBLE_OPERATION_REASONS[entry.kind] };
        }
      }
    }
    if (COMMAND_TOOL_NAMES.has(input.toolName)) return undefined;
  }
  const kind = toolNameOperation(input.toolName);
  return kind === undefined ? undefined : { kind, reason: IRREVERSIBLE_OPERATION_REASONS[kind] };
}
