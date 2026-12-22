// 职责：在服务端设置页显示某个环境的 computer use 可用性与各项权限，并请求打开授权窗口或重置权限。
// 边界：授权窗口出现在运行服务端的电脑上，手机只负责发起请求与重新读取状态。
// 不变量：只在挂载、App 回到前台、手动刷新和请求之后读取，不轮询；没有写权限时不能授权或重置。
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@n9tools/client-runtime/state/runtime";
import {
  describeComputerUseOpenResult,
  describeComputerUseReset,
  describeComputerUseSetup,
} from "@n9tools/client-runtime/state/server";
import type { ComputerUsePermissionId } from "@n9tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect, useEffectEvent, useState } from "react";
import { View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { formatQueryError } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { alert, confirm } from "../../ui/uikit.ts";
import { ActionRow, TextBlock } from "./controls.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";

export function ComputerUseStatusRows(props: {
  readonly environment: Pick<SettingsTarget, "environmentId" | "label">;
}) {
  const { environmentId, label } = props.environment;
  const m = useMessages();
  const locale = useLocale();
  const statusAtom = serverEnvironment.computerUseStatus({ environmentId, input: {} });
  const status = useAtomValue(statusAtom);
  const refresh = useAtomRefresh(statusAtom);
  const canOpen = useAtomValue(
    serverEnvironment.openComputerUsePermissions.permissionAtom(environmentId),
  );
  const canReset = useAtomValue(
    serverEnvironment.resetComputerUsePermissions.permissionAtom(environmentId),
  );
  const [busy, setBusy] = useState<ComputerUsePermissionId | "reset" | null>(null);
  const refreshOnReturn = useEffectEvent(refresh);

  useEffect(
    () =>
      onAppStateChange((state) => {
        if (state === "active") refreshOnReturn();
      }),
    [],
  );

  const open = async (id: ComputerUsePermissionId) => {
    setBusy(id);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.openComputerUsePermissions,
      { environmentId, input: { id, locale } },
      { reportFailure: false },
    );
    setBusy(null);
    refresh();
    if (result._tag === "Failure") {
      alert(m(msg("Could not open the permission window")), formatQueryError(result.cause, m));
      return;
    }
    const { title, nextStep } = describeComputerUseOpenResult(result.value, m);
    alert(title, nextStep ?? "");
  };

  const reset = async () => {
    const confirmed = await confirm({
      ...describeComputerUseReset(label, m),
      confirmText: m(msg("Reset access")),
      destructive: true,
    });
    if (!confirmed) return;
    setBusy("reset");
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.resetComputerUsePermissions,
      { environmentId, input: {} },
      { reportFailure: false },
    );
    setBusy(null);
    refresh();
    if (result._tag === "Failure") {
      alert(m(msg("Could not reset computer use access")), formatQueryError(result.cause, m));
      return;
    }
    alert(m(msg("Computer use access was reset")), "");
  };

  const data = AsyncResult.getOrElse(status, () => null);
  const error = status._tag === "Failure" ? formatQueryError(status.cause, m) : null;
  const setup = data === null || error !== null ? null : describeComputerUseSetup(data, m);
  const permissions = setup?.permissions ?? [];

  return (
    <View>
      <TextBlock
        title={label}
        lines={[
          error ?? setup?.message ?? m(msg("Checking computer use…")),
          ...permissions.map(({ label: permission, stateLabel }) => `${permission}: ${stateLabel}`),
          permissions.length > 0 && canOpen
            ? m(
                msg`The permission window opens on the computer that runs ${{ environment: label }}, not on this device.`,
              )
            : null,
        ]}
      />
      {canOpen
        ? permissions.map(({ id, granted, openLabel }) => (
            <ActionRow
              key={id}
              icon={granted ? "checkmark.circle" : "lock"}
              title={openLabel}
              busy={busy === id}
              disabled={busy !== null}
              onPress={() => void open(id)}
            />
          ))
        : null}
      <ActionRow
        icon="arrow.clockwise"
        title={m(msg("Refresh"))}
        busy={status.waiting}
        disabled={busy !== null}
        onPress={refresh}
      />
      {setup?.canReset === true && canReset ? (
        <ActionRow
          icon="arrow.uturn.backward"
          title={m(msg("Reset access"))}
          busyTitle={m(msg("Resetting access…"))}
          busy={busy === "reset"}
          disabled={status.waiting || busy !== null}
          onPress={() => void reset()}
        />
      ) : null}
    </View>
  );
}
