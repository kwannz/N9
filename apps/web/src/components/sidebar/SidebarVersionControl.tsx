// 职责：渲染侧边栏顶部版本徽章触发器与版本详情 Popover（当前版本、新版本、自动更新开关及更新操作）。
// 边界与依赖：复用 useAppVersionStatus、desktopUpdate.logic 与 ServerUpdateAction；不修改 components/ui 原语外观。
// 核心不变量：触发器为独立 <button>，禁止嵌套在 <a> 内；Web 模式仅声明自动检查发布，不虚构自动重启能力。
import { thrownErrorMessage } from "@n9tools/client-runtime/errors";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { APP_VERSION } from "../../branding";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { manualServerUpdateCommand } from "../../versionSkew";
import { useServerUpdate } from "../ServerUpdateAction";
import { getDesktopUpdateInstallConfirmationMessage } from "../desktopUpdate.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { formatVersionLabel } from "./appVersionStatus.logic";
import { downloadLocalUpdate, installLocalUpdate } from "./SidebarUpdatePill";
import {
  useAppVersionStatus,
  type AppVersionStatusController,
  type PrimaryServerUpdateTarget,
} from "./useAppVersionStatus";

export function SidebarVersionTagPreview() {
  return (
    <Badge data-testid="sidebar-version-tag" size="sm" variant="secondary">
      {formatVersionLabel(APP_VERSION)}
    </Badge>
  );
}

export interface SidebarVersionControlViewProps {
  readonly controller: AppVersionStatusController;
  readonly onUpdateServer?: (target: PrimaryServerUpdateTarget) => Promise<void>;
}

