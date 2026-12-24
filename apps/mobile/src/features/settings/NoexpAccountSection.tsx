// 职责：设置 › 提供方里的网关账号卡片（NOEXP、Berserk）：浏览器登录/注册（网关不支持时退回账号密码）或粘贴 API 密钥登录、可改网关地址、余额与当月花费、各分组模型 ID 与自定义模型、退出。
// 边界：只调用 serverEnvironment.gatewayDeviceStart/gatewayDevicePoll/gatewayLogin/gatewayKeyLogin/gatewayLogout/gatewaySetCustomModels/gatewayStatus；网关、密钥与实例写入全在服务端。
// 不变量：密码与 API 密钥只在内存草稿里，以 Redacted 发送；登录成功或退出后立即清空，从不持久化。
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import { pollGatewayDeviceLogin } from "@n9tools/client-runtime/gateway-device-login";
import { gatewayAccountIcons } from "@n9tools/client-runtime/provider-clients";
import {
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@n9tools/client-runtime/state/runtime";
import {
  GATEWAY_ACCOUNTS,
  GATEWAY_SECOND_FACTOR_PATTERN,
  gatewayKeysUrl,
  gatewaySiteUrl,
  gatewayTopUpUrl,
  GatewayOrigin,
  gatewayInstancePrefix,
  hasGatewayAccount,
  type GatewayAccountId,
  type GatewayDeviceStartResult,
  NoexpLoginError,
  type NoexpGroupStatus,
} from "@n9tools/contracts";
import { formatGatewayAccountBalance } from "@n9tools/shared/usageFormat";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { useGT, useLocale } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, TextInput, View } from "react-native";
import { Path, Svg } from "react-native-svg";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { m } from "../../i18n/messages";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAppearancePreferences } from "./appearance/AppearancePreferencesProvider";
import type { SettingsTarget } from "./settings-environment-filter";

const isNoexpLoginError = Schema.is(NoexpLoginError);
const isGatewayOrigin = Schema.is(GatewayOrigin);

const INPUT_CLASS = "rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground";

/** Signed in with an account or a pasted key: some enabled instance came from this gateway. */
export function gatewaySignedIn(
  gateway: GatewayAccountId,
  instances: Readonly<Record<string, { readonly enabled?: boolean | undefined }>>,
): boolean {
  const prefix = gatewayInstancePrefix(gateway);
  return Object.entries(instances).some(
    ([id, instance]) => id.startsWith(prefix) && instance.enabled !== false,
  );
}

export function GatewayAccountIcon({
  gateway,
  size = 18,
}: {
  readonly gateway: GatewayAccountId;
  readonly size?: number;
}) {
  const { themeAppearance } = useAppearancePreferences();
  const icon = gatewayAccountIcons[gateway];
  return (
    <Svg width={size} height={size} viewBox={icon.viewBox} fill="none">
      {icon.paths.map((path) => (
        <Path
          key={path.d}
          d={path.d}
          fillRule={path.fillRule}
          fill={(path.fill ?? icon.fill)[themeAppearance === "dark" ? "dark" : "light"]}
        />
      ))}
    </Svg>
  );
}

