// 职责：两个网关账号（NOEXP、Berserk）并存的线路契约：登录/注册输入、两步验证/完成结果、注册选项与邮箱验证码、失败原因、退出结果、余额状态与 402 充值跳转。
// 边界：只描述报文与纯函数；网关调用、密钥复用/轮换与实例写入都在服务端完成。旧名 `Noexp*` 是同一 schema 的兼容别名。
// 不变量：密码只以 Redacted 形态解码；结果（含余额状态）里不出现密码、JWT 或 API 密钥；错误线上标签保持 "NoexpLoginError"，
// 老客户端照常解码；Berserk 的余额只显示一个两位小数数字，HTTP 402 指向它的 `/purchase`；NOEXP 保留币种、花费与低余额提醒。
import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { BERSERK_API_ORIGIN, BERSERK_GATEWAY_ORIGIN, berserkSiteOrigin } from "./berserkOrigin.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

/**
 * NOEXP 是 sub2api 网关（多分组、明文密钥可复用）；Berserk 是 berserkserver 控制面
 * （`{code,message,data}` 信封、唯一隐式分组、密钥只存 SHA-256）。
 */
export const GatewayAccountId = Schema.Literals(["noexp", "berserk"]);
export type GatewayAccountId = typeof GatewayAccountId.Type;

export interface GatewayAccountInfo {
  readonly id: GatewayAccountId;
  readonly label: string;
  /** 默认网关地址；登录时可改。 */
  readonly origin: string;
  /** API-only host for a pasted key. Set, clients offer the key first and need no account. */
  readonly apiOrigin?: string;
  /** 充值页路径；`gatewayTopUpUrl` 把它拼到实际使用的地址上。 */
  readonly topUpPath: `/${string}`;
  /** API key management page; a key-quota 402 points here, since topping up cannot lift it. */
  readonly keysPath?: `/${string}`;
  /** 服务端说的协议：`sub2api`（NOEXP）或 `controlplane`（berserkserver）。 */
  readonly protocol: "sub2api" | "controlplane";
  /** ISO currency the gateway shows its balance in; the amount is used as reported, not converted. */
  readonly currency: "CNY" | "USD";
  /** Below this balance clients warn; null when the gateway shows only a balance number. */
  readonly lowBalance: number | null;
  /** Clients show only the balance as a bare two-decimal number: no currency, spend or quota bar. */
  readonly balanceOnly: boolean;
  /** A turn's HTTP 402 on this gateway opens its top-up page. */
  readonly topUpOnPaymentRequired: boolean;
  /** Model a sign-in picks for titles and other short text, matched loosely against the gateway's ids. */
  readonly textGenerationModel?: string;
}

export const GATEWAY_ACCOUNTS: Readonly<Record<GatewayAccountId, GatewayAccountInfo>> = {
  noexp: {
    id: "noexp",
    label: "NOEXP",
    origin: "https://ai.noexp.net",
    topUpPath: "/",
    protocol: "sub2api",
    currency: "USD",
    lowBalance: 2,
    balanceOnly: false,
    topUpOnPaymentRequired: false,
  },
  berserk: {
    id: "berserk",
    label: "Berserk",
    origin: BERSERK_GATEWAY_ORIGIN,
    apiOrigin: BERSERK_API_ORIGIN,
    topUpPath: "/purchase",
    keysPath: "/console/keys",
    protocol: "controlplane",
    currency: "CNY",
    lowBalance: null,
    balanceOnly: true,
    topUpOnPaymentRequired: true,
    textGenerationModel: "deepseek-flash",
  },
};

export const GATEWAY_ACCOUNT_IDS: ReadonlyArray<GatewayAccountId> = ["berserk", "noexp"];

/** A full quota bar starts at five times the warning line; null for a balance-only gateway. */
export const gatewayQuotaFraction = (gateway: GatewayAccountId, balance: number): number | null => {
  const { lowBalance } = GATEWAY_ACCOUNTS[gateway];
  return lowBalance === null ? null : Math.min(1, Math.max(0, balance / (lowBalance * 5)));
};

const GATEWAY_ORIGIN_PATTERN = /^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$/u;

/** 只收 scheme + host[:port]，不带路径、查询或凭据。 */
export const GatewayOrigin = Schema.String.check(Schema.isPattern(GATEWAY_ORIGIN_PATTERN));

/** The origin of a typed address, which may end in the API's `/v1`; undefined when it is not one. */
export const parseGatewayAddress = (address: string): string | undefined => {
  const origin = address.trim().replace(/\/+$/u, "").replace(/\/v1$/u, "");
  return GATEWAY_ORIGIN_PATTERN.test(origin) ? origin : undefined;
};

