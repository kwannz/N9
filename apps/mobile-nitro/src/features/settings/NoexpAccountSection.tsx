// 职责：Nitro 设置「智能体提供方」里的网关账号卡片（NOEXP、Berserk）：浏览器登录/注册、账号密码（含两步验证，验证码被拒可重输；Berserk 另有忘记密码入口）或 API 密钥登录、可改网关地址、余额与当月花费、各分组模型 ID、移除已有自定义模型、退出。
// 边界：只调 serverEnvironment.gatewayDeviceStart / gatewayDevicePoll / gatewayLogin / gatewayKeyLogin / gatewayLogout / gatewaySetCustomModels / gatewayStatus；网关调用与实例写入都在服务端。
// 不变量：账号、密码与 API 密钥只经原生安全弹窗收集，发出后即丢弃，从不进入组件状态；只有网关地址留在状态里。
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import { pollGatewayDeviceLogin } from "@n9tools/client-runtime/gateway-device-login";
import {
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@n9tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  GATEWAY_ACCOUNTS,
  GATEWAY_SECOND_FACTOR_PATTERN,
  gatewayKeyAddress,
  gatewayKeysUrl,
  gatewaySiteOrigin,
  gatewaySiteUrl,
  gatewayTopUpUrl,
  parseGatewayAddress,
  gatewayInstancePrefix,
  hasGatewayAccount,
  type GatewayAccountId,
  type GatewayDeviceStartResult,
  type NoexpAccountStatus,
  type NoexpGroupStatus,
  NoexpLoginError,
  type NoexpLoginInput,
  type NoexpStatusResult,
} from "@n9tools/contracts";
import { formatGatewayAccountBalance } from "@n9tools/shared/usageFormat";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { prompt, promptSecret, promptSecrets } from "../../ui/uikit.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { ActionRow, ConfirmRow, TextBlock } from "./controls.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";

const isNoexpLoginError = Schema.is(NoexpLoginError);
const COMMAND_OPTIONS = { reportFailure: false, reportDefect: false };
const NO_STATUS = Atom.make(AsyncResult.initial<NoexpStatusResult>());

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