export function GatewayAccountSection({
  environment,
  gateway,
  accountOnly = false,
}: {
  readonly environment: SettingsTarget;
  readonly gateway: GatewayAccountId;
  /** Email and password only: no API key mode, and a pasted key does not count as signed in. */
  readonly accountOnly?: boolean;
}) {
  const gt = useGT();
  const info = GATEWAY_ACCOUNTS[gateway];
  const label = info.label;
  const environmentId = environment.environmentId;
  const options = { reportFailure: false, reportDefect: false };
  const login = useAtomCommand(serverEnvironment.gatewayLogin, options);
  const keyLogin = useAtomCommand(serverEnvironment.gatewayKeyLogin, options);
  const logout = useAtomCommand(serverEnvironment.gatewayLogout, options);
  const setCustomModels = useAtomCommand(serverEnvironment.gatewaySetCustomModels, options);
  const deviceStart = useAtomCommand(serverEnvironment.gatewayDeviceStart, options);
  const devicePoll = useAtomCommand(serverEnvironment.gatewayDevicePoll, options);
  // The browser sign-in comes first; the password form is the fallback.
  const [passwordForm, setPasswordForm] = useState(false);
  const [device, setDevice] = useState<GatewayDeviceStartResult | null>(null);
  const deviceAbort = useRef<AbortController | null>(null);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- stops polling the gateway when the section unmounts
  useEffect(() => () => deviceAbort.current?.abort(), []);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [apiKey, setApiKey] = useState("");
  // Untouched, the address follows the one the account last signed in with.
  const [originDraft, setOriginDraft] = useState<string | null>(null);
  const [totpCode, setTotpCode] = useState("");
  const recoveryCodes = GATEWAY_ACCOUNTS[gateway].protocol === "controlplane";
  const [tempToken, setTempToken] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [reauthenticating, setReauthenticating] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  /** The key page to clean up on after signing out of an account N9 created a key for. */
  const [keyLeftBehind, setKeyLeftBehind] = useState<string | null>(null);
  const locale = useLocale();
  const canManage = useAtomValue(serverEnvironment.gatewayLogin.permissionAtom(environmentId));
  const instances = environment.serverConfig.settings.providerInstances;
  const signedIn = accountOnly
    ? hasGatewayAccount(gateway, instances)
    : gatewaySignedIn(gateway, instances);
  const status = useEnvironmentQuery(
    signedIn && canManage
      ? serverEnvironment.gatewayStatus({ environmentId, input: { gateway } })
      : null,
  );
  const account = signedIn ? (status.data?.account ?? null) : null;
  const balanceLine = account
    ? [
        account.balance === null
          ? null
          : gt`Balance ${{ amount: formatGatewayAccountBalance(gateway, account.balance, locale) }}`,
        account.monthSpend === null
          ? null
          : gt`This month ${{ amount: formatGatewayAccountBalance(gateway, account.monthSpend, locale) }}`,
      ]
        .filter((part) => part !== null)
        .join(" · ")
    : "";
  const origin = originDraft ?? account?.origin ?? info.origin;
  const trimmedOrigin = origin.trim().replace(/\/+$/u, "");
  const originValid = isGatewayOrigin(trimmedOrigin);
  const originInput = originValid && trimmedOrigin !== info.origin ? { origin: trimmedOrigin } : {};
  const showSignIn = !signedIn || reauthenticating;

  function failureText(failure: unknown, withKey: boolean) {
    if (isNoexpLoginError(failure)) {
      switch (failure.reason) {
        case "invalid_credentials":
          return withKey ? gt`Wrong API key.` : gt`Wrong email, username or password.`;
        case "invalid_totp":
          return gt`Wrong two-factor code.`;
        case "network_error":
          return gt`Couldn’t reach ${{ label }}. Try again.`;
        case "gateway_error":
          return gt`${{ label }} couldn’t finish signing in. Try again.`;
        case "unsupported":
          return gt`${{ label }} doesn't offer browser sign-in yet. Sign in with your password instead.`;
        case "captcha_required":
          return gt`${{ label }} needs a human check for password sign-in. Use browser sign-in instead.`;
        case "account_disabled":
          return gt`${{ label }} has frozen or disabled this account.`;
        case "rate_limited":
          return failure.retryAfterSeconds === undefined
            ? gt`Too many attempts. Wait a moment, then try again.`
            : gt`Too many attempts. Try again in ${{ seconds: failure.retryAfterSeconds }} s.`;
      }
    }
    return failure instanceof Error
      ? (errorDisplayMessage(failure, m) ?? failure.message)
      : gt`${{ label }} couldn’t finish signing in. Try again.`;
  }

  async function signIn() {
    setPending(true);
    setMessage(null);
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
    setPending(false);
    if (result._tag === "Success") {
      if (result.value._tag === "needs_2fa") {
        setTempToken(result.value.tempToken);
        return;
      }
      setPassword("");
      setTotpCode("");
      setTempToken(null);
      setReauthenticating(false);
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
      // The gateway's own page passes the human check, so the browser sign-in comes back.
      if (isNoexpLoginError(failure) && failure.reason === "captcha_required")
        setPasswordForm(false);
      setMessage({ text: failureText(failure, false), error: true });
    }
  }

  async function signInWithBrowser() {
    setPending(true);
    setMessage(null);
    const target = { gateway, ...originInput };
    const started = await deviceStart({ environmentId, input: target });
    if (started._tag !== "Success") {
      setPending(false);
      if (isAtomCommandInterrupted(started)) return;
      const failure = squashAtomCommandFailure(started);
      if (isNoexpLoginError(failure) && failure.reason === "unsupported") setPasswordForm(true);
      setMessage({ text: failureText(failure, false), error: true });
      return;
    }
    setDevice(started.value);
    void tryOpenExternalUrl(started.value.verificationUrl);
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
              failure: squashAtomCommandFailure(result),
              connectionLost: isAtomCommandOutcomeUnknown(result),
            };
      },
      retryable: (failure) => isNoexpLoginError(failure) && failure.reason === "network_error",
    });
    if (outcome._tag === "cancelled") return;
    setDevice(null);
    setPending(false);
    switch (outcome._tag) {
      case "done":
        setReauthenticating(false);
        status.refresh();
        setMessage({
          text: gt`Signed in as ${{ email: outcome.email }}. ${{ count: outcome.configured.length }} groups ready.`,
          error: false,
        });
        return;
      case "denied":
        setMessage({ text: gt`Sign-in was declined in the browser.`, error: true });
        return;
      case "expired":
        setMessage({ text: gt`The sign-in code expired. Try again.`, error: true });
        return;
      case "failed":
        setMessage({ text: failureText(outcome.failure, false), error: true });
    }
  }

  function cancelBrowser() {
    deviceAbort.current?.abort();
    setDevice(null);
    setPending(false);
  }

  async function signInWithKey() {
    setPending(true);
    setMessage(null);
    const result = await keyLogin({
      environmentId,
      input: { gateway, ...originInput, apiKey: Redacted.make(apiKey.trim()) },
    });
    setPending(false);
    if (result._tag === "Success") {
      setApiKey("");
      setReauthenticating(false);
      status.refresh();
      setMessage({
        text: gt`API key saved. ${{ count: result.value._tag === "done" ? result.value.configured.length : 0 }} groups ready.`,
        error: false,
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      setMessage({ text: failureText(squashAtomCommandFailure(result), true), error: true });
    }
  }

  async function signOut() {
    setPending(true);
    setMessage(null);
    // N9 ends its gateway session right after sign-in and the controlplane deletes keys only for a
    // signed-in session, so the key N9 created stays valid until the user deletes it there.
    const keysUrl = account?.email === undefined ? null : gatewayKeysUrl(gateway, account.origin);
    const result = await logout({ environmentId, input: { gateway } });
    setPending(false);
    setPassword("");
    setApiKey("");
    setTotpCode("");
    setTempToken(null);
    setReauthenticating(false);
    if (result._tag === "Success") {
      setKeyLeftBehind(keysUrl);
      setMessage({
        text:
          keysUrl === null
            ? gt`${{ label }} providers turned off.`
            : gt`Signed out. The API key N9 created on ${{ label }} still works until you delete it in the console.`,
        error: false,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      setMessage({ text: failureText(squashAtomCommandFailure(result), false), error: true });
    }
  }

  async function saveCustomModels(groupId: number, models: ReadonlyArray<string>) {
    const result = await setCustomModels({ environmentId, input: { gateway, groupId, models } });
    if (result._tag === "Success") {
      status.refresh();
      return null;
    }
    if (isAtomCommandInterrupted(result)) return null;
    const failure = squashAtomCommandFailure(result);
    return failure instanceof Error
      ? (errorDisplayMessage(failure, m) ?? failure.message)
      : gt`Couldn’t update custom models.`;
  }

  const canSubmit =
    !pending &&
    originValid &&
    email.trim().length > 0 &&
    password.length > 0 &&
    (!tempToken || GATEWAY_SECOND_FACTOR_PATTERN.test(totpCode));
  const canSubmitKey = !pending && originValid && apiKey.trim().length > 0;

  return (
    <View className="gap-3 border-b border-separator p-4">
      <View className="flex-row items-center gap-2">
        <GatewayAccountIcon gateway={gateway} />
        <Text textRole="body" className="text-foreground">
          {gt`${{ label }} account`}
        </Text>
      </View>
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
            onPress={() => void tryOpenExternalUrl(gatewayTopUpUrl(gateway, account.origin))}
          />
        </View>
      ) : null}
      {account?.lowBalance ? (
        <Text textRole="footnote" className="text-warning-foreground">
          {gt`Your ${{ label }} balance is low. Top up to keep using ${{ label }} models.`}
        </Text>
      ) : null}
      {account?.groups.map((group) => (
        <GatewayGroupModels
          key={group.groupId}
          group={group}
          canManage={canManage}
          onSave={(models) => saveCustomModels(group.groupId, models)}
        />
      ))}
      {showSignIn ? (
        <>
          <TextInput
            accessibilityLabel={gt`Gateway address`}
            placeholder={info.origin}
            placeholderTextColorClassName="accent-foreground-muted"
            className={INPUT_CLASS}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            editable={!pending}
            maxLength={255}
            value={origin}
            onChangeText={setOriginDraft}
          />
          {originValid ? null : (
            <Text textRole="footnote" className="text-danger-foreground">
              {gt`Enter an address like ${{ example: info.origin }}.`}
            </Text>
          )}
          {passwordForm ? null : device ? (
            <View className="gap-2">
              <Text textRole="footnote" className="text-foreground-muted">
                {gt`Finish signing in or creating your account in the browser, then come back here. Check that the page shows this code:`}
              </Text>
              <Text textRole="title" selectable className="font-n9-semibold text-foreground">
                {device.userCode}
              </Text>
              <View className="flex-row flex-wrap gap-2">
                <Button
                  label={gt`Open sign-in page`}
                  size="compact"
                  onPress={() => void tryOpenExternalUrl(device.verificationUrl)}
                />
                <Button label={gt`Cancel`} size="compact" tone="text" onPress={cancelBrowser} />
              </View>
            </View>
          ) : (
            <>
              <Button
                label={gt`Sign in or sign up in the browser`}
                tone="contrast"
                size="compact"
                disabled={pending || !originValid}
                onPress={() => void signInWithBrowser()}
              />
              <Button
                label={gt`Use password instead`}
                size="compact"
                tone="text"
                disabled={pending}
                onPress={() => {
                  setPasswordForm(true);
                  setMessage(null);
                }}
              />
            </>
          )}
          {passwordForm ? (
            <>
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
                  // The controlplane also takes a one-time recovery code (`abcde-fghjk`).
                  keyboardType={recoveryCodes ? "default" : "number-pad"}
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoComplete="one-time-code"
                  textContentType="oneTimeCode"
                  autoFocus
                  editable={!pending}
                  maxLength={recoveryCodes ? 11 : 6}
                  value={totpCode}
                  onChangeText={(value) =>
                    setTotpCode(value.replace(recoveryCodes ? /[^A-Za-z0-9-]/gu : /\D/gu, ""))
                  }
                />
              ) : null}
              <Button
                label={pending ? gt`Signing in…` : gt`Sign in`}
                tone="contrast"
                size="compact"
                loading={pending}
                disabled={!canSubmit}
                onPress={() => void signIn()}
              />
              {recoveryCodes ? (
                <Button
                  label={gt`Forgot password?`}
                  size="compact"
                  tone="text"
                  onPress={() =>
                    void tryOpenExternalUrl(
                      gatewaySiteUrl(gateway, "/forgot-password", account?.origin ?? trimmedOrigin),
                    )
                  }
                />
              ) : null}
            </>
          ) : null}
          {accountOnly ? null : (
            <>
              <TextInput
                accessibilityLabel={gt`API key`}
                placeholder={gt`Or paste an API key`}
                placeholderTextColorClassName="accent-foreground-muted"
                className={INPUT_CLASS}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                textContentType="none"
                editable={!pending}
                value={apiKey}
                onChangeText={setApiKey}
              />
              <Button
                label={gt`Use API key`}
                size="compact"
                disabled={!canSubmitKey}
                onPress={() => void signInWithKey()}
              />
            </>
          )}
        </>
      ) : null}
      {signedIn ? (
        <View className="flex-row flex-wrap gap-2">
          <Button
            label={reauthenticating ? gt`Cancel` : gt`Sign in again`}
            size="compact"
            disabled={pending}
            onPress={() => {
              if (reauthenticating) {
                setPassword("");
                setApiKey("");
                setTotpCode("");
                setTempToken(null);
              }
              setOriginDraft(null);
              setReauthenticating(!reauthenticating);
            }}
          />
          <Button
            label={gt`Sign out of ${{ label }}`}
            size="compact"
            disabled={pending}
            onPress={() => void signOut()}
          />
        </View>
      ) : null}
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
      {keyLeftBehind !== null && !signedIn ? (
        <Button
          label={gt`Open API keys`}
          size="compact"
          onPress={() => void tryOpenExternalUrl(keyLeftBehind)}
        />
      ) : null}
    </View>
  );
}

