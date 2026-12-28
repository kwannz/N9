// 职责：管理 Bots 弹窗里的技能与 MCP 开关，以及把 OpenClaw 接到本机 N9 的入口。
// 边界：只读写 openClawBots.listBotPlugins / bindMcpChannel；新增或安装 MCP 服务器与技能仍在设置里做。
// 不变量：只列出本机已有的项目，不下载也不安装；没有单独设置过的项目跟随设置，并能随时改回跟随。
import type { EnvironmentId, OpenClawBotPlugin, ProjectId, RoomBot } from "@n9tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { MCP_APPS } from "../mcp/mcpApps";
import { openUseInAnotherApp } from "../mcp/useInAnotherAppDialogStore";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { botManagementEnvironment } from "./botManagementAtoms";
import { roomCommandFailure } from "./roomCommandResult";

const OPENCLAW = MCP_APPS.find((app) => app.id === "openclaw");

export function BotPluginsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly bot: Pick<RoomBot, "id" | "name">;
  readonly canEdit: boolean;
}) {
  const m = useMessages();
  const { environmentId, projectId, bot } = props;
  const query = useEnvironmentQuery(
    botManagementEnvironment.plugins({ environmentId, input: { botId: bot.id, projectId } }),
    m,
  );
  const bind = useAtomCommand(botManagementEnvironment.bindPlugin, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const setSwitch = async (plugin: OpenClawBotPlugin, enabled: boolean | null) => {
    setBusy(true);
    const result = await bind({
      environmentId,
      input: { botId: bot.id, projectId, kind: plugin.kind, name: plugin.name, enabled },
    });
    setBusy(false);
    setError(roomCommandFailure(result));
  };
  const plugins = query.data?.plugins ?? [];
  const list = (kind: OpenClawBotPlugin["kind"]) => (
    <ul className="flex flex-col divide-y divide-border/60">
      {plugins
        .filter((plugin) => plugin.kind === kind)
        .map((plugin) => (
          <li key={plugin.name} className="flex items-center gap-3 py-2">
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium text-sm">{plugin.name}</p>
              <p className="line-clamp-2 break-words text-muted-foreground text-xs">
                {plugin.summary}
              </p>
            </div>
            {plugin.override === null ? null : (
              <Button
                size="compact"
                variant="ghost"
                disabled={!props.canEdit || busy}
                onClick={() => void setSwitch(plugin, null)}
              >
                <T>Follow settings</T>
              </Button>
            )}
            <Switch
              checked={plugin.enabled}
              disabled={!props.canEdit || busy}
              aria-label={`${bot.name}: ${plugin.name}`}
              onCheckedChange={(enabled) => void setSwitch(plugin, enabled)}
            />
          </li>
        ))}
    </ul>
  );
  const has = (kind: OpenClawBotPlugin["kind"]) => plugins.some((plugin) => plugin.kind === kind);
  return (
    <section className="flex flex-col gap-4">
      <p className="text-muted-foreground text-xs">
        <T>Changes apply from the bot's next turn, in every room it is in.</T>
      </p>
      {query.error !== null ? (
        <p role="alert" className="text-destructive text-sm">
          {query.error}
        </p>
      ) : query.data === null ? (
        <p role="status" className="text-muted-foreground text-sm">
          <T>Loading skills and MCP servers…</T>
        </p>
      ) : (
        <>
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-2">
              <h4 className="font-medium text-sm">
                <T>MCP servers</T>
              </h4>
              <Button
                size="compact"
                variant="ghost"
                render={
                  <Link
                    to="/settings/tools"
                    search={{ machine: environmentId }}
                    hash="mcp-servers"
                  />
                }
              >
                <T>Add in Settings</T>
              </Button>
            </div>
            {has("mcp") ? (
              list("mcp")
            ) : (
              <p className="text-muted-foreground text-xs">
                <T>No MCP servers yet.</T>
              </p>
            )}
          </div>
          <div className="flex flex-col gap-1">
            <h4 className="font-medium text-sm">
              <T>Skills</T>
            </h4>
            {has("skill") ? (
              list("skill")
            ) : (
              <p className="text-muted-foreground text-xs">
                <T>No skills found on this machine.</T>
              </p>
            )}
          </div>
        </>
      )}
      {error === null ? null : (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}
      {OPENCLAW === undefined ? null : (
        <div className="flex items-center gap-3 rounded-md border border-border/60 p-3">
          <img src={OPENCLAW.logo} alt="" className="size-6 shrink-0" />
          <p className="min-w-0 flex-1 text-sm">
            <T>Let an OpenClaw you run elsewhere use this N9 over MCP.</T>
          </p>
          <Button
            size="compact"
            variant="outline"
            onClick={() => openUseInAnotherApp(environmentId)}
          >
            <T>Connect</T>
          </Button>
        </div>
      )}
    </section>
  );
}
