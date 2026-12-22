import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  GATEWAY_ACCOUNTS,
  GATEWAY_SIGN_IN_REQUIRED,
  hasGatewayAccount,
  REQUIRED_GATEWAY_ACCOUNT,
  type EnvironmentId,
} from "@n9tools/contracts";
import { Link, useParams } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";

import { APP_DISPLAY_NAME } from "../../branding";
import { serverEnvironment } from "../../state/server";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentScopeDenied } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  GatewayAccountCard,
  GatewayAccountIcon,
  GatewayCreateAccountLink,
} from "../settings/GatewayAccountCard";
import { Button } from "../ui/button";

const NO_SETTINGS_ATOM = Atom.make(null);

/**
 * Replaces the app until the environment has a Berserk account signed in; the server refuses work
 * without one. Unknown settings render the app, so loading never flashes the gate.
 */
export function GatewayAccountGate({
  hostedStatic,
  children,
}: {
  readonly hostedStatic: boolean;
  readonly children: React.ReactNode;
}) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const routeEnvironmentId = useParams({
    strict: false,
    select: (params) => params.environmentId,
  });
  // The hosted app has no primary, so it gates the environment the open thread belongs to.
  const environmentId =
    primaryEnvironmentId ??
    (hostedStatic && routeEnvironmentId ? (routeEnvironmentId as EnvironmentId) : null);
  const signedIn = useAtomValue(
    environmentId === null ? NO_SETTINGS_ATOM : serverEnvironment.settingsValueAtom(environmentId),
    (settings) =>
      settings === null
        ? null
        : hasGatewayAccount(REQUIRED_GATEWAY_ACCOUNT, settings.providerInstances),
  );

  if (!GATEWAY_SIGN_IN_REQUIRED || environmentId === null || signedIn !== false) return children;
  return (
    <GatewayAccountGateScreen
      environmentId={environmentId}
      canLeave={primaryEnvironmentId === null}
    />
  );
}

function GatewayAccountGateScreen({
  environmentId,
  canLeave,
}: {
  readonly environmentId: EnvironmentId;
  readonly canLeave: boolean;
}) {
  const gt = useGT();
  const gateway = REQUIRED_GATEWAY_ACCOUNT;
  const { label } = GATEWAY_ACCOUNTS[gateway];
  const cannotManage = useEnvironmentScopeDenied(environmentId, AuthProvidersManageScope);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  return (
    <main className="flex h-dvh min-h-0 overflow-y-auto bg-background px-6 py-10 text-foreground scrollbar-gutter-both">
      <div className="m-auto flex w-full max-w-lg flex-col items-center gap-4 text-center">
        <GatewayAccountIcon gateway={gateway} className="size-10" />
        <h1 className="text-lg font-semibold">
          {gt`Sign in to ${{ label }} to use ${{ app: APP_DISPLAY_NAME }}`}
        </h1>
        <p className="text-sm text-muted-foreground">
          {gt`${{ app: APP_DISPLAY_NAME }} runs its agents through your ${{ label }} account. Sign in or create an account in your browser to continue.`}{" "}
          <GatewayCreateAccountLink
            environmentId={environmentId}
            gateway={gateway}
            className="underline-offset-4 hover:text-foreground hover:underline"
          >
            <T>
              Create a <Var>{label}</Var> account
            </T>
          </GatewayCreateAccountLink>
        </p>
        <div className="w-full text-left">
          {cannotManage ? (
            <p className="text-center text-sm text-muted-foreground">
              {gt`The owner of this environment must sign in to ${{ label }} before it can be used.`}
            </p>
          ) : (
            <GatewayAccountCard
              environmentId={environmentId}
              gateway={gateway}
              accountOnly
              onConfigured={() => void refreshProviders({ environmentId, input: {} })}
            />
          )}
        </div>
        {canLeave ? (
          <Button size="sm" variant="outline" render={<Link to="/" />}>
            <T>Go home</T>
          </Button>
        ) : null}
      </div>
    </main>
  );
}
