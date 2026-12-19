import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  GATEWAY_ACCOUNTS,
  GATEWAY_SIGN_IN_REQUIRED,
  gatewayTopUpUrl,
  hasGatewayAccount,
  REQUIRED_GATEWAY_ACCOUNT,
} from "@n9tools/contracts";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { GatewayAccountIcon, GatewayAccountSection } from "../settings/GatewayAccountSection";
import type { SettingsTarget } from "../settings/settings-environment-filter";

/**
 * N9 needs a Berserk account on the environment in use: the one the list is filtered to, else
 * every connected one. Environments whose settings have not arrived never gate, so nothing flashes.
 */
export function GatewayAccountGate(props: {
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly onOpenEnvironments: () => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { environments } = useEnvironments();
  const scope = environments.filter(
    (entry): entry is SettingsTarget =>
      entry.connection.phase === "connected" &&
      entry.serverConfig !== null &&
      (props.selectedEnvironmentId === null || entry.environmentId === props.selectedEnvironmentId),
  );
  const gated =
    GATEWAY_SIGN_IN_REQUIRED &&
    scope.length > 0 &&
    scope.every(
      (entry) =>
        !hasGatewayAccount(REQUIRED_GATEWAY_ACCOUNT, entry.serverConfig.settings.providerInstances),
    );
  if (!gated) return props.children;
  const label = GATEWAY_ACCOUNTS[REQUIRED_GATEWAY_ACCOUNT].label;
  return (
    <ScreenScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="px-5 pt-6"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
    >
      <View className="w-full max-w-[430px] gap-6 self-center">
        <View className="items-center gap-3">
          <GatewayAccountIcon gateway={REQUIRED_GATEWAY_ACCOUNT} size={48} />
          <Text textRole="title" className="text-center font-n9-semibold text-foreground">
            {gt`Sign in to ${{ label }} to use N9`}
          </Text>
          <Text textRole="body" className="text-center text-foreground-muted">
            {gt`N9 runs on your ${{ label }} account. Sign in or create a ${{ label }} account in your browser to continue.`}
          </Text>
        </View>
        {scope.map((environment) => (
          <GateEnvironment
            key={environment.environmentId}
            environment={environment}
            showLabel={scope.length > 1}
          />
        ))}
        <View className="gap-3">
          <Button
            label={gt`Create a ${{ label }} account`}
            tone="text"
            onPress={() => void tryOpenExternalUrl(gatewayTopUpUrl(REQUIRED_GATEWAY_ACCOUNT))}
          />
          <Button label={gt`Switch environment`} tone="text" onPress={props.onOpenEnvironments} />
        </View>
      </View>
    </ScreenScrollView>
  );
}

function GateEnvironment(props: {
  readonly environment: SettingsTarget;
  readonly showLabel: boolean;
}) {
  const gt = useGT();
  const { environment } = props;
  const canManage = useAtomValue(
    serverEnvironment.gatewayLogin.permissionAtom(environment.environmentId),
  );
  const label = GATEWAY_ACCOUNTS[REQUIRED_GATEWAY_ACCOUNT].label;
  return (
    <ListSection {...(props.showLabel ? { title: environment.label } : {})}>
      {canManage ? (
        <GatewayAccountSection
          environment={environment}
          gateway={REQUIRED_GATEWAY_ACCOUNT}
          accountOnly
        />
      ) : (
        <Text textRole="footnote" className="p-4 text-foreground-muted">
          {gt`This session can't sign in on ${{ environment: environment.label }}. The environment owner must sign in to ${{ label }} first.`}
        </Text>
      )}
    </ListSection>
  );
}
