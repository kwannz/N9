// 职责：`/rooms/$roomId` 群聊三栏工作台路由入口。
import { createFileRoute } from "@tanstack/react-router";

import { OrcaGroupWorkbenchRoutePage } from "../components/bot-workbench/OrcaWorkbenchShell";

export const Route = createFileRoute("/_chat/rooms/$roomId")({
  component: OrcaGroupWorkbenchRoutePage,
});
