// 职责：Nitro 设置里的 Berserk 账号行与账号页：余额数字、充值、用量、刷新与退出，退出后提示 N9 创建的 API 密钥仍然有效。
// 边界：只读 gatewayStatus、调用 gatewayLogout；网关调用全在服务端。
// 不变量：余额只显示一个数字（formatGatewayBalance），不显示币种、花费或配额条。
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@n9tools/client-runtime/state/runtime";
import { relativeTime } from "@n9tools/client-runtime/state/thread-list";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  formatGatewayBalance,
  GATEWAY_ACCOUNTS,
  gatewayKeysUrl,
  gatewaySiteUrl,
  gatewayTopUpUrl,
  type GatewayAccountStatus,
  type GatewayStatusResult,
  REQUIRED_GATEWAY_ACCOUNT,
} from "@n9tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useNavigation, type StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { Note, SettingsPage, TextBlock } from "./controls.tsx";
import { type SettingsTarget, useSettingsTarget } from "./EnvironmentPicker.tsx";
import { gatewaySignedIn } from "./NoexpAccountSection.tsx";

const GATEWAY = REQUIRED_GATEWAY_ACCOUNT;
const NO_STATUS = Atom.make(AsyncResult.initial<GatewayStatusResult>());

/** The environment single-target pages edit when it is signed in, else the first one that is. */
function useGatewayTarget(): SettingsTarget | null {
  const { targets, target } = useSettingsTarget();
  const signedIn = (entry: SettingsTarget) =>
    gatewaySignedIn(GATEWAY, entry.serverConfig.settings.providerInstances);
  return target !== null && signedIn(target) ? target : (targets.find(signedIn) ?? null);
}

function useGatewayStatus(target: SettingsTarget) {
  const environmentId = target.environmentId;
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const statusAtom = canManage
    ? serverEnvironment.gatewayStatus({ environmentId, input: { gateway: GATEWAY } })
    : NO_STATUS;
  const status = useAtomValue(statusAtom);
  return {
    canManage,
    account: AsyncResult.getOrElse(status, () => null)?.account ?? null,
    failed: status._tag === "Failure",
    loading: status._tag === "Initial",
    waiting: status.waiting,
    refresh: () => appAtomRegistry.refresh(statusAtom),
  };
}

/** The signed-in account and its balance, first in the Settings list. */
export function GatewayUserRow(props: {
  readonly selected: boolean;
  readonly onPress: () => void;
}) {
  const target = useGatewayTarget();
  return target === null ? null : (
    <GatewayUserRowFor key={target.environmentId} target={target} {...props} />
  );
}

function GatewayUserRowFor(props: {
  readonly target: SettingsTarget;
  readonly selected: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const { canManage, account, loading } = useGatewayStatus(props.target);
  if (!canManage) return null;
  const balance = account?.balance ?? null;
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16 }}>
      <GroupedSection>
        <Pressable onPress={props.onPress}>
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 14,
              minHeight: 56,
              paddingLeft: 18,
              paddingRight: 18,
              paddingTop: 10,
              paddingBottom: 10,
            }}
            style={props.selected ? { background: theme.splitSelection } : undefined}
          >
            <ProviderIcon driver={GATEWAY} size={22} />
            <View layout={{ flex: 1 }}>
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Text
                  fontSize={17}
                  color={theme.foreground}
                  numberOfLines={1}
                  iosRenderer="core-text"
                  layout={{ flex: 1 }}
                >
                  {account?.email ?? GATEWAY_ACCOUNTS[GATEWAY].label}
                </Text>
                {loading ? (
                  // An ellipsis holds the amount's place while the status loads.
                  <Text fontSize={16} color={theme.tertiary}>
                    …
                  </Text>
                ) : balance === null ? null : (
                  <Text fontSize={16} color={theme.muted}>
                    {formatGatewayBalance(balance)}
                  </Text>
                )}
              </View>
            </View>
            <Icon name="chevron.right" size={14} color={theme.chevron} />
          </View>
        </Pressable>
      </GroupedSection>
    </View>
  );
}

