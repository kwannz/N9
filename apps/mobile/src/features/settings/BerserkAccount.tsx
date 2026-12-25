// 职责：设置首行的 Berserk 账号行与账号页：余额数字、充值、用量、刷新与退出（退出后提示 N9 创建的密钥仍有效）。
// 边界：只读 gatewayStatus、调用 gatewayLogout；网关调用全在服务端。
// 不变量：余额只显示一个数字（formatGatewayBalance），不显示币种、花费或配额条。
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@n9tools/client-runtime/state/runtime";
import {
  formatGatewayBalance,
  GATEWAY_ACCOUNTS,
  gatewayKeysUrl,
  gatewayTopUpUrl,
  type GatewayAccountStatus,
  REQUIRED_GATEWAY_ACCOUNT,
} from "@n9tools/contracts";
import { T, useGT, Var } from "gt-react-native";
import { useState } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { m } from "../../i18n/messages";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { GatewayAccountIcon, gatewaySignedIn } from "./NoexpAccountSection";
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
  const canManage = useAtomValue(serverEnvironment.gatewayLogin.permissionAtom(environmentId));
  const status = useEnvironmentQuery(
    canManage
      ? serverEnvironment.gatewayStatus({ environmentId, input: { gateway: GATEWAY } })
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
  const { canManage, status, account } = useGatewayStatus(props.environment);
  if (!canManage) return null;
  const loading = status.data === null && status.error === null;
  const balance = account?.balance ?? null;
  return (
    <SettingsSection>
      <SettingsRow
        leading={<GatewayAccountIcon gateway={GATEWAY} size={22} />}
        label={account?.email ?? GATEWAY_ACCOUNTS[GATEWAY].label}
        // An ellipsis holds the number's place while the status loads.
        value={loading ? "…" : balance === null ? undefined : formatGatewayBalance(balance)}
        valuePosition="trailing"
        target="SettingsBerserkAccount"
      />
    </SettingsSection>
  );
}

/** The account panel the user row opens: the balance number, top-up and sign-out. */
export function SettingsBerserkAccountRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environment = useGatewayEnvironment();
  const label = GATEWAY_ACCOUNTS[GATEWAY].label;
  // Kept here: signing out unmounts the panel that knew the account's address.
  const [keyLeftBehind, setKeyLeftBehind] = useState<string | null>(null);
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
          <GatewayAccountPanel
            key={environment.environmentId}
            environment={environment}
            onSignedOut={setKeyLeftBehind}
          />
        ) : (
          <SettingsSection>
            <Text textRole="footnote" className="p-4 text-foreground-muted">
              {keyLeftBehind === null
                ? gt`You're not signed in to ${{ label }}.`
                : gt`Signed out. The API key N9 created on ${{ label }} still works until you delete it in the console.`}
            </Text>
            {keyLeftBehind === null ? null : (
              <ListActionRow
                icon="globe"
                label={gt`Open API keys`}
                onPress={() => void tryOpenExternalUrl(keyLeftBehind)}
              />
            )}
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

function GatewayAccountPanel(props: {
  readonly environment: SettingsTarget;
  /** The key page to clean up on; null after a pasted key, which N9 did not create. */
  readonly onSignedOut: (keysUrl: string | null) => void;
}) {
  const gt = useGT();
  const info = GATEWAY_ACCOUNTS[GATEWAY];
  const label = info.label;
  const environmentId = props.environment.environmentId;
  const { canManage, status, account } = useGatewayStatus(props.environment);
  const logout = useAtomCommand(serverEnvironment.gatewayLogout, {
    reportFailure: false,
    reportDefect: false,
  });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signOut() {
    setPending(true);
    setError(null);
    // Signing out leaves the key N9 created for an account (it has an email) valid on the gateway.
    const keysUrl = account?.email === undefined ? null : gatewayKeysUrl(GATEWAY, account.origin);
    const result = await logout({ environmentId, input: { gateway: GATEWAY } });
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
            <AccountSummary account={account} />
          )}
          <Button
            label={gt`Top up`}
            tone="contrast"
            onPress={() => void tryOpenExternalUrl(gatewayTopUpUrl(GATEWAY, account?.origin))}
          />
        </View>
      </SettingsSection>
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

function AccountSummary(props: { readonly account: GatewayAccountStatus }) {
  const { account } = props;
  return account.balance === null ? null : (
    <Text textRole="display" className="font-n9-semibold text-foreground">
      {formatGatewayBalance(account.balance)}
    </Text>
  );
}
