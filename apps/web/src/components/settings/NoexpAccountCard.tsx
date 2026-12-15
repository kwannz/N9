// 职责：智能体提供方设置顶部的 NOEXP 账号卡片：登录（含按需两步验证）、展示配置结果、退出。
// 边界：只调用 serverEnvironment.noexpLogin / noexpLogout；网关、密钥与实例写入全在服务端。
// 不变量：密码只在内存表单中、以 Redacted 提交，成功或退出后立即清空，从不落盘。
import {
  resolveProviderInstanceEnabled,
  type EnvironmentId,
  type NoexpConfiguredGroup,
  type NoexpLoginFailureReason,
  type ProviderInstanceId,
} from "@t4tools/contracts";
import * as Cause from "effect/Cause";
import * as Redacted from "effect/Redacted";
import { plural, useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsGroup } from "./SettingsGroup";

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

export function NoexpAccountCard({
  environmentId,
  onConfigured,
}: {
  readonly environmentId: EnvironmentId;
  readonly onConfigured: (instanceId: ProviderInstanceId) => void;
}) {
  const gt = useGT();
  const settings = useEnvironmentSettings(environmentId);
  const login = useAtomCommand(serverEnvironment.noexpLogin, { reportFailure: false });
  const logout = useAtomCommand(serverEnvironment.noexpLogout, { reportFailure: false });
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [tempToken, setTempToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [configured, setConfigured] = useState<ReadonlyArray<NoexpConfiguredGroup> | null>(null);

  const hasActiveNoexp = Object.entries(settings.providerInstances ?? {}).some(
    ([id, instance]) => id.startsWith("noexp-") && resolveProviderInstanceEnabled(instance),
  );

  const errorText = (reason: NoexpLoginFailureReason | null) => {
    switch (reason) {
      case "invalid_credentials":
        return gt`Wrong email, username or password.`;
      case "invalid_totp":
        return gt`Wrong two-factor code.`;
      case "network_error":
        return gt`Couldn't reach NOEXP. Check the network and try again.`;
      default:
        return gt`NOEXP sign-in failed. Try again later.`;
    }
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    const result = await login({
      environmentId,
      input: {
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
    setPassword("");
    setTotpCode("");
    setTempToken(null);
    setConfigured(result.value.configured);
    const first = result.value.configured[0]?.instances[0];
    if (first) onConfigured(first.instanceId);
  };

  const signOut = async () => {
    setBusy(true);
    await logout({ environmentId, input: {} });
    setBusy(false);
    setConfigured(null);
  };

  const canSubmit =
    !busy &&
    email.trim() !== "" &&
    password !== "" &&
    (tempToken === null || /^\d{6}$/u.test(totpCode));

  return (
    <SettingsGroup divided={false} className="space-y-3 p-3 sm:p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="text-sm font-medium">{gt`NOEXP account`}</div>
        {hasActiveNoexp ? (
          <Button size="xs" variant="ghost-muted" disabled={busy} onClick={() => void signOut()}>
            {gt`Sign out of NOEXP`}
          </Button>
        ) : null}
      </div>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (canSubmit) void submit();
        }}
      >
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
        <Button type="submit" size="sm" disabled={!canSubmit}>
          {busy ? gt`Signing in…` : gt`Sign in`}
        </Button>
      </form>
      {error ? <div className="text-xs text-destructive">{error}</div> : null}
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
