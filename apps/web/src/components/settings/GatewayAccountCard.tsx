// 职责：智能体提供方设置顶部的网关账号卡片（Berserk、NOEXP）：浏览器登录/注册（设备授权，网关不支持时退回账号密码与按需两步验证）、邮箱注册（验证码冷却，网关要人机验证时改开它自己的注册页）或粘贴 API 密钥（有接口域名的网关默认先给这一项）、可改网关地址、余额与当月花费、各分组模型 id、移除已有自定义模型、配置结果、退出。
// 边界：只调用 serverEnvironment.gatewayDeviceStart / gatewayDevicePoll / gatewayRegisterOptions / gatewaySendVerifyCode / gatewayRegister / gatewayLogin / gatewayKeyLogin / gatewayLogout / gatewayStatus / gatewaySetCustomModels；网关、密钥与实例写入全在服务端。
// 不变量：密码与 API 密钥只在内存表单中、以 Redacted 提交，成功或退出后立即清空，从不落盘。
import { useAtomValue } from "@effect/atom-react";
import { pollGatewayDeviceLogin } from "@n9tools/client-runtime/gateway-device-login";
import { gatewayAccountIcons } from "@n9tools/client-runtime/provider-clients";
import { isAtomCommandOutcomeUnknown } from "@n9tools/client-runtime/state/runtime";
import {
  resolveProviderInstanceEnabled,
  GATEWAY_ACCOUNTS,
  GATEWAY_SECOND_FACTOR_PATTERN,
  gatewayKeyAddress,
  gatewayKeysUrl,
  gatewaySiteOrigin,
  gatewaySiteUrl,
  gatewayTopUpUrl,
  parseGatewayAddress,
  gatewayInstancePrefix,
  type EnvironmentId,
  type GatewayAccountId,
  type GatewayDeviceStartResult,
  type GatewayDeviceStartInput,
  type NoexpAccountStatus,
  type NoexpConfiguredGroup,
  type NoexpLoginFailureReason,
  type ProviderInstanceId,
  type UnifiedSettings,
} from "@n9tools/contracts";
import { formatGatewayAccountBalance } from "@n9tools/shared/usageFormat";
import * as Cause from "effect/Cause";
import * as Redacted from "effect/Redacted";
import { plural, useGT, useLocale } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderPackageIcon } from "../chat/ProviderPackageIcon";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { GatewayGroupModels } from "./GatewayGroupModels";
import { SettingsGroup } from "./SettingsGroup";

const loginError = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "NoexpLoginError" &&
    "message" in error &&
    typeof error.message === "string"
    ? error.message
    : null;
};

/** `rate_limited`: seconds the gateway asked to wait, when it said. */
const failureRetryAfter = (cause: Cause.Cause<unknown>): number | undefined => {
  const error = Cause.squash(cause);
  return typeof error === "object" &&
    error !== null &&
    "retryAfterSeconds" in error &&
    typeof error.retryAfterSeconds === "number"
    ? error.retryAfterSeconds
    : undefined;
};

const failureReason = (cause: Cause.Cause<unknown>): NoexpLoginFailureReason | null => {
  const error = Cause.squash(cause);
  return typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "NoexpLoginError" &&
    "reason" in error
    ? (error.reason as NoexpLoginFailureReason)
    : null;
};

export function GatewayAccountIcon({
  gateway,
  className,
}: {
  readonly gateway: GatewayAccountId;
  readonly className?: string;
}) {
  return (
    <ProviderPackageIcon
      icon={gatewayAccountIcons[gateway]}
      aria-hidden
      className={cn("size-4 shrink-0", className)}
    />
  );
}

/** A gateway counts as signed in while any instance its sign-in wrote is enabled. */
export const isGatewaySignedIn = (
  instances: UnifiedSettings["providerInstances"] | undefined,
  gateway: GatewayAccountId,
) =>
  Object.entries(instances ?? {}).some(
    ([id, instance]) =>
      id.startsWith(gatewayInstancePrefix(gateway)) && resolveProviderInstanceEnabled(instance),
  );

