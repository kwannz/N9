// 职责：为评测运行器统一封装 Messages 接口调用（Claude 族与 DeepSeek Anthropic 兼容端点）。
// 边界与依赖：仅服务于 evals/，依赖 Effect HttpClient、Config 与 Schema；按目标模型独立读取环境变量。
// 核心不变量：I26 厂商端点与密钥严格同族配对、拒绝空白与不可见字符密钥、禁止跨族混发并对错误文本脱敏。

import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

const ANTHROPIC_API_HOST = ["api", "anthropic", "com"].join(".");
const ANTHROPIC_KEY_PREFIX = ["sk", "ant", ""].join("-");

export const DEFAULT_ANTHROPIC_MESSAGES_BASE_URL = `https://${ANTHROPIC_API_HOST}/v1`;
export const DEEPSEEK_MESSAGES_BASE_URL = "https://api.deepseek.com/anthropic/v1";

const Rest = [Schema.Record(Schema.String, Schema.Unknown)] as const;
const AnyBlock = Schema.StructWithRest(
  Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
  Rest,
);
const Count = Schema.optional(Schema.NullOr(Schema.Number));

export const MessagesApiResponse = Schema.Struct({
  content: Schema.Array(AnyBlock),
  stop_reason: Schema.NullOr(Schema.String),
  usage: Schema.Struct({
    input_tokens: Schema.Number,
    output_tokens: Schema.Number,
    cache_creation_input_tokens: Count,
    cache_read_input_tokens: Count,
  }),
});
export type MessagesApiResponse = typeof MessagesApiResponse.Type;

export class EvalMessagesGuardError extends Schema.TaggedError<EvalMessagesGuardError>()(
  "EvalMessagesGuardError",
  {
    message: Schema.String,
  },
) {}

export const isDeepSeekModel = (model: string): boolean => model.startsWith("deepseek-");
export const isClaudeModel = (model: string): boolean => model.startsWith("claude-");
export const isMessagesModel = (model: string): boolean =>
  isDeepSeekModel(model) || isClaudeModel(model);

export const hasNonPrintableAscii = (value: string): boolean => {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 33 || code > 126) return true;
  }
  return false;
};

const normalizeHostname = (hostname: string): string => hostname.toLowerCase().replace(/\.+$/, "");

const isDeepSeekHost = (hostname: string): boolean => {
  const lower = normalizeHostname(hostname);
  return lower === "deepseek.com" || lower.endsWith(".deepseek.com");
};

const isAnthropicOfficialHost = (hostname: string): boolean => {
  const lower = normalizeHostname(hostname);
  return (
    lower === ANTHROPIC_API_HOST || lower === "anthropic.com" || lower.endsWith(".anthropic.com")
  );
};

export const redactEvalSecrets = (
  text: string,
  secrets: ReadonlyArray<string | undefined>,
): string => {
  const candidates = secrets
    .flatMap((secret) => {
      if (!secret) return [];
      const trimmed = secret.trim();
      const withoutScheme = secret.replace(/^[Bb]earer\s+/, "");
      return [secret, trimmed, withoutScheme];
    })
    .filter((value) => value.length > 0);
  return candidates.reduce((acc, secret) => acc.replaceAll(secret, "[redacted]"), text);
};

export const readConfiguredEvalSecrets = Effect.gen(function* () {
  // oxlint-disable-next-line n9code/prefer-redacted-config -- eval runner collects raw strings solely to scrub outgoing logs and files
  const anthropicKey = yield* Config.String("ANTHROPIC_API_KEY").pipe(Config.withDefault(""));
  // oxlint-disable-next-line n9code/prefer-redacted-config -- eval runner collects raw strings solely to scrub outgoing logs and files
  const deepseekKey = yield* Config.String("DEEPSEEK_API_KEY").pipe(Config.withDefault(""));
  return [anthropicKey, deepseekKey].filter((value) => value.length > 0);
});

export type ResolvedMessagesTarget = {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly keyEnvName: "DEEPSEEK_API_KEY" | "ANTHROPIC_API_KEY";
};