export function GatewayAccountSection(props: {
  readonly target: SettingsTarget;
  readonly gateway: GatewayAccountId;
  /** Email and password only: no API key mode, and a pasted key does not count as signed in. */
  readonly accountOnly?: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { gateway } = props;
  const accountOnly = props.accountOnly === true;
  const info = GATEWAY_ACCOUNTS[gateway];
  const label = info.label;
  // The controlplane (Berserk) also takes a one-time recovery code and has a password reset page.
  const controlplane = info.protocol === "controlplane";
  const { environmentId } = props.target;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [keyLeftBehind, setKeyLeftBehind] = useState<string | null>(null);
  const [originDraft, setOriginDraft] = useState<string | null>(null);
  const [device, setDevice] = useState<GatewayDeviceStartResult | null>(null);
  const deviceAbort = useRef<AbortController | null>(null);
  // Stops polling the gateway when the section unmounts.
  useEffect(() => () => deviceAbort.current?.abort(), []);
  const instances = props.target.serverConfig.settings.providerInstances;
  const signedIn = accountOnly
    ? hasGatewayAccount(gateway, instances)
    : gatewaySignedIn(gateway, instances);
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const status = useAtomValue(
    signedIn && canManage
      ? serverEnvironment.gatewayStatus({ environmentId, input: { gateway } })
      : NO_STATUS,
  );
  const account = signedIn ? (AsyncResult.getOrElse(status, () => null)?.account ?? null) : null;
  // Until edited here, the address follows the one the account last signed in with.
  const keyFirst = !accountOnly && info.apiOrigin !== undefined;
  const typedOrigin = originDraft ?? account?.origin;
  const address = keyFirst
    ? gatewayKeyAddress(gateway, typedOrigin)
    : gatewaySiteOrigin(gateway, typedOrigin);
  const keyOrigin = parseGatewayAddress(address) ?? info.origin;
  const keyOriginInput = keyOrigin === info.origin ? {} : { origin: keyOrigin };
  // The API host has no sign-in, so an account signs in on the gateway's site.
  const siteOrigin = gatewaySiteOrigin(gateway, typedOrigin);
  const originInput = siteOrigin === info.origin ? {} : { origin: siteOrigin };

  const failureText = (failure: unknown, withKey: boolean) => {
    if (isNoexpLoginError(failure)) {
      if (failure.reason === "invalid_credentials")
        return withKey ? m(msg("Wrong API key.")) : m(msg("Wrong email, username or password."));
      if (failure.reason === "invalid_totp") return m(msg("Wrong two-factor code."));
      if (failure.reason === "network_error")
        return m(msg`Couldn’t reach ${{ label }}. Try again.`);
      if (failure.reason === "unsupported")
        return m(
          msg`${{ label }} doesn't offer browser sign-in yet. Sign in with your password instead.`,
        );
      if (failure.reason === "captcha_required")
        return m(
          msg`${{ label }} needs a human check for password sign-in. Use browser sign-in instead.`,
        );
      if (failure.reason === "account_disabled")
        return m(msg`${{ label }} has frozen or disabled this account.`);
      if (failure.reason === "rate_limited")
        return failure.retryAfterSeconds === undefined
          ? m(msg("Too many attempts. Wait a moment, then try again."))
          : m(msg`Too many attempts. Try again in ${{ seconds: failure.retryAfterSeconds }} s.`);
      return m(msg`${{ label }} couldn’t finish signing in. Try again.`);
    }
    return failure instanceof Error
      ? (errorDisplayMessage(failure, m) ?? failure.message)
      : m(msg("The settings update failed."));
  };

  const login = (input: NoexpLoginInput) =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.gatewayLogin,
      { environmentId, input },
      COMMAND_OPTIONS,
    );

  const signIn = async () => {
    const values = await promptSecrets({
      title: m(msg`${{ label }} account`),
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
    const credentials = { gateway, ...originInput, email, password: Redacted.make(password) };
    let result = await login(credentials);
    if (result._tag === "Success" && result.value._tag === "needs_2fa") {
      const { tempToken, emailMasked } = result.value;
      let message = emailMasked;
      // A malformed or rejected code asks again with the same password step. Every round waits on
      // the prompt, so cancelling it is the way out.
      for (;;) {
        const code = await promptSecrets({
          title: m(msg("Two-factor code")),
          message,
          fields: [{ label: m(msg("Two-factor code")), placeholder: "000000", secure: false }],
          confirmText: m(msg("Sign in")),
        });
        const entered = code?.[0];
        if (entered === undefined) {
          setPending(false);
          return;
        }
        const totpCode = entered.replace(controlplane ? /[^A-Za-z0-9-]/gu : /\D/gu, "");
        if (!GATEWAY_SECOND_FACTOR_PATTERN.test(totpCode)) {
          message = controlplane
            ? m(msg("Enter a 6-digit code or a recovery code."))
            : m(msg("Enter a 6-digit code."));
          continue;
        }
        result = await login({ ...credentials, tempToken, totpCode });
        if (result._tag === "Success") break;
        const failure = squashAtomCommandFailure(result);
        if (!(isNoexpLoginError(failure) && failure.reason === "invalid_totp")) break;
        message = failureText(failure, false);
      }
    }
    setPending(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result))
      setError(failureText(squashAtomCommandFailure(result), false));
  };

  const signInWithBrowser = async () => {
    setPending(true);
    setError(null);
    const target = { gateway, ...originInput };
    const started = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.gatewayDeviceStart,
      { environmentId, input: target },
      COMMAND_OPTIONS,
    );
    if (started._tag !== "Success") {
      setPending(false);
      if (!isAtomCommandInterrupted(started))
        setError(failureText(squashAtomCommandFailure(started), false));
      return;
    }
    setDevice(started.value);
    openUrl(started.value.verificationUrl);
    deviceAbort.current?.abort();
    const abort = new AbortController();
    deviceAbort.current = abort;
    const outcome = await pollGatewayDeviceLogin({
      started: started.value,
      signal: abort.signal,
      poll: async () => {
        const result = await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.gatewayDevicePoll,
          { environmentId, input: { ...target, deviceCode: started.value.deviceCode } },
          COMMAND_OPTIONS,
        );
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
    if (outcome._tag === "denied") setError(m(msg("Sign-in was declined in the browser.")));
    if (outcome._tag === "expired") setError(m(msg("The sign-in code expired. Try again.")));
    if (outcome._tag === "failed") setError(failureText(outcome.failure, false));
  };

  const cancelBrowser = () => {
    deviceAbort.current?.abort();
    setDevice(null);
    setPending(false);
  };

  const signInWithKey = async () => {
    const apiKey = (
      await promptSecret({
        title: m(msg`${{ label }} account`),
        placeholder: m(msg("API key")),
        confirmText: m(msg("Use API key")),
      })
    )?.trim();
    if (!apiKey) return;
    setPending(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.gatewayKeyLogin,
      { environmentId, input: { gateway, ...keyOriginInput, apiKey: Redacted.make(apiKey) } },
      COMMAND_OPTIONS,
    );
    setPending(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result))
      setError(failureText(squashAtomCommandFailure(result), true));
  };

  const editOrigin = async () => {
    const value = await prompt({
      title: m(msg("Gateway address")),
      initialValue: address,
      confirmText: m(msg("Save")),
    });
    if (value === undefined) return;
    const next = value.trim() === "" ? info.origin : parseGatewayAddress(value);
    if (next === undefined) {
      const example = keyFirst ? gatewayKeyAddress(gateway) : info.origin;
      setError(m(msg`Enter an address like ${{ example }}.`));
      return;
    }
    setError(null);
    setOriginDraft(next);
  };

  const signOut = async () => {
    setPending(true);
    setError(null);
    // The controlplane deletes keys only for a signed-in session, which N9 ends right after
    // sign-in, so the key N9 created stays valid until the user deletes it there.
    const keysUrl = account?.email === undefined ? null : gatewayKeysUrl(gateway, account.origin);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.gatewayLogout,
      { environmentId, input: { gateway } },
      COMMAND_OPTIONS,
    );
    setPending(false);
    if (result._tag === "Success") setKeyLeftBehind(keysUrl);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result))
      setError(failureText(squashAtomCommandFailure(result), false));
  };

  const saveCustomModels = async (groupId: number, models: ReadonlyArray<string>) => {
    setPending(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.gatewaySetCustomModels,
      { environmentId, input: { gateway, groupId, models } },
      COMMAND_OPTIONS,
    );
    setPending(false);
    if (result._tag === "Success") {
      appAtomRegistry.refresh(
        serverEnvironment.gatewayStatus({ environmentId, input: { gateway } }),
      );
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(
      failure instanceof Error
        ? (errorDisplayMessage(failure, m) ?? failure.message)
        : m(msg("Couldn’t update custom models.")),
    );
  };

  const keyRow = accountOnly ? null : (
    <ActionRow
      icon="key"
      {...(keyFirst ? { leading: <ProviderIcon driver={gateway} size={22} /> } : {})}
      title={m(msg("Use API key"))}
      busy={pending}
      onPress={() => void signInWithKey()}
    />
  );

  return (
    <GroupedSection title={m(msg`${{ label }} account`)}>
      {keyFirst ? keyRow : null}
      {device === null ? (
        <ActionRow
          icon="safari"
          {...(keyFirst ? {} : { leading: <ProviderIcon driver={gateway} size={22} /> })}
          title={m(msg("Sign in or sign up in the browser"))}
          busyTitle={m(msg("Signing in…"))}
          busy={pending}
          onPress={() => void signInWithBrowser()}
        />
      ) : (
        <>
          <TextBlock
            title={device.userCode}
            lines={[
              m(
                msg(
                  "Finish signing in or creating your account in the browser, then come back here. Check that the page shows this code.",
                ),
              ),
            ]}
          />
          <GroupedRow
            icon="safari"
            title={m(msg("Open sign-in page"))}
            chevron
            onPress={() => openUrl(device.verificationUrl)}
          />
          <GroupedRow icon="xmark" title={m(msg("Cancel"))} onPress={cancelBrowser} />
        </>
      )}
      <ActionRow
        icon="person.crop.circle"
        title={m(msg("Use password instead"))}
        busyTitle={m(msg("Signing in…"))}
        busy={pending}
        onPress={() => void signIn()}
      />
      {controlplane ? (
        <GroupedRow
          icon="questionmark.bubble"
          title={m(msg("Forgot password?"))}
          chevron
          onPress={() =>
            openUrl(gatewaySiteUrl(gateway, "/forgot-password", account?.origin ?? siteOrigin))
          }
        />
      ) : null}
      {keyFirst ? null : keyRow}
      <GroupedRow
        icon="network"
        title={m(msg("Gateway address"))}
        subtitle={address}
        chevron
        disabled={pending}
        onPress={() => void editOrigin()}
      />
      {account === null ? null : <GatewayBalanceRows account={account} gateway={gateway} />}
      {account?.groups.map((group) => (
        <GatewayGroupModelRows
          key={group.groupId}
          group={group}
          canManage={canManage}
          pending={pending}
          onSave={(models) => void saveCustomModels(group.groupId, models)}
        />
      ))}
      {signedIn ? (
        <GroupedRow
          icon="rectangle.portrait.and.arrow.right"
          title={m(msg`Sign out of ${{ label }}`)}
          tint={theme.danger}
          disabled={pending}
          onPress={() => void signOut()}
        />
      ) : null}
      {keyLeftBehind !== null && !signedIn ? (
        <>
          <TextBlock
            lines={[
              m(
                msg`Signed out. The API key N9 created on ${{ label }} still works until you delete it in the console.`,
              ),
            ]}
          />
          <GroupedRow
            icon="key"
            title={m(msg("Open API keys"))}
            chevron
            onPress={() => openUrl(keyLeftBehind)}
          />
        </>
      ) : null}
      {error === null ? null : <TextBlock lines={[error]} tone="danger" />}
    </GroupedSection>
  );
}

