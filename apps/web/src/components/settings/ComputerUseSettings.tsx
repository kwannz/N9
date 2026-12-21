// 职责：设备设置页里的 agent computer use 开关，以及每个环境自身的可用性与权限状态。
// 边界：环境级设置，不提供项目覆盖；状态与授权窗口都属于服务端所在机器，不是当前客户端。
// 不变量：状态只在挂载、窗口重新获得焦点和授权请求后读取，不轮询；没有写权限时不显示授权按钮。
import { useAtomValue } from "@effect/atom-react";
import { describeComputerUseSetup } from "@n9tools/client-runtime/state/server";
import {
  type ComputerUsePermissionId,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
} from "@n9tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import { isElectron } from "../../env";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function ComputerUseSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const { connectedEnvironments } = useSettingsScope();
  const enabled = useScopedSettings((settings) => settings.enableAgentComputerUse);
  const updateSettings = useUpdateScopedSettings();
  const enabledEnvironments = connectedEnvironments.filter(
    (environment) => environment.serverConfig?.settings.enableAgentComputerUse === true,
  );

  return (
    <SettingsSection id="computer-use" title={gt`Computer use`}>
      <SettingsRow
        {...searchableSetting("agent-computer-use")}
        serverScoped
        settingKeys={["enableAgentComputerUse"]}
        description={gt`Agents in full-access threads can read and control apps on the computer that runs this environment, including anything signed in there. Applies when the agent session next starts.`}
        status={
          enabledEnvironments.length === 0 ? null : (
            <div className="space-y-2">
              {enabledEnvironments.map(({ environmentId, label }) => (
                <ComputerUseStatusLine
                  key={environmentId}
                  environmentId={environmentId}
                  label={label}
                  showLabel={connectedEnvironments.length > 1}
                />
              ))}
            </div>
          )
        }
        resetAction={
          enabled !== DEFAULT_SERVER_SETTINGS.enableAgentComputerUse ? (
            <SettingResetButton
              ariaLabel={gt`Reset agent computer use to default`}
              onClick={() =>
                updateSettings({
                  enableAgentComputerUse: DEFAULT_SERVER_SETTINGS.enableAgentComputerUse,
                })
              }
            />
          ) : null
        }
        control={
          <ScopedSwitch
            settingKeys={["enableAgentComputerUse"]}
            aria-label={gt`Agent computer use`}
            checked={enabled}
            onCheckedChange={(checked) => updateSettings({ enableAgentComputerUse: checked })}
          />
        }
      />
    </SettingsSection>
  );
}

function ComputerUseStatusLine({
  environmentId,
  label,
  showLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly showLabel: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { data, error, refresh } = useEnvironmentQuery(
    serverEnvironment.computerUseStatus({ environmentId, input: {} }),
    m,
  );
  const canOpen = useAtomValue(
    serverEnvironment.openComputerUsePermissions.permissionAtom(environmentId),
  );
  const openPermissions = useAtomCommand(serverEnvironment.openComputerUsePermissions, {
    reportFailure: false,
  });
  const [opening, setOpening] = useState(false);
  const onThisComputer = useAtomValue(localEnvironmentIdAtom) === environmentId && isElectron;
  const refreshOnFocus = useEffectEvent(refresh);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- System Settings reports no change, so read again when the user comes back from it
  useEffect(() => {
    const onFocus = () => refreshOnFocus();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  const open = async (id: ComputerUsePermissionId) => {
    setOpening(true);
    const result = await openPermissions({ environmentId, input: { id } });
    setOpening(false);
    refresh();
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not open the permission window`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
    }
  };

  const setup = data === null ? null : describeComputerUseSetup(data, m);
  const message = error ?? setup?.message ?? gt`Checking computer use…`;

  return (
    <div className="space-y-1.5" role="status">
      <p>{showLabel ? `${label}: ${message}` : message}</p>
      {error === null && setup !== null && setup.missing.length > 0 ? (
        <>
          {onThisComputer ? null : (
            <p>{gt`The permission window opens on the computer that runs ${{ environment: label }}, not on this device.`}</p>
          )}
          {canOpen ? (
            <div className="flex flex-wrap gap-2">
              {setup.missing.map(({ id, grantLabel }) => (
                <Button
                  key={id}
                  size="sm"
                  variant="outline"
                  disabled={opening}
                  onClick={() => void open(id)}
                >
                  {grantLabel}
                </Button>
              ))}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
