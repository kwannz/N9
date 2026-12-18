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
  GATEWAY_ACCOUNTS,
  gatewayTopUpUrl,
  type NoexpAccountStatus,
  type NoexpStatusResult,
  REQUIRED_GATEWAY_ACCOUNT,
} from "@n9tools/contracts";
import { formatCurrency } from "@n9tools/shared/usageFormat";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useNavigation, type StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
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
import { gatewayQuotaFraction, gatewaySignedIn } from "./NoexpAccountSection.tsx";

const GATEWAY = REQUIRED_GATEWAY_ACCOUNT;
const NO_STATUS = Atom.make(AsyncResult.initial<NoexpStatusResult>());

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
    ? serverEnvironment.noexpStatus({ environmentId, input: { gateway: GATEWAY } })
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
  const m = useMessages();
  const theme = useTheme();
  const locale = useFormattingLocale();
  const { canManage, account, loading } = useGatewayStatus(props.target);
  if (!canManage) return null;
  const balance = account?.balance ?? null;
  const low = account?.lowBalance === true;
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
            <View layout={{ flex: 1, gap: 6 }}>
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
                  <Text fontSize={16} color={low ? theme.warningForeground : theme.muted}>
                    {formatCurrency(balance, GATEWAY_ACCOUNTS[GATEWAY].currency, locale)}
                  </Text>
                )}
              </View>
              {loading || balance !== null ? (
                <QuotaBar
                  fraction={balance === null ? 0 : gatewayQuotaFraction(balance)}
                  low={low}
                />
              ) : null}
              {low ? (
                <Text fontSize={13} color={theme.warningForeground}>
                  {m(msg("Low balance"))}
                </Text>
              ) : null}
            </View>
            <Icon name="chevron.right" size={14} color={theme.chevron} />
          </View>
        </Pressable>
      </GroupedSection>
    </View>
  );
}

function QuotaBar(props: { readonly fraction: number; readonly low: boolean }) {
  const theme = useTheme();
  return (
    <View
      layout={{ height: 4, flexDirection: "row", overflow: "hidden" }}
      style={{ background: theme.subtle, cornerRadius: 2 }}
    >
      <View
        layout={{ flex: props.fraction }}
        style={{
          background: props.low ? theme.warningForeground : theme.foreground,
          cornerRadius: 2,
        }}
      />
      <View layout={{ flex: 1 - props.fraction }} />
    </View>
  );
}

/** The account panel the user row opens: balance, spend, top-up, usage and sign-out. */
export function BerserkAccountScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const target = useGatewayTarget();
  return (
    <SettingsPage>
      {target === null ? (
        <>
          <Note>
            {m(msg`You're not signed in to ${{ label: GATEWAY_ACCOUNTS[GATEWAY].label }}.`)}
          </Note>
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
              onPress={() => openUrl(`${GATEWAY_ACCOUNTS[GATEWAY].origin}/register`)}
            />
          </GroupedSection>
        </>
      ) : (
        <GatewayAccountPanel key={target.environmentId} target={target} />
      )}
    </SettingsPage>
  );
}

function GatewayAccountPanel(props: { readonly target: SettingsTarget }) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const now = useNowMinuteMs();
  const locale = useFormattingLocale();
  const info = GATEWAY_ACCOUNTS[GATEWAY];
  const label = info.label;
  const { environmentId } = props.target;
  const { canManage, account, failed, waiting, refresh } = useGatewayStatus(props.target);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signOut = async () => {
    setPending(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.noexpLogout,
      { environmentId, input: { gateway: GATEWAY } },
      { reportFailure: false, reportDefect: false },
    );
    setPending(false);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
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
      {account !== null && account.groups.length > 0 ? (
        <GroupedSection title={m(msg("This month by group"))}>
          {account.groups.map((group) => (
            <GroupedRow
              key={group.groupId}
              title={group.label}
              {...(group.monthSpend === null
                ? {}
                : {
                    detail: formatCurrency(
                      group.monthSpend,
                      GATEWAY_ACCOUNTS[GATEWAY].currency,
                      locale,
                    ),
                  })}
            />
          ))}
        </GroupedSection>
      ) : null}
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

function AccountSummary(props: { readonly account: NoexpAccountStatus }) {
  const m = useMessages();
  const theme = useTheme();
  const locale = useFormattingLocale();
  const { account } = props;
  const label = GATEWAY_ACCOUNTS[GATEWAY].label;
  const spend = [
    account.todaySpend === undefined
      ? null
      : m(
          msg`Today ${{ amount: formatCurrency(account.todaySpend, GATEWAY_ACCOUNTS[GATEWAY].currency, locale) }}`,
        ),
    account.monthSpend === null
      ? null
      : m(
          msg`This month ${{ amount: formatCurrency(account.monthSpend, GATEWAY_ACCOUNTS[GATEWAY].currency, locale) }}`,
        ),
  ]
    .filter((part) => part !== null)
    .join(" · ");
  return (
    <View layout={{ gap: 8 }}>
      {account.balance === null ? null : (
        <>
          <Text
            fontSize={34}
            fontWeight="semibold"
            color={account.lowBalance ? theme.warningForeground : theme.foreground}
          >
            {formatCurrency(account.balance, GATEWAY_ACCOUNTS[GATEWAY].currency, locale)}
          </Text>
          <QuotaBar fraction={gatewayQuotaFraction(account.balance)} low={account.lowBalance} />
        </>
      )}
      {spend === "" ? null : (
        <Text fontSize={14} color={theme.secondary}>
          {spend}
        </Text>
      )}
      {account.lowBalance ? (
        <Text fontSize={14} color={theme.warningForeground} numberOfLines={0}>
          {m(msg`Your ${{ label }} balance is low. Top up to keep using ${{ label }} models.`)}
        </Text>
      ) : null}
    </View>
  );
}
