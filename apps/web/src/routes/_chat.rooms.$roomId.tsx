// 职责：`/rooms/$roomId` 房间内容窗口的路由入口。
import { createFileRoute } from "@tanstack/react-router";

import { RoomContentPage } from "../components/rooms/RoomsPage";

export const Route = createFileRoute("/_chat/rooms/$roomId")({
  component: RoomContentPage,
});
