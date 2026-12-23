// 职责：`/bots/$botId` 独立 Bot 会话窗口的路由入口。
import { createFileRoute } from "@tanstack/react-router";

import { BotContentPage } from "../components/rooms/BotsPage";

export const Route = createFileRoute("/_chat/bots/$botId")({
  component: BotContentPage,
});
