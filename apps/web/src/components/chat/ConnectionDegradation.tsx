// 职责：把连接 diagnosis 的结构化 degradedLevel 与 recoveryAction code 渲染为可翻译分层状态。
// 边界：只消费 client-runtime 的 ConnectionDiagnosis，不自行推断连接阶段，也不发起恢复 RPC。
// 不变量：degradedLevel/recoveryAction 原值通过 data 属性暴露；草稿保活提示在断连横幅内始终可见。
import type {
  ConnectionDegradedLevel,
  ConnectionDiagnosis,
  ConnectionRecoveryAction,
} from "@n9tools/client-runtime/connection";
import { msg, T, useMessages } from "gt-react";
import type { ReactNode } from "react";
import type { MessageResolver } from "../../i18n/messages";

const DEGRADED_LEVEL_LABELS: Record<ConnectionDegradedLevel, string> = {
  degraded: msg("Degraded"),
  unreachable: msg("Unreachable"),
  blocked: msg("Blocked"),
  offline: msg("Offline"),
};

const RECOVERY_ACTION_LABELS: Record<ConnectionRecoveryAction, string> = {
  check_network: msg("Check your network"),
  retry: msg("Retry the connection"),
  wait: msg("Wait for the automatic retry"),
  approve_device: msg("Approve this device on the host"),
  update_host: msg("Update N9 on the host"),
  fix_clock: msg("Fix the device clock"),
  reauth: msg("Sign in again"),
  reapprove: msg("Approve this device again"),
  repair_credentials: msg("Repair the device sign-in"),
  relink: msg("Link this device again"),
  enable_connect: msg("Turn on N9 Connect on the host"),
  copy_diagnostics: msg("Copy the diagnostics"),
  check_host_connect: msg("Check N9 Connect on the host"),
  wake_host: msg("Wake the host"),
  check_vpn: msg("Check VPN and firewall rules"),
  restart_host_app: msg("Restart N9 on the host"),
  restart_device_app: msg("Restart N9 on this device"),
  pair_again: msg("Pair this device again"),
  sign_out_and_in: msg("Sign out of N9 Connect and sign in again"),
  check_permissions: msg("Check permissions on the host"),
  check_ssh: msg("Check the SSH connection"),
};

function degradedLevelLabel(level: ConnectionDegradedLevel, resolve: MessageResolver): string {
  return resolve(DEGRADED_LEVEL_LABELS[level]);
}

function recoveryActionLabel(action: ConnectionRecoveryAction, resolve: MessageResolver): string {
  return resolve(RECOVERY_ACTION_LABELS[action]);
}

export function ConnectionDegradationStatus({
  diagnosis,
  showDraftNotice = false,
  headline,
}: {
  readonly diagnosis: ConnectionDiagnosis | null;
  readonly showDraftNotice?: boolean;
  readonly headline?: ReactNode;
}) {
  const messages = useMessages();
  if (diagnosis === null && !showDraftNotice) return null;
  return (
    <span
      className="flex min-w-0 flex-col gap-0.5"
      data-connection-degradation="true"
      data-degraded-level={diagnosis?.degradedLevel}
      data-recovery-action={diagnosis?.recoveryAction}
    >
      {diagnosis !== null ? (
        <span className="flex min-w-0 flex-wrap items-center gap-1">
          <span className="rounded-sm border border-border/70 bg-muted/60 px-1 text-2xs font-medium text-foreground/80">
            {degradedLevelLabel(diagnosis.degradedLevel, messages)}
          </span>
          <span className="min-w-0 truncate">{headline ?? diagnosis.headline}</span>
          <span className="text-muted-foreground">
            · {recoveryActionLabel(diagnosis.recoveryAction, messages)}
          </span>
        </span>
      ) : null}
      {showDraftNotice ? (
        <span className="text-muted-foreground">
          <T>Drafts stay saved on this device until the connection returns.</T>
        </span>
      ) : null}
    </span>
  );
}
