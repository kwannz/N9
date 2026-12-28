import {
  AuthProvidersManageScope,
  type EnvironmentId,
  GATEWAY_ACCOUNTS,
  gatewayInstancePrefix,
  isGatewayInstanceId,
  isManagedDriverAllowed,
  REQUIRED_GATEWAY_ACCOUNT,
  resolveProviderInstanceEnabled,
  type ProviderInstanceId,
  type ServerProvider,
} from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { memo, useRef, useState, useSyncExternalStore } from "react";
import { InfoIcon, XIcon } from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button, InlineButton } from "../ui/button";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { m, type MessageResolver } from "../../i18n/messages";
import { welcomeGuidesInstance } from "../../onboarding/welcomePage.logic";
import { formatProviderDriverKindLabel } from "../../providerModels";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { type EnvironmentPresentation, useEnvironments } from "../../state/environments";
import { useConnectionDiagnosis } from "../settings/ConnectionDiagnosisDetails";
import { ConnectionDegradationStatus } from "./ConnectionDegradation";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { RefreshIcon } from "../ui/refresh-icon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { isGatewaySignedIn } from "../settings/GatewayAccountCard";

function getIncompatibleVersion(status: ServerProvider) {
  const compatibility = status.compatibilityAdvisory;
  if (status.status === "error" && status.auth.status === "unauthenticated") return null;
  return compatibility?.status === "broken" ||
    (status.status === "ready" && compatibility?.status === "unsupported")
    ? compatibility
    : null;
}

export function getProviderStatusBannerKey(status: ServerProvider | null): string | null {
  if (!status || status.status === "disabled") return null;
  const incompatible = getIncompatibleVersion(status);
  if (incompatible) {
    return [
      status.instanceId,
      incompatible.status,
      status.version ?? "",
      incompatible.message ?? "",
    ].join("\u0000");
  }
  if (status.status === "ready") return null;
  // Antigravity validates credentials at session start; unknown restart auth is not failure.
  if (
    status.driver === "antigravity" &&
    status.installed &&
    status.status === "warning" &&
    status.auth.status === "unknown"
  ) {
    return null;
  }
  return [status.instanceId, status.status, status.auth.status, status.message ?? ""].join(
    "\u0000",
  );
}

export function shouldShowProviderStatusBanner(
  status: ServerProvider | null,
  isDismissed: boolean,
): boolean {
  return getProviderStatusBannerKey(status) !== null && !isDismissed;
}

// Built-in instance ids such as `codex` repeat across environments.
export function getProviderStatusDismissalKey(
  environmentId: string | undefined,
  status: ServerProvider | null,
): string | null {
  const bannerKey = getProviderStatusBannerKey(status);
  return bannerKey === null ? null : `${environmentId ?? ""}\u0000${bannerKey}`;
}

// A dismissal lasts the session, not one view, so opening another thread cannot bring it back.
const sessionDismissedProviderStatusBannerKeys = new Set<string>();
const dismissalListeners = new Set<() => void>();

export function dismissProviderStatusBannerForSession(bannerKey: string | null): void {
  if (bannerKey === null || sessionDismissedProviderStatusBannerKeys.has(bannerKey)) return;
  sessionDismissedProviderStatusBannerKeys.add(bannerKey);
  for (const listener of dismissalListeners) listener();
}

export function isProviderStatusBannerDismissedForSession(bannerKey: string | null): boolean {
  return bannerKey !== null && sessionDismissedProviderStatusBannerKeys.has(bannerKey);
}

function subscribeToDismissals(listener: () => void) {
  dismissalListeners.add(listener);
  return () => dismissalListeners.delete(listener);
}

export function providerRecoveryCode(status: ServerProvider, canManageProviders: boolean): string {
  if (!status.installed) return canManageProviders ? "install_provider" : "install_provider_cli";
  if (status.auth.status === "unauthenticated") {
    return canManageProviders ? "sign_in_provider" : "sign_in_provider_cli";
  }
  if (getIncompatibleVersion(status)) return "update_provider";
  return status.status === "error" ? "refresh_provider_status" : "check_provider_status";
}

