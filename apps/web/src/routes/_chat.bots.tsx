// 职责：独立 Bots 页面的布局路由：校验 env 查询参数后渲染子路由。
import { Outlet, createFileRoute } from "@tanstack/react-router";

import type { BotsSearch } from "../components/rooms/BotsPage";

const PARAM_MAX = 200;
const readParam = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().slice(0, PARAM_MAX).trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

export const Route = createFileRoute("/_chat/bots")({
  validateSearch: (raw: Record<string, unknown>): BotsSearch => ({
    env: readParam(raw.env),
  }),
  component: () => <Outlet />,
});
