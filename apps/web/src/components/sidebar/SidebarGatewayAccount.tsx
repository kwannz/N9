import {
  GATEWAY_ACCOUNTS,
  gatewayQuotaFraction,
  gatewayTopUpUrl,
  REQUIRED_GATEWAY_ACCOUNT,
  type EnvironmentId,
} from "@n9tools/contracts";
import { formatCurrency } from "@n9tools/shared/usageFormat";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useLocale, Var } from "gt-react";
import { ChartNoAxesColumnIcon, ExternalLinkIcon, LogOutIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { RelativeTime } from "../RelativeTime";
import { GatewayAccountIcon, useGatewayAccount } from "../settings/GatewayAccountCard";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";

const gateway = REQUIRED_GATEWAY_ACCOUNT;

/** The signed-in Berserk account and its balance, pinned to the bottom of the main sidebar. */
export function SidebarGatewayAccount() {
  const environmentId = usePrimaryEnvironmentId();
  if (environmentId === null) return null;
  return <SidebarGatewayAccountRow environmentId={environmentId} />;
}

function SidebarGatewayAccountRow({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const locale = useLocale();
  const { canManage, active, account, status } = useGatewayAccount(environmentId, gateway);
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const [open, setOpen] = useState(false);
  const { label } = GATEWAY_ACCOUNTS[gateway];
  if (!canManage) return null;
  if (!active) {
    return (
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton
            size="lg"
            onClick={() => {
              if (isMobile) setOpenMobile(false);
              void navigate({ to: "/settings/providers" });
            }}
          >
            <GatewayAccountIcon gateway={gateway} />
            <div className="flex min-w-0 flex-1 flex-col leading-4">
              <span className="truncate text-sidebar-foreground">{gt`Sign in to ${{ label }}`}</span>
              <span className="truncate text-muted-foreground text-xs">
                {gt`Not signed in · or create an account`}
              </span>
            </div>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
    );
  }

  const name = account?.email ?? label;
  const balance = account?.balance ?? null;
  const loading = account === null && status.isPending;
  const quota = balance === null ? null : gatewayQuotaFraction(gateway, balance);

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger
            render={<SidebarMenuButton size="lg" aria-label={gt`${{ label }} account`} />}
          >
            <GatewayAccountIcon gateway={gateway} />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              {/* Both rows fit the lg button's fixed h-12, which clips overflow. */}
              <div className="flex min-w-0 items-center gap-2 leading-4">
                <span className="min-w-0 flex-1 truncate text-sidebar-foreground">{name}</span>
                {loading ? (
                  <span aria-hidden className="h-3 w-10 shrink-0 rounded-sm bg-muted" />
                ) : balance !== null ? (
                  <span
                    className={cn(
                      "shrink-0 tabular-nums",
                      account?.lowBalance ? "text-warning" : "text-sidebar-foreground",
                    )}
                  >
                    {formatCurrency(balance, GATEWAY_ACCOUNTS[gateway].currency, locale)}
                  </span>
                ) : null}
              </div>
              {quota !== null || loading ? (
                <div className="flex h-3 items-center gap-2">
                  <div className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
                    {quota !== null ? (
                      <div
                        className={cn(
                          "h-full rounded-full",
                          account?.lowBalance ? "bg-warning" : "bg-primary",
                        )}
                        style={{ width: `${quota * 100}%` }}
                      />
                    ) : null}
                  </div>
                  {account?.lowBalance ? (
                    <span className="shrink-0 text-warning text-xs leading-none">{gt`Low balance`}</span>
                  ) : null}
                </div>
              ) : null}
            </div>
          </PopoverTrigger>
          <PopoverPopup side="top" align="start" width="sm" padding="compact">
            <SidebarGatewayAccountPanel
              environmentId={environmentId}
              onClose={() => setOpen(false)}
            />
          </PopoverPopup>
        </Popover>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

function SidebarGatewayAccountPanel({
  environmentId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const { account, status } = useGatewayAccount(environmentId, gateway);
  const logout = useAtomCommand(serverEnvironment.noexpLogout);
  const [signingOut, setSigningOut] = useState(false);
  const { label } = GATEWAY_ACCOUNTS[gateway];

  const leave = (to: "/usage" | "/settings/providers") => {
    onClose();
    if (isMobile) setOpenMobile(false);
    void navigate({ to });
  };
  const signOut = async () => {
    setSigningOut(true);
    await logout({ environmentId, input: { gateway } });
    setSigningOut(false);
    onClose();
  };

  return (
    <div className="flex flex-col gap-3 text-sm">
      <div className="flex items-center gap-2">
        <GatewayAccountIcon gateway={gateway} />
        <span className="min-w-0 flex-1 truncate font-medium">{account?.email ?? label}</span>
        <Button
          size="icon-sm"
          variant="ghost-muted"
          aria-label={gt`Refresh balance`}
          disabled={status.isPending}
          onClick={() => status.refresh()}
        >
          <RefreshCwIcon />
        </Button>
      </div>
      {account ? (
        <div className="flex flex-col gap-1">
          {account.balance !== null ? (
            <div
              className={cn(
                "text-2xl font-semibold tabular-nums",
                account.lowBalance && "text-warning",
              )}
            >
              {formatCurrency(account.balance, GATEWAY_ACCOUNTS[gateway].currency, locale)}
            </div>
          ) : null}
          {account.lowBalance ? (
            <div className="text-warning text-xs">
              {gt`Your ${{ label }} balance is low. Top up to keep using its models.`}
            </div>
          ) : null}
          {account.todaySpend !== undefined || account.monthSpend !== null ? (
            <div className="flex flex-wrap gap-x-1.5 text-muted-foreground text-xs">
              {account.todaySpend !== undefined ? (
                <span>{gt`Today ${{ amount: formatCurrency(account.todaySpend, GATEWAY_ACCOUNTS[gateway].currency, locale) }}`}</span>
              ) : null}
              {account.todaySpend !== undefined && account.monthSpend !== null ? (
                <span aria-hidden>·</span>
              ) : null}
              {account.monthSpend !== null ? (
                <span>{gt`This month ${{ amount: formatCurrency(account.monthSpend, GATEWAY_ACCOUNTS[gateway].currency, locale) }}`}</span>
              ) : null}
            </div>
          ) : null}
          <div className="text-muted-foreground text-xs">
            <T>
              Updated{" "}
              <Var>
                <RelativeTime timestamp={account.fetchedAt} />
              </Var>
            </T>
          </div>
        </div>
      ) : status.isPending ? (
        <div aria-hidden className="h-8 w-24 rounded-md bg-muted" />
      ) : null}
      {account && account.groups.length > 0 ? (
        <ul className="flex flex-col gap-1 text-xs">
          {account.groups.map((group) => (
            <li key={group.groupId} className="flex items-center gap-2">
              <span
                className={cn(
                  "min-w-0 flex-1 truncate",
                  group.state === "invalid" ? "text-destructive" : "text-muted-foreground",
                )}
              >
                {group.label}
              </span>
              {group.monthSpend !== null ? (
                <span className="shrink-0 tabular-nums">
                  {formatCurrency(group.monthSpend, GATEWAY_ACCOUNTS[gateway].currency, locale)}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      <Button
        size="sm"
        render={
          <a
            href={gatewayTopUpUrl(gateway, account?.origin)}
            target="_blank"
            rel="noopener noreferrer"
          />
        }
        onClick={onClose}
      >
        {gt`Top up`}
        <ExternalLinkIcon />
      </Button>
      <div className="flex flex-col">
        <Button className="justify-start" size="sm" variant="ghost" onClick={() => leave("/usage")}>
          <ChartNoAxesColumnIcon />
          {gt`Usage`}
        </Button>
        <Button
          className="justify-start"
          size="sm"
          variant="ghost"
          onClick={() => leave("/settings/providers")}
        >
          <GatewayAccountIcon gateway={gateway} />
          {gt`Account settings`}
        </Button>
        <Button
          className="justify-start"
          size="sm"
          variant="ghost-destructive"
          disabled={signingOut}
          onClick={() => void signOut()}
        >
          <LogOutIcon />
          {gt`Sign out of ${{ label }}`}
        </Button>
      </div>
    </div>
  );
}
