import { stripAppImageRuntimeEnv } from "@n9tools/shared/appImageRuntimeEnv";

const CLEANED_CODEX_AMBIENT_ENVIRONMENT_KEYS = [
  "ACCESS_TOKEN",
  "N9CODE_CODEX_LAUNCH_ARGS",
  "T4CODE_CODEX_LAUNCH_ARGS",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
] as const;

const CLEANED_CODEX_AMBIENT_KEY_SET = new Set<string>(CLEANED_CODEX_AMBIENT_ENVIRONMENT_KEYS);

const REQUIRED_SYSTEM_ENVIRONMENT_KEYS = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "SystemRoot",
] as const;

/**
 * Builds the complete child environment for Codex probes and maintenance
 * commands: inherit the given host environment, remove AppImage runtime keys
 * and strip ambient Codex/provider overrides. Always spawn with extendEnv:false.
 */
export function cleanProviderChildEnvironment(
  environment: NodeJS.ProcessEnv,
  overrides?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const merged = { ...stripAppImageRuntimeEnv(environment), ...overrides };
  for (const name of REQUIRED_SYSTEM_ENVIRONMENT_KEYS) {
    if (merged[name] === undefined || merged[name] === "") {
      const fallback = process.env[name];
      if (fallback !== undefined && fallback !== "") merged[name] = fallback;
    }
  }
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(merged)) {
    if (value === undefined || CLEANED_CODEX_AMBIENT_KEY_SET.has(name)) continue;
    cleaned[name] = value;
  }
  return cleaned;
}
