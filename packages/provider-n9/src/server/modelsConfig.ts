// 职责：把 N9 Harness 的端点设置映射成 Pi 的 models.json，并按实例隔离目录写入。
// 边界：只产出一个自定义 provider（n9-harness）；不读取进程环境，也不把密钥写进 URL/headers。
// 不变量：models.json 除 provider.apiKey 外任何字段不含密钥；不安全密钥拒绝写入；
// POSIX 下文件权限恒为 0600/目录 0700，Windows 跳过不支持的 POSIX chmod。
import { isSecretReference } from "@n9tools/contracts";
import { defaultProfileEntryForModel } from "@n9tools/harness-core/modelProfile";
import { modelVision } from "@n9tools/provider-core/server/modelVision";
import * as HostProcess from "@n9tools/shared/HostProcess";
import { normalizeCustomModelSlug, readCustomModelEntries } from "@n9tools/shared/model";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  normalizeN9HarnessBaseUrl,
  piApiForProtocol,
  N9_HARNESS_PI_PROVIDER_ID,
  type N9HarnessSettings,
  type N9HarnessProtocolSetting,
} from "../settings.ts";

const N9_HARNESS_MODELS_FILENAME = "models.json";
const N9_HARNESS_MODELS_SCHEMA_URL = "https://pi.dev/schemas/models.schema.json";

export interface N9HarnessModelsConfig {
  readonly $schema: string;
  readonly providers: Readonly<
    Record<
      string,
      {
        readonly name: string;
        readonly baseUrl: string;
        readonly api: string;
        readonly apiKey?: string;
        readonly models: ReadonlyArray<N9HarnessModelsConfigModel>;
      }
    >
  >;
}

export interface N9HarnessModelsConfigModel {
  readonly id: string;
  readonly name?: string;
  /** Pi 的压缩阈值按它计算；不写时 Pi 回落到 128000。 */
  readonly contextWindow?: number;
  /** 单次请求的输出上限（含推理 tokens）；不写时 Pi 回落到 16384。 */
  readonly maxTokens?: number;
  /** 显式声明模型支持推理链，否则 Pi 默认置为 false 并关闭 thinking。 */
  readonly reasoning?: boolean;
  /** 不写时 Pi 只当文本模型，并把工具返回的图片换成一句说明。 */
  readonly input?: ReadonlyArray<"text" | "image">;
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
export function modelsConfigApiKey(settings: N9HarnessSettings): string | undefined {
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

function explicitReasoningFlag(entry: unknown): boolean | undefined {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
  const value = (entry as { readonly reasoning?: unknown }).reasoning;
  return typeof value === "boolean" ? value : undefined;
}

/** 已知模型族的默认窗口；未知模型不写，保持 Pi 的 128000。 */
function profileContextWindow(slug: string): number | undefined {
  return defaultProfileEntryForModel(slug)?.mechanisms.contextWindow;
}

/** 只有画像明确要求声明时才写；其余模型保持 Pi 的 16384。 */
function profileMaxTokens(slug: string): number | undefined {
  const profile = defaultProfileEntryForModel(slug);
  return profile?.declareMaxOutputTokens ? profile.mechanisms.maxOutputTokens : undefined;
}

function profileSupportsReasoning(slug: string): boolean {
  const profile = defaultProfileEntryForModel(slug);
  return profile !== undefined && profile.mechanisms.reasoning !== "none";
}

function explicitModelFieldMap<T>(
  settings: N9HarnessSettings,
  read: (entry: unknown) => T | undefined,
): ReadonlyMap<string, T> {
  const values = new Map<string, T>();
  for (const entry of settings.customModels) {
    const value = read(entry);
    if (value === undefined || typeof entry === "string") continue;
    const slug = normalizeCustomModelSlug(entry.slug);
    if (slug !== null) values.set(slug, value);
  }
  return values;
}

/**
 * Builds Pi's models.json for one instance. Every custom model becomes a model of the single
 * `n9-harness` provider, so Pi never falls back to a built-in provider or its environment keys.
 */
export function buildN9HarnessModelsConfig(settings: N9HarnessSettings): N9HarnessModelsConfig {
  const protocol = settings.protocol as N9HarnessProtocolSetting;
  const apiKey = modelsConfigApiKey(settings);
  const explicitWindows = explicitModelFieldMap(settings, explicitContextWindow);
  const explicitReasoning = explicitModelFieldMap(settings, explicitReasoningFlag);
  const models = readCustomModelEntries(settings.customModels).map((entry) => {
    const contextWindow = explicitWindows.get(entry.slug) ?? profileContextWindow(entry.slug);
    const maxTokens = profileMaxTokens(entry.slug);
    const reasoning = explicitReasoning.get(entry.slug) ?? profileSupportsReasoning(entry.slug);
    return {
      id: entry.slug,
      ...(entry.name !== entry.slug ? { name: entry.name } : {}),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(reasoning ? { reasoning: true } : {}),
      ...(modelVision(entry.slug)?.images === true ? { input: ["text", "image"] as const } : {}),
    };
  });
  return {
    $schema: N9_HARNESS_MODELS_SCHEMA_URL,
    providers: {
      [N9_HARNESS_PI_PROVIDER_ID]: {
        name: "N9 Harness",
        baseUrl: normalizeN9HarnessBaseUrl(settings.baseUrl, protocol),
        api: piApiForProtocol(protocol),
        ...(apiKey === undefined ? {} : { apiKey }),
        models,
      },
    },
  };
}

export function encodeN9HarnessModelsConfig(settings: N9HarnessSettings): string {
  return `${JSON.stringify(buildN9HarnessModelsConfig(settings), null, 2)}\n`;
}

/**
 * Writes the config with owner-only permissions. `mode` only applies on creation, so an existing
 * file or directory left readable is tightened explicitly. Pi reads the file after this completes.
 */
export const writeN9HarnessModelsConfig = Effect.fn("writeN9HarnessModelsConfig")(function* (
  agentDir: string,
  settings: N9HarnessSettings,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  yield* fileSystem.makeDirectory(agentDir, { recursive: true, mode: 0o700 });
  const file = path.join(agentDir, N9_HARNESS_MODELS_FILENAME);
  yield* fileSystem.writeFileString(file, encodeN9HarnessModelsConfig(settings), { mode: 0o600 });
  if (platform !== "win32") {
    yield* fileSystem.chmod(file, 0o600);
    yield* fileSystem.chmod(agentDir, 0o700);
  }
});
