import { useAtomValue } from "@effect/atom-react";
import {
  GATEWAY_ACCOUNT_IDS,
  GATEWAY_ACCOUNTS,
  type EnvironmentId,
  type GatewayAccountId,
  type UnifiedSettings,
} from "@n9tools/contracts";
import { T, useGT, Var } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { AddUsageLimitSourceDialog } from "./AddUsageLimitSourceDialog";
import { BerserkBalanceSummary, useBerserkAccount } from "./BerserkAccountCard";
import {
  GatewayAccountIcon,
  GatewayBalanceSummary,
  isGatewaySignedIn,
  useGatewayAccount,
} from "./GatewayAccountCard";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const CLI_PROXY_NAME = "CLI Proxy";

export function UsageProviderSettings({
  environmentId,
  environmentLabel,
  sources,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly sources: UnifiedSettings["usageLimitSources"];
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [adding, setAdding] = useState<"cliproxy" | "http" | null>(null);
  const entries = Object.entries(sources);
  const instances = useEnvironmentSettings(environmentId).providerInstances;
  // Balances need providers:manage; without it the empty-state row still shows.
  const canReadBalance = useAtomValue(serverEnvironment.noexpLogin.permissionAtom(environmentId));
  const signedIn = canReadBalance
    ? GATEWAY_ACCOUNT_IDS.filter((gateway) => isGatewaySignedIn(instances, gateway))
    : [];
  const berserk = useBerserkAccount(environmentId).account;

  return (
    <>
      <SettingsSection
        {...searchableSetting("usage-providers")}
        headerAction={
          !readOnly ? (
            <div className="flex gap-2">
              <Button size="xs" variant="outline" onClick={() => setAdding("cliproxy")}>
                <PlusIcon className="size-3" aria-hidden />
                <T>Add hub</T>
              </Button>
              <Button size="xs" variant="outline" onClick={() => setAdding("http")}>
                <PlusIcon className="size-3" aria-hidden />
                <T>Add HTTP source</T>
              </Button>
            </div>
          ) : null
        }
      >
        {signedIn.map((gateway) => (
          <GatewayBalanceRow key={gateway} environmentId={environmentId} gateway={gateway} />
        ))}
        {berserk ? (
          <SettingsRow
            title="BerserkAPI"
            description={<BerserkBalanceSummary account={berserk} />}
          />
        ) : null}
        {entries.length === 0 ? (
          signedIn.length > 0 || berserk ? null : (
            <SettingsRow title={gt`No usage sources configured.`} />
          )
        ) : (
          entries.map(([id, source]) => {
            const kindLabel = source.kind === "http" ? gt`HTTP quota source` : CLI_PROXY_NAME;
            const label = source.label?.trim() || source.url;
            return (
              <SettingsRow
                key={id}
                title={label}
                description={
                  <span className="break-all">
                    {source.enabled ? kindLabel : gt`${{ name: kindLabel }} · Disabled`}
                    {label !== source.url ? ` · ${source.url}` : ""}
                  </span>
                }
                control={
                  !readOnly ? (
                    <RemoveUsageProviderButton
                      label={label}
                      onConfirm={() => updateSettings({ usageLimitSources: { [id]: null } })}
                    />
                  ) : null
                }
              />
            );
          })
        )}
      </SettingsSection>
      {adding && !readOnly ? (
        <AddUsageLimitSourceDialog
          open
          kind={adding}
          onOpenChange={(open) => {
            if (!open) setAdding(null);
          }}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          sources={sources}
        />
      ) : null}
    </>
  );
}

function GatewayBalanceRow({
  environmentId,
  gateway,
}: {
  readonly environmentId: EnvironmentId;
  readonly gateway: GatewayAccountId;
}) {
  const account = useGatewayAccount(environmentId, gateway).account;
  if (!account) return null;
  return (
    <SettingsRow
      title={
        <span className="flex items-center gap-2">
          <GatewayAccountIcon gateway={gateway} />
          {GATEWAY_ACCOUNTS[gateway].label}
        </span>
      }
      description={<GatewayBalanceSummary gateway={gateway} account={account} />}
    />
  );
}

function RemoveUsageProviderButton({
  label,
  onConfirm,
}: {
  readonly label: string;
  readonly onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="xs" variant="ghost" onClick={() => setOpen(true)}>
        <T>Remove</T>
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Remove <Var>{label}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>The saved connection and its credentials are removed from this environment.</T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setOpen(false);
                onConfirm();
              }}
            >
              <T>Remove</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
