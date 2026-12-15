// 职责：N9 环境变量新旧名兼容。用户写 N9_<X>（公开名），旧安装写 T4CODE_<X>（旧名）。
// 边界：纯函数、无 I/O；每个进程入口对 process.env 调一次 applyN9EnvAliases，读文件得到的变量表用 withN9EnvAliases。
// 不变量：N9_<X> 优先于 T4CODE_<X>；结果只含旧名 T4CODE_<X>，因为钉住的旧运行时、SSH 远端与服务单元只认它，
// 且子进程显式覆盖的 T4CODE_<X> 不会被继承来的 N9_<X> 遮住；幂等。

const N9_ENV_PREFIX = "N9_";
const LEGACY_ENV_PREFIX = "T4CODE_";

/** `N9_HOME` → `T4CODE_HOME`; any other name is returned unchanged. */
export function canonicalEnvName(name: string): string {
  return name.startsWith(N9_ENV_PREFIX) && name.length > N9_ENV_PREFIX.length
    ? `${LEGACY_ENV_PREFIX}${name.slice(N9_ENV_PREFIX.length)}`
    : name;
}

/** `T4CODE_HOME` → `N9_HOME`: the documented spelling of a variable. */
export function publicEnvName(name: string): string {
  return name.startsWith(LEGACY_ENV_PREFIX) && name.length > LEGACY_ENV_PREFIX.length
    ? `${N9_ENV_PREFIX}${name.slice(LEGACY_ENV_PREFIX.length)}`
    : name;
}

/** Reads `N9_<suffix>`, falling back to `T4CODE_<suffix>`. */
export function readN9Env(
  env: Readonly<Record<string, string | undefined>>,
  suffix: string,
): string | undefined {
  return env[`${N9_ENV_PREFIX}${suffix}`] ?? env[`${LEGACY_ENV_PREFIX}${suffix}`];
}

/** Moves every `N9_<X>` onto `T4CODE_<X>` in place, overriding the old value. */
export function applyN9EnvAliases<T extends Record<string, string | undefined>>(env: T): T {
  for (const name of Object.keys(env)) {
    const canonical = canonicalEnvName(name);
    if (canonical === name) continue;
    const value = env[name];
    delete env[name];
    if (value !== undefined) (env as Record<string, string | undefined>)[canonical] = value;
  }
  return env;
}

/** {@link applyN9EnvAliases} on a copy. */
export function withN9EnvAliases<V extends string | undefined>(
  env: Readonly<Record<string, V>>,
): Record<string, V> {
  return applyN9EnvAliases({ ...env });
}
