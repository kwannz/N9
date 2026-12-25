import { useGT } from "gt-react";

import { firstManagedDenial } from "~/state/managedPolicy";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function ShareUsageDataSettingsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { connectedEnvironments } = useSettingsScope();
  const gt = useGT();
  const hasProductAnalytics = connectedEnvironments.some(
    (environment) => environment.serverConfig?.environment.capabilities.productAnalytics === true,
  );
  if (!hasProductAnalytics) return null;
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
      description={gt`Help improve N9 by sending anonymous usage events: which features and providers you use, app version and OS. Never includes prompts, code, file paths or repository names.`}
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
