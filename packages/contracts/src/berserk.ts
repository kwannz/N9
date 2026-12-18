// 职责：BerserkAPI 账号的线路契约：网关地址与自签 CA、注册（邮箱验证码）、登录（含两步验证）、退出与人民币余额状态。
// 边界：只描述报文与纯常量；网关调用、Key 复用、CA 文件与实例写入都在服务端 berserk 模块完成。
// 不变量：密码只以 Redacted 形态解码；任何结果里都不出现密码、JWT 或 API Key；金额单位恒为人民币元。
// 实例前缀为 `berserkapi-`，与 Berserk 网关账号的 `berserk-*` 不相交，任一方退出不连带停用另一方。
import * as Schema from "effect/Schema";
import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceId,
} from "./providerInstance.ts";

/**
 * 公开域名。测试网关等其他地址只由用户在卡片「网关」里填写，登录后保存在 N9 Harness 实例中；
 * 本仓库公开，源码与默认配置里不放任何测试网关地址。
 */
export const BERSERK_DEFAULT_GATEWAY_ORIGIN = "https://api.berserkapi.com";
/** 余额低于该值（人民币元）时客户端提示充值；网关本身不提供阈值。 */
export const BERSERK_LOW_BALANCE_CNY = 10;
const BERSERK_TOP_UP_PATH = "/purchase";
export const BERSERK_INSTANCE_ID_PREFIX = "berserkapi-";
export const isBerserkInstanceId = (id: string): boolean =>
  id.startsWith(BERSERK_INSTANCE_ID_PREFIX);

/**
 * 把用户填的网关地址归一成 `https://host[:port]`；带路径、查询、凭据或非 https 的地址返回 undefined。
 * http 只放行回环地址，方便本机自测，不让密钥明文出站。
 */
export function normalizeBerserkGatewayOrigin(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  const loopback =
    url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return undefined;
  if (url.username || url.password || url.search || url.hash) return undefined;
  if (url.pathname !== "/" && url.pathname !== "") return undefined;
  return url.origin;
}

/** N9 Harness 实例：登录时把网关写成它的 `<origin>/v1`，退出只停用不删除，所以它就是保存的网关。 */
export const BERSERK_HARNESS_INSTANCE_ID = ProviderInstanceId.make(
  `${BERSERK_INSTANCE_ID_PREFIX}n9`,
);

/**
 * 上次登录保存的网关 origin（退出后仍保留）；没有或已被改成登录不可能写出的值时为 undefined，调用方回落默认网关。
 * 服务端与三个客户端共用这一个函数，卡片显示的地址因此恒等于服务端会用的地址，且不必为它发请求。
 */
export function berserkSavedGatewayOrigin(
  providerInstances: Readonly<Record<string, ProviderInstanceConfig>>,
): string | undefined {
  const config = providerInstances[BERSERK_HARNESS_INSTANCE_ID]?.config;
  const baseUrl =
    typeof config === "object" &&
    config !== null &&
    "baseUrl" in config &&
    typeof config.baseUrl === "string"
      ? config.baseUrl
      : undefined;
  return baseUrl?.endsWith("/v1")
    ? normalizeBerserkGatewayOrigin(baseUrl.slice(0, -"/v1".length))
    : undefined;
}

export const berserkTopUpUrl = (origin: string): string => `${origin}${BERSERK_TOP_UP_PATH}`;

const GatewayOrigin = TrimmedNonEmptyString.check(
  Schema.isMaxLength(2048),
  Schema.makeFilter((value) => normalizeBerserkGatewayOrigin(value) !== undefined),
);

/** Added to the system roots for this gateway only; empty means system roots alone. */
const CaCertificatePem = Schema.String.check(
  Schema.isMaxLength(64 * 1024),
  Schema.makeFilter(
    (value) => value.trim() === "" || value.includes("-----BEGIN CERTIFICATE-----"),
  ),
);

const GatewayFields = {
  /** 省略时沿用上次登录的网关，从未登录过则用 BERSERK_DEFAULT_GATEWAY_ORIGIN。 */
  gatewayOrigin: Schema.optionalKey(GatewayOrigin),
  /** Omitted keeps the saved CA while the gateway is unchanged; an empty string clears it. */
  caCertificate: Schema.optionalKey(CaCertificatePem),
};

