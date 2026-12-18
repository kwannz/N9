// 职责：网关账号（NOEXP、Berserk）的线路契约：登录/注册输入、两步验证/完成结果、注册选项与邮箱验证码、失败原因、退出结果与余额状态。
// 边界：只描述报文；网关调用、密钥复用与实例写入都在服务端完成。
// 不变量：密码只以 Redacted 形态解码；结果（含余额状态）里不出现密码、JWT 或 API 密钥。
import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

/** sub2api 型预付费网关：同一套登录与密钥接口，只是地址不同。 */
export const GatewayAccountId = Schema.Literals(["noexp", "berserk"]);
export type GatewayAccountId = typeof GatewayAccountId.Type;

export interface GatewayAccountInfo {
  readonly id: GatewayAccountId;
  readonly label: string;
  /** 默认网关地址；登录时可改。 */
  readonly origin: string;
  /** Top-up page path on the gateway; joined with the origin in use by `gatewayTopUpUrl`. */
  readonly topUpPath: `/${string}`;
  /** ISO currency the gateway shows its balance in; the amount is used as reported, not converted. */
  readonly currency: "CNY" | "USD";
  /** Below this balance clients warn; the gateway exposes no threshold of its own. */
  readonly lowBalance: number;
  /** Model a sign-in picks for titles and other short text, matched loosely against the gateway's ids. */
  readonly textGenerationModel?: string;
}

export const GATEWAY_ACCOUNTS: Readonly<Record<GatewayAccountId, GatewayAccountInfo>> = {
  noexp: {
    id: "noexp",
    label: "NOEXP",
    origin: "https://ai.noexp.net",
    topUpPath: "/",
    currency: "USD",
    lowBalance: 2,
  },
  berserk: {
    id: "berserk",
    label: "Berserk",
    origin: "https://api.berserkapi.com:20898",
    topUpPath: "/orders",
    currency: "CNY",
    lowBalance: 10,
    textGenerationModel: "deepseek-v4.1-flash",
  },
};

/** A full quota bar starts at five times the warning line. */
export const gatewayQuotaFraction = (gateway: GatewayAccountId, balance: number): number =>
  Math.min(1, Math.max(0, balance / (GATEWAY_ACCOUNTS[gateway].lowBalance * 5)));
export const GATEWAY_ACCOUNT_IDS: ReadonlyArray<GatewayAccountId> = ["berserk", "noexp"];

const GATEWAY_ORIGIN_PATTERN = /^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$/u;

/** 只收 scheme + host[:port]，不带路径、查询或凭据。 */
export const GatewayOrigin = Schema.String.check(Schema.isPattern(GATEWAY_ORIGIN_PATTERN));

/**
 * Top-up link on the gateway the user actually uses: `origin` (signed-in or typed address)
 * when it is a bare http(s) scheme+host[:port], else the gateway's default origin.
 */
export const gatewayTopUpUrl = (gateway: GatewayAccountId, origin?: string): string => {
  const { origin: fallback, topUpPath } = GATEWAY_ACCOUNTS[gateway];
  const candidate = origin?.trim().replace(/\/+$/u, "");
  const base = candidate && GATEWAY_ORIGIN_PATTERN.test(candidate) ? candidate : fallback;
  return `${base}${topUpPath}`;
};

/** 登录与登出、状态共用的网关选择；缺省为 NOEXP，兼容旧客户端。 */
const gatewayFields = {
  gateway: Schema.optionalKey(GatewayAccountId),
  origin: Schema.optionalKey(GatewayOrigin),
};

export const GatewaySelector = Schema.Struct({ gateway: Schema.optionalKey(GatewayAccountId) });
export type GatewaySelector = typeof GatewaySelector.Type;

/** Real gateway groups start at 1, so a pasted key's instances live in group 0. */
export const GATEWAY_API_KEY_GROUP_ID = 0;

export const NoexpKeyLoginInput = Schema.Struct({
  ...gatewayFields,
  apiKey: Schema.RedactedFromValue(Schema.String.check(Schema.isNonEmpty())),
});
export type NoexpKeyLoginInput = typeof NoexpKeyLoginInput.Type;

