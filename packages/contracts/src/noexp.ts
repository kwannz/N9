// 职责：NOEXP 账号的线路契约：登录输入、两步验证/完成结果、失败原因、退出结果与余额状态。
// 边界：只描述报文；网关调用、密钥复用与实例写入都在服务端完成。
// 不变量：密码只以 Redacted 形态解码；结果（含余额状态）里不出现密码、JWT 或 API 密钥。
import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

export const NoexpLoginInput = Schema.Struct({
  /** 邮箱或用户名：网关登录接口两者都接受。 */
  email: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  password: Schema.RedactedFromValue(Schema.String.check(Schema.isNonEmpty())),
  /** 仅在上一次返回 `needs_2fa` 后与 `tempToken` 一起提交。 */
  totpCode: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\d{6}$/u))),
  tempToken: Schema.optionalKey(TrimmedNonEmptyString),
});
export type NoexpLoginInput = typeof NoexpLoginInput.Type;

export const NoexpConfiguredGroup = Schema.Struct({
  groupId: NonNegativeInt,
  groupName: Schema.String,
  platform: Schema.String,
  models: Schema.Array(Schema.String),
  instances: Schema.Array(
    Schema.Struct({ instanceId: ProviderInstanceId, driver: ProviderDriverKind }),
  ),
});
export type NoexpConfiguredGroup = typeof NoexpConfiguredGroup.Type;

export const NoexpSkippedReason = Schema.Literals([
  "unsupported_platform",
  "no_models",
  "model_discovery_failed",
]);
export type NoexpSkippedReason = typeof NoexpSkippedReason.Type;

export const NoexpSkippedGroup = Schema.Struct({
  groupName: Schema.String,
  platform: Schema.String,
  reason: NoexpSkippedReason,
});
export type NoexpSkippedGroup = typeof NoexpSkippedGroup.Type;

export const NoexpLoginResult = Schema.Union([
  Schema.TaggedStruct("needs_2fa", {
    tempToken: TrimmedNonEmptyString,
    emailMasked: Schema.String,
  }),
  Schema.TaggedStruct("done", {
    email: Schema.String,
    configured: Schema.Array(NoexpConfiguredGroup),
    skipped: Schema.Array(NoexpSkippedGroup),
  }),
]);
export type NoexpLoginResult = typeof NoexpLoginResult.Type;

export const NoexpLoginFailureReason = Schema.Literals([
  "invalid_credentials",
  "invalid_totp",
  "gateway_error",
  "network_error",
]);
export type NoexpLoginFailureReason = typeof NoexpLoginFailureReason.Type;

export class NoexpLoginError extends Schema.TaggedError<NoexpLoginError>()("NoexpLoginError", {
  reason: NoexpLoginFailureReason,
  /** 网关原话（已脱敏），供界面直接展示。 */
  message: Schema.String,
}) {}

export const NoexpLogoutResult = Schema.Struct({
  disabled: Schema.Array(ProviderInstanceId),
});
export type NoexpLogoutResult = typeof NoexpLogoutResult.Type;

/** Below this wallet balance (USD) clients warn; the gateway exposes no threshold of its own. */
export const NOEXP_LOW_BALANCE_USD = 2;
export const NOEXP_TOP_UP_URL = "https://ai.noexp.net";

export const NoexpKeyState = Schema.Literals(["active", "invalid", "unavailable"]);
export type NoexpKeyState = typeof NoexpKeyState.Type;

export const NoexpGroupStatus = Schema.Struct({
  groupId: NonNegativeInt,
  label: Schema.String,
  instanceIds: Schema.Array(ProviderInstanceId),
  state: NoexpKeyState,
  /** Spend on this group's key since the first of the month (UTC); null when unreadable. */
  monthSpend: Schema.NullOr(Schema.Number),
});
export type NoexpGroupStatus = typeof NoexpGroupStatus.Type;

export const NoexpAccountStatus = Schema.Struct({
  /** Wallet balance shared by every key of the account; null when no key could read it. */
  balance: Schema.NullOr(Schema.Number),
  currency: Schema.String,
  lowBalance: Schema.Boolean,
  monthSpend: Schema.NullOr(Schema.Number),
  groups: Schema.Array(NoexpGroupStatus),
  fetchedAt: IsoDateTime,
});
export type NoexpAccountStatus = typeof NoexpAccountStatus.Type;

/** Enabled `noexp-*` instances all come from one sign-in, so there is at most one account. */
export const NoexpStatusResult = Schema.Struct({ account: Schema.NullOr(NoexpAccountStatus) });
export type NoexpStatusResult = typeof NoexpStatusResult.Type;

export const NOEXP_INSTANCE_ID_PREFIX = "noexp-";
export const isNoexpInstanceId = (id: string): boolean => id.startsWith(NOEXP_INSTANCE_ID_PREFIX);