const Email = TrimmedNonEmptyString.check(Schema.isMaxLength(255));
const Password = Schema.RedactedFromValue(Schema.String.check(Schema.isNonEmpty()));

export const BerserkSendCodeInput = Schema.Struct({ ...GatewayFields, email: Email });
export type BerserkSendCodeInput = typeof BerserkSendCodeInput.Type;

export const BerserkSendCodeResult = Schema.Struct({
  /** 网关要求的再次发送冷却秒数。 */
  countdown: Schema.Number,
});
export type BerserkSendCodeResult = typeof BerserkSendCodeResult.Type;

export const BerserkRegisterInput = Schema.Struct({
  ...GatewayFields,
  email: Email,
  password: Password,
  verifyCode: TrimmedNonEmptyString.check(Schema.isMaxLength(32)),
});
export type BerserkRegisterInput = typeof BerserkRegisterInput.Type;

export const BerserkLoginInput = Schema.Struct({
  ...GatewayFields,
  email: Email,
  password: Password,
  /** 仅在上一次返回 `needs_2fa` 后与 `tempToken` 一起提交。 */
  totpCode: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\d{6}$/u))),
  tempToken: Schema.optionalKey(TrimmedNonEmptyString),
});
export type BerserkLoginInput = typeof BerserkLoginInput.Type;

export const BerserkConfiguredInstance = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
});

export const BerserkLoginResult = Schema.Union([
  Schema.TaggedStruct("needs_2fa", {
    tempToken: TrimmedNonEmptyString,
    emailMasked: Schema.String,
  }),
  Schema.TaggedStruct("done", {
    email: Schema.String,
    gatewayOrigin: Schema.String,
    models: Schema.Array(Schema.String),
    instances: Schema.Array(BerserkConfiguredInstance),
  }),
]);
export type BerserkLoginResult = typeof BerserkLoginResult.Type;

export const BerserkFailureReason = Schema.Literals([
  "invalid_credentials",
  "invalid_totp",
  /** 注册、发码或登录被网关拒绝（验证码错误、邮箱已注册、账号停用等，密码错误与人机验证除外），原因见 message。 */
  "rejected",
  /** 网关开启了人机验证（Turnstile/腾讯/阿里云）：N9 无法完成，应用内注册与登录在其关闭前不可用。 */
  "captcha_required",
  "no_models",
  "gateway_error",
  "network_error",
  /** TLS 握手因证书链不受信失败：需在桌面/网页端卡片粘贴网关 CA 根证书（移动端复用主机上保存的）。 */
  "untrusted_certificate",
]);
export type BerserkFailureReason = typeof BerserkFailureReason.Type;

export class BerserkAccountError extends Schema.TaggedError<BerserkAccountError>()(
  "BerserkAccountError",
  {
    reason: BerserkFailureReason,
    /** 网关原话（已脱敏），供界面直接展示。 */
    message: Schema.String,
  },
) {}

export const BerserkLogoutResult = Schema.Struct({
  disabled: Schema.Array(ProviderInstanceId),
});
export type BerserkLogoutResult = typeof BerserkLogoutResult.Type;

export const BerserkKeyState = Schema.Literals(["active", "invalid", "unavailable"]);
export type BerserkKeyState = typeof BerserkKeyState.Type;

export const BerserkAccountStatus = Schema.Struct({
  gatewayOrigin: Schema.String,
  topUpUrl: Schema.String,
  /** 钱包余额（人民币元）；读不到时为 null。 */
  balance: Schema.NullOr(Schema.Number),
  lowBalance: Schema.Boolean,
  /** N9 这把 Key 自本月 1 日（北京时间）起的实际扣费；读不到时为 null。 */
  monthSpend: Schema.NullOr(Schema.Number),
  keyState: BerserkKeyState,
  instanceIds: Schema.Array(ProviderInstanceId),
  fetchedAt: IsoDateTime,
});
export type BerserkAccountStatus = typeof BerserkAccountStatus.Type;

export const BerserkStatusResult = Schema.Struct({
  /** 不带地址的注册/登录实际发往的网关（上次登录保存的，退出后仍保留；从未登录过则为默认网关）。 */
  gatewayOrigin: Schema.String,
  account: Schema.NullOr(BerserkAccountStatus),
});
export type BerserkStatusResult = typeof BerserkStatusResult.Type;
