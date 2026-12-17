// 职责：智能体提供方设置顶部的网关账号卡片（Berserk、NOEXP）：浏览器登录/注册（设备授权，网关不支持时退回账号密码与按需两步验证）或粘贴 API 密钥、可改网关地址、余额与当月花费、各分组模型 id 与自定义模型、配置结果、退出。
// 边界：只调用 serverEnvironment.gatewayDeviceStart / gatewayDevicePoll / noexpLogin / noexpKeyLogin / noexpLogout / noexpStatus / noexpSetCustomModels；网关、密钥与实例写入全在服务端。
// 不变量：密码与 API 密钥只在内存表单中、以 Redacted 提交，成功或退出后立即清空，从不落盘。
import { useAtomValue } from "@effect/atom-react";
import { pollGatewayDeviceLogin } from "@n9tools/client-runtime/gateway-device-login";
import { gatewayAccountIcons } from "@n9tools/client-runtime/provider-clients";
import {
  resolveProviderInstanceEnabled,
  GATEWAY_ACCOUNTS,
  GatewayOrigin,
  gatewayInstancePrefix,
  type EnvironmentId,
  type GatewayAccountId,
  type GatewayDeviceStartResult,
  type NoexpAccountStatus,
  type NoexpConfiguredGroup,
  type NoexpLoginFailureReason,
  type ProviderInstanceId,
  type UnifiedSettings,
} from "@n9tools/contracts";
import { formatCurrency } from "@n9tools/shared/usageFormat";
import * as Cause from "effect/Cause";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { plural, useGT, useLocale } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderPackageIcon } from "../chat/ProviderPackageIcon";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { GatewayGroupModels } from "./GatewayGroupModels";
import { SettingsGroup } from "./SettingsGroup";

const isGatewayOrigin = Schema.is(GatewayOrigin);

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
  const canManage = useAtomValue(serverEnvironment.noexpLogin.permissionAtom(environmentId));
  const active = isGatewaySignedIn(settings.providerInstances, gateway);
  const status = useEnvironmentQuery(
    active && canManage
      ? serverEnvironment.noexpStatus({ environmentId, input: { gateway } })
      : null,
  );
  return { canManage, active, account: active ? (status.data?.account ?? null) : null, status };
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
  const { label, topUpUrl } = GATEWAY_ACCOUNTS[gateway];
  const rejected = account.groups.filter((group) => group.state === "invalid");
  return (
    <div className="space-y-1 text-xs">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
        {account.balance !== null ? (
          <span className={account.lowBalance ? "text-warning" : "text-foreground"}>
            {gt`Balance ${{ amount: formatCurrency(account.balance, GATEWAY_ACCOUNTS[gateway].currency, locale) }}`}
          </span>
        ) : null}
        {account.monthSpend !== null ? (
          <span>{gt`This month ${{ amount: formatCurrency(account.monthSpend, GATEWAY_ACCOUNTS[gateway].currency, locale) }}`}</span>
        ) : null}
        <a
          className="text-primary hover:underline"
          href={topUpUrl}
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

type SignInMode = "account" | "key";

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
  const { label, origin: defaultOrigin } = GATEWAY_ACCOUNTS[gateway];
  const { active, account, status } = useGatewayAccount(environmentId, gateway);
  const login = useAtomCommand(serverEnvironment.noexpLogin, { reportFailure: false });
  const keyLogin = useAtomCommand(serverEnvironment.noexpKeyLogin, { reportFailure: false });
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
  const logout = useAtomCommand(serverEnvironment.noexpLogout, { reportFailure: false });
  const [modeChoice, setMode] = useState<SignInMode>("account");
  const mode = accountOnly ? "account" : modeChoice;
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [apiKey, setApiKey] = useState("");
  // Untouched, the address follows the one the account last signed in with.
  const [originDraft, setOriginDraft] = useState<string | null>(null);
  const origin = originDraft ?? account?.origin ?? defaultOrigin;
  const [totpCode, setTotpCode] = useState("");
  const [tempToken, setTempToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [configured, setConfigured] = useState<ReadonlyArray<NoexpConfiguredGroup> | null>(null);
  // Signed in, the forms stay hidden until the user asks to sign in again.
  const [reopened, setReopened] = useState(false);
  const showForms = accountOnly || !active || reopened;

  const normalizedOrigin = origin.trim().replace(/\/+$/u, "");
  const originValid = isGatewayOrigin(normalizedOrigin);
  const originInput = normalizedOrigin === defaultOrigin ? {} : { origin: normalizedOrigin };

  const errorText = (reason: NoexpLoginFailureReason | null) => {
    switch (reason) {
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
      setTotpCode("");
      setError(errorText(reason));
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
      setError(errorText(failureReason(result.cause)));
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
      setError(errorText(reason));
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
          : { ok: false, failure: failureReason(result.cause) };
      },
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
    await logout({ environmentId, input: { gateway } });
    setBusy(false);
    setConfigured(null);
    setReopened(false);
  };

  const canSubmit =
    !busy &&
    originValid &&
    (mode === "key"
      ? apiKey.trim() !== ""
      : email.trim() !== "" &&
        password !== "" &&
        (tempToken === null || /^\d{6}$/u.test(totpCode)));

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
            {accountOnly ? null : (
              <ToggleGroup
                aria-label={gt`Sign-in method`}
                size="xs"
                value={[mode]}
                onValueChange={(next) => {
                  const value = next[0];
                  if (value !== "account" && value !== "key") return;
                  setMode(value);
                  setError(null);
                }}
              >
                <Toggle value="account">{gt({ context: "sign-in method" })`Account`}</Toggle>
                <Toggle value="key">{gt`API key`}</Toggle>
              </ToggleGroup>
            )}
            <Input
              className="min-w-48 flex-1"
              size="sm"
              placeholder={defaultOrigin}
              aria-label={gt`Gateway address`}
              aria-invalid={!originValid}
              autoComplete="url"
              inputMode="url"
              spellCheck={false}
              value={origin}
              onChange={(event) => {
                setOriginDraft(event.target.value);
                setTempToken(null);
              }}
              disabled={busy}
            />
          </div>
          {!originValid ? (
            <div className="text-xs text-destructive">
              {gt`Enter a gateway address like ${{ example: defaultOrigin }}, without a path.`}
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
          {mode === "account" && !passwordForm ? null : (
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
                      inputMode="numeric"
                      maxLength={6}
                      autoFocus
                      value={totpCode}
                      onChange={(event) => setTotpCode(event.target.value.replace(/\D/gu, ""))}
                      disabled={busy}
                    />
                  ) : null}
                </>
              )}
              <Button type="submit" size="sm" disabled={!canSubmit}>
                {busy ? gt`Signing in…` : gt`Sign in`}
              </Button>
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
