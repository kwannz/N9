// 职责：`/bots/$botId` 独立 Bot 子路由布局容器，承载会话（index）与详细设置（settings）。
import { Outlet, createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/_chat/bots/$botId")({
  component: () => <Outlet />,
});
