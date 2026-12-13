// 职责：合并前预检的纯路径判定：待合并路径与本地忽略文件的 D/F 前缀冲突与大小写不敏感碰撞。
// 边界：只比较仓库相对路径字符串，不读写工作树、不跑 Git；调用方提供两侧已枚举的路径。
// 不变量：判定与大小写无关；同一路径只报一次。`dir` 与 `dir/file` 互为前缀即冲突，
//         而 `a/b` 与 `a/bc` 只是共享字符串前缀，不算冲突。

/** 比较用的键：去掉多余的前后斜杠并折叠大小写，路径分隔符统一为 `/`。 */
const collisionKey = (path: string): string =>
  path
    .replace(/^\.\/+/u, "")
    .replace(/\/{2,}/gu, "/")
    .replace(/\/+$/u, "")
    .toLowerCase();

/**
 * 本地忽略路径里会被这次合并覆盖的那些：同路径（含仅大小写不同）或目录/文件互为前缀。
 * 结果按原样保留的大小写去重排序，方便直接写进错误信息。
 */
export function mergePathCollisions(
  changedPaths: ReadonlyArray<string>,
  localPaths: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const changed = [...new Set(changedPaths.map(collisionKey).filter((key) => key !== ""))];
  if (changed.length === 0) return [];
  // 先按字面排序，大小写变体同名时保留最小的那个写法，结果与入参顺序无关。
  const unique = new Map<string, string>();
  for (const path of [...localPaths].sort()) {
    const key = collisionKey(path);
    if (key === "") continue;
    if (!unique.has(key)) unique.set(key, path);
  }
  const keys = [...unique.keys()].sort();
  const hits = new Set<string>();
  for (const key of changed) {
    // 精确命中（含大小写不同）：二分找到键本身。
    const exact = unique.get(key);
    if (exact !== undefined) hits.add(exact);
    // 合并路径是本地目录：所有以 `key/` 开头的本地路径都被覆盖。
    for (const candidate of prefixRange(keys, `${key}/`)) hits.add(unique.get(candidate)!);
    // 本地文件是合并路径的祖先目录：`key` 落在一个被当作文件的本地路径之下。
    const parts = key.split("/");
    for (let end = 1; end < parts.length; end += 1) {
      const ancestor = unique.get(parts.slice(0, end).join("/"));
      if (ancestor !== undefined) hits.add(ancestor);
    }
  }
  return [...hits].sort();
}

function* prefixRange(keys: ReadonlyArray<string>, prefix: string): Generator<string> {
  let low = 0;
  let high = keys.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (keys[middle]! < prefix) low = middle + 1;
    else high = middle;
  }
  for (let index = low; index < keys.length; index += 1) {
    const key = keys[index]!;
    if (!key.startsWith(prefix)) return;
    yield key;
  }
}
