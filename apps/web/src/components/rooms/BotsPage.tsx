// 职责：独立 Bot 列表页（/bots）、Bot 会话窗口（/bots/$botId）与 Bot 详细设置页（/bots/$botId/settings）。
// 边界：读 bots.list / rooms.list 查询，支持 Show deleted、删除/恢复/永久删除 Bot 与快捷进入设置；不包含 Room 成员导航。
import {
  EnvironmentId,
  type Bot,
  type EnvironmentId as EnvironmentIdType,
} from "@n9tools/contracts";
import { activeBots } from "@n9tools/client-runtime/state/bots";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { part, plural, T, useGT } from "gt-react";
import {
  ArchiveRestoreIcon,
  ArrowLeftIcon,
  LayoutTemplateIcon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  SettingsIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { isElectron } from "~/env";
import { requestConfirmDialog } from "../../confirmDialog";
import { useObservedWidth } from "../../hooks/useObservedWidth";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useEnvironmentQuery } from "../../state/query";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SidebarInset } from "../ui/sidebar";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { BotConversationView } from "./BotConversationView";
import { BotCreateDialog } from "./BotCreateDialog";
import { BotSettingsView } from "./BotSettingsView";
import { botEnvironment, roomEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";
import { useRoomsLabsEnabled } from "./roomLabs";

/** Below this page width the bot list and the conversation take turns. */
const BOTS_COMPACT_MAX_WIDTH = 640;
const ALWAYS_ALLOWED = Atom.make(true);

export interface BotsSearch {
  readonly env?: string | undefined;
}

function BotsSurface(props: {
  readonly botId?: string | undefined;
  readonly view?: "chat" | "settings" | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const ownerWindow = useOwnerWindow();
  const search = useSearch({ from: "/_chat/bots" });
  const params = useParams({ strict: false });
  const routeBotId = props.botId ?? (typeof params.botId === "string" ? params.botId : undefined);
  const activeView = props.view ?? "chat";
  const [creatingBot, setCreatingBot] = useState(false);
  const [showDeleted, setShowDeleted] = useState(false);
  const [openMenuBotId, setOpenMenuBotId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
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
    environmentId === null
      ? null
      : botEnvironment.list({
          environmentId,
          input: showDeleted ? { includeDeleted: true } : {},
        }),
  );
  const roomsQuery = useEnvironmentQuery(
    environmentId === null || !roomEnvironment?.list
      ? null
      : roomEnvironment.list({ environmentId, input: {} }),
  );
  const canCreateBot = useAtomValue(botEnvironment.create.permissionAtom(environmentId));
  const canRemoveBot = useAtomValue(
    botEnvironment.remove?.permissionAtom?.(environmentId) ?? ALWAYS_ALLOWED,
  );
  const canRestoreBot = useAtomValue(
    botEnvironment.restore?.permissionAtom?.(environmentId) ?? ALWAYS_ALLOWED,
  );
  const removeBotCommand = useAtomCommand(botEnvironment.remove, { reportFailure: false });
  const restoreBotCommand = useAtomCommand(botEnvironment.restore, { reportFailure: false });
  const botsLoading = botsQuery.isPending && botsQuery.data === null;
  const allBots = botsQuery.data?.bots ?? [];
  const bots = showDeleted ? allBots : activeBots(allBots);
  const [layoutRef, compact] = useObservedWidth<HTMLDivElement>(BOTS_COMPACT_MAX_WIDTH);
  const environmentLabel =
    environmentId === null
      ? null
      : (connected.find((environment) => environment.environmentId === environmentId)?.label ??
        environmentId);

  const activeRoomCountForBot = (botId: string) =>
    (roomsQuery?.data?.rooms ?? []).filter(
      (summary) =>
        summary.room.archivedAt === null &&
        summary.members.some(
          (member) =>
            member.kind === "bot" &&
            member.status !== "removed" &&
            (member.sourceBotId === botId || member.botId === botId),
        ),
    ).length;

  const softDeleteBot = async (bot: Bot) => {
    if (environmentId === null || !canRemoveBot) return;
    const roomCount = activeRoomCountForBot(bot.botId);
    const confirmMessage =
      roomCount > 0
        ? gt`Delete ${{ name: bot.name }}? Active runs will be stopped and this Bot will be removed from ${plural({ count: roomCount }, { one: part`${{ count: roomCount }} active room`, other: part`${{ count: roomCount }} active rooms` })}. You can restore it later from the deleted Bots view.`
        : gt`Delete ${{ name: bot.name }}? Active runs will be stopped. You can restore it later from the deleted Bots view.`;
    const confirmed = await (requestConfirmDialog(
      confirmMessage,
      { variant: "destructive" },
      ownerWindow,
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    setActionError(null);
    const result = await removeBotCommand({
      environmentId,
      input: { botId: bot.botId, mode: "soft", removeFromRooms: true },
    });
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      setActionError(failure);
      return;
    }
    roomsQuery?.refresh();
  };

  const restoreBot = async (bot: Bot) => {
    if (environmentId === null || !canRestoreBot) return;
    setActionError(null);
    const result = await restoreBotCommand({
      environmentId,
      input: { botId: bot.botId },
    });
    const failure = roomCommandFailure(result);
    if (failure !== null) setActionError(failure);
  };

  const hardDeleteBot = async (bot: Bot) => {
    if (environmentId === null || !canRemoveBot) return;
    const confirmed = await (requestConfirmDialog(
      gt`Permanently delete ${{ name: bot.name }}? Its shared memory and settings will be removed for good and cannot be restored.`,
      { variant: "destructive" },
      ownerWindow,
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    setActionError(null);
    const result = await removeBotCommand({
      environmentId,
      input: { botId: bot.botId, mode: "hard" },
    });
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      setActionError(failure);
      return;
    }
    roomsQuery?.refresh();
    if (routeBotId === bot.botId) {
      void navigate({ to: "/bots", search: { env: environmentId }, replace: true });
    }
  };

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
            disabled={environmentId === null}
            render={
              <Link
                to="/bot-templates"
                search={{ env: environmentId ?? undefined }}
                aria-disabled={environmentId === null || undefined}
                tabIndex={environmentId === null ? -1 : undefined}
                onClick={(event) => {
                  if (environmentId === null) event.preventDefault();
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
              !compact ? "flex w-60 border-e" : routeBotId === undefined ? "flex w-full" : "hidden",
            )}
          >
            <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
              <span className="min-w-0 truncate whitespace-nowrap font-medium text-sm">
                <T>Bots</T>
              </span>
              <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-muted-foreground text-xs">
                <Checkbox
                  checked={showDeleted}
                  onCheckedChange={(checked) => setShowDeleted(checked === true)}
                />
                <T>Show deleted</T>
              </label>
            </div>
            {actionError === null ? null : (
              <p
                role="alert"
                className="border-b border-border/60 px-3 py-2 text-destructive text-xs"
              >
                {actionError}
              </p>
            )}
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
                  {bots.map((bot) => {
                    const deleted = bot.status === "deleted";
                    const selected = bot.botId === routeBotId;
                    const menuOpen = openMenuBotId === bot.botId;
                    return (
                      <li
                        key={bot.botId}
                        className="group/bot flex items-center gap-0.5 rounded-md hover:bg-accent data-[selected=true]:bg-accent"
                        data-selected={selected ? "true" : undefined}
                        onContextMenu={(event) => {
                          event.preventDefault();
                          setOpenMenuBotId(bot.botId);
                        }}
                      >
                        <Link
                          to={activeView === "settings" ? "/bots/$botId/settings" : "/bots/$botId"}
                          params={{ botId: bot.botId }}
                          search={{ env: environmentId ?? undefined }}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1.5 text-start"
                          data-selected={selected ? "true" : undefined}
                        >
                          <span className="min-w-0 flex-1 truncate font-medium text-sm">
                            {bot.name}
                          </span>
                          {deleted ? (
                            <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
                              <T>Deleted</T>
                            </span>
                          ) : null}
                        </Link>
                        <Menu
                          open={menuOpen}
                          onOpenChange={(open) => setOpenMenuBotId(open ? bot.botId : null)}
                        >
                          <MenuTrigger
                            aria-label={gt`More actions for ${{ name: bot.name }}`}
                            title={gt`More actions for ${{ name: bot.name }}`}
                            className={cn(
                              "me-1 flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-hidden ring-ring transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset",
                              menuOpen ? "opacity-100" : "opacity-0 group-hover/bot:opacity-100",
                            )}
                          >
                            <MoreHorizontalIcon className="size-3.5" aria-hidden />
                          </MenuTrigger>
                          <MenuPopup align="end">
                            <MenuItem
                              onClick={() =>
                                void navigate({
                                  to: "/bots/$botId",
                                  params: { botId: bot.botId },
                                  search: { env: environmentId },
                                })
                              }
                            >
                              <MessageSquareIcon aria-hidden />
                              <T>Open conversation</T>
                            </MenuItem>
                            <MenuItem
                              onClick={() =>
                                void navigate({
                                  to: "/bots/$botId/settings",
                                  params: { botId: bot.botId },
                                  search: { env: environmentId },
                                })
                              }
                            >
                              <SettingsIcon aria-hidden />
                              <T>Bot settings</T>
                            </MenuItem>
                            <MenuSeparator />
                            {deleted ? (
                              <>
                                <MenuItem
                                  disabled={!canRestoreBot}
                                  onClick={() => void restoreBot(bot)}
                                >
                                  <ArchiveRestoreIcon aria-hidden />
                                  <T>Restore</T>
                                </MenuItem>
                                <MenuItem
                                  variant="destructive"
                                  disabled={!canRemoveBot}
                                  onClick={() => void hardDeleteBot(bot)}
                                >
                                  <Trash2Icon aria-hidden />
                                  <T>Delete permanently</T>
                                </MenuItem>
                              </>
                            ) : (
                              <MenuItem
                                variant="destructive"
                                disabled={!canRemoveBot}
                                onClick={() => void softDeleteBot(bot)}
                              >
                                <Trash2Icon aria-hidden />
                                <T>Delete</T>
                              </MenuItem>
                            )}
                          </MenuPopup>
                        </Menu>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </aside>
          {routeBotId !== undefined && environmentId !== null ? (
            activeView === "settings" ? (
              <BotSettingsView
                key={`${environmentId}:${routeBotId}:settings`}
                environmentId={environmentId}
                botId={routeBotId}
              />
            ) : (
              <BotConversationView
                key={`${environmentId}:${routeBotId}`}
                environmentId={environmentId}
                botId={routeBotId}
              />
            )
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
  return <BotsSurface botId={botId} view="chat" />;
}

export function BotSettingsPage() {
  const { botId } = useParams({ from: "/_chat/bots/$botId/settings" });
  return <BotsSurface botId={botId} view="settings" />;
}
