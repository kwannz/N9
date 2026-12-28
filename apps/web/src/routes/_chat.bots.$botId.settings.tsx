// 职责：`/bots/$botId/settings` 独立 Bot 详细设置面板的路由入口。
import { createFileRoute } from "@tanstack/react-router";

import { BotSettingsPage } from "../components/rooms/BotsPage";

export const Route = createFileRoute("/_chat/bots/$botId/settings")({
  component: BotSettingsPage,
});
