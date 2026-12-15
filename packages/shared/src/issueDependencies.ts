/**
 * 职责：本地 issue 新建与依赖编辑的纯逻辑：可建目标筛选、blocker key 规范化、候选与单字段补丁。
 * 边界：只处理契约值与字符串；不发请求、不读时钟、不依赖 React 或渲染层。
 * 核心不变量：blocker 去自环、去空白、大小写无关去重且保持首次出现顺序；候选只含同作用域其它 issue；
 *             单字段补丁只带被编辑的那个字段，改 blockedBy 绝不动 body 或 title。
 */
import type { IssueBlocker } from "@n9tools/contracts";

export interface BlockerCandidate {
  readonly key: string;
  readonly displayKey: string;
  readonly title: string;
  readonly stateName: string;
}

/** A list row that can become a blocker: same scope, another issue. */
export interface BlockerSourceRow {
  readonly key: string;
  readonly displayKey: string;
  readonly title: string;
  readonly stateName: string;
  readonly scope: string;
}

/** Strips the display `#` and surrounding whitespace; an empty result is not a key. */
export function normalizeBlockerKey(raw: string): string | null {
  const key = raw.trim().replace(/^#+/u, "").trim();
  return key.length === 0 ? null : key;
}

/** Keeps the first occurrence of each key, dropping blanks and the issue itself. */
export function normalizeBlockerKeys(
  entries: ReadonlyArray<string>,
  ownKey: string,
): ReadonlyArray<string> {
  const own = normalizeBlockerKey(ownKey)?.toLowerCase() ?? null;
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const entry of entries) {
    const key = normalizeBlockerKey(entry);
    if (key === null) continue;
    const normalized = key.toLowerCase();
    if (normalized === own || seen.has(normalized)) continue;
    seen.add(normalized);
    keys.push(key);
  }
  return keys;
}

/** The key field accepts `#12, 15` and newlines alike; the parsed list is what gets saved. */
export function parseBlockerKeyText(text: string, ownKey: string): ReadonlyArray<string> {
  return normalizeBlockerKeys(text.split(/[\s,;]+/u), ownKey);
}

/** Adds or removes one key from a current set, keeping the set normalized. */
export function toggleBlockerKey(
  current: ReadonlyArray<string>,
  key: string,
  ownKey: string,
): ReadonlyArray<string> {
  const normalized = normalizeBlockerKeys(current, ownKey);
  const target = normalizeBlockerKey(key)?.toLowerCase();
  if (target === null) return normalized;
  const present = normalized.some((entry) => entry.toLowerCase() === target);
  return present
    ? normalized.filter((entry) => entry.toLowerCase() !== target)
    : normalizeBlockerKeys([...normalized, key], ownKey);
}

/** Keys the issue still names that the current list no longer offers, as the edit diff needs. */
export function blockerKeysOf(
  blockers: ReadonlyArray<Pick<IssueBlocker, "key">>,
): ReadonlyArray<string> {
  return blockers.map((blocker) => blocker.key);
}

/**
 * The issues a person can pick as blockers: same scope, not this issue, not already picked,
 * one row per key.
 */
export function blockerCandidates(input: {
  readonly rows: ReadonlyArray<BlockerSourceRow>;
  readonly scope: string;
  readonly ownKey: string;
  readonly selected: ReadonlyArray<string>;
}): ReadonlyArray<BlockerCandidate> {
  const scope = input.scope.trim().toLowerCase();
  const own = normalizeBlockerKey(input.ownKey)?.toLowerCase() ?? null;
  const picked = new Set(
    normalizeBlockerKeys(input.selected, input.ownKey).map((key) => key.toLowerCase()),
  );
  const seen = new Set<string>();
  const candidates: BlockerCandidate[] = [];
  for (const row of input.rows) {
    if (row.scope.trim().toLowerCase() !== scope) continue;
    const key = normalizeBlockerKey(row.key);
    if (key === null) continue;
    const normalized = key.toLowerCase();
    if (normalized === own || picked.has(normalized) || seen.has(normalized)) continue;
    seen.add(normalized);
    candidates.push({
      key,
      displayKey: row.displayKey,
      title: row.title,
      stateName: row.stateName,
    });
  }
  return candidates;
}

/**
 * 编辑页一次只写一个字段：`title` 去首尾空白，`blockedBy` 解析成 key 列表，`body` 原样保留
 * （markdown 的前导空格有意义）。返回对象只含这一个键，别的字段交给调用方已有的输入。
 */
export function buildIssueFieldUpdatePatch(
  field: "title" | "body" | "blockedBy",
  value: string,
  selfKey: string,
):
  | { readonly title: string }
  | { readonly body: string }
  | { readonly blockedBy: ReadonlyArray<string> } {
  switch (field) {
    case "title":
      return { title: value.trim() };
    case "blockedBy":
      return { blockedBy: parseBlockerKeyText(value, selfKey) };
    case "body":
      return { body: value };
  }
}

export interface LocalCreateEnvironment {
  readonly environmentId: string;
  readonly label: string;
}

export interface LocalCreateProject {
  readonly environmentId: string;
  readonly projectId: string;
  readonly title: string;
}

export interface LocalCreateTarget {
  readonly environment: LocalCreateEnvironment;
  readonly projects: ReadonlyArray<LocalCreateProject>;
}

/**
 * Where a local issue can be filed: a connected environment that serves issues, this device may
 * write to, and that has at least one project to file into. Order follows the environment list.
 */
export function localCreateTargets(input: {
  readonly environments: ReadonlyArray<LocalCreateEnvironment>;
  readonly permitted: ReadonlySet<string>;
  readonly projects: ReadonlyArray<LocalCreateProject>;
}): ReadonlyArray<LocalCreateTarget> {
  return input.environments.flatMap((environment) => {
    if (!input.permitted.has(environment.environmentId)) return [];
    const projects = input.projects
      .filter((project) => project.environmentId === environment.environmentId)
      .sort((left, right) => left.title.localeCompare(right.title));
    return projects.length === 0 ? [] : [{ environment, projects }];
  });
}

/** The target the create screen opens on: the asked environment/project when still offered. */
export function initialCreateTarget(
  targets: ReadonlyArray<LocalCreateTarget>,
  asked: { readonly environmentId?: string | undefined; readonly projectId?: string | undefined },
): { readonly environment: LocalCreateEnvironment; readonly project: LocalCreateProject } | null {
  const environment =
    targets.find((target) => target.environment.environmentId === asked.environmentId) ??
    targets[0];
  if (environment === undefined) return null;
  const project =
    environment.projects.find((candidate) => candidate.projectId === asked.projectId) ??
    environment.projects[0];
  return project === undefined ? null : { environment: environment.environment, project };
}
