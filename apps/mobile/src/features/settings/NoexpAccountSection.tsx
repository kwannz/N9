// 职责：设置 › 提供方里的「NOEXP 账号」卡片：一键登录配置全部网关模型、显示余额与当月花费、退出。
// 边界：只调用 serverEnvironment.noexpLogin/noexpLogout/noexpStatus；网关、密钥与实例写入全在服务端。
// 不变量：密码只在内存草稿里，以 Redacted 发送；登录成功或退出后立即清空，从不持久化。
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@n9tools/client-runtime/state/runtime";
import { NOEXP_TOP_UP_URL, NoexpLoginError } from "@n9tools/contracts";
import { formatUsd } from "@n9tools/shared/usageFormat";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { useGT, useLocale } from "gt-react-native";
import { useState } from "react";
import { TextInput, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { m } from "../../i18n/messages";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { SettingsTarget } from "./settings-environment-filter";

const isNoexpLoginError = Schema.is(NoexpLoginError);

const INPUT_CLASS = "rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground";

export function NoexpAccountSection({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const environmentId = environment.environmentId;
  const options = { reportFailure: false, reportDefect: false };
  const login = useAtomCommand(serverEnvironment.noexpLogin, options);
  const logout = useAtomCommand(serverEnvironment.noexpLogout, options);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [tempToken, setTempToken] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const locale = useLocale();
  const canManage = useAtomValue(serverEnvironment.noexpLogin.permissionAtom(environmentId));
  const signedIn = Object.entries(environment.serverConfig.settings.providerInstances).some(
    ([id, instance]) => id.startsWith("noexp-") && instance.enabled !== false,
  );
  const status = useEnvironmentQuery(
    signedIn && canManage ? serverEnvironment.noexpStatus({ environmentId, input: {} }) : null,
  );
  const account = signedIn ? (status.data?.account ?? null) : null;
  const balanceLine = account
    ? [
        account.balance === null
          ? null
          : gt`Balance ${{ amount: formatUsd(account.balance, locale) }}`,
        account.monthSpend === null
          ? null
          : gt`This month ${{ amount: formatUsd(account.monthSpend, locale) }}`,
      ]
        .filter((part) => part !== null)
        .join(" · ")
    : "";

  function failureText(failure: unknown) {
    if (isNoexpLoginError(failure)) {
      switch (failure.reason) {
        case "invalid_credentials":
          return gt`Wrong email, username or password.`;
        case "invalid_totp":
          return gt`Wrong two-factor code.`;
        case "network_error":
          return gt`Couldn’t reach NOEXP. Try again.`;
        case "gateway_error":
          return gt`NOEXP couldn’t finish signing in. Try again.`;
      }
    }
    return failure instanceof Error
      ? (errorDisplayMessage(failure, m) ?? failure.message)
      : gt`NOEXP couldn’t finish signing in. Try again.`;
  }

  async function signIn() {
    setPending(true);
    setMessage(null);
    const result = await login({
      environmentId,
      input: {
        email: email.trim(),
        password: Redacted.make(password),
        ...(tempToken ? { tempToken, totpCode } : {}),
      },
    });
    setPending(false);
    if (result._tag === "Success") {
      if (result.value._tag === "needs_2fa") {
        setTempToken(result.value.tempToken);
        return;
      }
      setPassword("");
      setTotpCode("");
      setTempToken(null);
      status.refresh();
      setMessage({
        text: gt`Signed in as ${{ email: result.value.email }}. ${{ count: result.value.configured.length }} groups ready.`,
        error: false,
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      // A rejected code keeps the 2FA step; anything else starts over.
      if (!(isNoexpLoginError(failure) && failure.reason === "invalid_totp")) {
        setTempToken(null);
        setTotpCode("");
      }
      setMessage({ text: failureText(failure), error: true });
    }
  }

  async function signOut() {
    setPending(true);
    setMessage(null);
    const result = await logout({ environmentId, input: {} });
    setPending(false);
    setPassword("");
    setTotpCode("");
    setTempToken(null);
    if (result._tag === "Success") {
      setMessage({ text: gt`NOEXP providers turned off.`, error: false });
    } else if (!isAtomCommandInterrupted(result)) {
      setMessage({ text: failureText(squashAtomCommandFailure(result)), error: true });
    }
  }

  const canSubmit =
    !pending &&
    email.trim().length > 0 &&
    password.length > 0 &&
    (!tempToken || /^\d{6}$/u.test(totpCode));

  return (
    <View className="gap-3 border-t border-border-subtle p-4">
      <Text textRole="body" className="text-foreground">
        {gt`NOEXP account`}
      </Text>
      {account ? (
        <View className="flex-row flex-wrap items-center gap-2">
          {balanceLine ? (
            <Text
              textRole="footnote"
              className={account.lowBalance ? "text-warning-foreground" : "text-foreground-muted"}
            >
              {balanceLine}
            </Text>
          ) : null}
          <Button
            label={gt`Top up`}
            size="compact"
            onPress={() => void tryOpenExternalUrl(NOEXP_TOP_UP_URL)}
          />
        </View>
      ) : null}
      {account?.lowBalance ? (
        <Text textRole="footnote" className="text-warning-foreground">
          {gt`Your NOEXP balance is low. Top up to keep using NOEXP models.`}
        </Text>
      ) : null}
      <TextInput
        accessibilityLabel={gt`Email or username`}
        placeholder={gt`Email or username`}
        placeholderTextColorClassName="accent-foreground-muted"
        className={INPUT_CLASS}
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="username"
        textContentType="username"
        editable={!pending}
        maxLength={255}
        value={email}
        onChangeText={setEmail}
      />
      <TextInput
        accessibilityLabel={gt`Password`}
        placeholder={gt`Password`}
        placeholderTextColorClassName="accent-foreground-muted"
        className={INPUT_CLASS}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="password"
        textContentType="password"
        editable={!pending}
        value={password}
        onChangeText={setPassword}
      />
      {tempToken ? (
        <TextInput
          accessibilityLabel={gt`Two-factor code`}
          placeholder={gt`Two-factor code`}
          placeholderTextColorClassName="accent-foreground-muted"
          className={INPUT_CLASS}
          keyboardType="number-pad"
          autoComplete="one-time-code"
          textContentType="oneTimeCode"
          autoFocus
          editable={!pending}
          maxLength={6}
          value={totpCode}
          onChangeText={(value) => setTotpCode(value.replace(/\D/gu, ""))}
        />
      ) : null}
      <View className="flex-row flex-wrap gap-2">
        <Button
          label={pending ? gt`Signing in…` : gt`Sign in`}
          tone="contrast"
          size="compact"
          loading={pending}
          disabled={!canSubmit}
          onPress={() => void signIn()}
        />
        <Button
          label={gt`Sign out of NOEXP`}
          size="compact"
          disabled={pending}
          onPress={() => void signOut()}
        />
      </View>
      {message ? (
        <Text
          accessibilityRole={message.error ? "alert" : undefined}
          accessibilityLiveRegion="polite"
          textRole="footnote"
          className={message.error ? "text-danger-foreground" : "text-foreground-muted"}
        >
          {message.text}
        </Text>
      ) : null}
    </View>
  );
}
