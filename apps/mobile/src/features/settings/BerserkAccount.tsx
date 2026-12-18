import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@n9tools/client-runtime/state/runtime";
import {
  GATEWAY_ACCOUNTS,
  gatewayTopUpUrl,
  type NoexpAccountStatus,
  REQUIRED_GATEWAY_ACCOUNT,
} from "@n9tools/contracts";
import { formatCurrency } from "@n9tools/shared/usageFormat";
import { T, useGT, useLocale, Var } from "gt-react-native";
import { useState } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { m } from "../../i18n/messages";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { GatewayAccountIcon, gatewayQuotaFraction, gatewaySignedIn } from "./NoexpAccountSection";
import { type SettingsTarget, useSettingsEnvironmentFilter } from "./settings-environment-filter";

const GATEWAY = REQUIRED_GATEWAY_ACCOUNT;

/** The first environment Settings targets that is signed in to the gateway. */
function useGatewayEnvironment(): SettingsTarget | null {
  const { selectedTargets } = useSettingsEnvironmentFilter();
  return (
    selectedTargets.find((target) =>
      gatewaySignedIn(GATEWAY, target.serverConfig.settings.providerInstances),
    ) ?? null
  );
}

function useGatewayStatus(environment: SettingsTarget) {
  const environmentId = environment.environmentId;
  const canManage = useAtomValue(serverEnvironment.noexpLogin.permissionAtom(environmentId));
  const status = useEnvironmentQuery(
    canManage
      ? serverEnvironment.noexpStatus({ environmentId, input: { gateway: GATEWAY } })
      : null,
  );
  return { canManage, status, account: status.data?.account ?? null };
}

/** The signed-in account and its balance, first in the Settings list. */
export function GatewayUserRow() {
  const environment = useGatewayEnvironment();
  return environment ? (
    <GatewayUserRowFor key={environment.environmentId} environment={environment} />
  ) : null;
}

function GatewayUserRowFor(props: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const locale = useLocale();
  const { canManage, status, account } = useGatewayStatus(props.environment);
  if (!canManage) return null;
  const loading = status.data === null && status.error === null;
  const balance = account?.balance ?? null;
  return (
    <SettingsSection>
      <SettingsRow
        leading={<GatewayAccountIcon gateway={GATEWAY} size={22} />}
        label={account?.email ?? GATEWAY_ACCOUNTS[GATEWAY].label}
        // An ellipsis holds the amount's place while the status loads.
        value={
          loading
            ? "…"
            : balance === null
              ? undefined
              : formatCurrency(balance, GATEWAY_ACCOUNTS[GATEWAY].currency, locale)
        }
        valuePosition="trailing"
        meta={
          loading || balance !== null ? (
            <View className="gap-1">
              <QuotaBar
                fraction={balance === null ? 0 : gatewayQuotaFraction(balance)}
                low={account?.lowBalance === true}
              />
              {account?.lowBalance ? (
                <Text textRole="caption" className="text-warning-foreground">
                  {gt`Low balance`}
                </Text>
              ) : null}
            </View>
          ) : undefined
        }
        target="SettingsBerserkAccount"
      />
    </SettingsSection>
  );
}

function QuotaBar(props: { readonly fraction: number; readonly low: boolean }) {
  return (
    <View className="h-1 flex-row overflow-hidden rounded-full bg-subtle">
      <View
        className={
          props.low
            ? "h-full rounded-full bg-warning-foreground"
            : "h-full rounded-full bg-foreground"
        }
        style={{ flex: props.fraction }}
      />
      <View style={{ flex: 1 - props.fraction }} />
    </View>
  );
}