export const NoexpLoginInput = Schema.Struct({
  ...gatewayFields,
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

const NoexpLoginDone = Schema.TaggedStruct("done", {
  email: Schema.String,
  configured: Schema.Array(NoexpConfiguredGroup),
  skipped: Schema.Array(NoexpSkippedGroup),
});

export const NoexpLoginResult = Schema.Union([
  Schema.TaggedStruct("needs_2fa", {
    tempToken: TrimmedNonEmptyString,
    emailMasked: Schema.String,
  }),
  NoexpLoginDone,
]);
export type NoexpLoginResult = typeof NoexpLoginResult.Type;

/**
 * Browser sign-in (device authorization): the user signs in or signs up on the gateway's own
 * page, which owns its captcha and email verification, then N9 redeems the device code.
 */
export const GatewayDeviceStartInput = Schema.Struct(gatewayFields);
export type GatewayDeviceStartInput = typeof GatewayDeviceStartInput.Type;

export const GatewayDeviceStartResult = Schema.Struct({
  deviceCode: TrimmedNonEmptyString,
  userCode: Schema.String,
  /** Always on the gateway's own origin; opening it is the next step. */
  verificationUrl: Schema.String,
  expiresInSeconds: NonNegativeInt,
  intervalSeconds: NonNegativeInt,
});
export type GatewayDeviceStartResult = typeof GatewayDeviceStartResult.Type;

export const GatewayDevicePollInput = Schema.Struct({
  ...gatewayFields,
  deviceCode: TrimmedNonEmptyString,
});
export type GatewayDevicePollInput = typeof GatewayDevicePollInput.Type;

export const GatewayDevicePollResult = Schema.Union([
  Schema.TaggedStruct("pending", { intervalSeconds: NonNegativeInt }),
  Schema.TaggedStruct("denied", {}),
  Schema.TaggedStruct("expired", {}),
  NoexpLoginDone,
]);
export type GatewayDevicePollResult = typeof GatewayDevicePollResult.Type;

/** What the gateway's own sign-up form asks for, read from its public settings. */
export const GatewayRegisterOptionsInput = Schema.Struct(gatewayFields);
export type GatewayRegisterOptionsInput = typeof GatewayRegisterOptionsInput.Type;

export const GatewayRegisterOptions = Schema.Struct({
  registrationEnabled: Schema.Boolean,
  emailVerifyRequired: Schema.Boolean,
  invitationCodeRequired: Schema.Boolean,
  /** The form needs a captcha N9 cannot solve: clients open `registerUrl` instead. */
  captchaRequired: Schema.Boolean,
  /** The gateway's own sign-up page, always on the chosen origin. */
  registerUrl: Schema.String,
});
export type GatewayRegisterOptions = typeof GatewayRegisterOptions.Type;

const GatewayEmail = TrimmedNonEmptyString.check(Schema.isMaxLength(255));

export const GatewaySendVerifyCodeInput = Schema.Struct({ ...gatewayFields, email: GatewayEmail });
export type GatewaySendVerifyCodeInput = typeof GatewaySendVerifyCodeInput.Type;

export const GatewaySendVerifyCodeResult = Schema.Struct({
  /** Seconds before the gateway accepts another request for this address. */
  countdownSeconds: NonNegativeInt,
});
export type GatewaySendVerifyCodeResult = typeof GatewaySendVerifyCodeResult.Type;

/** Creating an account signs in and configures it exactly as a password sign-in does. */
export const GatewayRegisterInput = Schema.Struct({
  ...gatewayFields,
  email: GatewayEmail,
  password: Schema.RedactedFromValue(Schema.String.check(Schema.isNonEmpty())),
  verifyCode: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(32))),
  invitationCode: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
});
export type GatewayRegisterInput = typeof GatewayRegisterInput.Type;

export const NoexpLoginFailureReason = Schema.Literals([
  "invalid_credentials",
  "invalid_totp",
  "gateway_error",
  "network_error",
  /** The gateway has no browser sign-in; clients fall back to the password form. */
  "unsupported",
  /** Sign-up needs a captcha or is closed; clients send the user to the gateway's own page. */
  "register_unavailable",
]);
export type NoexpLoginFailureReason = typeof NoexpLoginFailureReason.Type;

export class NoexpLoginError extends Schema.TaggedError<NoexpLoginError>()("NoexpLoginError", {
  reason: NoexpLoginFailureReason,
  /** 网关原话（已脱敏），供界面直接展示。 */
  message: Schema.String,
}) {}