/** Balance of the gateway account signed in on this environment; reading it needs providers:manage. */
export function useGatewayAccount(environmentId: EnvironmentId, gateway: GatewayAccountId) {
  const settings = useEnvironmentSettings(environmentId);
  const canManage = useAtomValue(serverEnvironment.gatewayLogin.permissionAtom(environmentId));
  const active = isGatewaySignedIn(settings.providerInstances, gateway);
  const status = useEnvironmentQuery(
    active && canManage
      ? serverEnvironment.gatewayStatus({ environmentId, input: { gateway } })
      : null,
  );
  return { canManage, active, account: active ? (status.data?.account ?? null) : null, status };
}

/** "Create account" link on the gateway address this environment signed in with, else the default. */
export function GatewayCreateAccountLink({
  environmentId,
  gateway,
  className,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly gateway: GatewayAccountId;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const { account } = useGatewayAccount(environmentId, gateway);
  return (
    <a
      href={gatewaySiteUrl(gateway, "/register", account?.origin)}
      target="_blank"
      rel="noopener noreferrer"
      className={className}
    >
      {children}
    </a>
  );
}

export function GatewayBalanceSummary({
  gateway,
  account,
}: {
  readonly gateway: GatewayAccountId;
  readonly account: NoexpAccountStatus;
}) {
  const gt = useGT();
  const locale = useLocale();
  const { label } = GATEWAY_ACCOUNTS[gateway];
  const rejected = account.groups.filter((group) => group.state === "invalid");
  return (
    <div className="space-y-1 text-xs">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
        {account.balance !== null ? (
          <span className={account.lowBalance ? "text-warning" : "text-foreground"}>
            {gt`Balance ${{ amount: formatGatewayAccountBalance(gateway, account.balance, locale) }}`}
          </span>
        ) : null}
        {account.monthSpend !== null ? (
          <span>{gt`This month ${{ amount: formatGatewayAccountBalance(gateway, account.monthSpend, locale) }}`}</span>
        ) : null}
        <a
          className="text-primary hover:underline"
          href={gatewayTopUpUrl(gateway, account.origin)}
          target="_blank"
          rel="noreferrer"
        >
          {gt`Top up`}
        </a>
      </div>
      {account.lowBalance ? (
        <div className="text-warning">
          {gt`Your ${{ label }} balance is low. Top up to keep using its models.`}
        </div>
      ) : null}
      {rejected.length > 0 ? (
        <div className="text-destructive">
          {gt`${{ label }} rejected the key for ${{ groups: rejected.map((group) => group.label).join(", ") }}. Sign in again to replace it.`}
        </div>
      ) : null}
    </div>
  );
}

type SignInMode = "account" | "register" | "key";

export function GatewayAccountCard({
  environmentId,
  gateway,
  onConfigured,
  accountOnly = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly gateway: GatewayAccountId;
  readonly onConfigured: (instanceId: ProviderInstanceId) => void;
  /** Offer only the account sign-in, which a pasted key's sign-in does not satisfy. */
  readonly accountOnly?: boolean;
}) {
  const gt = useGT();
  const { label, origin: defaultOrigin, apiOrigin } = GATEWAY_ACCOUNTS[gateway];
  const { active, account, status } = useGatewayAccount(environmentId, gateway);
  const login = useAtomCommand(serverEnvironment.gatewayLogin, { reportFailure: false });
  const keyLogin = useAtomCommand(serverEnvironment.gatewayKeyLogin, { reportFailure: false });
  const deviceStart = useAtomCommand(serverEnvironment.gatewayDeviceStart, {
    reportFailure: false,
  });
  const devicePoll = useAtomCommand(serverEnvironment.gatewayDevicePoll, { reportFailure: false });
  // The browser sign-in comes first; the password form is the fallback.
  const [passwordForm, setPasswordForm] = useState(false);
  const [device, setDevice] = useState<GatewayDeviceStartResult | null>(null);
  const deviceAbort = useRef<AbortController | null>(null);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- stops polling the gateway when the card unmounts
  useEffect(() => () => deviceAbort.current?.abort(), []);
  const logout = useAtomCommand(serverEnvironment.gatewayLogout, { reportFailure: false });
  const [modeChoice, setMode] = useState<SignInMode>(apiOrigin === undefined ? "account" : "key");
  const mode = accountOnly && modeChoice === "key" ? "account" : modeChoice;
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [apiKey, setApiKey] = useState("");
  // Untouched, the address follows the one the account last signed in with.
  const [originDraft, setOriginDraft] = useState<string | null>(null);
  const addressOf = (current?: string) =>
    mode === "key" ? gatewayKeyAddress(gateway, current) : gatewaySiteOrigin(gateway, current);
  const address = originDraft ?? addressOf(account?.origin);
  const [totpCode, setTotpCode] = useState("");
  const recoveryCodes = GATEWAY_ACCOUNTS[gateway].protocol === "controlplane";
  /** The key page to clean up on, kept from sign-out since the account's address goes with it. */
  const [keyLeftBehind, setKeyLeftBehind] = useState<string | null>(null);
  const [tempToken, setTempToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [configured, setConfigured] = useState<ReadonlyArray<NoexpConfiguredGroup> | null>(null);
  // Signed in, the forms stay hidden until the user asks to sign in again.
  const [reopened, setReopened] = useState(false);
  const showForms = accountOnly || !active || reopened;

  const typedOrigin = parseGatewayAddress(address);
  const originValid = typedOrigin !== undefined;
  // The API host has no sign-in, so an account signs in on the gateway's site.
  const origin =
    mode === "key" ? (typedOrigin ?? defaultOrigin) : gatewaySiteOrigin(gateway, typedOrigin);
  const originInput = origin === defaultOrigin ? {} : { origin };
  const pageOrigin = account?.origin ?? origin;
  const keysUrl = gatewayKeysUrl(gateway, pageOrigin);

  const errorText = (reason: NoexpLoginFailureReason | null, retryAfter?: number) => {
    switch (reason) {
      case "rate_limited":
        return retryAfter === undefined
          ? gt`Too many attempts. Wait a moment, then try again.`
          : gt`Too many attempts. Try again in ${{ seconds: retryAfter }} s.`;
      case "invalid_credentials":
        return mode === "key"
          ? gt`The gateway rejected this API key.`
          : gt`Wrong email, username or password.`;
      case "invalid_totp":
        return gt`Wrong two-factor code.`;
      case "network_error":
        return gt`Couldn't reach ${{ label }}. Check the network and the gateway address, then try again.`;
      case "unsupported":
        return gt`${{ label }} doesn't offer browser sign-in yet. Sign in with your password instead.`;
      case "captcha_required":
        return gt`${{ label }} needs a human check for password sign-in. Use browser sign-in instead.`;
      case "account_disabled":
        return gt`${{ label }} has frozen or disabled this account.`;
      default:
        return gt`${{ label }} sign-in failed. Try again later.`;
    }
  };

  const finish = (groups: ReadonlyArray<NoexpConfiguredGroup>) => {
    setPassword("");
    setApiKey("");
    setTotpCode("");
    setTempToken(null);
    setReopened(false);
    setConfigured(groups);
    status.refresh();
    const first = groups[0]?.instances[0];
    if (first) onConfigured(first.instanceId);
  };

  const submitAccount = async () => {
    setBusy(true);
    setError(null);
    const result = await login({
      environmentId,
      input: {
        gateway,
        ...originInput,
        email: email.trim(),
        password: Redacted.make(password),
        ...(tempToken ? { tempToken, totpCode } : {}),
      },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      const reason = failureReason(result.cause);
      // A stale temp token cannot be retried; start over from the password step.
      if (reason !== "invalid_totp") setTempToken(null);
      // The gateway's own page passes the human check, so the browser sign-in comes back.
      if (reason === "captcha_required") setPasswordForm(false);
      setTotpCode("");
      setError(errorText(reason, failureRetryAfter(result.cause)));
      return;
    }
    if (result.value._tag === "needs_2fa") {
      setTempToken(result.value.tempToken);
      return;
    }
    finish(result.value.configured);
  };

  const submitKey = async () => {
    setBusy(true);
    setError(null);
    const result = await keyLogin({
      environmentId,
      input: { gateway, ...originInput, apiKey: Redacted.make(apiKey.trim()) },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      setError(errorText(failureReason(result.cause), failureRetryAfter(result.cause)));
      return;
    }
    if (result.value._tag === "done") finish(result.value.configured);
    else setError(errorText(null));
  };

  const submitBrowser = async () => {
    setBusy(true);
    setError(null);
    const target = { gateway, ...originInput };
    const started = await deviceStart({ environmentId, input: target });
    if (started._tag !== "Success") {
      const reason = failureReason(started.cause);
      if (reason === "unsupported") setPasswordForm(true);
      setBusy(false);
      setError(errorText(reason, failureRetryAfter(started.cause)));
      return;
    }
    setDevice(started.value);
    void ensureLocalApi().shell.openExternal(started.value.verificationUrl);
    deviceAbort.current?.abort();
    const abort = new AbortController();
    deviceAbort.current = abort;
    const outcome = await pollGatewayDeviceLogin({
      started: started.value,
      signal: abort.signal,
      poll: async () => {
        const result = await devicePoll({
          environmentId,
          input: { ...target, deviceCode: started.value.deviceCode },
        });
        return result._tag === "Success"
          ? { ok: true, value: result.value }
          : {
              ok: false,
              failure: failureReason(result.cause),
              connectionLost: isAtomCommandOutcomeUnknown(result),
            };
      },
      retryable: (failure) => failure === "network_error",
    });
    if (outcome._tag === "cancelled") return;
    setDevice(null);
    setBusy(false);
    switch (outcome._tag) {
      case "done":
        finish(outcome.configured);
        return;
      case "denied":
        setError(gt`Sign-in was declined in the browser.`);
        return;
      case "expired":
        setError(gt`The sign-in code expired. Try again.`);
        return;
      case "failed":
        setError(errorText(outcome.failure));
    }
  };

  const cancelBrowser = () => {
    deviceAbort.current?.abort();
    setDevice(null);
    setBusy(false);
  };

  const signOut = async () => {
    setBusy(true);
    const result = await logout({ environmentId, input: { gateway } });
    setBusy(false);
    setConfigured(null);
    setReopened(false);
    // N9 ends its gateway session right after sign-in, and the controlplane only deletes keys for
    // a signed-in session, so the key it created stays valid until the user deletes it there.
    // A pasted key is the user's own; only an account sign-in created one.
    if (result._tag === "Success" && account?.email !== undefined) setKeyLeftBehind(keysUrl);
  };

  const canSubmit =
    !busy &&
    originValid &&
    (mode === "key"
      ? apiKey.trim() !== ""
      : email.trim() !== "" &&
        password !== "" &&
        (tempToken === null || GATEWAY_SECOND_FACTOR_PATTERN.test(totpCode)));

  return (
    <SettingsGroup divided={false} className="space-y-3 p-3 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-medium">
          <GatewayAccountIcon gateway={gateway} />
          {gt`${{ label }} account`}
        </div>
        {active ? (
          <div className="flex items-center gap-1">
            {accountOnly ? null : (
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={busy}
                onClick={() => {
                  setReopened(!reopened);
                  setOriginDraft(null);
                  setError(null);
                }}
              >
                {reopened ? gt`Hide sign-in` : gt`Sign in again`}
              </Button>
            )}
            <Button size="xs" variant="ghost-muted" disabled={busy} onClick={() => void signOut()}>
              {gt`Sign out of ${{ label }}`}
            </Button>
          </div>
        ) : null}
      </div>
      {keyLeftBehind !== null && !active ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>
            {gt`Signed out. The API key N9 created on ${{ label }} still works until you delete it in the console.`}
          </span>
          <Button
            size="xs"
            variant="outline"
            onClick={() => void ensureLocalApi().shell.openExternal(keyLeftBehind)}
          >
            <ExternalLinkIcon aria-hidden />
            {gt`Open API keys`}
          </Button>
        </div>
      ) : null}
      {account ? <GatewayBalanceSummary gateway={gateway} account={account} /> : null}
      {account ? (
        <GatewayGroupModels
          environmentId={environmentId}
          gateway={gateway}
          groups={account.groups}
          refreshing={status.isPending}
          onChanged={() => status.refresh()}
        />
      ) : null}
      {showForms ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <ToggleGroup
              aria-label={gt`Sign-in method`}
              size="xs"
              value={[mode]}
              onValueChange={(next) => {
                const value = next[0];
                if (value !== "account" && value !== "register" && value !== "key") return;
                setMode(value);
                setError(null);
              }}
            >
              {accountOnly || apiOrigin === undefined ? null : (
                <Toggle value="key">{gt`API key`}</Toggle>
              )}
              <Toggle value="account">{gt({ context: "sign-in method" })`Account`}</Toggle>
              <Toggle value="register">{gt({ context: "sign-in method" })`Sign up`}</Toggle>
              {accountOnly || apiOrigin !== undefined ? null : (
                <Toggle value="key">{gt`API key`}</Toggle>
              )}
            </ToggleGroup>
            <Input
              className="min-w-48 flex-1"
              size="sm"
              placeholder={addressOf()}
              aria-label={gt`Gateway address`}
              aria-invalid={!originValid}
              autoComplete="url"
              inputMode="url"
              spellCheck={false}
              value={address}
              onChange={(event) => {
                setOriginDraft(event.target.value);
                setTempToken(null);
              }}
              disabled={busy}
            />
          </div>
          {!originValid ? (
            <div className="text-xs text-destructive">
              {mode === "key"
                ? gt`Enter a gateway address like ${{ example: addressOf() }}.`
                : gt`Enter a gateway address like ${{ example: defaultOrigin }}, without a path.`}
            </div>
          ) : null}
          {mode === "account" && !passwordForm ? (
            device ? (
              <div className="space-y-2 text-xs text-muted-foreground">
                <div>
                  {gt`Finish signing in or creating your account in the browser, then come back here. Check that the page shows this code:`}{" "}
                  <span className="font-mono text-sm font-medium tracking-wider text-foreground">
                    {device.userCode}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void ensureLocalApi().shell.openExternal(device.verificationUrl)}
                  >
                    <ExternalLinkIcon aria-hidden />
                    {gt`Open sign-in page`}
                  </Button>
                  <Button size="sm" variant="ghost-muted" onClick={cancelBrowser}>
                    {gt`Cancel`}
                  </Button>
                  <span>{gt`Waiting for the browser…`}</span>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  disabled={busy || !originValid}
                  onClick={() => void submitBrowser()}
                >
                  <ExternalLinkIcon aria-hidden />
                  {gt`Sign in or sign up in the browser`}
                </Button>
                <Button
                  size="sm"
                  variant="ghost-muted"
                  disabled={busy}
                  onClick={() => {
                    setPasswordForm(true);
                    setError(null);
                  }}
                >
                  {gt`Use password instead`}
                </Button>
              </div>
            )
          ) : null}
          {mode === "register" ? (
            <GatewayRegisterForm
              environmentId={environmentId}
              gateway={gateway}
              target={originValid ? { gateway, ...originInput } : null}
              registerUrl={gatewaySiteUrl(gateway, "/register", origin)}
              onDone={finish}
              onSignIn={() => {
                setMode("account");
                setPasswordForm(false);
                setError(null);
              }}
            />
          ) : null}
          {mode === "register" || (mode === "account" && !passwordForm) ? null : (
            <form
              className="flex flex-wrap items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (!canSubmit) return;
                void (mode === "key" ? submitKey() : submitAccount());
              }}
            >
              {mode === "key" ? (
                <Input
                  className="min-w-40 flex-1"
                  type="password"
                  placeholder={gt`API key`}
                  aria-label={gt`API key`}
                  autoComplete="off"
                  spellCheck={false}
                  value={apiKey}
                  onChange={(event) => setApiKey(event.target.value)}
                  disabled={busy}
                />
              ) : (
                <>
                  <Input
                    className="min-w-40 flex-1"
                    placeholder={gt`Email or username`}
                    aria-label={gt`Email or username`}
                    autoComplete="username"
                    value={email}
                    onChange={(event) => {
                      setEmail(event.target.value);
                      setTempToken(null);
                    }}
                    disabled={busy}
                  />
                  <Input
                    className="min-w-40 flex-1"
                    type="password"
                    placeholder={gt`Password`}
                    aria-label={gt`Password`}
                    autoComplete="current-password"
                    value={password}
                    onChange={(event) => {
                      setPassword(event.target.value);
                      setTempToken(null);
                    }}
                    disabled={busy}
                  />
                  {tempToken !== null ? (
                    <Input
                      className="w-36"
                      placeholder={gt`Two-factor code`}
                      aria-label={gt`Two-factor code`}
                      autoComplete="one-time-code"
                      // The controlplane also takes a one-time recovery code (`abcde-fghjk`).
                      inputMode={recoveryCodes ? "text" : "numeric"}
                      maxLength={recoveryCodes ? 11 : 6}
                      autoFocus
                      value={totpCode}
                      onChange={(event) =>
                        setTotpCode(
                          event.target.value.replace(
                            recoveryCodes ? /[^A-Za-z0-9-]/gu : /\D/gu,
                            "",
                          ),
                        )
                      }
                      disabled={busy}
                    />
                  ) : null}
                </>
              )}
              <Button type="submit" size="sm" disabled={!canSubmit}>
                {mode === "key"
                  ? busy
                    ? gt`Saving…`
                    : gt`Save`
                  : busy
                    ? gt`Signing in…`
                    : gt`Sign in`}
              </Button>
              {mode === "account" && recoveryCodes ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  onClick={() =>
                    void ensureLocalApi().shell.openExternal(
                      gatewaySiteUrl(gateway, "/forgot-password", pageOrigin),
                    )
                  }
                >
                  {gt`Forgot password?`}
                </Button>
              ) : null}
            </form>
          )}
          {error ? <div className="text-xs text-destructive">{error}</div> : null}
        </div>
      ) : null}
      {configured ? (
        <ul className="space-y-1 text-xs text-muted-foreground">
          {configured.length === 0 ? <li>{gt`No usable groups on this account.`}</li> : null}
          {configured.map((group) => (
            <li key={group.groupId}>
              <button
                type="button"
                className="cursor-pointer text-left hover:text-foreground"
                onClick={() => {
                  const first = group.instances[0];
                  if (first) onConfigured(first.instanceId);
                }}
              >
                {gt`${{ group: group.groupName }} · ${{ count: group.models.length }} ${plural({ count: group.models.length }, { one: "model", other: "models" })}`}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </SettingsGroup>
  );
}

/**
 * Email sign-up against the gateway's own form fields. A captcha N9 cannot solve, or closed
 * sign-up, sends the user to the gateway's page; a new account then signs in like any other.
 */
function GatewayRegisterForm({
  environmentId,
  gateway,
  target,
  registerUrl,
  onDone,
  onSignIn,
}: {
  readonly environmentId: EnvironmentId;
  readonly gateway: GatewayAccountId;
  /** Null while the gateway address is invalid. */
  readonly target: GatewayDeviceStartInput | null;
  readonly registerUrl: string;
  readonly onDone: (groups: ReadonlyArray<NoexpConfiguredGroup>) => void;
  readonly onSignIn: () => void;
}) {
  const gt = useGT();
  const { label } = GATEWAY_ACCOUNTS[gateway];
  const options = useEnvironmentQuery(
    target === null
      ? null
      : serverEnvironment.gatewayRegisterOptions({ environmentId, input: target }),
  );
  const sendCode = useAtomCommand(serverEnvironment.gatewaySendVerifyCode, {
    reportFailure: false,
  });
  const register = useAtomCommand(serverEnvironment.gatewayRegister, { reportFailure: false });
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [verifyCode, setVerifyCode] = useState("");
  const [invitationCode, setInvitationCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);
  const cooldownTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- stops the resend countdown when the form unmounts
  useEffect(() => () => clearInterval(cooldownTimer.current ?? undefined), []);

  const settings = options.data;
  const unavailable =
    settings !== null && (!settings.registrationEnabled || settings.captchaRequired);
  const failed = (cause: Cause.Cause<unknown>) => {
    const reason = failureReason(cause);
    const retryAfter = failureRetryAfter(cause);
    if (reason === "register_unavailable") options.refresh();
    setError(
      reason === "network_error"
        ? gt`Couldn't reach ${{ label }}. Check the network and the gateway address, then try again.`
        : reason === "email_taken"
          ? gt`This email already has an account. Sign in instead.`
          : reason === "verify_code_invalid"
            ? gt`Wrong verification code.`
            : reason === "verify_code_expired"
              ? gt`The verification code expired or was already used. Send a new one.`
              : reason === "verify_code_required"
                ? gt`Enter the verification code sent to your email.`
                : reason === "rate_limited"
                  ? retryAfter === undefined
                    ? gt`Too many attempts. Wait a moment, then try again.`
                    : gt`Too many attempts. Try again in ${{ seconds: retryAfter }} s.`
                  : (loginError(cause) ?? gt`${{ label }} sign-up failed. Try again later.`),
    );
  };

  const startCooldown = (seconds: number) => {
    clearInterval(cooldownTimer.current ?? undefined);
    setCooldown(seconds);
    cooldownTimer.current = setInterval(() => {
      setCooldown((left) => {
        if (left > 1) return left - 1;
        clearInterval(cooldownTimer.current ?? undefined);
        return 0;
      });
    }, 1000);
  };

  const sendVerifyCode = async () => {
    if (target === null) return;
    setSending(true);
    setError(null);
    const result = await sendCode({ environmentId, input: { ...target, email: email.trim() } });
    setSending(false);
    if (result._tag !== "Success") {
      failed(result.cause);
      return;
    }
    startCooldown(result.value.countdownSeconds);
  };

  const submit = async () => {
    if (target === null) return;
    setBusy(true);
    setError(null);
    const result = await register({
      environmentId,
      input: {
        ...target,
        email: email.trim(),
        password: Redacted.make(password),
        ...(verifyCode.trim() === "" ? {} : { verifyCode: verifyCode.trim() }),
        ...(invitationCode.trim() === "" ? {} : { invitationCode: invitationCode.trim() }),
      },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      failed(result.cause);
      return;
    }
    setPassword("");
    if (result.value._tag === "done") onDone(result.value.configured);
  };

  // Until the gateway answers, a form could appear and then be swapped for the captcha notice.
  if (target !== null && settings === null && options.error === null) {
    return (
      <div className="flex h-16 items-center justify-center">
        <Spinner size="md" tone="muted" />
      </div>
    );
  }

  if (target !== null && (unavailable || options.error !== null)) {
    return (
      <div className="space-y-2 text-xs text-muted-foreground">
        <div>
          {settings === null
            ? gt`Couldn't read ${{ label }}'s sign-up form. Create your account on its page, then sign in here.`
            : !settings.registrationEnabled
              ? gt`${{ label }} isn't accepting new accounts right now.`
              : gt`${{ label }} asks for a human check to sign up. Create your account on its page, then sign in here.`}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {settings !== null && !settings.registrationEnabled ? null : (
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void ensureLocalApi().shell.openExternal(settings?.registerUrl ?? registerUrl)
              }
            >
              <ExternalLinkIcon aria-hidden />
              {gt`Open sign-up page`}
            </Button>
          )}
          <Button size="sm" variant="ghost-muted" onClick={onSignIn}>
            {gt`I have an account`}
          </Button>
        </div>
      </div>
    );
  }

  const emailValid = /^[^\s@]+@[^\s@]+$/u.test(email.trim());
  const canSubmit =
    !busy &&
    target !== null &&
    settings !== null &&
    emailValid &&
    password.length >= 6 &&
    (!settings.emailVerifyRequired || verifyCode.trim() !== "") &&
    (!settings.invitationCodeRequired || invitationCode.trim() !== "");

  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSubmit) void submit();
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Input
          className="min-w-40 flex-1"
          type="email"
          placeholder={gt`Email`}
          aria-label={gt`Email`}
          autoComplete="email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          disabled={busy}
        />
        <Input
          className="min-w-40 flex-1"
          type="password"
          placeholder={gt`Password (6+ characters)`}
          aria-label={gt`Password`}
          autoComplete="new-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          disabled={busy}
        />
      </div>
      {settings?.emailVerifyRequired || settings?.invitationCodeRequired ? (
        <div className="flex flex-wrap items-center gap-2">
          {settings.emailVerifyRequired ? (
            <>
              <Input
                className="w-36"
                placeholder={gt`Email code`}
                aria-label={gt`Email verification code`}
                autoComplete="one-time-code"
                inputMode="numeric"
                maxLength={32}
                value={verifyCode}
                onChange={(event) => setVerifyCode(event.target.value)}
                disabled={busy}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy || sending || cooldown > 0 || !emailValid}
                onClick={() => void sendVerifyCode()}
              >
                {cooldown > 0
                  ? gt`Resend in ${{ seconds: cooldown }}s`
                  : sending
                    ? gt`Sending…`
                    : gt`Send code`}
              </Button>
            </>
          ) : null}
          {settings.invitationCodeRequired ? (
            <Input
              className="min-w-40 flex-1"
              placeholder={gt`Invitation code`}
              aria-label={gt`Invitation code`}
              autoComplete="off"
              spellCheck={false}
              value={invitationCode}
              onChange={(event) => setInvitationCode(event.target.value)}
              disabled={busy}
            />
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={!canSubmit}>
          {busy ? gt`Creating account…` : gt`Create account`}
        </Button>
        {cooldown > 0 ? (
          <span className="text-xs text-muted-foreground">
            {gt`Check ${{ email: email.trim() }} for the code.`}
          </span>
        ) : null}
      </div>
      {error ? <div className="text-xs text-destructive">{error}</div> : null}
    </form>
  );
}
