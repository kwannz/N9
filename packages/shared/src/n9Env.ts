// 职责：N9 环境变量别名：用户写 N9_<X>（公开名），程序读 N9CODE_<X>。
// 边界：纯函数、无 I/O；进程入口对 process.env 调一次 applyN9EnvAliases，读文件得到的变量表用 withN9EnvAliases。
// 不变量：N9_<X> 优先于 N9CODE_<X>；结果不含 N9_ 键；幂等。

const N9_ENV_PREFIX = "N9_";
const CANONICAL_ENV_PREFIX = "N9CODE_";

/** `N9_HOME` → `N9CODE_HOME`; any other name is returned unchanged. */
export function canonicalEnvName(name: string): string {
  return name.startsWith(N9_ENV_PREFIX) && name.length > N9_ENV_PREFIX.length
    ? `${CANONICAL_ENV_PREFIX}${name.slice(N9_ENV_PREFIX.length)}`
    : name;
}

/** `N9CODE_HOME` → `N9_HOME`: the documented spelling of a variable. */
export function publicEnvName(name: string): string {
  return name.startsWith(CANONICAL_ENV_PREFIX) && name.length > CANONICAL_ENV_PREFIX.length
    ? `${N9_ENV_PREFIX}${name.slice(CANONICAL_ENV_PREFIX.length)}`
    : name;
}

/** Reads `N9_<suffix>`, falling back to `N9CODE_<suffix>`. */
export function readN9Env(
  env: Readonly<Record<string, string | undefined>>,
  suffix: string,
): string | undefined {
  return env[`${N9_ENV_PREFIX}${suffix}`] ?? env[`${CANONICAL_ENV_PREFIX}${suffix}`];
}

/** Moves every `N9_<X>` onto `N9CODE_<X>` in place, overriding it. */
export function applyN9EnvAliases<T extends Record<string, string | undefined>>(env: T): T {
  const target = env as Record<string, string | undefined>;
  for (const name of Object.keys(env)) {
    const canonical = canonicalEnvName(name);
    if (canonical === name) continue;
    const value = env[name];
    delete target[name];
    if (value !== undefined) target[canonical] = value;
  }
  return env;
}

/** {@link applyN9EnvAliases} on a copy. */
export function withN9EnvAliases<V extends string | undefined>(
  env: Readonly<Record<string, V>>,
): Record<string, V> {
  return applyN9EnvAliases({ ...env });
}
