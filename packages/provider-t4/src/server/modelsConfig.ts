// 职责：把 T4 Harness 的端点设置映射成 Pi 的 models.json，并按实例隔离目录写入。
// 边界：只产出一个自定义 provider（t4-harness）；不读取进程环境，也不把密钥写进 URL/headers。
// 不变量：models.json 里除 provider.apiKey 外任何字段都不含密钥字面量；含控制字符、空白或
// Pi 配置引用（`$NAME`、`!cmd`）的密钥拒绝写入；同一实例目录只被该实例使用。
import { isSecretReference } from "@t4tools/contracts";
import { readCustomModelEntries } from "@t4tools/shared/model";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  piApiForProtocol,
  T4_HARNESS_PI_PROVIDER_ID,
  type T4HarnessSettings,
  type T4HarnessProtocolSetting,
} from "../settings.ts";

const T4_HARNESS_MODELS_FILENAME = "models.json";
const T4_HARNESS_MODELS_SCHEMA_URL = "https://pi.dev/schemas/models.schema.json";

export interface T4HarnessModelsConfig {
  readonly $schema: string;
  readonly providers: Readonly<
    Record<
      string,
      {
        readonly name: string;
        readonly baseUrl: string;
        readonly api: string;
        readonly apiKey?: string;
        readonly models: ReadonlyArray<{ readonly id: string; readonly name?: string }>;
      }
    >
  >;
}

/**
 * Keys travel in request headers, where only printable ASCII is safe: whitespace (including
 * NBSP and other invisible Unicode spaces) silently corrupts the key, and code points above
 * 0xff make the Headers constructor throw, so every turn fails authentication.
 */
export function isSafeHeaderValue(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

/**
 * Pi reads a leading "!" as a shell command and `$NAME` anywhere as environment
 * interpolation (`resolveConfigValueOrThrow`), so a "literal" key must contain neither:
 * otherwise the server would execute the value or send a host environment key instead.
 */
export function isPiLiteralConfigValue(value: string): boolean {
  return !value.startsWith("!") && !value.includes("$");
}

/** The literal key, or undefined when no usable key is configured. */
export function modelsConfigApiKey(settings: T4HarnessSettings): string | undefined {
  const raw = settings.apiKey;
  if (typeof raw !== "string" || isSecretReference(raw)) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 && isSafeHeaderValue(trimmed) && isPiLiteralConfigValue(trimmed)
    ? trimmed
    : undefined;
}

/**
 * Builds Pi's models.json for one instance. Every custom model becomes a model of the single
 * `t4-harness` provider, so Pi never falls back to a built-in provider or its environment keys.
 */
export function buildT4HarnessModelsConfig(settings: T4HarnessSettings): T4HarnessModelsConfig {
  const protocol = settings.protocol as T4HarnessProtocolSetting;
  const apiKey = modelsConfigApiKey(settings);
  const models = readCustomModelEntries(settings.customModels).map((entry) => ({
    id: entry.slug,
    ...(entry.name !== entry.slug ? { name: entry.name } : {}),
  }));
  return {
    $schema: T4_HARNESS_MODELS_SCHEMA_URL,
    providers: {
      [T4_HARNESS_PI_PROVIDER_ID]: {
        name: "T4 Harness",
        baseUrl: settings.baseUrl.trim(),
        api: piApiForProtocol(protocol),
        ...(apiKey === undefined ? {} : { apiKey }),
        models,
      },
    },
  };
}

export function encodeT4HarnessModelsConfig(settings: T4HarnessSettings): string {
  return `${JSON.stringify(buildT4HarnessModelsConfig(settings), null, 2)}\n`;
}

/**
 * Writes the config with owner-only permissions. Pi reads it at startup, after this effect
 * completes, so a plain truncating write never races a reader.
 */
export const writeT4HarnessModelsConfig = Effect.fn("writeT4HarnessModelsConfig")(function* (
  agentDir: string,
  settings: T4HarnessSettings,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(agentDir, { recursive: true, mode: 0o700 });
  return yield* fileSystem.writeFileString(
    path.join(agentDir, T4_HARNESS_MODELS_FILENAME),
    encodeT4HarnessModelsConfig(settings),
    { mode: 0o600 },
  );
});
