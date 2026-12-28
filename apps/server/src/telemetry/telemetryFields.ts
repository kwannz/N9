// 职责：N9 遥测的唯一出口清单——把内部事件换成固定词表里的取值，并编成 OTLP 日志；清单与网关仓库 contracts/n9-telemetry.json 相同。
// 边界：纯函数，不触网、不读设置；事件名、数值来自调用方，报错原文只在这里用来判断类别，不进结果。
// 不变量：结果的类型里没有自由文本；不在清单里的事件不产生记录，不在清单里的取值记为 other。

export const TELEMETRY_FEATURES = [
  "chat",
  "boot",
  "tool",
  "delegated_task",
  "guest_share",
  "project",
  "provider",
  "pull_request",
  "queue",
  "repository",
  "run",
  "scheduled_task",
  "terminal",
  "thread",
  "worktree",
  "other",
] as const;
export const TELEMETRY_OUTCOMES = ["success", "failure", "interrupted", "other"] as const;
export const TELEMETRY_ERROR_CODES = [
  "none",
  "invalid_request",
  "invalid_api_key",
  "insufficient_balance",
  "api_key_quota_exceeded",
  "forbidden",
  "not_found",
  "context_length_exceeded",
  "request_too_large",
  "content_blocked",
  "rate_limited",
  "server_error",
  "upstream_error",
  "overloaded",
  "timeout",
  "network_error",
  "other",
] as const;
export const TELEMETRY_CHANNELS = ["stable", "nightly", "preview", "dev", "other"] as const;
export const TELEMETRY_PLATFORMS = ["macos", "windows", "linux", "other"] as const;

export type TelemetryFeature = (typeof TELEMETRY_FEATURES)[number];
export type TelemetryOutcome = (typeof TELEMETRY_OUTCOMES)[number];
export type TelemetryErrorCode = (typeof TELEMETRY_ERROR_CODES)[number];

const MAX_MS = 86_400_000;
const REQUEST_ID = /req_[0-9a-f]{32}(?![0-9a-f])/u;

export interface TelemetryRecord {
  readonly feature: TelemetryFeature;
  readonly outcome: TelemetryOutcome;
  readonly errorCode: TelemetryErrorCode;
  readonly durationMs?: number;
  readonly firstTokenMs?: number;
  /** Only ever `req_` and 32 hex digits; it finds the gateway's own log line for a failed request. */
  readonly requestId?: string;
}

const STATUS_CODES: Readonly<Record<string, TelemetryErrorCode>> = {
  "400": "invalid_request",
  "401": "invalid_api_key",
  "402": "insufficient_balance",
  "403": "forbidden",
  "404": "not_found",
  "413": "request_too_large",
  "422": "content_blocked",
  "429": "rate_limited",
  "500": "server_error",
  "502": "upstream_error",
  "503": "overloaded",
  "504": "timeout",
  "529": "overloaded",
};

/** The kind of a provider failure. Its text is read here and dropped. */
export function telemetryErrorCode(message: string | undefined): TelemetryErrorCode {
  if (message === undefined) return "other";
  if (/api_key_quota_exceeded|API\s*Key\s*的?\s*(?:配额|额度)不足/iu.test(message)) {
    return "api_key_quota_exceeded";
  }
  if (/context_length_exceeded|prompt is too long/iu.test(message))
    return "context_length_exceeded";
  const status = /(?:^|[^0-9A-Za-z.])([45]\d\d)(?![0-9A-Za-z.])/u.exec(message)?.[1];
  if (status !== undefined) return STATUS_CODES[status] ?? "other";
  if (/timed? ?out/iu.test(message)) return "timeout";
  if (/ECONN|ENOTFOUND|fetch failed|network|socket|connection/iu.test(message))
    return "network_error";
  return "other";
}

export const telemetryRequestId = (message: string | undefined): string | undefined =>
  message === undefined ? undefined : REQUEST_ID.exec(message)?.[0];

