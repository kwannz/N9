// 职责：设备设置页里的 agent computer use 开关，以及每个环境自身的可用性、权限状态与重置入口。
// 边界：环境级设置，不提供项目覆盖；状态与授权窗口都属于服务端所在机器，不是当前客户端。
// 不变量：不带 computerUse 能力的旧服务端会丢掉这个设置，只能显示为不支持，不能读取状态或参与开关取值；
// 状态只在挂载、窗口重新获得焦点和授权/重置/手动刷新后读取，不轮询；没有写权限时不显示授权与重置按钮。
import { useAtomValue } from "@effect/atom-react";
import {
  describeComputerUseOpenResult,
  describeComputerUseReset,
  describeComputerUseSetup,
  supportsComputerUse,
} from "@n9tools/client-runtime/state/server";
import {
  type ComputerUsePermissionId,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
} from "@n9tools/contracts";
import { useGT, useLocale, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import { isElectron } from "../../env";
import { ensureLocalApi } from "../../localApi";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { scopedSettingsAreMixed } from "./scopedSettings";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { useUpdateScopedSettings } from "./useScopedSettings";

export function ComputerUseSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const { connectedEnvironments, targets } = useSettingsScope();
  const updateSettings = useUpdateScopedSettings();
  const supportedEnvironments = connectedEnvironments.filter(
    ({ serverConfig }) => serverConfig !== null && supportsComputerUse(serverConfig),
  );
  const unsupported =
    connectedEnvironments.length > 0 && supportedEnvironments.length === 0
      ? gt`This environment does not support this setting. Update N9 on it.`
      : undefined;
  const supportedIds = new Set(supportedEnvironments.map(({ environmentId }) => environmentId));
  const supportedTargets = targets.filter(({ environmentId }) => supportedIds.has(environmentId));
  const mixed = scopedSettingsAreMixed(supportedTargets, ["enableAgentComputerUse"]);
  const enabled =
    unsupported === undefined &&
    (supportedTargets[0]?.settings ?? DEFAULT_SERVER_SETTINGS).enableAgentComputerUse;
  const enabledEnvironments = supportedEnvironments.filter(
    (environment) => environment.serverConfig?.settings.enableAgentComputerUse === true,
  );

  return (
    <SettingsSection id="computer-use" title={gt`Computer use`}>
      <SettingsRow
        {...searchableSetting("agent-computer-use")}
        serverScoped
        settingKeys={["enableAgentComputerUse"]}
        mixed={mixed}
        managed={unsupported}
        description={gt`Agents in any permission mode can read and control apps on the computer that runs this environment, including anything signed in there. Applies when the agent session next starts.`}
        status={
          enabledEnvironments.length === 0 ? (
            unsupported
          ) : (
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
          <Switch
            mixed={mixed}
            aria-label={gt`Agent computer use`}
            checked={!mixed && enabled}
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
  const locale = useLocale();
  const { data, error, isPending, refresh } = useEnvironmentQuery(
    serverEnvironment.computerUseStatus({ environmentId, input: {} }),
    m,
  );
  const canOpen = useAtomValue(
    serverEnvironment.openComputerUsePermissions.permissionAtom(environmentId),
  );
  const openPermissions = useAtomCommand(serverEnvironment.openComputerUsePermissions, {
    reportFailure: false,
  });
  const canReset = useAtomValue(
    serverEnvironment.resetComputerUsePermissions.permissionAtom(environmentId),
  );
  const resetPermissions = useAtomCommand(serverEnvironment.resetComputerUsePermissions, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState<"open" | "reset" | null>(null);
  const onThisComputer = useAtomValue(localEnvironmentIdAtom) === environmentId && isElectron;
  const refreshOnFocus = useEffectEvent(refresh);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- System Settings reports no change, so read again when the user comes back from it
  useEffect(() => {
    const onFocus = () => refreshOnFocus();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  const open = async (id: ComputerUsePermissionId) => {
    setBusy("open");
    const result = await openPermissions({ environmentId, input: { id, locale } });
    setBusy(null);
    refresh();
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not open the permission window`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    const { title, nextStep } = describeComputerUseOpenResult(result.value, m);
    toastManager.add({ type: "info", title, description: nextStep });
  };

  const reset = async () => {
    const { title, message } = describeComputerUseReset(label, m);
    const confirmed = await ensureLocalApi().dialogs.confirm(`${title}\n${message}`, {
      variant: "destructive",
    });
    if (!confirmed) return;
    setBusy("reset");
    const result = await resetPermissions({ environmentId, input: {} });
    setBusy(null);
    refresh();
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not reset computer use access`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    toastManager.add({ type: "success", title: gt`Computer use access was reset` });
  };

  const setup = data === null || error !== null ? null : describeComputerUseSetup(data, m);
  const message = error ?? setup?.message ?? gt`Checking computer use…`;
  const permissions = setup?.permissions ?? [];

  return (
    <div className="space-y-1.5">
      <p role="status">{showLabel ? `${label}: ${message}` : message}</p>
      {permissions.length > 0 ? (
        <ul className="space-y-1.5">
          {permissions.map(({ id, granted, label: permission, stateLabel, openLabel }) => (
            <li key={id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-medium text-foreground">{permission}</span>
              <span className={granted ? "text-success" : undefined}>{stateLabel}</span>
              {canOpen ? (
                <Button
                  className="ml-auto"
                  size="xs"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() => void open(id)}
                >
                  {openLabel}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {permissions.length > 0 && canOpen && !onThisComputer ? (
        <p>{gt`The permission window opens on the computer that runs ${{ environment: label }}, not on this device.`}</p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          size="xs"
          variant="ghost"
          disabled={isPending || busy !== null}
          onClick={() => refresh()}
        >
          {gt`Refresh`}
        </Button>
        {setup?.canReset === true && canReset ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={isPending || busy !== null}
            onClick={() => void reset()}
          >
            {busy === "reset" ? gt`Resetting access…` : gt`Reset access`}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