const COLLAPSED_MODEL_COUNT = 8;

function GatewayGroupModelRows(props: {
  readonly group: NoexpGroupStatus;
  readonly canManage: boolean;
  readonly pending: boolean;
  readonly onSave: (models: ReadonlyArray<string>) => void;
}) {
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const { group } = props;
  const models = group.models ?? [];
  const custom = group.customModels ?? [];
  const listed = models.filter((model) => !custom.includes(model));
  const shown = expanded ? listed : listed.slice(0, COLLAPSED_MODEL_COUNT);
  const customLabel = m(msg({ context: "model id added by the user" })`Custom`);

  return (
    <>
      <TextBlock title={group.label} lines={[shown.join("\n")]} />
      {listed.length > COLLAPSED_MODEL_COUNT ? (
        <ActionRow
          icon={expanded ? "chevron.up" : "chevron.down"}
          title={expanded ? m(msg("Show less")) : m(msg`Show all (${{ count: listed.length }})`)}
          onPress={() => setExpanded(!expanded)}
        />
      ) : null}
      {custom.map((model) =>
        props.canManage ? (
          <ConfirmRow
            key={model}
            icon="minus.circle"
            title={model}
            confirmTitle={m(msg`Remove ${{ model }}`)}
            detail={customLabel}
            destructive
            disabled={props.pending}
            onConfirm={() => props.onSave(custom.filter((id) => id !== model))}
          />
        ) : (
          <GroupedRow key={model} icon="cpu" title={model} detail={customLabel} />
        ),
      )}
    </>
  );
}

function GatewayBalanceRows(props: {
  readonly account: NoexpAccountStatus;
  readonly gateway: GatewayAccountId;
}) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const theme = useTheme();
  const { account } = props;
  const info = GATEWAY_ACCOUNTS[props.gateway];
  const label = info.label;
  const detail = [
    account.balance === null
      ? null
      : m(
          msg`Balance ${{ amount: formatGatewayAccountBalance(props.gateway, account.balance, locale) }}`,
        ),
    account.monthSpend === null
      ? null
      : m(
          msg`This month ${{ amount: formatGatewayAccountBalance(props.gateway, account.monthSpend, locale) }}`,
        ),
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
        onPress={() => openUrl(gatewayTopUpUrl(props.gateway, account.origin))}
      />
      {account.lowBalance ? (
        <TextBlock
          lines={[
            m(msg`Your ${{ label }} balance is low. Top up to keep using ${{ label }} models.`),
          ]}
          tone="danger"
        />
      ) : null}
    </>
  );
}
