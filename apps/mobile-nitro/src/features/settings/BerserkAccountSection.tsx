// 职责：Nitro 设置「智能体提供方」里的 BerserkAPI 账号卡片：登录（含两步验证）、邮箱验证码注册、人民币余额、充值与退出。
// 边界：只调 serverEnvironment.berserk*；网关地址与 CA 沿用该主机上次登录的设置，调用与实例写入都在服务端；
// 地址显示在分组顶部并随每次请求显式发送，凭据只发往界面上可见的网关。
// 不变量：账号、密码与验证码只经原生安全弹窗收集，发出后即丢弃，从不进入组件状态；退出只停用实例。
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@n9tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  BERSERK_DEFAULT_GATEWAY_ORIGIN,
  BerserkAccountError,
  type BerserkLoginInput,
  berserkSavedGatewayOrigin,
  isBerserkInstanceId,
} from "@n9tools/contracts";
import { formatCny } from "@n9tools/shared/usageFormat";
import { AsyncResult } from "effect/reactivity";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { useState } from "react";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { promptSecrets } from "../../ui/uikit.ts";
import { ActionRow, TextBlock } from "./controls.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";

const isBerserkAccountError = Schema.is(BerserkAccountError);
const quiet = { reportFailure: false, reportDefect: false };

export function BerserkAccountSection(props: { readonly target: SettingsTarget }) {
  const m = useMessages();
  const theme = useTheme();
  const { environmentId } = props.target;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const signedIn = Object.entries(props.target.serverConfig.settings.providerInstances).some(
    ([id, instance]) => isBerserkInstanceId(id) && instance.enabled !== false,
  );
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  // Sent with every request, so credentials only go to the gateway shown in the section; read from
  // settings with the server's own function, so no request is needed while signed out.
  const gatewayOrigin =
    berserkSavedGatewayOrigin(props.target.serverConfig.settings.providerInstances) ??
    BERSERK_DEFAULT_GATEWAY_ORIGIN;

  const failureText = (failure: unknown) => {
    if (isBerserkAccountError(failure)) {
      if (failure.reason === "invalid_credentials") return m(msg("Wrong email or password."));
      if (failure.reason === "invalid_totp") return m(msg("Wrong two-factor code."));
      if (failure.reason === "rejected") return failure.message;
      if (failure.reason === "no_models")
        return m(msg("BerserkAPI listed no models for this account."));
      if (failure.reason === "captcha_required")
        return m(
          msg(
            "BerserkAPI asks for a captcha, which N9 can't complete. Signing in and signing up from N9 work only while the gateway's captcha is off.",
          ),
        );
      if (failure.reason === "network_error")
        return m(msg("Couldn’t reach BerserkAPI. Try again."));
      if (failure.reason === "untrusted_certificate")
        return m(
          msg(
            "The host doesn't trust BerserkAPI's certificate. Sign in once in N9 on the host's desktop or web app with the gateway's CA certificate.",
          ),
        );
      return m(msg("BerserkAPI request failed. Try again later."));
    }
    return failure instanceof Error
      ? (errorDisplayMessage(failure, m) ?? failure.message)
      : m(msg("The settings update failed."));
  };

  const report = (result: Parameters<typeof isAtomCommandInterrupted>[0]) => {
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result))
      setError(failureText(squashAtomCommandFailure(result)));
  };

  const login = (input: Omit<BerserkLoginInput, "gatewayOrigin">) =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.berserkLogin,
      { environmentId, input: { ...input, gatewayOrigin } },
      quiet,
    );

  const askCredentials = (title: string, confirmText: string) =>
    promptSecrets({
      title,
      message: "",
      fields: [
        { label: m(msg("Email")), placeholder: m(msg("Email")), secure: false },
        { label: m(msg("Password")), placeholder: m(msg("Password")), secure: true },
      ],
      confirmText,
    });

  const signIn = async () => {
    const values = await askCredentials(m(msg("BerserkAPI account")), m(msg("Sign in")));
    const email = values?.[0]?.trim();
    const password = values?.[1];
    if (!email || !password) return;
    setPending(true);
    setError(null);
    let result = await login({ email, password: Redacted.make(password) });
    if (result._tag === "Success" && result.value._tag === "needs_2fa") {
      const { tempToken, emailMasked } = result.value;
      const code = await promptSecrets({
        title: m(msg("Two-factor code")),
        message: emailMasked,
        fields: [{ label: m(msg("Two-factor code")), placeholder: "000000", secure: false }],
        confirmText: m(msg("Sign in")),
      });
      const totpCode = code?.[0]?.trim();
      if (!totpCode) {
        setPending(false);
        return;
      }
      result = await login({ email, password: Redacted.make(password), tempToken, totpCode });
    }
    setPending(false);
    report(result);
  };

  const signUp = async () => {
    const values = await askCredentials(m(msg("Create an account")), m(msg("Send code")));
    const email = values?.[0]?.trim();
    const password = values?.[1];
    if (!email || !password) return;
    setPending(true);
    setError(null);
    const sent = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.berserkSendCode,
      { environmentId, input: { gatewayOrigin, email } },
      quiet,
    );
    if (sent._tag !== "Success") {
      setPending(false);
      report(sent);
      return;
    }
    const code = await promptSecrets({
      title: m(msg("Email code")),
      message: m(msg("Check your inbox for the code.")),
      fields: [{ label: m(msg("Email code")), placeholder: "000000", secure: false }],
      confirmText: m(msg("Create account")),
    });
    const verifyCode = code?.[0]?.trim();
    if (!verifyCode) {
      setPending(false);
      return;
    }
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.berserkRegister,
      {
        environmentId,
        input: { gatewayOrigin, email, password: Redacted.make(password), verifyCode },
      },
      quiet,
    );
    setPending(false);
    report(result);
  };

  const signOut = async () => {
    setPending(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.berserkLogout,
      { environmentId, input: {} },
      quiet,
    );
    setPending(false);
    report(result);
  };

  return (
    <GroupedSection title={m(msg("BerserkAPI account"))}>
      <TextBlock lines={[m(msg`Gateway: ${{ origin: gatewayOrigin }}`)]} />
      <ActionRow
        icon="person.crop.circle"
        title={m(msg("Sign in"))}
        busyTitle={m(msg("Signing in…"))}
        busy={pending}
        onPress={() => void signIn()}
      />
      {signedIn ? null : (
        <GroupedRow
          icon="person.badge.plus"
          title={m(msg("Create an account"))}
          disabled={pending}
          onPress={() => void signUp()}
        />
      )}
      {signedIn && canManage ? <BerserkBalanceRows environmentId={environmentId} /> : null}
      {signedIn ? (
        <GroupedRow
          icon="rectangle.portrait.and.arrow.right"
          title={m(msg("Sign out of BerserkAPI"))}
          tint={theme.danger}
          disabled={pending}
          onPress={() => void signOut()}
        />
      ) : null}
      {error === null ? null : <TextBlock lines={[error]} tone="danger" />}
    </GroupedSection>
  );
}