/** The origin that serves the gateway's sign-in and pages, given the address the user actually uses. */
export const gatewaySiteOrigin = (gateway: GatewayAccountId, origin?: string): string => {
  const candidate = origin?.trim().replace(/\/+$/u, "");
  return candidate && GATEWAY_ORIGIN_PATTERN.test(candidate)
    ? berserkSiteOrigin(candidate)
    : GATEWAY_ACCOUNTS[gateway].origin;
};

/**
 * Top-up link on the gateway the user actually uses: `origin` (signed-in or typed address)
 * when it is a bare http(s) scheme+host[:port], else the gateway's default origin.
 */
export const gatewayTopUpUrl = (gateway: GatewayAccountId, origin?: string): string =>
  `${gatewaySiteOrigin(gateway, origin)}${GATEWAY_ACCOUNTS[gateway].topUpPath}`;

/** A page of the gateway's own site (`/register`, `/forgot-password`) on the address the user actually uses. */
export const gatewaySiteUrl = (
  gateway: GatewayAccountId,
  path: `/${string}`,
  origin?: string,
): string => `${gatewaySiteOrigin(gateway, origin)}${path}`;

/** The gateway's API key page on the address the user actually uses; null when it has none. */
export const gatewayKeysUrl = (gateway: GatewayAccountId, origin?: string): string | null => {
  const { keysPath } = GATEWAY_ACCOUNTS[gateway];
  return keysPath === undefined ? null : `${gatewaySiteOrigin(gateway, origin)}${keysPath}`;
};

/** The address shown for a pasted key: the API host with `/v1` where the gateway has one. */
export const gatewayKeyAddress = (gateway: GatewayAccountId, origin?: string): string => {
  const { apiOrigin, origin: defaultOrigin } = GATEWAY_ACCOUNTS[gateway];
  const site = gatewaySiteOrigin(gateway, origin);
  return apiOrigin === undefined ? site : `${site === defaultOrigin ? apiOrigin : site}/v1`;
};

/** The subset of a provider instance that says where a `<gateway>-*` instance sends its requests. */
export interface GatewayInstanceAddress {
  readonly config?: unknown;
  readonly environment?:
    | ReadonlyArray<{ readonly name: string; readonly value: unknown }>
    | undefined;
}

/** Environment variables that carry the address a CLI instance sends its requests to. */
export const GATEWAY_BASE_URL_VARIABLES: ReadonlySet<string> = new Set([
  "ANTHROPIC_BASE_URL",
  "OPENAI_BASE_URL",
]);

/**
 * The gateway origin a signed-in instance uses: a `config.baseUrl` from an older server, else the
 * CLI's base-URL variable. Undefined when neither parses, so callers fall back to the default origin.
 */
export const gatewayOriginOfInstance = (
  instance: GatewayInstanceAddress | undefined,
): string | undefined => {
  const config = instance?.config;
  const baseUrl =
    typeof config === "object" && config !== null && "baseUrl" in config
      ? config.baseUrl
      : undefined;
  const candidates = [
    baseUrl,
    ...(instance?.environment ?? [])
      .filter((variable) => GATEWAY_BASE_URL_VARIABLES.has(variable.name))
      .map((variable) => variable.value),
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    try {
      const url = new URL(candidate.trim());
      if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
    } catch {
      // Not a URL: try the next source.
    }
  }
  return undefined;
};

/** 余额只显示一个数字：两位小数、无币种符号、无千分位；非有限值显示为 "-"。 */
export const formatGatewayBalance = (balance: number): string => {
  if (!Number.isFinite(balance)) return "-";
  const text = balance.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
    useGrouping: false,
  });
  return /^-0\.00$/u.test(text) ? "0.00" : text;
};

/**
 * 一次失败的回合是否该把用户带去充值：只认网关的 HTTP 402（独立 token，避免把 "4020" 之类误判）。
 * 提供方把上游错误写成文本（`API Error: 402 ...`、`status 402`、`HTTP 402`），因此按文本匹配。
 */
export const isGatewayPaymentRequired = (message: string | null | undefined): boolean =>
  message != null &&
  /(?:^|[^0-9A-Za-z.])402(?![0-9A-Za-z.])/u.test(message) &&
  /(?:status|http|error|code|payment|balance|insufficient|余额|欠款|充值|402\s*payment)/iu.test(
    message,
  );

/**
 * Berserk dataplane 402 `api_key_quota_exceeded`: the key's own quota, which topping up cannot
 * lift. Matched on the wire code (Claude Code/Codex echo the body) or the dataplane's message
 * (OpenAI SDKs keep only `error.message`).
 */
