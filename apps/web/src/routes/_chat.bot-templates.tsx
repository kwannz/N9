// 职责：模板管理页的路由入口：校验 env / new 查询参数后渲染管理页。
import { createFileRoute } from "@tanstack/react-router";

import { BotTemplatesPage, type BotTemplatesSearch } from "../components/rooms/BotTemplatesPage";

const PARAM_MAX = 200;
const readParam = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().slice(0, PARAM_MAX).trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

export const Route = createFileRoute("/_chat/bot-templates")({
  validateSearch: (raw: Record<string, unknown>): BotTemplatesSearch => ({
    env: readParam(raw.env),
    new: readParam(raw.new),
  }),
  component: BotTemplatesPage,
});
