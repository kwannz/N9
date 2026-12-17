// 职责：定义 N9 Harness 驱动的共享设置 schema、协议到 Pi API 的映射，以及协议夹具登记。
// 边界：浏览器安全，不得引入 Node 模块；服务端 modelsConfig 只读取这里的纯常量。
// 不变量：协议下拉只列出 fixtures/ 下有真实录制夹具的协议；apiKey 必须标注为 secretSetting；
// baseUrl 只接受无 userinfo/query/hash 的 http(s) 地址。
import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
  ProviderDriverKind,
  secretSetting,
  SettingsSecretValue,
  TrimmedString,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const N9_HARNESS_DRIVER_KIND = ProviderDriverKind.make("n9");

/** The provider id N9 writes into Pi's models.json and prefixes every model slug with. */
export const N9_HARNESS_PI_PROVIDER_ID = "n9-harness";

export interface N9HarnessProtocol {
  /** Value stored in settings and shown in the form. */
  readonly id: string;
  readonly label: string;
  /** Pi's models.json `api` value for this wire protocol. */
  readonly piApi: string;
  /** Fixture file stem under `fixtures/` holding a recorded streaming response. */
  readonly fixture: string;
}

/**
 * Wire protocols Pi can speak. `google` is listed because Pi supports it, but it has no
 * recorded fixture, so it is not offered (plan 4.8 rule 5).
 */
export const N9_HARNESS_PROTOCOLS: ReadonlyArray<N9HarnessProtocol> = [
  {
    id: "openai-chat",
    label: "OpenAI Chat Completions",
    piApi: "openai-completions",
    fixture: "openai_chat",
  },
  {
    id: "anthropic",
    label: "Anthropic Messages",
    piApi: "anthropic-messages",
    fixture: "anthropic",
  },
  {
    id: "openai-responses",
    label: "OpenAI Responses",
    piApi: "openai-responses",
    fixture: "openai_responses",
  },
  {
    id: "google",
    label: "Google Generative AI",
    piApi: "google-generative-ai",
    fixture: "google",
  },
];

/**
 * Protocols with a checked-in recorded fixture. Kept apart from N9_HARNESS_PROTOCOLS so the
 * dropdown cannot offer a protocol nobody recorded; modelsConfig.test.ts proves the two agree.
 */
export const N9_HARNESS_RECORDED_PROTOCOLS: ReadonlyArray<string> = [
  "openai-chat",
  "anthropic",
  "openai-responses",
];

export const N9_HARNESS_SELECTABLE_PROTOCOLS: ReadonlyArray<N9HarnessProtocol> =
  N9_HARNESS_PROTOCOLS.filter((protocol) => N9_HARNESS_RECORDED_PROTOCOLS.includes(protocol.id));

export const N9HarnessProtocolSetting = Schema.Literals(
  N9_HARNESS_SELECTABLE_PROTOCOLS.map((protocol) => protocol.id),
);
export type N9HarnessProtocolSetting = typeof N9HarnessProtocolSetting.Type;

export function piApiForProtocol(protocol: N9HarnessProtocolSetting): string {
  const entry = N9_HARNESS_PROTOCOLS.find((candidate) => candidate.id === protocol);
  if (entry === undefined) {
    throw new Error(`Unknown N9 Harness protocol '${protocol}'.`);
  }
  return entry.piApi;
}

/**
 * 与文本生成器的地址校验一致：只接受 http(s)，且不允许 userinfo/query/hash，
 * 否则 URL 里的凭据会以非密钥字段进入设置快照与 models.json。空值表示尚未配置。
 */
const N9HarnessBaseUrl = TrimmedString.check(
  Schema.isMaxLength(2048),
  Schema.makeFilter((value) => {
    if (value.length === 0) return true;
    try {
      const url = new URL(value);
      return (
        (url.protocol === "http:" || url.protocol === "https:") &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      );
    } catch {
      return false;
    }
  }),
);

export const N9HarnessSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("pi").pipe(
      Schema.annotateKey({
        title: "Pi binary path",
        description:
          "Path to the Pi binary that runs this endpoint. Leave empty to use the pi on the server's PATH.",
        providerSettingsForm: { placeholder: "pi", clearWhenEmpty: "omit" },
      }),
    ),
    baseUrl: N9HarnessBaseUrl.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Relay endpoint URL",
        description:
          "Base URL of the relay or custom API endpoint, for example https://api.deepseek.com/v1. Model discovery derives its /models address from it.",
        providerSettingsForm: {
          placeholder: "https://api.example.com/v1",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    protocol: N9HarnessProtocolSetting.pipe(
      Schema.withDecodingDefault(Effect.succeed("openai-chat")),
      Schema.annotateKey({
        title: "Protocol",
        description:
          "Wire protocol the relay speaks. Pick the one its documentation lists; only recorded protocols are offered.",
        providerSettingsForm: {
          control: "select",
          options: N9_HARNESS_SELECTABLE_PROTOCOLS.map((protocol) => ({
            value: protocol.id,
            label: protocol.label,
          })),
        },
      }),
    ),
    apiKey: SettingsSecretValue.pipe(
      secretSetting,
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Relay API key",
        description:
          "Stored separately on the host and sent only to the endpoint URL it was saved for. Leave empty for a relay that needs no key.",
        providerSettingsForm: {
          control: "password",
          placeholder: "Optional",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["protocol", "baseUrl", "apiKey", "binaryPath"],
  },
);
export type N9HarnessSettings = typeof N9HarnessSettings.Type;

const ANTHROPIC_VERSION_SUFFIX = /\/v1$/u;
const TRAILING_PATH_SLASHES = /\/+$/u;

/** 去掉路径尾部多余的 `/`；空路径回到根路径 `/`，由序列化阶段统一处理。 */
const stripTrailingPathSlashes = (pathname: string): string => {
  const stripped = pathname.replace(TRAILING_PATH_SLASHES, "");
  return stripped.length === 0 ? "/" : stripped;
};

/**
 * Anthropic 客户端自己会补 `/v1/messages`，所以端点里再带 `/v1` 就会变成 `/v1/v1/messages`。
 * 所有协议都剥掉尾部多余的 `/`（否则同一端点会算出两个缓存身份）；查询串与 hash 原样保留。
 * 无法解析的地址退回字符串剥离。
 */
export function normalizeN9HarnessBaseUrl(baseUrl: string, protocol: string): string {
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0) return "";
  const anthropic = protocol.trim() === "anthropic";
  try {
    const url = new URL(trimmed);
    const pathname = stripTrailingPathSlashes(url.pathname);
    url.pathname = anthropic
      ? stripTrailingPathSlashes(pathname.replace(ANTHROPIC_VERSION_SUFFIX, ""))
      : pathname;
    const normalized = url.toString();
    return url.pathname === "/" && url.search === "" && url.hash === ""
      ? normalized.replace(/\/$/u, "")
      : normalized;
  } catch {
    const withoutSlashes = trimmed.replace(TRAILING_PATH_SLASHES, "");
    return anthropic
      ? withoutSlashes.replace(ANTHROPIC_VERSION_SUFFIX, "").replace(TRAILING_PATH_SLASHES, "")
      : withoutSlashes;
  }
}

/** The agent directory each instance owns, so no two endpoints share models or auth. */
export function n9HarnessAgentDirName(instanceId: string): string {
  return `n9-harness/${instanceId}`;
}