export const isGatewayKeyQuotaExceeded = (message: string | null | undefined): boolean =>
  isGatewayPaymentRequired(message) &&
  /api_key_quota_exceeded|API\s*Key\s*的?\s*(?:配额|额度)不足/iu.test(message ?? "");

/**
 * A second factor N9 forwards: a 6-digit TOTP, or a controlplane recovery code (`abcde-fghjk`,
 * case and dash insensitive). sub2api (NOEXP) only knows TOTP and rejects the rest itself.
 */
export const GATEWAY_SECOND_FACTOR_PATTERN = /^(?:\d{6}|[A-Za-z0-9]{5}-?[A-Za-z0-9]{5})$/u;

/** 登录与登出、状态共用的网关选择；缺省为 NOEXP，兼容不带 `gateway` 的老客户端。 */
const gatewayFields = {
  gateway: Schema.optionalKey(GatewayAccountId),
  origin: Schema.optionalKey(GatewayOrigin),
};

export const GatewaySelector = Schema.Struct({ gateway: Schema.optionalKey(GatewayAccountId) });
export type GatewaySelector = typeof GatewaySelector.Type;

/** Real gateway groups start at 1, so a pasted key's instances live in group 0. */
export const GATEWAY_API_KEY_GROUP_ID = 0;

export const GatewayKeyLoginInput = Schema.Struct({
  ...gatewayFields,
  apiKey: Schema.RedactedFromValue(Schema.String.check(Schema.isNonEmpty())),
});
export type GatewayKeyLoginInput = typeof GatewayKeyLoginInput.Type;

export const GatewayLoginInput = Schema.Struct({
  ...gatewayFields,
  /** 邮箱或用户名：网关登录接口两者都接受。 */
  email: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  password: Schema.RedactedFromValue(Schema.String.check(Schema.isNonEmpty())),
  /** 仅在上一次返回 `needs_2fa` 后与 `tempToken` 一起提交：6 位 TOTP，或 Berserk 的一次性恢复码。 */
  totpCode: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(GATEWAY_SECOND_FACTOR_PATTERN)),
  ),
  tempToken: Schema.optionalKey(TrimmedNonEmptyString),
});
export type GatewayLoginInput = typeof GatewayLoginInput.Type;

export const GatewayConfiguredGroup = Schema.Struct({
  groupId: NonNegativeInt,
  groupName: Schema.String,
  platform: Schema.String,
  models: Schema.Array(Schema.String),
  instances: Schema.Array(
    Schema.Struct({ instanceId: ProviderInstanceId, driver: ProviderDriverKind }),
  ),
});
export type GatewayConfiguredGroup = typeof GatewayConfiguredGroup.Type;

export const GatewaySkippedReason = Schema.Literals([
  "unsupported_platform",
  "no_models",
  "model_discovery_failed",
]);
export type GatewaySkippedReason = typeof GatewaySkippedReason.Type;

export const GatewaySkippedGroup = Schema.Struct({
  groupName: Schema.String,
  platform: Schema.String,
  reason: GatewaySkippedReason,
});
export type GatewaySkippedGroup = typeof GatewaySkippedGroup.Type;

const GatewayLoginDone = Schema.TaggedStruct("done", {
  email: Schema.String,
  configured: Schema.Array(GatewayConfiguredGroup),
  skipped: Schema.Array(GatewaySkippedGroup),
});

export const GatewayLoginResult = Schema.Union([
  Schema.TaggedStruct("needs_2fa", {
    tempToken: TrimmedNonEmptyString,
    emailMasked: Schema.String,
  }),
  GatewayLoginDone,
]);
export type GatewayLoginResult = typeof GatewayLoginResult.Type;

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
  GatewayLoginDone,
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

export const GatewayLoginFailureReason = Schema.Literals([
  "invalid_credentials",
  "invalid_totp",
  "gateway_error",
  "network_error",
  /** The gateway has no browser sign-in; clients fall back to the password form. */
  "unsupported",
  /** Sign-up needs a captcha or is closed; clients send the user to the gateway's own page. */
  "register_unavailable",
  /** Password sign-in failed a human check (e.g. Turnstile) N9 cannot pass; clients point to browser sign-in. */
  "captcha_required",
  /** The gateway froze or disabled the account; the password was right. */
  "account_disabled",
  /** Too many attempts or the gateway is busy (429 / 503 `AUTH_BUSY`); see `retryAfterSeconds`. */
  "rate_limited",
  /** Sign-up: the address already has an account; clients point to sign-in. */
  "email_taken",
  /** Sign-up: the emailed code is wrong (retry), spent or expired (send a new one), or missing. */
  "verify_code_invalid",
  "verify_code_expired",
  "verify_code_required",
]);
export type GatewayLoginFailureReason = typeof GatewayLoginFailureReason.Type;