/** The account panel the user row opens: the balance number, top-up, usage and sign-out. */
export function BerserkAccountScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const target = useGatewayTarget();
  const label = GATEWAY_ACCOUNTS[GATEWAY].label;
  const [signedOut, setSignedOut] = useState<{
    readonly environmentId: EnvironmentId;
    readonly keysUrl: string;
  } | null>(null);
  // Signing out unmounts the panel, so the notice lives here. It goes once that environment is
  // signed in again; until then the page may be showing another environment's account.
  const keyLeftBehind =
    signedOut === null || signedOut.environmentId === target?.environmentId
      ? null
      : signedOut.keysUrl;
  const keyNotice =
    keyLeftBehind === null ? null : (
      <GroupedSection>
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
      </GroupedSection>
    );
  return (
    <SettingsPage>
      {target === null ? (
        <>
          <Note>{m(msg`You're not signed in to ${{ label }}.`)}</Note>
          {keyNotice}
          <GroupedSection>
            <GroupedRow
              icon="gearshape"
              title={m(msg("Account settings"))}
              chevron
              onPress={() => navigation.push("Providers", undefined)}
            />
            {/* Sign-up runs on the gateway's own page; the new account then signs in from Account settings. */}
            <GroupedRow
              icon="person.badge.plus"
              title={m(msg("Create an account"))}
              chevron
              onPress={() => openUrl(gatewaySiteUrl(GATEWAY, "/register"))}
            />
          </GroupedSection>
        </>
      ) : (
        <>
          {keyNotice}
          <GatewayAccountPanel
            key={target.environmentId}
            target={target}
            onSignedOut={(keysUrl) =>
              setSignedOut(
                keysUrl === null ? null : { environmentId: target.environmentId, keysUrl },
              )
            }
          />
        </>
      )}
    </SettingsPage>
  );
}

function GatewayAccountPanel(props: {
  readonly target: SettingsTarget;
  /** The key page to clean up on, or null when the sign-in was a pasted key and N9 created none. */
  readonly onSignedOut: (keysUrl: string | null) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const now = useNowMinuteMs();
  const info = GATEWAY_ACCOUNTS[GATEWAY];
  const label = info.label;
  const { environmentId } = props.target;
  const { canManage, account, failed, waiting, refresh } = useGatewayStatus(props.target);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signOut = async () => {
    setPending(true);
    setError(null);
    // Read before signing out: the account's address goes with it.
    const keysUrl = account?.email === undefined ? null : gatewayKeysUrl(GATEWAY, account.origin);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.gatewayLogout,
      { environmentId, input: { gateway: GATEWAY } },
      { reportFailure: false, reportDefect: false },
    );
    setPending(false);
    if (result._tag === "Success") {
      props.onSignedOut(keysUrl);
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(
      failure instanceof Error
        ? (errorDisplayMessage(failure, m) ?? failure.message)
        : m(msg`Couldn’t sign out of ${{ label }}. Try again.`),
    );
  };

  if (!canManage) {
    return (
      <Note>
        {m(
          msg`This session can't manage the ${{ label }} account on ${{ environment: props.target.label }}.`,
        )}
      </Note>
    );
  }

  return (
    <>
      <GroupedSection>
        <View
          layout={{
            gap: 12,
            paddingLeft: 18,
            paddingRight: 18,
            paddingTop: 16,
            paddingBottom: 16,
          }}
        >
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <ProviderIcon driver={GATEWAY} size={28} />
            <Text
              fontSize={17}
              color={theme.foreground}
              numberOfLines={1}
              iosRenderer="core-text"
              layout={{ flex: 1 }}
            >
              {account?.email ?? label}
            </Text>
          </View>
          {account === null ? (
            <Text fontSize={14} color={theme.secondary}>
              {failed ? m(msg("Couldn’t load the account.")) : m(msg("Loading…"))}
            </Text>
          ) : (
            <AccountSummary account={account} />
          )}
          <Button
            label={m(msg("Top up"))}
            tone="contrast"
            onPress={() => openUrl(gatewayTopUpUrl(GATEWAY, account?.origin))}
          />
        </View>
      </GroupedSection>
      <GroupedSection>
        <GroupedRow
          icon="chart.bar.xaxis"
          title={m(msg("Usage"))}
          chevron
          onPress={() => navigation.push("OverflowUsage", undefined)}
        />
        <GroupedRow
          icon="gearshape"
          title={m(msg("Account settings"))}
          chevron
          onPress={() => navigation.push("Providers", undefined)}
        />
        <GroupedRow
          icon="arrow.clockwise"
          title={m(msg("Refresh"))}
          {...(account === null
            ? {}
            : {
                subtitle: m(msg`Updated ${{ time: relativeTime(account.fetchedAt, now, m) }} ago`),
              })}
          disabled={waiting}
          onPress={refresh}
        />
        <GroupedRow
          icon="rectangle.portrait.and.arrow.right"
          title={m(msg`Sign out of ${{ label }}`)}
          tint={theme.danger}
          disabled={pending}
          onPress={() => void signOut()}
        />
        {error === null ? null : <TextBlock lines={[error]} tone="danger" />}
      </GroupedSection>
    </>
  );
}

function AccountSummary(props: { readonly account: GatewayAccountStatus }) {
  const theme = useTheme();
  const { account } = props;
  return account.balance === null ? null : (
    <Text fontSize={34} fontWeight="semibold" color={theme.foreground}>
      {formatGatewayBalance(account.balance)}
    </Text>
  );
}