export function ProviderConnectionDegradation({
  environment,
}: {
  readonly environment: EnvironmentPresentation | undefined;
}) {
  if (environment === undefined) {
    return <ConnectionDegradationStatus diagnosis={null} showDraftNotice />;
  }
  if (environment.connection.phase === "connected") return null;
  return <ProviderConnectionDegradationReady environment={environment} />;
}

function ProviderConnectionDegradationReady({
  environment,
}: {
  readonly environment: EnvironmentPresentation;
}) {
  const { diagnosis } = useConnectionDiagnosis(environment);
  return <ConnectionDegradationStatus diagnosis={diagnosis} showDraftNotice />;
}

export function useProviderStatusBannerDismissed(bannerKey: string | null): boolean {
  return useSyncExternalStore(subscribeToDismissals, () =>
    isProviderStatusBannerDismissedForSession(bannerKey),
  );
}

export function hasProviderSetup(status: ServerProvider): boolean {
  return (
    status.driver === "antigravity" ||
    status.setup?.canAuthenticate === true ||
    status.setup?.canInstall === true
  );
}

/**
 * What the Welcome page can do for a provider the server can set up: install a CLI that was never
 * installed, or sign in a signed-out one. Null for every other state, which keeps its usual banner.
 */
export function welcomeSetupFor(status: ServerProvider): "install" | "signIn" | null {
  if (!status.installed) return status.setup?.canInstall === true ? "install" : null;
  return status.auth.status === "unauthenticated" && status.setup?.canAuthenticate === true
    ? "signIn"
    : null;
}

/** Components pass `useMessages()` so the message follows a language switch. */
export function getProviderStatusMessage(
  status: ServerProvider,
  resolve: MessageResolver = m,
): string {
  if (
    status.auth.status !== "unauthenticated" &&
    status.compatibilityAdvisory?.status === "broken" &&
    status.compatibilityAdvisory.message
  ) {
    return status.compatibilityAdvisory.message;
  }
  if (status.message) return status.message;
  const providerName = status.displayName?.trim() || formatProviderDriverKindLabel(status.driver);
  if (!status.installed && hasProviderSetup(status)) {
    return resolve(
      msg`Open provider setup to install ${{ provider: formatProviderDriverKindLabel(status.driver) }} on this environment.`,
    );
  }
  if (status.auth.status === "unauthenticated") {
    if (hasProviderSetup(status)) {
      return status.driver === "antigravity"
        ? resolve(msg("Open provider setup to sign in with Google."))
        : resolve(msg("Open provider setup to sign in."));
    }
    return resolve(msg("Sign in via the CLI to authenticate again."));
  }
  return status.status === "ready"
    ? resolve(msg("No models are available for this provider."))
    : status.status === "error"
      ? resolve(msg`${{ provider: providerName }} provider is unavailable.`)
      : resolve(msg`${{ provider: providerName }} provider has limited availability.`);
}

// Gateway sign-ins write Claude Code and Codex instances, so only these drivers can switch over.
const GATEWAY_FALLBACK_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "codex"]);

/** The signed-in gateway's instance of `status`'s driver, keeping the thread's model when offered. */
function gatewayFallbackFor(
  status: ServerProvider,
  providers: ReadonlyArray<ServerProvider>,
  enabledInstanceIds: ReadonlySet<string>,
  currentModel: string | null,
): { instanceId: ProviderInstanceId; model: string } | null {
  const target = providers.find(
    (provider) =>
      provider.driver === status.driver &&
      provider.enabled &&
      provider.instanceId.startsWith(gatewayInstancePrefix(REQUIRED_GATEWAY_ACCOUNT)) &&
      enabledInstanceIds.has(provider.instanceId),
  );
  const model =
    target?.models.find((candidate) => candidate.slug === currentModel) ??
    target?.models.find((candidate) => candidate.isDefault) ??
    target?.models[0];
  return target && model ? { instanceId: target.instanceId, model: model.slug } : null;
}

