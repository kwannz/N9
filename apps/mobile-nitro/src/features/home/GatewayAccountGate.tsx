import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  GATEWAY_ACCOUNTS,
  GATEWAY_SIGN_IN_REQUIRED,
  gatewayTopUpUrl,
  hasGatewayAccount,
  REQUIRED_GATEWAY_ACCOUNT,
} from "@n9tools/contracts";
import { msg } from "gt-i18n";
import type { ReactNode } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { openUrl } from "../../platform/native.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { workspaceConnections } from "../../state/threadList.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { ActionRow, Note, SettingsPage, TextBlock } from "../settings/controls.tsx";
import { type SettingsTarget, settingsTargetsAtom } from "../settings/EnvironmentPicker.tsx";
import { GatewayAccountSection } from "../settings/GatewayAccountSection.tsx";

/**
 * N9 needs a Berserk account on the environment in use: the one the list is filtered to, else
 * every connected one. Environments whose settings have not arrived never gate, so nothing flashes.
 */
export function GatewayAccountGate(props: { readonly children: ReactNode }) {
  const m = useMessages();
  const theme = useTheme();
  const targets = useAtomValue(settingsTargetsAtom);
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const savedEnvironmentId = useAtomValue(
    preferencesAtom,
    (prefs) => prefs.threadListFilters.environmentId,
  );
  // Matches the list's filter: a saved environment that is gone or turned off means all of them.
  const selectedEnvironmentId = environments.some(
    (environment) => environment.isEnabled && environment.environmentId === savedEnvironmentId,
  )
    ? savedEnvironmentId
    : null;
  const scope = targets.filter(
    (target) => selectedEnvironmentId === null || target.environmentId === selectedEnvironmentId,
  );
  const gated =
    GATEWAY_SIGN_IN_REQUIRED &&
    scope.length > 0 &&
    scope.every(
      (target) =>
        !hasGatewayAccount(
          REQUIRED_GATEWAY_ACCOUNT,
          target.serverConfig.settings.providerInstances,
        ),
    );
  if (!gated) return props.children;
  const label = GATEWAY_ACCOUNTS[REQUIRED_GATEWAY_ACCOUNT].label;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: "N9", brand: true }} />
      <SettingsPage>
        <View
          key="intro"
          layout={{
            alignItems: "center",
            gap: 12,
            paddingTop: 12,
            paddingLeft: 8,
            paddingRight: 8,
          }}
        >
          <ProviderIcon driver={REQUIRED_GATEWAY_ACCOUNT} size={48} />
          <Text
            fontSize={21}
            lineHeight={28}
            fontWeight="bold"
            color={theme.foreground}
            textAlign="center"
            numberOfLines={0}
          >
            {m(msg`Sign in to ${{ label }} to use N9`)}
          </Text>
          <Text
            fontSize={16}
            lineHeight={23}
            color={theme.muted}
            textAlign="center"
            numberOfLines={0}
          >
            {m(
              msg`N9 runs on your ${{ label }} account. Sign in or create a ${{ label }} account in your browser to continue.`,
            )}
          </Text>
        </View>
        {scope.map((target) => (
          <GateEnvironment
            key={target.environmentId}
            target={target}
            showLabel={scope.length > 1}
          />
        ))}
        <GroupedSection key="links">
          <ActionRow
            icon="person.badge.plus"
            title={m(msg`Create a ${{ label }} account`)}
            onPress={() => openUrl(gatewayTopUpUrl(REQUIRED_GATEWAY_ACCOUNT))}
          />
          <ActionRow
            icon="server.rack"
            title={m(msg("Switch environment"))}
            onPress={() => openAppLink({ kind: "settings", screen: { name: "Environments" } })}
          />
        </GroupedSection>
      </SettingsPage>
    </View>
  );
}

function GateEnvironment(props: { readonly target: SettingsTarget; readonly showLabel: boolean }) {
  const m = useMessages();
  const canManage = useEnvironmentScope(props.target.environmentId, AuthProvidersManageScope);
  const label = GATEWAY_ACCOUNTS[REQUIRED_GATEWAY_ACCOUNT].label;
  if (canManage) {
    const section = (
      <GatewayAccountSection target={props.target} gateway={REQUIRED_GATEWAY_ACCOUNT} accountOnly />
    );
    return props.showLabel ? (
      <View layout={{ gap: 8 }}>
        <Note>{props.target.label}</Note>
        {section}
      </View>
    ) : (
      section
    );
  }
  return (
    <GroupedSection title={props.target.label}>
      <TextBlock
        lines={[
          m(
            msg`This session can't sign in on ${{ environment: props.target.label }}. The environment owner must sign in to ${{ label }} first.`,
          ),
        ]}
      />
    </GroupedSection>
  );
}
