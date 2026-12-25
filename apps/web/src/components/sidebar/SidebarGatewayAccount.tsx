// 职责：主侧栏底部的 Berserk 账号行与弹出面板：登录入口、余额数字、充值、用量、设置与退出；账号退出后提示 N9 建的 API Key 仍有效。
// 边界：只读 `gatewayStatus` 与触发 `gatewayLogout`；网关调用全在服务端。
// 不变量：余额只显示一个数字（formatGatewayBalance），不显示币种、花费或配额条。
import {
  formatGatewayBalance,
  GATEWAY_ACCOUNTS,
  gatewayKeysUrl,
  gatewayTopUpUrl,
  REQUIRED_GATEWAY_ACCOUNT,
  type EnvironmentId,
} from "@n9tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { ChartNoAxesColumnIcon, ExternalLinkIcon, LogOutIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { ensureLocalApi } from "../../localApi";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { RelativeTime } from "../RelativeTime";
import { GatewayAccountIcon, useGatewayAccount } from "../settings/GatewayAccountCard";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";
import { stackedThreadToast, toastManager } from "../ui/toast";

const gateway = REQUIRED_GATEWAY_ACCOUNT;

/** The signed-in Berserk account and its balance, pinned to the bottom of the main sidebar. */
export function SidebarGatewayAccount() {
  const environmentId = usePrimaryEnvironmentId();
  if (environmentId === null) return null;
  return <SidebarGatewayAccountRow environmentId={environmentId} />;
}

function SidebarGatewayAccountRow({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const { canManage, active, account, status } = useGatewayAccount(environmentId, gateway);
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const [open, setOpen] = useState(false);
  const keyNotice = useRef<string | null>(null);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- withdraws the sign-out toast once the account is signed in again
  useEffect(() => {
    if (!active || keyNotice.current === null) return;
    toastManager.close(keyNotice.current);
    keyNotice.current = null;
  }, [active]);
  const { label } = GATEWAY_ACCOUNTS[gateway];
  const notifyKeyLeftBehind = (keysUrl: string) => {
    const id = toastManager.add(
      stackedThreadToast({
        type: "info",
        title: gt`${{ label }} account`,
        description: gt`Signed out. The API key N9 created on ${{ label }} still works until you delete it in the console.`,
        timeout: 0,
        actionProps: {
          children: gt`Open API keys`,
          onClick: () => {
            toastManager.close(id);
            void ensureLocalApi().shell.openExternal(keysUrl);
          },
        },
      }),
    );
    keyNotice.current = id;
  };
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

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger
            render={<SidebarMenuButton size="lg" aria-label={gt`${{ label }} account`} />}
          >
            <GatewayAccountIcon gateway={gateway} />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <div className="flex min-w-0 items-center gap-2 leading-4">
                <span className="min-w-0 flex-1 truncate text-sidebar-foreground">{name}</span>
                {loading ? (
                  <span aria-hidden className="h-3 w-10 shrink-0 rounded-sm bg-muted" />
                ) : balance !== null ? (
                  <span className="shrink-0 tabular-nums text-sidebar-foreground">
                    {formatGatewayBalance(balance)}
                  </span>
                ) : null}
              </div>
            </div>
          </PopoverTrigger>
          <PopoverPopup side="top" align="start" width="sm" padding="compact">
            <SidebarGatewayAccountPanel
              environmentId={environmentId}
              onClose={() => setOpen(false)}
              onKeyLeftBehind={notifyKeyLeftBehind}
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
  onKeyLeftBehind,
}: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
  readonly onKeyLeftBehind: (keysUrl: string) => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const { account, status } = useGatewayAccount(environmentId, gateway);
  const logout = useAtomCommand(serverEnvironment.gatewayLogout);
  const [signingOut, setSigningOut] = useState(false);
  const { label } = GATEWAY_ACCOUNTS[gateway];

  const leave = (to: "/usage" | "/settings/providers") => {
    onClose();
    if (isMobile) setOpenMobile(false);
    void navigate({ to });
  };
  const signOut = async () => {
    setSigningOut(true);
    // A pasted key is the user's own; only an account sign-in left a key N9 created.
    const keysUrl = account?.email === undefined ? null : gatewayKeysUrl(gateway, account.origin);
    const result = await logout({ environmentId, input: { gateway } });
    setSigningOut(false);
    onClose();
    if (result._tag === "Success" && keysUrl !== null) onKeyLeftBehind(keysUrl);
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
            <div className="text-2xl font-semibold tabular-nums">
              {formatGatewayBalance(account.balance)}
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
