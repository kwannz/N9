// 职责：设置 › 提供方里的「BerserkAPI 账号」卡片：登录（含两步验证）或邮箱验证码注册、人民币余额、充值与退出。
// 边界：只调用 serverEnvironment.berserk*；网关地址与 CA 沿用该主机上次登录的设置（改地址请用桌面或网页端），
// 地址显示在卡片上并随每次请求显式发送，凭据只发往界面上可见的网关。
// 不变量：密码只在内存草稿里，以 Redacted 发送；成功或退出后立即清空，从不持久化；退出只停用实例。
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@n9tools/client-runtime/state/runtime";
import {
  BERSERK_DEFAULT_GATEWAY_ORIGIN,
  BerserkAccountError,
  berserkSavedGatewayOrigin,
  isBerserkInstanceId,
} from "@n9tools/contracts";
import { formatCny } from "@n9tools/shared/usageFormat";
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

const isBerserkAccountError = Schema.is(BerserkAccountError);

const INPUT_CLASS = "rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground";

export function BerserkAccountSection({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const environmentId = environment.environmentId;
  const options = { reportFailure: false, reportDefect: false };
  const login = useAtomCommand(serverEnvironment.berserkLogin, options);
  const register = useAtomCommand(serverEnvironment.berserkRegister, options);
  const sendCode = useAtomCommand(serverEnvironment.berserkSendCode, options);
  const logout = useAtomCommand(serverEnvironment.berserkLogout, options);
  const [signingUp, setSigningUp] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [verifyCode, setVerifyCode] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [tempToken, setTempToken] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const locale = useLocale();
  const canManage = useAtomValue(serverEnvironment.berserkLogin.permissionAtom(environmentId));
  const signedIn = Object.entries(environment.serverConfig.settings.providerInstances).some(
    ([id, instance]) => isBerserkInstanceId(id) && instance.enabled !== false,
  );
  const status = useEnvironmentQuery(
    signedIn && canManage ? serverEnvironment.berserkStatus({ environmentId, input: {} }) : null,
  );
  const account = signedIn ? (status.data?.account ?? null) : null;
  // Sent with every request, so credentials only go to the gateway shown below; read from settings
  // with the server's own function, so no request is needed while signed out.
  const gatewayOrigin =
    berserkSavedGatewayOrigin(environment.serverConfig.settings.providerInstances) ??
    BERSERK_DEFAULT_GATEWAY_ORIGIN;
  const balanceLine = account
    ? [
        account.balance === null
          ? null
          : gt`Balance ${{ amount: formatCny(account.balance, locale) }}`,
        account.monthSpend === null
          ? null
          : gt`This month ${{ amount: formatCny(account.monthSpend, locale) }}`,
      ]
        .filter((part) => part !== null)
        .join(" · ")
    : "";

  function failureText(failure: unknown) {
    if (isBerserkAccountError(failure)) {
      switch (failure.reason) {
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
          return gt`Couldn’t reach BerserkAPI. Try again.`;
        case "untrusted_certificate":
          return gt`The host doesn't trust BerserkAPI's certificate. Sign in once in N9 on the host's desktop or web app with the gateway's CA certificate.`;
        case "gateway_error":
          return gt`BerserkAPI request failed. Try again later.`;
      }
    }
    return failure instanceof Error
      ? (errorDisplayMessage(failure, m) ?? failure.message)
      : gt`BerserkAPI request failed. Try again later.`;
  }

  async function submit() {
    setPending(true);
    setMessage(null);
    const result = signingUp
      ? await register({
          environmentId,
          input: {
            gatewayOrigin,
            email: email.trim(),
            password: Redacted.make(password),
            verifyCode: verifyCode.trim(),
          },
        })
      : await login({
          environmentId,
          input: {
            gatewayOrigin,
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
      setVerifyCode("");
      setTempToken(null);
      status.refresh();
      setMessage({
        text: gt`Signed in as ${{ email: result.value.email }}. Models: ${{ models: result.value.models.join(", ") }}.`,
        error: false,
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      // A rejected code keeps the 2FA step; anything else starts over.
      if (!(isBerserkAccountError(failure) && failure.reason === "invalid_totp")) {
        setTempToken(null);
        setTotpCode("");
      }
      setMessage({ text: failureText(failure), error: true });
    }
  }

  async function requestCode() {
    setPending(true);
    setMessage(null);
    const result = await sendCode({ environmentId, input: { gatewayOrigin, email: email.trim() } });
    setPending(false);
    if (result._tag === "Success") {
      setMessage({ text: gt`Check your inbox for the code.`, error: false });
    } else if (!isAtomCommandInterrupted(result)) {
      setMessage({ text: failureText(squashAtomCommandFailure(result)), error: true });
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
      setMessage({ text: gt`BerserkAPI providers turned off.`, error: false });
    } else if (!isAtomCommandInterrupted(result)) {
      setMessage({ text: failureText(squashAtomCommandFailure(result)), error: true });
    }
  }

  const canSubmit =
    !pending &&
    email.trim().length > 0 &&
    password.length > 0 &&
    (signingUp ? verifyCode.trim().length > 0 : !tempToken || /^\d{6}$/u.test(totpCode));

  return (
    <View className="gap-3 border-t border-border-subtle p-4">
      <Text textRole="body" className="text-foreground">
        {gt`BerserkAPI account`}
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
            onPress={() => void tryOpenExternalUrl(account.topUpUrl)}
          />
        </View>
      ) : null}
      {account?.lowBalance ? (
        <Text textRole="footnote" className="text-warning-foreground">
          {gt`Your BerserkAPI balance is low. Top up to keep using BerserkAPI models.`}
        </Text>
      ) : null}
      {account?.keyState === "invalid" ? (
        <Text textRole="footnote" className="text-danger-foreground">
          {gt`BerserkAPI rejected the N9 key. Sign in again to replace it.`}
        </Text>
      ) : null}
      <Text textRole="footnote" className="text-foreground-muted">
        {gt`Gateway: ${{ origin: gatewayOrigin }}`}
      </Text>
      <TextInput
        accessibilityLabel={gt`Email`}
        placeholder={gt`Email`}
        placeholderTextColorClassName="accent-foreground-muted"
        className={INPUT_CLASS}
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="email"
        keyboardType="email-address"
        textContentType="username"
        editable={!pending}
        maxLength={255}
        value={email}
        onChangeText={setEmail}
      />
      <TextInput
        accessibilityLabel={gt`Password`}
        placeholder={signingUp ? gt`New password (6+ characters)` : gt`Password`}
        placeholderTextColorClassName="accent-foreground-muted"
        className={INPUT_CLASS}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete={signingUp ? "new-password" : "password"}
        textContentType={signingUp ? "newPassword" : "password"}
        editable={!pending}
        value={password}
        onChangeText={setPassword}
      />
      {signingUp ? (
        <View className="flex-row items-center gap-2">
          <TextInput
            accessibilityLabel={gt`Email code`}
            placeholder={gt`Email code`}
            placeholderTextColorClassName="accent-foreground-muted"
            className={`${INPUT_CLASS} flex-1`}
            autoCapitalize="none"
            autoComplete="one-time-code"
            textContentType="oneTimeCode"
            editable={!pending}
            maxLength={32}
            value={verifyCode}
            onChangeText={setVerifyCode}
          />
          <Button
            label={gt`Send code`}
            size="compact"
            disabled={pending || email.trim().length === 0}
            onPress={() => void requestCode()}
          />
        </View>
      ) : null}
      {!signingUp && tempToken ? (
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
          label={signingUp ? gt`Create account` : pending ? gt`Signing in…` : gt`Sign in`}
          tone="contrast"
          size="compact"
          loading={pending}
          disabled={!canSubmit}
          onPress={() => void submit()}
        />
        <Button
          label={signingUp ? gt`I have an account` : gt`Create an account`}
          size="compact"
          disabled={pending}
          onPress={() => {
            setSigningUp(!signingUp);
            setTempToken(null);
            setMessage(null);
          }}
        />
        {signedIn ? (
          <Button
            label={gt`Sign out of BerserkAPI`}
            size="compact"
            disabled={pending}
            onPress={() => void signOut()}
          />
        ) : null}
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
