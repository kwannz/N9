// 职责：把 N9 Harness 的端点设置映射成 Pi 的 models.json，并按实例隔离目录写入。
// 边界：只产出一个自定义 provider（t4-harness）；不读取进程环境，也不把密钥写进 URL/headers。
// 不变量：models.json 除 provider.apiKey 外任何字段不含密钥；不安全密钥拒绝写入；
// POSIX 下文件权限恒为 0600/目录 0700，Windows 跳过不支持的 POSIX chmod。
import { isSecretReference } from "@n9tools/contracts";
import { DEFAULT_MODEL_PROFILES } from "@n9tools/harness-core/modelProfile";
import * as HostProcess from "@n9tools/shared/HostProcess";
import { normalizeCustomModelSlug, readCustomModelEntries } from "@n9tools/shared/model";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  normalizeT4HarnessBaseUrl,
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
        readonly models: ReadonlyArray<T4HarnessModelsConfigModel>;
      }
    >
  >;
}

export interface T4HarnessModelsConfigModel {
  readonly id: string;
  readonly name?: string;
  /** Pi 的压缩阈值按它计算；不写时 Pi 回落到 128000。 */
  readonly contextWindow?: number;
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
 * 显式窗口取自条目自带的 `contextWindow`：当前 contracts 不声明该字段，
 * 类型守卫仍允许它随未来 schema 一起到来，不引入 `any`。
 */
function explicitContextWindow(entry: unknown): number | undefined {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
  const value = (entry as { readonly contextWindow?: unknown }).contextWindow;
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.max(1, Math.floor(value))
    : undefined;
}

/** 已知模型族的默认窗口；未知模型不写，保持 Pi 的 128000。 */
function profileContextWindow(slug: string): number | undefined {
  const normalized = slug.toLowerCase();
  return DEFAULT_MODEL_PROFILES.find((candidate) =>
    candidate.matches.some((match) => normalized.includes(match)),
  )?.mechanisms.contextWindow;
}

function explicitContextWindows(settings: T4HarnessSettings): ReadonlyMap<string, number> {
  const windows = new Map<string, number>();
  for (const entry of settings.customModels) {
    const window = explicitContextWindow(entry);
    if (window === undefined || typeof entry === "string") continue;
    const slug = normalizeCustomModelSlug(entry.slug);
    if (slug !== null) windows.set(slug, window);
  }
  return windows;
}

/**
 * Builds Pi's models.json for one instance. Every custom model becomes a model of the single
 * `t4-harness` provider, so Pi never falls back to a built-in provider or its environment keys.
 */
export function buildT4HarnessModelsConfig(settings: T4HarnessSettings): T4HarnessModelsConfig {
  const protocol = settings.protocol as T4HarnessProtocolSetting;
  const apiKey = modelsConfigApiKey(settings);
  const explicitWindows = explicitContextWindows(settings);
  const models = readCustomModelEntries(settings.customModels).map((entry) => {
    const contextWindow = explicitWindows.get(entry.slug) ?? profileContextWindow(entry.slug);
    return {
      id: entry.slug,
      ...(entry.name !== entry.slug ? { name: entry.name } : {}),
      ...(contextWindow === undefined ? {} : { contextWindow }),
    };
  });
  return {
    $schema: T4_HARNESS_MODELS_SCHEMA_URL,
    providers: {
      [T4_HARNESS_PI_PROVIDER_ID]: {
        name: "N9 Harness",
        baseUrl: normalizeT4HarnessBaseUrl(settings.baseUrl, protocol),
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
 * Writes the config with owner-only permissions. `mode` only applies on creation, so an existing
 * file or directory left readable is tightened explicitly. Pi reads the file after this completes.
 */
export const writeT4HarnessModelsConfig = Effect.fn("writeT4HarnessModelsConfig")(function* (
  agentDir: string,
  settings: T4HarnessSettings,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  yield* fileSystem.makeDirectory(agentDir, { recursive: true, mode: 0o700 });
  const file = path.join(agentDir, T4_HARNESS_MODELS_FILENAME);
  yield* fileSystem.writeFileString(file, encodeT4HarnessModelsConfig(settings), { mode: 0o600 });
  if (platform !== "win32") {
    yield* fileSystem.chmod(file, 0o600);
    yield* fileSystem.chmod(agentDir, 0o700);
  }
});
