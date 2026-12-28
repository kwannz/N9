// 职责：房间页的路由入口：把 `env`、`room`、`bot`、`new` 与 `project` 查询参数校验后交给页面，环境始终由地址钉住。
// 边界：只做参数收敛；页面与数据都在 components/rooms 下。
// 不变量：空白或超长参数一律丢弃，数字等非字符串不会漏进搜索状态。
import { createFileRoute } from "@tanstack/react-router";

import { RoomsPage, type RoomsSearch } from "../components/rooms/RoomsPage";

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
    bot: readParam(raw.bot),
    new: readParam(raw.new),
    project: readParam(raw.project),
  }),
  component: RoomsPage,
});