function BerserkBalanceRows(props: { readonly environmentId: SettingsTarget["environmentId"] }) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const theme = useTheme();
  const status = useAtomValue(
    serverEnvironment.berserkStatus({ environmentId: props.environmentId, input: {} }),
  );
  const account = AsyncResult.getOrElse(status, () => null)?.account ?? null;
  if (account === null) return null;
  const detail = [
    account.balance === null
      ? null
      : m(msg`Balance ${{ amount: formatCny(account.balance, locale) }}`),
    account.monthSpend === null
      ? null
      : m(msg`This month ${{ amount: formatCny(account.monthSpend, locale) }}`),
  ]
    .filter((part) => part !== null)
    .join(" · ");
  return (
    <>
      <GroupedRow
        icon="creditcard"
        title={m(msg("Top up"))}
        {...(detail === "" ? {} : { subtitle: detail })}
        {...(account.lowBalance ? { tint: theme.danger } : {})}
        chevron
        onPress={() => openUrl(account.topUpUrl)}
      />
      {account.lowBalance ? (
        <TextBlock
          lines={[
            m(msg("Your BerserkAPI balance is low. Top up to keep using BerserkAPI models.")),
          ]}
          tone="danger"
        />
      ) : null}
      {account.keyState === "invalid" ? (
        <TextBlock
          lines={[m(msg("BerserkAPI rejected the N9 key. Sign in again to replace it."))]}
          tone="danger"
        />
      ) : null}
    </>
  );
}
