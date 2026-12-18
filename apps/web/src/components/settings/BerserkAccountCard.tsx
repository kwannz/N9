// 职责：智能体提供方设置里的 BerserkAPI 账号卡片：登录（含两步验证）/ 邮箱验证码注册、网关地址与自签 CA、人民币余额、退出。
// 边界：只调用 serverEnvironment.berserk*；网关请求、Key、CA 文件与实例写入全在服务端。
// 不变量：密码只在内存表单中、以 Redacted 提交，成功或退出后立即清空，从不落盘；退出只停用实例；
// 提交时恒带上卡片显示的网关地址，凭据只发往界面上可见的网关。
import { useAtomValue } from "@effect/atom-react";
import {
  BERSERK_DEFAULT_GATEWAY_ORIGIN,
  type BerserkAccountStatus,
  type BerserkFailureReason,
  type EnvironmentId,
  berserkSavedGatewayOrigin,
  isBerserkInstanceId,
  normalizeBerserkGatewayOrigin,
  type ProviderInstanceId,
  resolveProviderInstanceEnabled,
} from "@n9tools/contracts";
import { formatCny } from "@n9tools/shared/usageFormat";
import * as Cause from "effect/Cause";
import * as Redacted from "effect/Redacted";
import { useGT, useLocale } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { SettingsGroup } from "./SettingsGroup";

const failureOf = (
  cause: Cause.Cause<unknown>,
): { readonly reason: BerserkFailureReason; readonly message: string } | null => {
  const error = Cause.squash(cause);
  return typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "BerserkAccountError" &&
    "reason" in error &&
    "message" in error
    ? { reason: error.reason as BerserkFailureReason, message: String(error.message) }
    : null;
};

/** BerserkAPI account signed in on this environment; reading it needs providers:manage. */
export function useBerserkAccount(environmentId: EnvironmentId) {
  const settings = useEnvironmentSettings(environmentId);
  const canManage = useAtomValue(serverEnvironment.berserkLogin.permissionAtom(environmentId));
  const active = Object.entries(settings.providerInstances ?? {}).some(
    ([id, instance]) => isBerserkInstanceId(id) && resolveProviderInstanceEnabled(instance),
  );
  const status = useEnvironmentQuery(
    active && canManage ? serverEnvironment.berserkStatus({ environmentId, input: {} }) : null,
  );
  return {
    active,
    account: active ? (status.data?.account ?? null) : null,
    // Read from settings with the server's own function, so no request is needed while signed out.
    savedOrigin: berserkSavedGatewayOrigin(settings.providerInstances ?? {}),
    status,
  };
}

export function BerserkBalanceSummary({ account }: { readonly account: BerserkAccountStatus }) {
  const gt = useGT();
  const locale = useLocale();
  return (
    <div className="space-y-1 text-xs">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
        {account.balance !== null ? (
          <span className={account.lowBalance ? "text-warning" : "text-foreground"}>
            {gt`Balance ${{ amount: formatCny(account.balance, locale) }}`}
          </span>
        ) : null}
        {account.monthSpend !== null ? (
          <span>{gt`This month ${{ amount: formatCny(account.monthSpend, locale) }}`}</span>
        ) : null}
        <a
          className="text-primary hover:underline"
          href={account.topUpUrl}
          target="_blank"
          rel="noreferrer"
        >
          {gt`Top up`}
        </a>
      </div>
      {account.lowBalance ? (
        <div className="text-warning">{gt`Your BerserkAPI balance is low. Top up to keep using BerserkAPI models.`}</div>
      ) : null}
      {account.keyState === "invalid" ? (
        <div className="text-destructive">
          {gt`BerserkAPI rejected the N9 key. Sign in again to replace it.`}
        </div>
      ) : null}
    </div>
  );
}

type Mode = "sign-in" | "sign-up";

