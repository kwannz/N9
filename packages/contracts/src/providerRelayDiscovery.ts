// 职责：中转站模型发现的线路契约：协议、端点与凭证输入，发现的模型、结果与失败原因。
// 边界：只描述报文与封闭枚举；URL 归一化、凭证读取、网络探测与脱敏都在服务端完成。
// 不变量：失败原因是封闭集合；模型按输入顺序去重；任何字段都不携带密钥明文。

import * as Schema from "effect/Schema";
import { NonNegativeInt, TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

/** 探测 `/models` 时声明端点使用的线路协议。 */
export const ProviderRelayDiscoveryProtocol = Schema.Literals([
  "openai-chat",
  "anthropic",
  "openai-responses",
]);
export type ProviderRelayDiscoveryProtocol = typeof ProviderRelayDiscoveryProtocol.Type;

export const PROVIDER_RELAY_DISCOVERY_MAX_URL_LENGTH = 4096;

/** 额外的请求头；认证头由服务端按协议组装，调用方不能覆盖。 */
export const ProviderRelayDiscoveryHeaders = Schema.Record(Schema.String, Schema.String);
export type ProviderRelayDiscoveryHeaders = typeof ProviderRelayDiscoveryHeaders.Type;

export const DiscoverProviderModelsInput = Schema.Struct({
  protocol: ProviderRelayDiscoveryProtocol,
  baseUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(PROVIDER_RELAY_DISCOVERY_MAX_URL_LENGTH)),
  /** 显式密钥优先；为空时从 `instanceId` 指向的实例读取已存凭证。 */
  apiKey: Schema.optionalKey(TrimmedString),
  instanceId: Schema.optionalKey(ProviderInstanceId),
  customHeaders: Schema.optionalKey(ProviderRelayDiscoveryHeaders),
});
export type DiscoverProviderModelsInput = typeof DiscoverProviderModelsInput.Type;

export const DiscoveredRelayModel = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: Schema.optionalKey(TrimmedNonEmptyString),
  ownedBy: Schema.optionalKey(TrimmedNonEmptyString),
  contextWindow: Schema.optionalKey(NonNegativeInt),
  maxTokens: Schema.optionalKey(NonNegativeInt),
  supportsTextGeneration: Schema.optionalKey(Schema.Boolean),
});
export type DiscoveredRelayModel = typeof DiscoveredRelayModel.Type;

export const DiscoverProviderModelsResult = Schema.Struct({
  models: Schema.Array(DiscoveredRelayModel),
  /** 去掉已知端点后缀后的 API 根地址，用于回填实例设置。 */
  normalizedBaseUrl: Schema.String,
  /** 实际探测的 `/models` 地址。 */
  endpointUrl: Schema.String,
});
export type DiscoverProviderModelsResult = typeof DiscoverProviderModelsResult.Type;

export const ProviderRelayDiscoveryFailureReason = Schema.Literals([
  "invalid_url",
  "origin_mismatch",
  "missing_credentials",
  "unauthorized",
  "forbidden",
  "not_found",
  "rate_limited",
  "network_error",
  "invalid_response",
  "upstream_error",
]);
export type ProviderRelayDiscoveryFailureReason = typeof ProviderRelayDiscoveryFailureReason.Type;

export class DiscoverProviderModelsError extends Schema.TaggedError<DiscoverProviderModelsError>()(
  "DiscoverProviderModelsError",
  {
    reason: ProviderRelayDiscoveryFailureReason,
    message: Schema.String,
    status: Schema.optionalKey(Schema.Int),
  },
) {}
