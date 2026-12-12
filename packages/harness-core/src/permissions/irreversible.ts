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

export const IRREVERSIBLE_OPERATION_REASONS: Record<IrreversibleOperationKind, string> = {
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
    // git push 后出现 --force*、独立的 -f、--delete 或 +refspec。
    pattern:
      /\bgit\s+push\b[^\n]*?(?:--force(?:-with-lease|-if-includes)?|(?:^|\s)-f(?=\s|$)|\s--delete(?=\s|$)|\s\+\S)/i,
  },
  {
    kind: "deploy",
    pattern:
      /\b(?:deploy|kubectl\s+(?:apply|create|replace|delete)|helm\s+(?:upgrade|install|uninstall)|terraform\s+(?:apply|destroy)|vercel(?:\s+deploy|\s+--prod)|netlify\s+deploy|fly(?:ctl)?\s+deploy|npm\s+publish|yarn\s+publish|pnpm\s+publish|docker\s+push|gh\s+release\s+(?:create|upload)|aws\s+[^\n]*\bdeploy)\b/i,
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

const TOOL_NAME_PATTERNS: ReadonlyArray<{
  readonly kind: IrreversibleOperationKind;
  readonly pattern: RegExp;
}> = [
  { kind: "force-push", pattern: /(?:^|[_-])(?:force[_-]?push|reset[_-]?hard)(?:$|[_-])/i },
  {
    kind: "deploy",
    pattern: /(?:^|[_-])(?:deploy|deployment|release|publish)(?:$|[_-])/i,
  },
  {
    kind: "delete-data",
    pattern: /(?:^|[_-])(?:delete|drop|truncate|destroy|purge)(?:$|[_-])/i,
  },
  {
    kind: "external-message",
    pattern: /(?:^|[_-])(?:send|post|email|message|notify|comment|reply)(?:$|[_-])/i,
  },
];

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
      for (const entry of COMMAND_PATTERNS) {
        if (entry.pattern.test(command)) {
          return { kind: entry.kind, reason: IRREVERSIBLE_OPERATION_REASONS[entry.kind] };
        }
      }
    }
    if (COMMAND_TOOL_NAMES.has(input.toolName)) return undefined;
  }
  for (const entry of TOOL_NAME_PATTERNS) {
    if (entry.pattern.test(input.toolName)) {
      return { kind: entry.kind, reason: IRREVERSIBLE_OPERATION_REASONS[entry.kind] };
    }
  }
  return undefined;
}