/** The account panel the user row opens: balance, spend, top-up and sign-out. */
export function SettingsBerserkAccountRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environment = useGatewayEnvironment();
  const label = GATEWAY_ACCOUNTS[GATEWAY].label;
  return (
    <SettingsScreen title={gt`${{ label }} account`}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {environment ? (
          <GatewayAccountPanel key={environment.environmentId} environment={environment} />
        ) : (
          <SettingsSection>
            <Text textRole="footnote" className="p-4 text-foreground-muted">
              {gt`You're not signed in to ${{ label }}.`}
            </Text>
            <SettingsRow
              icon="gearshape"
              label={gt`Account settings`}
              target="SettingsProviderAccounts"
            />
          </SettingsSection>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function GatewayAccountPanel(props: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const locale = useLocale();
  const info = GATEWAY_ACCOUNTS[GATEWAY];
  const label = info.label;
  const environmentId = props.environment.environmentId;
  const { canManage, status, account } = useGatewayStatus(props.environment);
  const logout = useAtomCommand(serverEnvironment.noexpLogout, {
    reportFailure: false,
    reportDefect: false,
  });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signOut() {
    setPending(true);
    setError(null);
    const result = await logout({ environmentId, input: { gateway: GATEWAY } });
    setPending(false);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(
      failure instanceof Error
        ? (errorDisplayMessage(failure, m) ?? failure.message)
        : gt`Couldn’t sign out of ${{ label }}. Try again.`,
    );
  }

  if (!canManage) {
    return (
      <SettingsSection>
        <Text textRole="footnote" className="p-4 text-foreground-muted">
          {gt`This session can't manage the ${{ label }} account on ${{ environment: props.environment.label }}.`}
        </Text>
      </SettingsSection>
    );
  }

  return (
    <>
      <SettingsSection>
        <View className="gap-3 p-4">
          <View className="flex-row items-center gap-3">
            <GatewayAccountIcon gateway={GATEWAY} size={28} />
            <Text textRole="body" className="min-w-0 flex-1 text-foreground" numberOfLines={1}>
              {account?.email ?? label}
            </Text>
          </View>
          {account === null ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {status.error ?? gt`Loading…`}
            </Text>
          ) : (
            <AccountSummary account={account} locale={locale} />
          )}
          <Button
            label={gt`Top up`}
            tone="contrast"
            onPress={() => void tryOpenExternalUrl(gatewayTopUpUrl(GATEWAY, account?.origin))}
          />
        </View>
      </SettingsSection>
      {account && account.groups.length > 0 ? (
        <SettingsSection title={gt`This month by group`}>
          {account.groups.map((group) => (
            <View key={group.groupId} className="bg-grouped-card">
              <ListRowLayout
                label={group.label}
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
            </View>
          ))}
        </SettingsSection>
      ) : null}
      <SettingsSection>
        <SettingsRow icon="chart.bar.xaxis" label={gt`Usage`} target="SettingsUsage" />
        <SettingsRow
          icon="gearshape"
          label={gt`Account settings`}
          target="SettingsProviderAccounts"
        />
        <ListActionRow
          icon="arrow.clockwise"
          label={gt`Refresh`}
          loading={status.isPending}
          meta={
            account ? (
              <Text textRole="footnote" className="text-foreground-muted">
                <T>
                  Updated{" "}
                  <Var>
                    <RelativeTime timestamp={account.fetchedAt} />
                  </Var>{" "}
                  ago
                </T>
              </Text>
            ) : undefined
          }
          onPress={status.refresh}
        />
        <ListActionRow
          icon="person.fill.xmark"
          label={gt`Sign out of ${{ label }}`}
          tone="danger"
          loading={pending}
          onPress={() => void signOut()}
        />
      </SettingsSection>
      {error ? (
        <Text accessibilityRole="alert" textRole="footnote" className="text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </>
  );
}

function AccountSummary(props: { readonly account: NoexpAccountStatus; readonly locale: string }) {
  const gt = useGT();
  const { account, locale } = props;
  const label = GATEWAY_ACCOUNTS[GATEWAY].label;
  const spend = [
    account.todaySpend === undefined
      ? null
      : gt`Today ${{ amount: formatCurrency(account.todaySpend, GATEWAY_ACCOUNTS[GATEWAY].currency, locale) }}`,
    account.monthSpend === null
      ? null
      : gt`This month ${{ amount: formatCurrency(account.monthSpend, GATEWAY_ACCOUNTS[GATEWAY].currency, locale) }}`,
  ]
    .filter((part) => part !== null)
    .join(" · ");
  return (
    <View className="gap-2">
      {account.balance === null ? null : (
        <>
          <Text
            textRole="display"
            className={
              account.lowBalance
                ? "font-n9-semibold text-warning-foreground"
                : "font-n9-semibold text-foreground"
            }
          >
            {formatCurrency(account.balance, GATEWAY_ACCOUNTS[GATEWAY].currency, locale)}
          </Text>
          <QuotaBar fraction={gatewayQuotaFraction(account.balance)} low={account.lowBalance} />
        </>
      )}
      {spend ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {spend}
        </Text>
      ) : null}
      {account.lowBalance ? (
        <Text textRole="footnote" className="text-warning-foreground">
          {gt`Your ${{ label }} balance is low. Top up to keep using ${{ label }} models.`}
        </Text>
      ) : null}
    </View>
  );
}
