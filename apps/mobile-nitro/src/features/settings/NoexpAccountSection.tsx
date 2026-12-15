// 职责：Nitro 设置「智能体提供方」里的 NOEXP 账号卡片：登录（含两步验证）、余额与当月花费、退出。
// 边界：只调 serverEnvironment.noexpLogin / noexpLogout / noexpStatus；网关调用与实例写入都在服务端。
// 不变量：账号与密码只经原生安全弹窗收集，发出后即丢弃，从不进入组件状态。
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@n9tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  NOEXP_TOP_UP_URL,
  NoexpLoginError,
  type NoexpLoginInput,
} from "@n9tools/contracts";
import { formatUsd } from "@n9tools/shared/usageFormat";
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

const isNoexpLoginError = Schema.is(NoexpLoginError);

export function NoexpAccountSection(props: { readonly target: SettingsTarget }) {
  const m = useMessages();
  const theme = useTheme();
  const { environmentId } = props.target;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const signedIn = Object.entries(props.target.serverConfig.settings.providerInstances).some(
    ([id, instance]) => id.startsWith("noexp-") && instance.enabled !== false,
  );
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);

  const failureText = (failure: unknown) => {
    if (isNoexpLoginError(failure)) {
      if (failure.reason === "invalid_credentials")
        return m(msg("Wrong email, username or password."));
      if (failure.reason === "invalid_totp") return m(msg("Wrong two-factor code."));
      if (failure.reason === "network_error") return m(msg("Couldn’t reach NOEXP. Try again."));
      return m(msg("NOEXP couldn’t finish signing in. Try again."));
    }
    return failure instanceof Error
      ? (errorDisplayMessage(failure, m) ?? failure.message)
      : m(msg("The settings update failed."));
  };

  const login = (input: NoexpLoginInput) =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.noexpLogin,
      { environmentId, input },
      { reportFailure: false, reportDefect: false },
    );

  const signIn = async () => {
    const values = await promptSecrets({
      title: m(msg("NOEXP account")),
      message: "",
      fields: [
        {
          label: m(msg("Email or username")),
          placeholder: m(msg("Email or username")),
          secure: false,
        },
        { label: m(msg("Password")), placeholder: m(msg("Password")), secure: true },
      ],
      confirmText: m(msg("Sign in")),
    });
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
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result))
      setError(failureText(squashAtomCommandFailure(result)));
  };

  const signOut = async () => {
    setPending(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.noexpLogout,
      { environmentId, input: {} },
      { reportFailure: false, reportDefect: false },
    );
    setPending(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result))
      setError(failureText(squashAtomCommandFailure(result)));
  };

  return (
    <GroupedSection title={m(msg("NOEXP account"))}>
      <ActionRow
        icon="person.crop.circle"
        title={m(msg("Sign in"))}
        busyTitle={m(msg("Signing in…"))}
        busy={pending}
        onPress={() => void signIn()}
      />
      {signedIn && canManage ? <NoexpBalanceRows environmentId={environmentId} /> : null}
      {signedIn ? (
        <GroupedRow
          icon="rectangle.portrait.and.arrow.right"
          title={m(msg("Sign out of NOEXP"))}
          tint={theme.danger}
          disabled={pending}
          onPress={() => void signOut()}
        />
      ) : null}
      {error === null ? null : <TextBlock lines={[error]} tone="danger" />}
    </GroupedSection>
  );
}

function NoexpBalanceRows(props: { readonly environmentId: SettingsTarget["environmentId"] }) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const theme = useTheme();
  const status = useAtomValue(
    serverEnvironment.noexpStatus({ environmentId: props.environmentId, input: {} }),
  );
  const account = AsyncResult.getOrElse(status, () => null)?.account ?? null;
  if (account === null) return null;
  const detail = [
    account.balance === null
      ? null
      : m(msg`Balance ${{ amount: formatUsd(account.balance, locale) }}`),
    account.monthSpend === null
      ? null
      : m(msg`This month ${{ amount: formatUsd(account.monthSpend, locale) }}`),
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
        onPress={() => openUrl(NOEXP_TOP_UP_URL)}
      />
      {account.lowBalance ? (
        <TextBlock
          lines={[m(msg("Your NOEXP balance is low. Top up to keep using NOEXP models."))]}
          tone="danger"
        />
      ) : null}
    </>
  );
}
