import { errorDisplayMessage } from "@t4tools/client-runtime/errors";
import {
  deriveLocalAgentRows,
  deriveProviderInstanceToggles,
} from "@t4tools/client-runtime/state/local-agents";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t4tools/client-runtime/state/runtime";
import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
  ServerProvider,
} from "@t4tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { AppText as Text } from "../../components/ui/AppText";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { m } from "../../i18n/messages";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { SettingsTarget } from "./settings-environment-filter";

/** Saves one provider instance; `pending` names the write in flight so rows can wait for it. */
function useUpsertProviderInstance(environment: SettingsTarget) {
  const gt = useGT();
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const [pending, setPending] = useState<string | null>(null);
  const upsert = async (instanceId: ProviderInstanceId, instance: ProviderInstanceConfig) => {
    setPending(instanceId);
    const result = await mutate({
      environmentId: environment.environmentId,
      input: { patch: {}, providerInstanceMutation: { operation: "upsert", instanceId, instance } },
    });
    setPending(null);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    Dialog.alert(
      gt`Could not update provider instance`,
      failure instanceof Error
        ? (errorDisplayMessage(failure, m) ?? failure.message)
        : gt`The settings update failed.`,
    );
  };
  return { pending, upsert };
}

/** Agent CLIs found on the environment's PATH that are still off; the switch turns one on. */
export function LocalAgentsDetected({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const detected = useEnvironmentQuery(
    serverEnvironment.detectLocalAgents({ environmentId: environment.environmentId, input: {} }),
  );
  const { pending, upsert } = useUpsertProviderInstance(environment);
  // Agents already on are listed with their instances, where the switch turns them off.
  const rows = deriveLocalAgentRows(
    detected.data?.agents ?? [],
    environment.serverConfig.settings.providerInstances,
    environment.serverConfig.managedPolicy,
  ).filter((row) => !row.on);
  if (rows.length === 0) return null;
  return (
    <View className="gap-1 border-b border-separator p-4">
      <Text className="text-xs font-t4-medium text-foreground-muted">
        {gt`Found on ${{ environment: environment.label }}`}
      </Text>
      {rows.map((row) => (
        <ListToggleRow
          key={row.entry.command}
          label={row.entry.label}
          description={row.path}
          value={false}
          disabled={pending !== null}
          onValueChange={() => void upsert(row.action.instanceId, row.action.instance)}
        />
      ))}
    </View>
  );
}

/** Every listed provider instance with its on/off switch, as in web Settings. */
export function ProviderInstanceSwitches({
  environment,
  providers,
}: {
  readonly environment: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const gt = useGT();
  const { pending, upsert } = useUpsertProviderInstance(environment);
  const toggles = deriveProviderInstanceToggles(
    providers,
    environment.serverConfig.settings.providerInstances,
    environment.serverConfig.managedPolicy,
  );
  if (toggles.length === 0) return null;
  return (
    <View className="gap-1 border-b border-separator p-4">
      <Text className="text-xs font-t4-medium text-foreground-muted">{gt`Provider instances`}</Text>
      {toggles.map((toggle) => (
        <ListToggleRow
          key={toggle.instanceId}
          label={toggle.label}
          {...(toggle.locked ? { description: gt`Managed by your organization` } : {})}
          value={toggle.on}
          disabled={toggle.locked || pending !== null}
          onValueChange={() => void upsert(toggle.instanceId, toggle.flipped)}
        />
      ))}
    </View>
  );
}
