// 职责：Issue 写入的纯逻辑：新 Issue 的可创建 scope、标签/负责人/阻塞 key 的解析，以及依赖集合的增删。
// 边界：只处理契约值与字符串；不发请求、不依赖 React 或 tracker 实现。
// 不变量：token 去空白、去空项、保序去重；超条数或单条超长判为非法；依赖增删幂等且不打乱其他 key。

import type {
  EnvironmentId,
  IssueListResult,
  IssueTrackerKind,
  ProjectId,
} from "@n9tools/contracts";

export const ISSUE_CREATE_LABEL_MAX = 50;
export const ISSUE_CREATE_ASSIGNEE_MAX = 25;
export const ISSUE_CREATE_BLOCKER_MAX = 50;
export const ISSUE_BLOCKER_KEY_MAX_LENGTH = 64;
/** Tracker labels and logins have no contract bound; this keeps a typo from becoming a payload. */
export const ISSUE_TOKEN_MAX_LENGTH = 256;

export interface IssueTokenLimits {
  readonly maxItems: number;
  readonly maxLength: number;
}

export interface ParsedIssueTokens {
  readonly values: ReadonlyArray<string>;
  readonly valid: boolean;
}

/** Comma, newline or tab separated; a label may keep the spaces inside its own name. */
export function parseIssueTokens(text: string, limits: IssueTokenLimits): ParsedIssueTokens {
  const values: string[] = [];
  const seen = new Set<string>();
  for (const raw of text.split(/[,\n\t]+/u)) {
    const value = raw.trim();
    if (value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    values.push(value);
  }
  return {
    values,
    valid: values.length <= limits.maxItems && values.every((v) => v.length <= limits.maxLength),
  };
}

/** A scope the signed-in account can file a new issue in. */
export interface CreatableIssueScope {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly tracker: IssueTrackerKind;
  readonly host: string | undefined;
  readonly scope: string;
  readonly projectTitle: string;
}

const scopeKey = (entry: {
  readonly environmentId: string;
  readonly projectId: string;
  readonly tracker: string;
  readonly host?: string | undefined;
  readonly scope: string;
}): string =>
  `${entry.environmentId}\u0000${entry.projectId}\u0000${entry.tracker}\u0000${entry.host ?? ""}\u0000${entry.scope}`;

/**
 * Scopes whose tracker declares `create`, across every environment that answered. The server still
 * refuses a write the viewer cannot make, so this only keeps the dialog off hopeless scopes.
 */
export function creatableIssueScopes(input: {
  readonly answers: ReadonlyArray<readonly [EnvironmentId, IssueListResult]>;
  readonly projects: ReadonlyArray<{
    readonly id: ProjectId;
    readonly title: string;
    readonly environmentId: EnvironmentId;
  }>;
}): ReadonlyArray<CreatableIssueScope> {
  const titles = new Map(
    input.projects.map((project) => [`${project.environmentId}\u0000${project.id}`, project.title]),
  );
  const scopes: CreatableIssueScope[] = [];
  const seen = new Set<string>();
  for (const [environmentId, answer] of input.answers) {
    const creatable = new Set(
      answer.trackers
        .filter((tracker) => tracker.capabilities?.create === true)
        .map((tracker) => `${tracker.tracker}\u0000${tracker.host}`),
    );
    for (const scope of answer.scopes ?? []) {
      if (!creatable.has(`${scope.tracker}\u0000${scope.host ?? ""}`)) continue;
      const key = scopeKey({ ...scope, environmentId });
      if (seen.has(key)) continue;
      seen.add(key);
      scopes.push({
        environmentId,
        projectId: scope.projectId,
        tracker: scope.tracker,
        host: scope.host,
        scope: scope.scope,
        projectTitle:
          titles.get(`${environmentId}\u0000${scope.projectId}`) ?? String(scope.projectId),
      });
    }
  }
  return scopes;
}

/** Adds a blocker key without disturbing the others; blank or duplicate keys change nothing. */
export function withIssueBlocker(
  current: ReadonlyArray<string>,
  key: string,
): ReadonlyArray<string> {
  const value = key.trim();
  if (value.length === 0 || current.includes(value)) return current;
  return [...current, value];
}

export function withoutIssueBlocker(
  current: ReadonlyArray<string>,
  key: string,
): ReadonlyArray<string> {
  return current.filter((candidate) => candidate !== key);
}

/** The whole blocker set the editor would send for the typed keys, or null when invalid. */
export function issueBlockersAfterAdd(
  current: ReadonlyArray<string>,
  text: string,
): ReadonlyArray<string> | null {
  const parsed = parseIssueTokens(text, {
    maxItems: ISSUE_CREATE_BLOCKER_MAX,
    maxLength: ISSUE_BLOCKER_KEY_MAX_LENGTH,
  });
  if (!parsed.valid) return null;
  let next: ReadonlyArray<string> = current;
  for (const key of parsed.values) next = withIssueBlocker(next, key);
  return next.length <= ISSUE_CREATE_BLOCKER_MAX ? next : null;
}
