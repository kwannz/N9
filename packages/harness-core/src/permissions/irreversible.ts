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
      /\bgit\b[^\n]*?\bpush\b[^\n]*?(?:--force(?:-with-lease|-if-includes)?(?=[\s;&|<>()=]|$)|(?:^|\s)-[a-z]*[df][a-z]*(?=[\s;&|<>()]|$)|--delete(?=[\s;&|<>()=]|$)|--mirror(?=[\s;&|<>()]|$)|--prune(?=[\s;&|<>()]|$)|(?:^|\s)["']?[+:][^\s"'])/i,
  },
  {
    kind: "deploy",
    pattern:
      /\b(?:deploy|kubectl\s+(?:apply|create|replace|delete)|helm\s+(?:upgrade|install|uninstall)|terraform\s+(?:apply|destroy)|vercel(?:\s+deploy|\s+--prod)|netlify\s+deploy|fly(?:ctl)?\s+deploy|npm\s+publish|yarn\s+publish|pnpm\s+publish|cargo\s+publish|gem\s+push|twine\s+upload|poetry\s+publish|dotnet\s+nuget\s+push|docker\s+push|gh\s+release\s+(?:create|upload)|aws\s+[^\n]*\bdeploy|(?:npm|pnpm|yarn|bun)(?:\s+(?:pm|npm))?\s+(?:publish|release)|cargo\s+release|uv\s+publish|pip\s+publish|gem\s+release|dotnet\s+publish)\b/i,
  },
  {
    kind: "delete-data",
    pattern:
      /\brm\b[^\n]*(?:\s-\w*[rf]\w*|\s--recursive|\s--force)|\bgit\b[^\n]*?\breset\b[^\n]*?\s--hard(?=[\s;&|<>()]|$)|\bgit\s+clean\b[^\n]*\s-\w*[fdx]\w*|\b(?:drop|truncate)\s+(?:database|table|schema)\b|\bdelete\s+from\b|\bfind\b[^\n]*\s-delete(?=[\s;&|<>()]|$)|\bshred\b|\bdd\b[^\n]*\bof=|\bmkfs\b|\bdiskutil\s+erase|\bsqlite3\b[^\n]*\b(?:drop|delete)\b/i,
  },
  {
    kind: "delete-data",
    // `git branch -D` and combined force-delete spellings are destructive; `-d`, `--delete` or `-f` alone are not.
    pattern:
      /\bgit\b[^\n]*?\bbranch\b[^\n]*?(?:\s-[A-Za-z]*D[A-Za-z]*(?=[\s;&|<>()]|$)|\s-(?=[A-Za-z]*d)(?=[A-Za-z]*f)[A-Za-z]+(?=[\s;&|<>()]|$)|\s-d(?=[\s;&|<>()]|$)[^;&|\n]*?\s(?:-f|--force)(?=[\s;&|<>()]|$)|\s(?:-f|--force)(?=[\s;&|<>()]|$)[^;&|\n]*?\s-d(?=[\s;&|<>()]|$)|\s--delete(?=[\s;&|<>()]|$)[^;&|\n]*?\s(?:-f|--force)(?=[\s;&|<>()]|$)|\s(?:-f|--force)(?=[\s;&|<>()]|$)[^;&|\n]*?\s--delete(?=[\s;&|<>()]|$))/u,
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

const N9_DISPATCH_COORDINATOR_TOOL_NAMES: ReadonlySet<string> = new Set([
  "mcp__n9-code__ctx_read_input",
  "mcp__n9-code__dispatch_report",
  "mcp__n9-code__dispatch_ask",
  "mcp__n9-code__dispatch_progress",
  "mcp__n9-code__dispatch_wait",
  "mcp__n9-code__dispatch_signal",
]);

function toolNameOperation(toolName: string): IrreversibleOperationKind | undefined {
  // N9's own room tools (e.g. n9_room_post) write to the room timeline, not anywhere external.
  if (toolName.startsWith("mcp__n9-code__n9_room_")) return undefined;
  // Exact dispatch coordinator tools only reach the N9 dispatch service, never an external system.
  if (N9_DISPATCH_COORDINATOR_TOOL_NAMES.has(toolName)) return undefined;
  const words = toolNameWords(toolName);
  if (FORCE_PUSH_SEQUENCES.some((sequence) => hasWordSequence(words, sequence))) {
    return "force-push";
  }
  if (words.some((word) => DEPLOY_WORDS.has(word))) return "deploy";
  if (words.some((word) => DELETE_DATA_WORDS.has(word))) return "delete-data";
  if (words.some((word) => EXTERNAL_MESSAGE_WORDS.has(word))) return "external-message";
  return undefined;
}

const ANSI_C_SIMPLE_ESCAPES: ReadonlyMap<string, string> = new Map([
  ["a", "\u0007"],
  ["b", "\b"],
  ["e", "\u001b"],
  ["E", "\u001b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
]);

/**
 * Removes shell line continuations and literal quote fragments before matching:
 * `git push --for\\\nce` runs as `--force`, `r''m -rf` runs as `rm -rf`,
 * and `$'\x72\x6d'` runs as `rm` under ANSI-C quoting.
 */
function normalizeShellCommand(command: string): string {
  let output = "";
  let index = 0;

  const readDoubleQuoted = (start: number): { readonly text: string; readonly next: number } => {
    let text = "";
    let cursor = start;
    while (cursor < command.length && command[cursor] !== '"') {
      const inner = command[cursor]!;
      if (inner === "\\" && cursor + 1 < command.length) {
        const next = command[cursor + 1]!;
        if (next === "\n") {
          cursor += 2;
          continue;
        }
        if (next === "\r" && command[cursor + 2] === "\n") {
          cursor += 3;
          continue;
        }
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          text += next;
          cursor += 2;
          continue;
        }
      }
      text += inner;
      cursor += 1;
    }
    return { text, next: cursor < command.length ? cursor + 1 : cursor };
  };

  const readAnsiCQuoted = (start: number): { readonly text: string; readonly next: number } => {
    let text = "";
    let cursor = start;
    while (cursor < command.length && command[cursor] !== "'") {
      const inner = command[cursor]!;
      if (inner !== "\\" || cursor + 1 >= command.length) {
        text += inner;
        cursor += 1;
        continue;
      }
      const escape = command[cursor + 1]!;
      if (escape === "'" || escape === '"' || escape === "\\" || escape === "?") {
        text += escape;
        cursor += 2;
        continue;
      }
      const simple = ANSI_C_SIMPLE_ESCAPES.get(escape);
      if (simple !== undefined) {
        text += simple;
        cursor += 2;
        continue;
      }
      if (escape === "x" || escape === "u" || escape === "U") {
        const maxDigits = escape === "x" ? 2 : escape === "u" ? 4 : 8;
        let digits = "";
        let scan = cursor + 2;
        while (
          scan < command.length &&
          digits.length < maxDigits &&
          /^[0-9a-fA-F]$/u.test(command[scan]!)
        ) {
          digits += command[scan];
          scan += 1;
        }
        if (digits.length > 0) {
          const codePoint = Number.parseInt(digits, 16);
          if (escape === "x" || codePoint <= 0x10ffff) {
            text +=
              escape === "x" ? String.fromCharCode(codePoint) : String.fromCodePoint(codePoint);
            cursor = scan;
            continue;
          }
        }
        text += `\\${escape}${digits}`;
        cursor = scan;
        continue;
      }
      if (escape >= "0" && escape <= "7") {
        let digits = escape;
        let scan = cursor + 2;
        while (
          scan < command.length &&
          digits.length < 3 &&
          command[scan]! >= "0" &&
          command[scan]! <= "7"
        ) {
          digits += command[scan];
          scan += 1;
        }
        text += String.fromCharCode(Number.parseInt(digits, 8) & 0xff);
        cursor = scan;
        continue;
      }
      text += `\\${escape}`;
      cursor += 2;
    }
    return { text, next: cursor < command.length ? cursor + 1 : cursor };
  };

  while (index < command.length) {
    const character = command[index]!;
    if (character === "$" && (command[index + 1] === "'" || command[index + 1] === '"')) {
      const parsed =
        command[index + 1] === "'" ? readAnsiCQuoted(index + 2) : readDoubleQuoted(index + 2);
      output += parsed.text;
      index = parsed.next;
      continue;
    }
    if (character === "'") {
      index += 1;
      while (index < command.length && command[index] !== "'") {
        output += command[index];
        index += 1;
      }
      index += 1;
      continue;
    }
    if (character === '"') {
      const parsed = readDoubleQuoted(index + 1);
      output += parsed.text;
      index = parsed.next;
      continue;
    }
    if (character === "\\") {
      const next = command[index + 1];
      if (next === "\n") {
        index += 2;
        continue;
      }
      if (next === "\r" && command[index + 2] === "\n") {
        index += 3;
        continue;
      }
      if (next !== undefined) {
        output += next;
        index += 2;
        continue;
      }
    }
    output += character;
    index += 1;
  }
  return output;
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
      const normalized = normalizeShellCommand(command);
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