function GatewayFallbackAction({
  environmentId,
  status,
  currentModel,
  onSelectModel,
}: {
  environmentId: EnvironmentId;
  status: ServerProvider;
  currentModel: string | null;
  onSelectModel: ((instanceId: ProviderInstanceId, model: string) => void) | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const instances = useEnvironmentSettings(environmentId, (settings) => settings.providerInstances);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  const gateway = GATEWAY_ACCOUNTS[REQUIRED_GATEWAY_ACCOUNT].label;
  if (!isGatewaySignedIn(instances, REQUIRED_GATEWAY_ACCOUNT)) {
    return (
      <Button
        size="xs"
        variant="outline"
        onClick={() => void navigate({ to: "/settings/providers", search: { environmentId } })}
      >
        {gt`Sign in to ${{ gateway }}`}
      </Button>
    );
  }
  if (!onSelectModel) return null;
  const enabledInstanceIds = new Set(
    Object.entries(instances ?? {})
      .filter(([, instance]) => resolveProviderInstanceEnabled(instance))
      .map(([id]) => id),
  );
  const fallback = gatewayFallbackFor(status, providers, enabledInstanceIds, currentModel);
  if (!fallback) return null;
  return (
    <Button
      size="xs"
      variant="outline"
      onClick={() => onSelectModel(fallback.instanceId, fallback.model)}
    >
      {gt`Use ${{ gateway }}`}
    </Button>
  );
}

export const ProviderStatusBanner = memo(function ProviderStatusBanner({
  environmentId,
  onDismiss,
  onOpenProviderSetup,
  onSelectModel,
  currentModel = null,
  status,
}: {
  environmentId: EnvironmentId;
  onDismiss: () => void;
  onOpenProviderSetup?: (instanceId: ProviderInstanceId) => void;
  onSelectModel?: (instanceId: ProviderInstanceId, model: string) => void;
  currentModel?: string | null;
  status: ServerProvider | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const canRefresh = useAtomValue(serverEnvironment.refreshProviders.permissionAtom(environmentId));
  // Welcome refuses Set up without this, so the banner offers it only with it.
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    label: "Refresh provider status",
  });
  const refreshingRef = useRef(false);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const refresh = async () => {
    if (!status || !canRefresh || refreshingRef.current) return;
    refreshingRef.current = true;
    setIsRefreshing(true);
    await refreshProviders({
      environmentId,
      input: { instanceId: status.instanceId, refreshModels: true },
    });
    refreshingRef.current = false;
    setIsRefreshing(false);
  };

  if (!status || getProviderStatusBannerKey(status) === null) {
    return null;
  }

  const providerName = status.displayName?.trim() || formatProviderDriverKindLabel(status.driver);
  const recoveryCode = providerRecoveryCode(status, canManageProviders);
  const providerEnvironment = environments.find(
    (environment) => environment.environmentId === environmentId,
  );
  const setup = canManageProviders ? welcomeSetupFor(status) : null;
  // Welcome sets up only its first-class rows; another instance opens its own provider settings.
  const openSetup = () => {
    const policy = appAtomRegistry.get(
      serverEnvironment.configValueAtom(environmentId),
    )?.managedPolicy;
    const allowed = (
      appAtomRegistry.get(serverEnvironment.providersValueAtom(environmentId)) ?? []
    ).filter((provider) => isManagedDriverAllowed(policy, provider.driver));
    const instanceId = status.instanceId;
    if (welcomeGuidesInstance(allowed, instanceId)) {
      void navigate({
        to: "/welcome",
        search: { setup: instanceId },
        hash: `agents:${environmentId}`,
      });
    } else {
      void navigate({ to: "/settings/providers", search: { environmentId, instanceId } });
    }
  };
  if (setup !== null) {
    const computer =
      environments.find((environment) => environment.environmentId === environmentId)?.label ??
      gt`this computer`;
    return (
      <div className="pointer-events-auto mx-auto w-fit max-w-[calc(100%-2rem)] pt-3">
        <Alert role="status" surface="glass" controlAlignment="first-line">
          <InfoIcon />
          <AlertTitle>
            {setup === "install"
              ? gt`${{ provider: providerName }} is not set up on ${{ computer }}`
              : gt`${{ provider: providerName }} is not signed in on ${{ computer }}`}
          </AlertTitle>
          <AlertDescription>
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span>
                  {setup === "install"
                    ? gt`Install it and sign in. It takes about a minute.`
                    : gt`Sign in to use it here.`}
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  {GATEWAY_FALLBACK_DRIVERS.has(status.driver) &&
                  !isGatewayInstanceId(status.instanceId) ? (
                    <GatewayFallbackAction
                      environmentId={environmentId}
                      status={status}
                      currentModel={currentModel}
                      onSelectModel={onSelectModel}
                    />
                  ) : null}
                  <Button size="xs" onClick={openSetup}>
                    {gt`Set up ${{ provider: providerName }}`}
                  </Button>
                </div>
              </div>
              <div className="empty:hidden" data-diagnosis-code={recoveryCode}>
                <ProviderConnectionDegradation environment={providerEnvironment} />
              </div>
            </div>
          </AlertDescription>
          <AlertAction>
            <Button
              aria-label={gt`Dismiss ${{ provider: providerName }} setup`}
              onClick={onDismiss}
              size="icon-xs"
              variant="ghost-muted"
            >
              <XIcon />
            </Button>
          </AlertAction>
        </Alert>
      </div>
    );
  }
  const isUnauthenticated = status.status === "error" && status.auth.status === "unauthenticated";
  const incompatible = getIncompatibleVersion(status);
  const title = isUnauthenticated
    ? gt`${{ provider: providerName }} is unauthenticated`
    : incompatible
      ? incompatible.status === "broken"
        ? gt`${{ provider: providerName }} ${{ version: status.version ?? "" }} is known to be broken`
        : gt`${{ provider: providerName }} ${{ version: status.version ?? "" }} is unsupported`
      : gt`${{ provider: providerName }} provider status`;
  const message = incompatible?.message ?? getProviderStatusMessage(status, messages);
  const isWarning =
    incompatible?.status !== "broken" && (status.status === "warning" || incompatible !== null);

  return (
    <div className="pointer-events-auto mx-auto w-fit max-w-[calc(100%-2rem)] pt-3">
      <Alert
        variant={isWarning ? "warning" : "error"}
        role={incompatible && incompatible.status !== "broken" ? "status" : "alert"}
        surface="glass"
        controlAlignment="first-line"
      >
        <InfoIcon />
        <AlertTitle>{title}</AlertTitle>
        <AlertDescription>
          <div className="flex flex-col gap-2">
            <SharedTooltipTrigger
              render={<div className="line-clamp-3" />}
              label={message}
              className="whitespace-pre-wrap"
            >
              {message}
            </SharedTooltipTrigger>
            <div className="empty:hidden" data-diagnosis-code={recoveryCode}>
              <ProviderConnectionDegradation environment={providerEnvironment} />
            </div>
            <div className="flex flex-wrap items-center justify-end gap-3">
              {onOpenProviderSetup && hasProviderSetup(status) ? (
                <InlineButton onClick={() => onOpenProviderSetup(status.instanceId)}>
                  <T>Open provider setup</T>
                </InlineButton>
              ) : null}
              <Button
                aria-label={gt`Refresh ${{ provider: providerName }} provider status`}
                disabled={!canRefresh || isRefreshing}
                onClick={() => void refresh()}
                size="xs"
                variant="outline"
              >
                <RefreshIcon />
                {isRefreshing ? gt`Refreshing...` : gt`Refresh`}
              </Button>
            </div>
          </div>
        </AlertDescription>
        <AlertAction>
          <Button
            aria-label={
              status.status === "error"
                ? gt`Dismiss ${{ provider: providerName }} provider error`
                : status.status === "warning"
                  ? gt`Dismiss ${{ provider: providerName }} provider warning`
                  : status.status === "ready"
                    ? gt`Dismiss ${{ provider: providerName }} provider ready`
                    : gt`Dismiss ${{ provider: providerName }} provider disabled`
            }
            onClick={onDismiss}
            size="icon-xs"
            variant="ghost-muted"
          >
            <XIcon />
          </Button>
        </AlertAction>
      </Alert>
    </div>
  );
});
