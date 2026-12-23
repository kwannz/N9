// 职责：房间模块布局路由：把旧 `?room=` 和 `?bot=` 链接重定向到对应页面。
// 边界：仅做参数收敛与跳转；页面与数据都在 components/rooms 下。
import { Outlet, createFileRoute, redirect } from "@tanstack/react-router";

import type { RoomsSearch } from "../components/rooms/RoomsPage";

const PARAM_MAX = 200;

const readParam = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().slice(0, PARAM_MAX).trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

export const Route = createFileRoute("/_chat/rooms")({
  validateSearch: (raw: Record<string, unknown>): RoomsSearch => ({
    env: readParam(raw.env),
    room: readParam(raw.room),
    member: readParam(raw.member),
    thread: readParam(raw.thread),
    memberSettings: readParam(raw.memberSettings),
    new: readParam(raw.new),
    project: readParam(raw.project),
  }),
  beforeLoad: ({ location }) => {
    const params = new URLSearchParams(location.searchStr);
    const room = params.get("room")?.trim();
    if (room !== undefined && room.length > 0) {
      const env = params.get("env")?.trim();
      throw redirect({
        to: "/rooms/$roomId",
        params: { roomId: room },
        ...(env !== undefined && env.length > 0 ? { search: { env } } : {}),
        replace: true,
      });
    }
    const bot = params.get("bot")?.trim();
    if (bot === undefined || bot.length === 0) return;
    const env = params.get("env")?.trim();
    throw redirect({
      to: "/bots/$botId",
      params: { botId: bot },
      ...(env !== undefined && env.length > 0 ? { search: { env } } : {}),
      replace: true,
    });
  },
  component: () => <Outlet />,
});
