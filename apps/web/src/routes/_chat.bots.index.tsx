// 职责：`/bots` 列表页的路由入口。
import { createFileRoute } from "@tanstack/react-router";

import { BotsPage } from "../components/rooms/BotsPage";

export const Route = createFileRoute("/_chat/bots/")({
  component: BotsPage,
});