export function BerserkAccountCard({
  environmentId,
  onConfigured,
}: {
  readonly environmentId: EnvironmentId;
  readonly onConfigured: (instanceId: ProviderInstanceId) => void;
}) {
  const gt = useGT();
  const { active, account, savedOrigin, status } = useBerserkAccount(environmentId);
  const login = useAtomCommand(serverEnvironment.berserkLogin, { reportFailure: false });
  const register = useAtomCommand(serverEnvironment.berserkRegister, { reportFailure: false });
  const sendCode = useAtomCommand(serverEnvironment.berserkSendCode, { reportFailure: false });
  const logout = useAtomCommand(serverEnvironment.berserkLogout, { reportFailure: false });
  const [mode, setMode] = useState<Mode>("sign-in");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [verifyCode, setVerifyCode] = useState("");
  const [codeSent, setCodeSent] = useState(false);
  const [totpCode, setTotpCode] = useState("");
  const [tempToken, setTempToken] = useState<string | null>(null);
  const [showGateway, setShowGateway] = useState(false);
  // Empty means the gateway the server reports (last sign-in on this host, or the default one).
  const [gatewayOrigin, setGatewayOrigin] = useState("");
  const [caCertificate, setCaCertificate] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [configured, setConfigured] = useState<ReadonlyArray<string> | null>(null);

  const errorText = (failure: ReturnType<typeof failureOf>) => {
    switch (failure?.reason) {
      case "invalid_credentials":
        return gt`Wrong email or password.`;
      case "invalid_totp":
        return gt`Wrong two-factor code.`;
      case "rejected":
        return failure.message;
      case "no_models":
        return gt`BerserkAPI listed no models for this account.`;
      case "captcha_required":
        return gt`BerserkAPI asks for a captcha, which N9 can't complete. Signing in and signing up from N9 work only while the gateway's captcha is off.`;
      case "network_error":
        return gt`Couldn't reach BerserkAPI. Check the address, the CA certificate and the network.`;
      case "untrusted_certificate":
        return gt`This host doesn't trust BerserkAPI's certificate. Under Gateway, paste the gateway's CA certificate.`;
      default:
        return gt`BerserkAPI request failed. Try again later.`;
    }
  };

  const origin =
    gatewayOrigin.trim() === "" ? undefined : normalizeBerserkGatewayOrigin(gatewayOrigin);
  const gatewayValid = gatewayOrigin.trim() === "" || origin !== undefined;
  const serverOrigin = savedOrigin ?? BERSERK_DEFAULT_GATEWAY_ORIGIN;
  const shownOrigin = origin ?? serverOrigin;
  // Always send the origin on screen, so credentials never go to a gateway the card does not show.
  const gateway = {
    gatewayOrigin: shownOrigin,
    ...(caCertificate.trim() === "" ? {} : { caCertificate }),
  };

  const finish = (result: {
    readonly models: ReadonlyArray<string>;
    readonly instances: ReadonlyArray<{ readonly instanceId: ProviderInstanceId }>;
  }) => {
    setPassword("");
    setTotpCode("");
    setVerifyCode("");
    setTempToken(null);
    setCodeSent(false);
    setConfigured(result.models);
    status.refresh();
    const first = result.instances[0];
    if (first) onConfigured(first.instanceId);
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    const result =
      mode === "sign-up"
        ? await register({
            environmentId,
            input: {
              ...gateway,
              email: email.trim(),
              password: Redacted.make(password),
              verifyCode: verifyCode.trim(),
            },
          })
        : await login({
            environmentId,
            input: {
              ...gateway,
              email: email.trim(),
              password: Redacted.make(password),
              ...(tempToken ? { tempToken, totpCode } : {}),
            },
          });
    setBusy(false);
    if (result._tag !== "Success") {
      const failure = failureOf(result.cause);
      // A stale temp token cannot be retried; start over from the password step.
      if (failure?.reason !== "invalid_totp") setTempToken(null);
      setTotpCode("");
      setError(errorText(failure));
      return;
    }
    if (result.value._tag === "needs_2fa") {
      setTempToken(result.value.tempToken);
      return;
    }
    finish(result.value);
  };

  const requestCode = async () => {
    setBusy(true);
    setError(null);
    const result = await sendCode({ environmentId, input: { ...gateway, email: email.trim() } });
    setBusy(false);
    if (result._tag !== "Success") {
      setError(errorText(failureOf(result.cause)));
      return;
    }
    setCodeSent(true);
  };

  const signOut = async () => {
    setBusy(true);
    await logout({ environmentId, input: {} });
    setBusy(false);
    setConfigured(null);
  };

  const canSubmit =
    !busy &&
    gatewayValid &&
    email.trim() !== "" &&
    password !== "" &&
    (mode === "sign-up"
      ? verifyCode.trim() !== ""
      : tempToken === null || /^\d{6}$/u.test(totpCode));

  return (
    <SettingsGroup divided={false} className="space-y-3 p-3 sm:p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="text-sm font-medium">{gt`BerserkAPI account`}</div>
        <div className="flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={busy}
            onClick={() => {
              setMode(mode === "sign-in" ? "sign-up" : "sign-in");
              setTempToken(null);
              setError(null);
            }}
          >
            {mode === "sign-in" ? gt`Create an account` : gt`I have an account`}
          </Button>
          {active ? (
            <Button size="xs" variant="ghost-muted" disabled={busy} onClick={() => void signOut()}>
              {gt`Sign out of BerserkAPI`}
            </Button>
          ) : null}
        </div>
      </div>
      {account ? <BerserkBalanceSummary account={account} /> : null}
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (canSubmit) void submit();
        }}
      >
        <Input
          className="min-w-40 flex-1"
          type="email"
          placeholder={gt`Email`}
          aria-label={gt`Email`}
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
          placeholder={mode === "sign-up" ? gt`New password (6+ characters)` : gt`Password`}
          aria-label={gt`Password`}
          autoComplete={mode === "sign-up" ? "new-password" : "current-password"}
          value={password}
          onChange={(event) => {
            setPassword(event.target.value);
            setTempToken(null);
          }}
          disabled={busy}
        />
        {mode === "sign-up" ? (
          <>
            <Input
              className="w-36"
              placeholder={gt`Email code`}
              aria-label={gt`Email code`}
              autoComplete="one-time-code"
              value={verifyCode}
              onChange={(event) => setVerifyCode(event.target.value)}
              disabled={busy}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || !gatewayValid || email.trim() === ""}
              onClick={() => void requestCode()}
            >
              {codeSent ? gt`Resend code` : gt`Send code`}
            </Button>
          </>
        ) : null}
        {mode === "sign-in" && tempToken !== null ? (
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
        <Button type="submit" size="sm" disabled={!canSubmit}>
          {busy ? gt`Working…` : mode === "sign-up" ? gt`Create account` : gt`Sign in`}
        </Button>
      </form>
      {codeSent && mode === "sign-up" ? (
        <div className="text-xs text-muted-foreground">{gt`Check your inbox for the code.`}</div>
      ) : null}
      <button
        type="button"
        className="cursor-pointer text-xs text-muted-foreground hover:text-foreground"
        onClick={() => setShowGateway(!showGateway)}
      >
        {gt`Gateway: ${{ origin: gatewayValid ? shownOrigin : gatewayOrigin }}`}
      </button>
      {showGateway ? (
        <div className="space-y-2">
          <Input
            placeholder={serverOrigin}
            aria-label={gt`Gateway address`}
            value={gatewayOrigin}
            onChange={(event) => setGatewayOrigin(event.target.value)}
            disabled={busy}
          />
          {gatewayValid ? null : (
            <div className="text-xs text-destructive">{gt`Enter an https:// address without a path.`}</div>
          )}
          <Textarea
            placeholder={gt`Optional: PEM root certificate to trust for this gateway only`}
            aria-label={gt`Gateway CA certificate`}
            value={caCertificate}
            onChange={(event) => setCaCertificate(event.target.value)}
            disabled={busy}
          />
        </div>
      ) : null}
      {error ? <div className="text-xs text-destructive">{error}</div> : null}
      {configured ? (
        <div className="text-xs text-muted-foreground">
          {gt`Set up Claude Code, Codex and N9 Harness with ${{ models: configured.join(", ") }}.`}
        </div>
      ) : null}
    </SettingsGroup>
  );
}