/** The wire tag stays "NoexpLoginError" so clients built before the rename still decode it. */
export class GatewayLoginError extends Schema.TaggedError<GatewayLoginError>()("NoexpLoginError", {
  reason: GatewayLoginFailureReason,
  /** 网关原话（已脱敏），供界面直接展示。 */
  message: Schema.String,
  /** `rate_limited`: seconds until the gateway accepts another try (`data.countdown`), when it said. */
  retryAfterSeconds: Schema.optionalKey(NonNegativeInt),
}) {}

/** Replaces a group's user-added model ids; they survive re-sign-in and model refreshes. */
export const GatewaySetCustomModelsInput = Schema.Struct({
  gateway: Schema.optionalKey(GatewayAccountId),
  groupId: NonNegativeInt,
  models: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(200))).check(
    Schema.isMaxLength(100),
  ),
});
export type GatewaySetCustomModelsInput = typeof GatewaySetCustomModelsInput.Type;

export const GatewaySetCustomModelsResult = Schema.Struct({
  updated: Schema.Array(ProviderInstanceId),
});
export type GatewaySetCustomModelsResult = typeof GatewaySetCustomModelsResult.Type;

export const GatewayLogoutResult = Schema.Struct({
  disabled: Schema.Array(ProviderInstanceId),
});
export type GatewayLogoutResult = typeof GatewayLogoutResult.Type;

export const GatewayKeyState = Schema.Literals(["active", "invalid", "unavailable"]);
export type GatewayKeyState = typeof GatewayKeyState.Type;

export const GatewayGroupStatus = Schema.Struct({
  groupId: NonNegativeInt,
  label: Schema.String,
  instanceIds: Schema.Array(ProviderInstanceId),
  state: GatewayKeyState,
  /** Spend on this group's key since the first of the month (UTC); always null on a balance-only gateway. */
  monthSpend: Schema.NullOr(Schema.Number),
  /** Model ids the group's instances offer: the gateway's list plus `customModels`. */
  models: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Model ids the user added that the gateway does not list. */
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type GatewayGroupStatus = typeof GatewayGroupStatus.Type;

export const GatewayAccountStatus = Schema.Struct({
  /** Wallet balance shared by every key of the account; null when no key could read it. */
  balance: Schema.NullOr(Schema.Number),
  currency: Schema.String,
  /** Always false on a balance-only gateway. */
  lowBalance: Schema.Boolean,
  /** Always null on a balance-only gateway. */
  monthSpend: Schema.NullOr(Schema.Number),
  /** Spend since midnight UTC across the account's keys; absent when unreadable or balance-only. */
  todaySpend: Schema.optionalKey(Schema.Number),
  /** The signed-in account's email, masked (`ab***@example.com`); absent for a pasted key. */
  email: Schema.optionalKey(Schema.String),
  groups: Schema.Array(GatewayGroupStatus),
  /** Gateway address the account was last signed in with, so a re-sign-in keeps it. */
  origin: Schema.optionalKey(Schema.String),
  fetchedAt: IsoDateTime,
});
export type GatewayAccountStatus = typeof GatewayAccountStatus.Type;

/** Enabled `<gateway>-*` instances all come from one sign-in, so there is at most one account per gateway. */
export const GatewayStatusResult = Schema.Struct({ account: Schema.NullOr(GatewayAccountStatus) });
export type GatewayStatusResult = typeof GatewayStatusResult.Type;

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

// Compatibility names from before the gateway rename; each is the same schema or class.
export {
  GatewayKeyLoginInput as NoexpKeyLoginInput,
  GatewayLoginInput as NoexpLoginInput,
  GatewayConfiguredGroup as NoexpConfiguredGroup,
  GatewaySkippedReason as NoexpSkippedReason,
  GatewaySkippedGroup as NoexpSkippedGroup,
  GatewayLoginResult as NoexpLoginResult,
  GatewayLoginFailureReason as NoexpLoginFailureReason,
  GatewayLoginError as NoexpLoginError,
  GatewaySetCustomModelsInput as NoexpSetCustomModelsInput,
  GatewaySetCustomModelsResult as NoexpSetCustomModelsResult,
  GatewayLogoutResult as NoexpLogoutResult,
  GatewayKeyState as NoexpKeyState,
  GatewayGroupStatus as NoexpGroupStatus,
  GatewayAccountStatus as NoexpAccountStatus,
  GatewayStatusResult as NoexpStatusResult,
};