const COLLAPSED_MODEL_COUNT = 8;

function GatewayGroupModels({
  group,
  canManage,
  onSave,
}: {
  readonly group: NoexpGroupStatus;
  readonly canManage: boolean;
  readonly onSave: (models: ReadonlyArray<string>) => Promise<string | null>;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const models = group.models ?? [];
  const custom = group.customModels ?? [];
  const listed = models.filter((model) => !custom.includes(model));
  // Custom ids stay visible so a just-added one never lands behind "Show all".
  const shown = [...custom, ...(expanded ? listed : listed.slice(0, COLLAPSED_MODEL_COUNT))];
  const trimmed = draft.trim();
  const canAdd =
    !pending && trimmed.length > 0 && !models.includes(trimmed) && !custom.includes(trimmed);

  async function save(next: ReadonlyArray<string>, clearDraft: boolean) {
    setPending(true);
    setError(null);
    const failure = await onSave(next);
    setPending(false);
    setError(failure);
    if (failure === null && clearDraft) setDraft("");
  }

  return (
    <View className="gap-2">
      <Text textRole="footnote" className="text-foreground">
        {group.label}
      </Text>
      {shown.length > 0 ? (
        <View className="flex-row flex-wrap gap-1.5">
          {shown.map((model) => {
            const isCustom = custom.includes(model);
            return (
              <View
                key={model}
                className={
                  isCustom
                    ? "flex-row items-center gap-1 rounded-md border border-dashed border-border-subtle px-2 py-0.5"
                    : "flex-row items-center gap-1 rounded-md border border-border-subtle px-2 py-0.5"
                }
              >
                <Text selectable className="font-mono text-xs text-foreground">
                  {model}
                </Text>
                {isCustom ? (
                  <Text textRole="caption" className="text-foreground-muted">
                    {gt({ context: "model id added by the user" })`Custom`}
                  </Text>
                ) : null}
                {isCustom && canManage ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Remove ${{ model }}`}
                    disabled={pending}
                    hitSlop={8}
                    onPress={() =>
                      void save(
                        custom.filter((id) => id !== model),
                        false,
                      )
                    }
                  >
                    <Text className="text-xs text-foreground-muted">×</Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}
      {listed.length > COLLAPSED_MODEL_COUNT ? (
        <Pressable accessibilityRole="button" onPress={() => setExpanded(!expanded)}>
          <Text textRole="footnote" className="text-foreground-muted">
            {expanded ? gt`Show less` : gt`Show all (${{ count: listed.length }})`}
          </Text>
        </Pressable>
      ) : null}
      {canManage ? (
        <View className="flex-row items-center gap-2">
          <TextInput
            accessibilityLabel={gt`Custom model ID`}
            placeholder={gt`Custom model ID`}
            placeholderTextColorClassName="accent-foreground-muted"
            className={`${INPUT_CLASS} flex-1`}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!pending}
            maxLength={200}
            returnKeyType="done"
            value={draft}
            onChangeText={setDraft}
            onSubmitEditing={() => {
              if (canAdd) void save([...custom, trimmed], true);
            }}
          />
          <Button
            label={gt`Add model`}
            size="compact"
            loading={pending}
            disabled={!canAdd}
            onPress={() => void save([...custom, trimmed], true)}
          />
        </View>
      ) : null}
      {error ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          textRole="footnote"
          className="text-danger-foreground"
        >
          {error}
        </Text>
      ) : null}
    </View>
  );
}