export function SidebarVersionControlView({
  controller,
  onUpdateServer,
}: SidebarVersionControlViewProps) {
  const gt = useGT();
  const messages = useMessages();
  const { status, isChecking, checkNow, toggleAutomaticUpdates, primaryServerTarget } = controller;
  const [open, setOpen] = useState(false);
  const [isInstallPending, setIsInstallPending] = useState(false);
  const [isServerUpdatePending, setIsServerUpdatePending] = useState(false);

  const serverLabel = primaryServerTarget?.serverLabel ?? gt`this server`;
  const { copyToClipboard } = useCopyToClipboard<{ command: string }>({
    target: {
      target: "update command",
      unavailableMessage: msg("Clipboard API is unavailable while copying update command."),
      failureMessage: msg("Failed to copy update command to the clipboard."),
    },
    onCopy: ({ command }) => {
      toastManager.add({
        type: "success",
        title: gt`Update command copied`,
        description: gt`Run \`${{ command }}\` on ${{ serverLabel }}, then restart N9 with your usual options.`,
      });
    },
    onError: (error) => {
      toastManager.add({
        type: "error",
        title: gt`Could not copy update command`,
        description: error.message,
      });
    },
  });

  const currentLabel = formatVersionLabel(status.currentVersion);
  const availableLabel = status.availableVersion
    ? formatVersionLabel(status.availableVersion)
    : null;
  const triggerAriaLabel =
    status.hasUpdate && availableLabel
      ? gt`Version ${{ version: currentLabel }}, update ${{ nextVersion: availableLabel }} available`
      : gt`Version ${{ version: currentLabel }}`;

  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  const isDesktopSource = status.source === "desktop" && bridge !== undefined;
  const canUpdateBootService =
    status.hasUpdate &&
    !isDesktopSource &&
    primaryServerTarget !== null &&
    primaryServerTarget.selfUpdate === "boot-service" &&
    primaryServerTarget.canMaintain;
  const manualCommand =
    status.hasUpdate &&
    !isDesktopSource &&
    primaryServerTarget !== null &&
    primaryServerTarget.selfUpdate === null
      ? manualServerUpdateCommand(
          primaryServerTarget.targetVersion,
          primaryServerTarget.installation,
          primaryServerTarget.os,
        )
      : null;

  const isAutoSwitchManaged = status.automaticUpdatesMode === "desktop-managed";
  const isDesktopAutoMode = status.automaticUpdatesMode === "desktop" || isAutoSwitchManaged;

  const handleDownload = () => {
    if (!bridge) return;
    void downloadLocalUpdate(bridge, { notifyDownloaded: status.phase !== "manual" });
  };

  const handleInstall = () => {
    if (!bridge || isInstallPending) return;
    setIsInstallPending(true);
    const confirmationMessage = getDesktopUpdateInstallConfirmationMessage(
      {
        availableVersion: status.availableVersion,
        downloadedVersion: status.availableVersion,
      },
      messages,
    );
    void ensureLocalApi()
      .dialogs.confirm(confirmationMessage, { initialFocus: "confirm" })
      .then(
        (confirmed) => {
          if (!confirmed) {
            setIsInstallPending(false);
            return;
          }
          void installLocalUpdate(bridge, undefined, status.availableVersion ?? undefined).finally(
            () => setIsInstallPending(false),
          );
        },
        (error: unknown) => {
          setIsInstallPending(false);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Could not confirm update`,
              description:
                error instanceof Error
                  ? (thrownErrorMessage(error, messages) ?? error.message)
                  : gt`Update confirmation failed.`,
            }),
          );
        },
      );
  };

  const handleUpdateServer = () => {
    if (!primaryServerTarget || !onUpdateServer || isServerUpdatePending) return;
    setIsServerUpdatePending(true);
    void onUpdateServer(primaryServerTarget).finally(() => setIsServerUpdatePending(false));
  };

  const newVersionBadge =
    status.phase === "downloading" ? (
      <Badge size="sm" variant="info">
        {status.downloadPercent === null
          ? gt`Downloading…`
          : gt`Downloading ${{ percent: status.downloadPercent }}%`}
      </Badge>
    ) : status.phase === "downloaded" ? (
      <Badge size="sm" variant="success">
        <T>Ready to install</T>
      </Badge>
    ) : status.phase === "manual" ? (
      <Badge size="sm" variant="warning">
        <T>Manual download</T>
      </Badge>
    ) : status.availableVersion !== null ? (
      <Badge size="sm" variant="default">
        <T>Available</T>
      </Badge>
    ) : null;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={triggerAriaLabel}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-sm outline-hidden ring-ring [-webkit-app-region:no-drag] focus-visible:ring-2 focus-visible:ring-inset"
          />
        }
      >
        {/* Opaque, since the label sits on the sidebar artwork; the tag beside it announces updates. */}
        <Badge data-testid="sidebar-version-tag" size="sm" variant="secondary">
          {currentLabel}
        </Badge>
        {status.hasUpdate && availableLabel ? (
          <Badge data-testid="sidebar-new-version-tag" size="sm" variant="default">
            {`↗ ${availableLabel}`}
          </Badge>
        ) : null}
      </PopoverTrigger>
      <PopoverPopup align="start" padding="compact" side="bottom" width="sm">
        <div className="flex flex-col gap-3 text-xs">
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted-foreground">
                <T>Current version</T>
              </span>
              <span className="font-medium tabular-nums">{currentLabel}</span>
            </div>
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between gap-3">
                <span className="text-muted-foreground">
                  <T>New version</T>
                </span>
                <div
                  className="flex items-center gap-1.5"
                  data-testid="version-popover-new-version"
                >
                  {availableLabel ? (
                    <>
                      <span className="font-semibold text-foreground tabular-nums">
                        {availableLabel}
                      </span>
                      {newVersionBadge}
                    </>
                  ) : status.phase === "checking" ? (
                    <span className="text-muted-foreground">
                      <T>Checking…</T>
                    </span>
                  ) : status.phase === "up-to-date" ? (
                    <span className="text-muted-foreground">
                      <T>Up to date</T>
                    </span>
                  ) : (
                    <span className="text-muted-foreground">
                      <T>Unavailable</T>
                    </span>
                  )}
                </div>
              </div>
              {status.phase === "error" && status.statusMessage ? (
                <p className="text-destructive">{status.statusMessage}</p>
              ) : null}
            </div>
          </div>

          <div className="border-t pt-2.5">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="font-medium text-foreground">
                  {isDesktopAutoMode ? <T>Automatic updates</T> : <T>Automatic update checks</T>}
                </div>
                <p className="mt-0.5 text-muted-foreground">
                  {status.automaticUpdatesMode === "desktop" ? (
                    <T>
                      Downloads new versions in the background and installs them when you quit N9.
                      Never restarts N9 on its own.
                    </T>
                  ) : status.automaticUpdatesMode === "desktop-managed" ? (
                    (status.statusMessage ?? gt`Automatic updates are not available in this build.`)
                  ) : (
                    <T>
                      Checks for new releases automatically and shows them here. Enabled by default.
                    </T>
                  )}
                </p>
              </div>
              <Switch
                size="sm"
                checked={status.automaticUpdatesEnabled}
                disabled={isAutoSwitchManaged}
                aria-label={isDesktopAutoMode ? gt`Automatic updates` : gt`Automatic update checks`}
                onCheckedChange={(checked) => void toggleAutomaticUpdates(checked)}
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 border-t pt-2.5">
            {isDesktopSource && status.phase === "available" ? (
              <Button size="xs" variant="default" onClick={handleDownload}>
                <T>Download update</T>
              </Button>
            ) : null}
            {isDesktopSource && status.phase === "manual" ? (
              <Button size="xs" variant="default" onClick={handleDownload}>
                <T>Open download page</T>
              </Button>
            ) : null}
            {isDesktopSource && status.phase === "downloaded" ? (
              <Button
                size="xs"
                variant="default"
                disabled={isInstallPending}
                onClick={handleInstall}
              >
                <T>Restart to install</T>
              </Button>
            ) : null}
            {canUpdateBootService && onUpdateServer ? (
              <Button
                size="xs"
                variant="default"
                disabled={isServerUpdatePending}
                onClick={handleUpdateServer}
              >
                <T>Update server</T>
              </Button>
            ) : null}
            {!isDesktopSource && status.hasUpdate && status.releaseUrl ? (
              <Button
                size="xs"
                variant="outline"
                render={<a href={status.releaseUrl} rel="noreferrer noopener" target="_blank" />}
              >
                <T>Open download page</T>
              </Button>
            ) : null}
            {manualCommand !== null ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => copyToClipboard(manualCommand, { command: manualCommand })}
              >
                <T>Copy update command</T>
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              disabled={isChecking || status.phase === "downloading"}
              onClick={() => void checkNow()}
            >
              <T>Check for updates</T>
            </Button>
            <Button
              size="xs"
              variant="ghost"
              render={<Link onClick={() => setOpen(false)} to="/settings/about" />}
            >
              <T>Update settings</T>
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function SidebarVersionControl() {
  const controller = useAppVersionStatus();
  const updateServer = useServerUpdate();
  return (
    <SidebarVersionControlView
      controller={controller}
      onUpdateServer={async (target) => {
        await updateServer({
          environmentId: target.environmentId,
          serverLabel: target.serverLabel,
          selfUpdate: target.selfUpdate,
          installation: target.installation,
          desktopAppUpdate: target.desktopAppUpdate,
          targetVersion: target.targetVersion,
        });
      }}
    />
  );
}
