// 职责：独立 Bot 列表页（/bots）与 Bot 会话窗口（/bots/$botId）；?bot= 旧链接在路由层重定向到这里。
// 边界：只读 bots.list 查询与 BotConversationView；不创建房间，不包含 Room 成员导航。
import { EnvironmentId, type EnvironmentId as EnvironmentIdType } from "@n9tools/contracts";
import { activeBots } from "@n9tools/client-runtime/state/bots";
import { useAtomValue } from "@effect/atom-react";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon, LayoutTemplateIcon } from "lucide-react";
import { useState } from "react";

import { isElectron } from "~/env";
import { useObservedWidth } from "../../hooks/useObservedWidth";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useEnvironmentQuery } from "../../state/query";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { BotConversationView } from "./BotConversationView";
import { BotCreateDialog } from "./BotCreateDialog";
import { botEnvironment, botTemplateEnvironment } from "./roomAtoms";
import { useRoomsLabsEnabled } from "./roomLabs";

/** Below this page width the bot list and the conversation take turns. */
const BOTS_COMPACT_MAX_WIDTH = 640;

export interface BotsSearch {
  readonly env?: string | undefined;
}

function BotsSurface(props: { readonly botId?: string | undefined }) {
  const gt = useGT();
  const navigate = useNavigate();
  const search = useSearch({ from: "/_chat/bots" });
  const params = useParams({ strict: false });
  const routeBotId = props.botId ?? (typeof params.botId === "string" ? params.botId : undefined);
  const [creatingBot, setCreatingBot] = useState(false);
  const labsEnabled = useRoomsLabsEnabled();

  const connectedIds = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();

  const connected = environments.filter((environment) =>
    connectedIds.includes(environment.environmentId),
  );
  const asked = search.env === undefined ? null : EnvironmentId.make(search.env);
  const environmentId: EnvironmentIdType | null =
    asked !== null
      ? (connected.find((environment) => environment.environmentId === asked)?.environmentId ??
        null)
      : (connected.find((environment) => environment.environmentId === primaryEnvironmentId)
          ?.environmentId ??
        connected[0]?.environmentId ??
        null);

  const botsQuery = useEnvironmentQuery(
    environmentId === null ? null : botEnvironment.list({ environmentId, input: {} }),
  );
  const canCreateBot = useAtomValue(botEnvironment.create.permissionAtom(environmentId));
  const canCreateTemplate = useAtomValue(
    botTemplateEnvironment.create.permissionAtom(environmentId),
  );
  const botsLoading = botsQuery.isPending && botsQuery.data === null;
  const bots = activeBots(botsQuery.data?.bots ?? []);
  const [layoutRef, compact] = useObservedWidth<HTMLDivElement>(BOTS_COMPACT_MAX_WIDTH);
  const environmentLabel =
    environmentId === null
      ? null
      : (connected.find((environment) => environment.environmentId === environmentId)?.label ??
        environmentId);

  if (!labsEnabled) {
    return (
      <SidebarInset {...workspaceAreaProps("rooms", 1)} className="h-dvh">
        <WorkspacePageHeader electron={isElectron} className="border-b" />
        <div className="mx-auto flex max-w-md flex-col items-center gap-3 p-8 text-center">
          <h1 className="font-semibold text-xl">
            <T>N9 Bots are off</T>
          </h1>
          <p className="text-muted-foreground text-sm">
            <T>Turn on N9 Bots in Labs to open N9 Bots from the command palette.</T>
          </p>
          <Button render={<Link to="/settings/labs" />}>
            <T>Open Labs</T>
          </Button>
        </div>
      </SidebarInset>
    );
  }
  return (
    <SidebarInset
      {...workspaceAreaProps("rooms", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div ref={layoutRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          {compact && routeBotId !== undefined ? (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={gt`All bots`}
              render={<Link to="/bots" search={{ env: environmentId ?? search.env }} />}
            >
              <ArrowLeftIcon />
            </Button>
          ) : null}
          <h1 className="min-w-0 flex-1 truncate font-semibold">
            <T>Bots</T>
          </h1>
          {connected.length > 1 && environmentId !== null ? (
            <Select
              value={environmentId}
              onValueChange={(value) => {
                if (typeof value === "string") {
                  void navigate({
                    to: "/bots",
                    search: { env: EnvironmentId.make(value) },
                    replace: true,
                  });
                }
              }}
            >
              <SelectTrigger size="sm" className="w-auto max-w-72" aria-label={gt`Environment`}>
                <SelectValue>{environmentLabel ?? environmentId}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {connected.map((environment) => (
                  <SelectItem key={environment.environmentId} value={environment.environmentId}>
                    {environment.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : environmentLabel === null || compact ? null : (
            <span className="truncate text-muted-foreground text-xs">{environmentLabel}</span>
          )}
          <Button
            type="button"
            size="compact"
            variant="outline"
            disabled={!canCreateBot}
            onClick={() => setCreatingBot(true)}
          >
            <T>New Bot</T>
          </Button>
          <Button
            type="button"
            size="compact"
            variant="outline"
            disabled={environmentId === null || !canCreateTemplate}
            render={
              <Link
                to="/bot-templates"
                search={{ env: environmentId ?? undefined }}
                aria-disabled={environmentId === null || !canCreateTemplate || undefined}
                tabIndex={environmentId === null || !canCreateTemplate ? -1 : undefined}
                onClick={(event) => {
                  if (environmentId === null || !canCreateTemplate) event.preventDefault();
                }}
              />
            }
          >
            <LayoutTemplateIcon />
            <T>Bot templates</T>
          </Button>
        </WorkspacePageHeader>
        <div className="flex min-h-0 min-w-0 flex-1">
          <aside
            aria-label={gt`Bots`}
            className={cn(
              "min-h-0 shrink-0 flex-col border-border/60",
              // A narrow page shows the list or one bot, never both squeezed side by side.
              !compact ? "flex w-56 border-e" : routeBotId === undefined ? "flex w-full" : "hidden",
            )}
          >
            <div className="flex flex-col gap-1.5 border-b border-border/60 px-3 py-2">
              <span className="min-w-0 truncate whitespace-nowrap font-medium text-sm">
                <T>Bots</T>
              </span>
            </div>
            <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-2">
              {environmentId === null ? (
                <p className="p-2 text-muted-foreground text-sm">
                  {asked === null ? (
                    <T>Connect an environment to use N9 Bots.</T>
                  ) : (
                    <T>This environment is not connected.</T>
                  )}
                </p>
              ) : botsQuery.error !== null ? (
                <>
                  <p role="alert" className="p-2 text-destructive text-sm">
                    {botsQuery.error}
                  </p>
                  <Button size="compact" variant="outline" onClick={() => botsQuery.refresh()}>
                    <T>Retry</T>
                  </Button>
                </>
              ) : botsLoading ? (
                <p role="status" className="p-2 text-muted-foreground text-sm">
                  <T>Loading Bots…</T>
                </p>
              ) : bots.length === 0 ? (
                <p className="p-2 text-muted-foreground text-sm">
                  {compact ? (
                    <T>Create a Bot to chat with it outside rooms.</T>
                  ) : (
                    <T>No Bots yet.</T>
                  )}
                </p>
              ) : (
                <ul className="flex flex-col gap-1">
                  {bots.map((bot) => (
                    <li key={bot.botId}>
                      <Link
                        to="/bots/$botId"
                        params={{ botId: bot.botId }}
                        search={{ env: environmentId ?? undefined }}
                        className="flex cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-start hover:bg-accent data-[selected=true]:bg-accent"
                        data-selected={bot.botId === routeBotId ? "true" : undefined}
                      >
                        <span className="truncate font-medium text-sm">{bot.name}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </aside>
          {routeBotId !== undefined && environmentId !== null ? (
            <BotConversationView
              key={`${environmentId}:${routeBotId}`}
              environmentId={environmentId}
              botId={routeBotId}
            />
          ) : (
            <div
              className={cn(
                "min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center",
                compact && routeBotId === undefined ? "hidden" : "flex",
              )}
            >
              {environmentId === null ? (
                <>
                  <p className="font-medium">
                    {asked === null ? (
                      <T>Connect an environment to use N9 Bots.</T>
                    ) : (
                      <T>This environment is not connected.</T>
                    )}
                  </p>
                  <p className="max-w-sm text-muted-foreground text-sm">
                    <T>Connect an environment in Settings to start using N9 Bots.</T>
                  </p>
                </>
              ) : botsQuery.error !== null ? (
                <>
                  <p role="alert" className="text-destructive text-sm">
                    {botsQuery.error}
                  </p>
                  <Button size="compact" variant="outline" onClick={() => botsQuery.refresh()}>
                    <T>Retry</T>
                  </Button>
                </>
              ) : botsLoading ? (
                <p role="status" className="text-muted-foreground text-sm">
                  <T>Loading Bots…</T>
                </p>
              ) : bots.length === 0 ? (
                <>
                  <p className="font-medium">
                    <T>No Bots yet.</T>
                  </p>
                  <p className="max-w-sm text-muted-foreground text-sm">
                    <T>Create a Bot to chat with it outside rooms.</T>
                  </p>
                </>
              ) : (
                <p className="font-medium">
                  <T>Pick a Bot</T>
                </p>
              )}
            </div>
          )}
        </div>
        {environmentId === null ? null : (
          <BotCreateDialog
            environmentId={environmentId}
            open={creatingBot}
            onOpenChange={setCreatingBot}
            onCreated={(bot) => {
              setCreatingBot(false);
              void navigate({
                to: "/bots/$botId",
                params: { botId: bot.botId },
                search: { env: environmentId },
              });
            }}
          />
        )}
      </div>
    </SidebarInset>
  );
}

export function BotsPage() {
  return <BotsSurface />;
}

export function BotContentPage() {
  const { botId } = useParams({ from: "/_chat/bots/$botId" });
  return <BotsSurface botId={botId} />;
}
