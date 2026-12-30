// 职责：`/bots/$botId` 独立 Bot 三栏工作台默认子路由入口。
import { createFileRoute } from "@tanstack/react-router";

import { OrcaBotWorkbenchRoutePage } from "../components/bot-workbench/OrcaWorkbenchShell";

export const Route = createFileRoute("/_chat/bots/$botId/")({
  component: OrcaBotWorkbenchRoutePage,
});
