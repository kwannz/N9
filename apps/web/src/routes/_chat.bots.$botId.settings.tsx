// 职责：`/bots/$botId/settings` 独立 Bot 三栏工作台设置面板路由入口。
import { createFileRoute } from "@tanstack/react-router";

import { OrcaBotSettingsRoutePage } from "../components/bot-workbench/OrcaWorkbenchShell";

export const Route = createFileRoute("/_chat/bots/$botId/settings")({
  component: OrcaBotSettingsRoutePage,
});