export const resolveMessagesTarget = Effect.fn("evals.resolveMessagesTarget")(function* (
  model: string,
): Effect.fn.Return<ResolvedMessagesTarget, EvalMessagesGuardError | Config.ConfigError> {
  if (isDeepSeekModel(model)) {
    // oxlint-disable-next-line n9code/prefer-redacted-config -- validated for invisible chars and scrubbed via redactEvalSecrets
    const apiKey = yield* Config.String("DEEPSEEK_API_KEY").pipe(Config.withDefault(""));
    if (apiKey === "") {
      return yield* new EvalMessagesGuardError({
        message: `Missing DEEPSEEK_API_KEY for DeepSeek model "${model}". Put DEEPSEEK_API_KEY in the repo root .env.`,
      });
    }
    if (hasNonPrintableAscii(apiKey)) {
      return yield* new EvalMessagesGuardError({
        message:
          "DEEPSEEK_API_KEY contains whitespace, control, or invisible non-ASCII characters. Clean DEEPSEEK_API_KEY before running evals.",
      });
    }
    if (apiKey.startsWith(ANTHROPIC_KEY_PREFIX)) {
      return yield* new EvalMessagesGuardError({
        message:
          "DEEPSEEK_API_KEY starts with an Anthropic key prefix; refusing to send an Anthropic key to DeepSeek.",
      });
    }
    const configuredUrl = yield* Config.String("N9CODE_EVAL_DEEPSEEK_URL").pipe(
      Config.withDefault(DEEPSEEK_MESSAGES_BASE_URL),
    );
    const parsedUrl = yield* Effect.try({
      try: () => new URL(configuredUrl),
      catch: () =>
        new EvalMessagesGuardError({
          message: `N9CODE_EVAL_DEEPSEEK_URL is not a valid URL: "${configuredUrl}".`,
        }),
    });
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
      return yield* new EvalMessagesGuardError({
        message: `N9CODE_EVAL_DEEPSEEK_URL must use http or https, got "${parsedUrl.protocol}".`,
      });
    }
    if (isAnthropicOfficialHost(parsedUrl.hostname)) {
      return yield* new EvalMessagesGuardError({
        message: `Refusing to send DeepSeek model "${model}" and DEEPSEEK_API_KEY to Anthropic host "${parsedUrl.hostname}".`,
      });
    }
    return {
      baseUrl: configuredUrl.replace(/\/+$/, ""),
      apiKey,
      keyEnvName: "DEEPSEEK_API_KEY",
    };
  }

  if (isClaudeModel(model)) {
    const configuredUrl = yield* Config.String("N9CODE_EVAL_ANTHROPIC_URL").pipe(
      Config.withDefault(DEFAULT_ANTHROPIC_MESSAGES_BASE_URL),
    );
    const parsedUrl = yield* Effect.try({
      try: () => new URL(configuredUrl),
      catch: () =>
        new EvalMessagesGuardError({
          message: `N9CODE_EVAL_ANTHROPIC_URL is not a valid URL: "${configuredUrl}".`,
        }),
    });
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
      return yield* new EvalMessagesGuardError({
        message: `N9CODE_EVAL_ANTHROPIC_URL must use http or https, got "${parsedUrl.protocol}".`,
      });
    }
    if (isDeepSeekHost(parsedUrl.hostname)) {
      return yield* new EvalMessagesGuardError({
        message: `Refusing to send Claude model "${model}" to DeepSeek host "${parsedUrl.hostname}" because DeepSeek silently remaps claude-* model IDs.`,
      });
    }
    // oxlint-disable-next-line n9code/prefer-redacted-config -- validated for invisible chars and scrubbed via redactEvalSecrets
    const apiKey = yield* Config.String("ANTHROPIC_API_KEY").pipe(Config.withDefault(""));
    if (apiKey === "") {
      return yield* new EvalMessagesGuardError({
        message: `Missing ANTHROPIC_API_KEY for Claude model "${model}". Put ANTHROPIC_API_KEY in .env (or pass --shell-model deepseek-flash when running DeepSeek without an Anthropic key).`,
      });
    }
    if (hasNonPrintableAscii(apiKey)) {
      return yield* new EvalMessagesGuardError({
        message:
          "ANTHROPIC_API_KEY contains whitespace, control, or invisible non-ASCII characters. Clean ANTHROPIC_API_KEY before running evals.",
      });
    }
    if (isAnthropicOfficialHost(parsedUrl.hostname) && !apiKey.startsWith(ANTHROPIC_KEY_PREFIX)) {
      return yield* new EvalMessagesGuardError({
        message: `ANTHROPIC_API_KEY must start with Anthropic's key prefix when calling "${parsedUrl.hostname}".`,
      });
    }
    return {
      baseUrl: configuredUrl.replace(/\/+$/, ""),
      apiKey,
      keyEnvName: "ANTHROPIC_API_KEY",
    };
  }

  return yield* new EvalMessagesGuardError({
    message: `Unsupported Messages API model "${model}". Expected a claude-* or deepseek-* model ID.`,
  });
});

const MESSAGES_RETRY = Schedule.min([
  Schedule.exponential("2 seconds"),
  Schedule.spaced("1 minute"),
]).pipe(Schedule.jittered);

const decodeMessagesApiResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(MessagesApiResponse),
);

export const postMessagesModel = Effect.fn("evals.postMessagesModel")(function* (options: {
  readonly model: string;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}) {
  const target = yield* resolveMessagesTarget(options.model);
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.filterStatus((status) => status !== 529),
    HttpClient.retryTransient({
      retryOn: "errors-and-responses",
      while: (error) =>
        error.reason._tag === "StatusCodeError" && error.reason.response.status === 529,
      schedule: MESSAGES_RETRY,
      times: 8,
    }),
  );
  const response = yield* HttpClientRequest.post(`${target.baseUrl}/messages`).pipe(
    HttpClientRequest.setHeaders({
      "x-api-key": target.apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "advanced-tool-use-2025-11-20",
      ...options.headers,
    }),
    HttpClientRequest.bodyJson(options.body),
    Effect.flatMap((request) =>
      client.execute(request).pipe(
        // A redirect could carry the key to another origin.
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      ),
    ),
  );
  if (response.status !== 200) {
    const rawError = yield* response.text;
    const safeError = redactEvalSecrets(rawError, [target.apiKey]);
    return yield* Effect.die(new Error(`Model API ${response.status}: ${safeError}`));
  }
  return yield* response.text;
});

export const callMessagesModel = (options: {
  readonly model: string;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}) => postMessagesModel(options).pipe(Effect.flatMap(decodeMessagesApiResponse));