/** Replaces a group's user-added model ids; they survive re-sign-in and model refreshes. */
export const NoexpSetCustomModelsInput = Schema.Struct({
  gateway: Schema.optionalKey(GatewayAccountId),
  groupId: NonNegativeInt,
  models: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(200))).check(
    Schema.isMaxLength(100),
  ),
});
export type NoexpSetCustomModelsInput = typeof NoexpSetCustomModelsInput.Type;

export const NoexpSetCustomModelsResult = Schema.Struct({
  updated: Schema.Array(ProviderInstanceId),
});
export type NoexpSetCustomModelsResult = typeof NoexpSetCustomModelsResult.Type;

export const NoexpLogoutResult = Schema.Struct({
  disabled: Schema.Array(ProviderInstanceId),
});
export type NoexpLogoutResult = typeof NoexpLogoutResult.Type;

export const NoexpKeyState = Schema.Literals(["active", "invalid", "unavailable"]);
export type NoexpKeyState = typeof NoexpKeyState.Type;

export const NoexpGroupStatus = Schema.Struct({
  groupId: NonNegativeInt,
  label: Schema.String,
  instanceIds: Schema.Array(ProviderInstanceId),
  state: NoexpKeyState,
  /** Spend on this group's key since the first of the month (UTC); null when unreadable. */
  monthSpend: Schema.NullOr(Schema.Number),
  /** Model ids the group's instances offer: the gateway's list plus `customModels`. */
  models: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Model ids the user added that the gateway does not list. */
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type NoexpGroupStatus = typeof NoexpGroupStatus.Type;

export const NoexpAccountStatus = Schema.Struct({
  /** Wallet balance shared by every key of the account; null when no key could read it. */
  balance: Schema.NullOr(Schema.Number),
  currency: Schema.String,
  lowBalance: Schema.Boolean,
  monthSpend: Schema.NullOr(Schema.Number),
  /** Spend since midnight UTC across the account's keys; absent when unreadable. */
  todaySpend: Schema.optionalKey(Schema.Number),
  /** The signed-in account's email, masked (`ab***@example.com`); absent for a pasted key. */
  email: Schema.optionalKey(Schema.String),
  groups: Schema.Array(NoexpGroupStatus),
  /** Gateway address the account was last signed in with, so a re-sign-in keeps it. */
  origin: Schema.optionalKey(Schema.String),
  fetchedAt: IsoDateTime,
});
export type NoexpAccountStatus = typeof NoexpAccountStatus.Type;

/** Enabled `noexp-*` instances all come from one sign-in, so there is at most one account. */
export const NoexpStatusResult = Schema.Struct({ account: Schema.NullOr(NoexpAccountStatus) });
export type NoexpStatusResult = typeof NoexpStatusResult.Type;

export const gatewayInstancePrefix = (gateway: GatewayAccountId): string => `${gateway}-`;
/** 由某个网关账号登录写出的实例（`noexp-*`、`berserk-*`）。 */
export const gatewayOfInstanceId = (id: string): GatewayAccountId | undefined =>
  GATEWAY_ACCOUNT_IDS.find((gateway) => id.startsWith(gatewayInstancePrefix(gateway)));
export const isGatewayInstanceId = (id: string): boolean => gatewayOfInstanceId(id) !== undefined;

/** N9 is usable only once this gateway has an account (not a pasted key) signed in. */
export const REQUIRED_GATEWAY_ACCOUNT: GatewayAccountId = "berserk";
/** Off while the gateway's sign-in needs a captcha N9 cannot pass; true turns the gate back on everywhere. */
export const GATEWAY_SIGN_IN_REQUIRED: boolean = false;

/** An enabled instance from an account sign-in; a pasted key's instances live in group 0. */
export const hasGatewayAccount = (
  gateway: GatewayAccountId,
  instances: Readonly<Record<string, { readonly enabled?: boolean | undefined }>> | undefined,
): boolean => {
  const pattern = new RegExp(`^${gatewayInstancePrefix(gateway)}(?:claude|codex|n9)-(\\d+)$`, "u");
  return Object.entries(instances ?? {}).some(([id, instance]) => {
    const group = pattern.exec(id)?.[1];
    return (
      group !== undefined &&
      Number(group) !== GATEWAY_API_KEY_GROUP_ID &&
      instance.enabled !== false
    );
  });
};