const word = <T extends string>(words: ReadonlyArray<T>, value: unknown, fallback: T): T =>
  words.find((candidate) => candidate === value) ?? fallback;

/** A table entry; names such as `constructor` are not entries. */
const lookup = <T>(table: Readonly<Record<string, T>>, key: unknown): T | undefined =>
  typeof key === "string" && Object.hasOwn(table, key) ? table[key] : undefined;

const millis = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.min(MAX_MS, Math.round(value))
    : undefined;

const OUTCOMES: Readonly<Record<string, TelemetryOutcome>> = {
  completed: "success",
  ok: "success",
  failed: "failure",
  error: "failure",
  interrupted: "interrupted",
  cancelled: "interrupted",
};

const PLATFORMS: Readonly<Record<string, (typeof TELEMETRY_PLATFORMS)[number]>> = {
  darwin: "macos",
  win32: "windows",
  linux: "linux",
};

type Properties = Readonly<Record<string, unknown>>;

/** What an internal analytics event sends, or null when it is not on the list. */
export function telemetryRecord(
  event: string,
  properties: Properties = {},
): TelemetryRecord | null {
  const build = (
    feature: TelemetryFeature,
    status: unknown,
    duration?: unknown,
  ): TelemetryRecord => {
    const outcome = lookup(OUTCOMES, status) ?? "other";
    const durationMs = millis(duration);
    // A failed run's first output is its error text, which says nothing about speed.
    const firstTokenMs = outcome === "success" ? millis(properties.firstTokenMs) : undefined;
    const requestId =
      typeof properties.requestId === "string"
        ? telemetryRequestId(properties.requestId)
        : undefined;
    return {
      feature,
      outcome,
      errorCode:
        outcome === "failure" ? word(TELEMETRY_ERROR_CODES, properties.errorCode, "other") : "none",
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(firstTokenMs === undefined ? {} : { firstTokenMs }),
      ...(requestId === undefined ? {} : { requestId }),
    };
  };
  switch (event) {
    case "provider.request.completed":
      return build("chat", properties.terminalStatus, properties.durationMs);
    case "server.boot.heartbeat":
      return build("boot", "completed");
    case "mcp.tool.invoked":
      return build("tool", properties.outcome, properties.durationMs);
    case "mcp.delegated_task.finished":
      return build("delegated_task", properties.status);
    case "feature.used":
      return build(
        word(
          TELEMETRY_FEATURES,
          typeof properties.feature === "string" ? properties.feature.split(".")[0] : undefined,
          "other",
        ),
        "completed",
      );
    default:
      return null;
  }
}

export interface TelemetrySource {
  readonly version: string;
  readonly channel: string;
  readonly platform: string;
}

const text = (key: string, value: string) => ({ key, value: { stringValue: value } });
const whole = (key: string, value: number | undefined) =>
  value === undefined ? [] : [{ key, value: { intValue: String(value) } }];

/** The complete request body: nothing else about the machine, the user or the project is added. */
export function telemetryBody(source: TelemetrySource, records: ReadonlyArray<TelemetryRecord>) {
  const version = /^\d{1,3}\.\d{1,3}\.\d{1,3}(?=$|[-+])/u.exec(source.version)?.[0] ?? "0.0.0";
  const platform = lookup(PLATFORMS, source.platform) ?? "other";
  return {
    resourceLogs: [
      {
        resource: {
          attributes: [
            text("service.version", version),
            text("n9.channel", word(TELEMETRY_CHANNELS, source.channel, "other")),
            text("os.type", platform),
          ],
        },
        scopeLogs: [
          {
            logRecords: records.map((record) => ({
              attributes: [
                text("n9.feature", record.feature),
                text("n9.outcome", record.outcome),
                text("n9.error_code", record.errorCode),
                ...whole("n9.duration_ms", record.durationMs),
                ...whole("n9.first_token_ms", record.firstTokenMs),
                ...(record.requestId === undefined
                  ? []
                  : [text("n9.request_id", record.requestId)]),
              ],
            })),
          },
        ],
      },
    ],
  };
}
