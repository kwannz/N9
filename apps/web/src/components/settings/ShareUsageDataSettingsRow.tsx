import { useGT } from "gt-react";

import { firstManagedDenial } from "~/state/managedPolicy";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsRow } from "./settingsLayout";
import { environmentMayShareUsageData, useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function ShareUsageDataSettingsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { connectedEnvironments } = useSettingsScope();
  const gt = useGT();
  if (!connectedEnvironments.some(environmentMayShareUsageData)) return null;
  const telemetryDenial = firstManagedDenial(
    connectedEnvironments.map((environment) => environment.serverConfig?.managedPolicy),
    (policy) =>
      policy?.limits?.telemetry === false
        ? gt`${{ organization: policy.organization }}'s policy does not allow sharing usage data.`
        : undefined,
  );
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("share-usage-data")}
      settingKeys={["productAnalyticsEnabled"]}
      // The policy can only turn analytics off, so turning the setting off stays allowed.
      managed={settings.productAnalyticsEnabled ? undefined : telemetryDenial}
      description={gt`Sends usage data to your Berserk gateway, linked to your account: version, OS, feature names, durations, error kinds and request ids. Never prompts, replies, code, file paths, repository names or commands.`}
      control={
        <ScopedSwitch
          settingKeys={["productAnalyticsEnabled"]}
          checked={settings.productAnalyticsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ productAnalyticsEnabled: Boolean(checked) })
          }
          aria-label={gt`Share usage data`}
        />
      }
    />
  );
}
