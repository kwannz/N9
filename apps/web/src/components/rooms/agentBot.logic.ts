// 职责：把一个环境的房间摘要整理成 AgentBot 工作区要的形状：某项目的群聊、每个 Bot 的私聊、归档数量，以及当前该显示哪个房间。
// 边界：只读 contracts 形状，不发 RPC、不依赖 React；侧栏与工作区共用，保证高亮项与主区一致。
// 不变量：房间只归在主文件夹所属的项目下，不重复出现；私聊按固定编号（directRoomId）认，加人、改名或移走 Bot 都不变；
// 没有固定编号的旧私聊按形状认最早的一个，其余照常列为普通房间。
import {
  BotId,
  directRoomId,
  roomFolderIds,
  type ProjectId,
  type Room,
  type RoomMember,
} from "@n9tools/contracts";

import type { BotSelection } from "../chat/workspaceModeStore";

export interface ProjectRoom {
  readonly room: Pick<
    Room,
    "id" | "name" | "projectId" | "folders" | "replyPolicy" | "archivedAt" | "createdAt"
  >;
  readonly members: ReadonlyArray<Pick<RoomMember, "kind" | "botId" | "name">>;
}

/** The fixed id of a project's private chat, up to the bot. An id schema refuses an empty one. */
const fixedIdPrefix = (projectId: ProjectId) =>
  directRoomId(projectId, BotId.make("_")).slice(0, -1);

/**
 * The bot a room is a private chat with, or null for a group. The fixed id decides, so the chat
 * stays one while its bot is renamed or away. Rooms from before that id are told by their shape.
 */
export function directChatBotId({ room, members }: ProjectRoom): string | null {
  const prefix = fixedIdPrefix(room.projectId);
  if (room.id.startsWith(prefix)) return room.id.slice(prefix.length);
  const [bot, ...others] = members.filter((member) => member.kind === "bot");
  if (bot === undefined || others.length > 0 || room.replyPolicy !== "all") return null;
  return bot.name === room.name && roomFolderIds(room).length === 1 ? bot.botId : null;
}

export function projectRooms<Summary extends ProjectRoom>(
  rooms: ReadonlyArray<Summary>,
  projectId: ProjectId | null,
) {
  const own = rooms.filter((summary) => summary.room.projectId === projectId);
  const active = own.filter((summary) => summary.room.archivedAt === null);
  const directByBot = new Map<string, Summary>();
  // The fixed id first, then the earliest; the id settles a tie, so every client picks the same.
  const rank = ({ room }: Summary) =>
    `${room.id.startsWith(fixedIdPrefix(room.projectId)) ? "" : room.createdAt} ${room.id}`;
  for (const summary of active) {
    const botId = directChatBotId(summary);
    if (botId === null) continue;
    const earliest = directByBot.get(botId);
    if (earliest === undefined || rank(summary) < rank(earliest)) directByBot.set(botId, summary);
  }
  const direct = new Set(directByBot.values());
  const groups = active.filter((summary) => !direct.has(summary));
  const archivedCount = own.length - active.length;
  return { groups, directByBot, archivedCount };
}

/**
 * The room on screen. A picked room wins, even archived; a picked bot shows its private chat once
 * there is one. With nothing picked, the project's first group shows, then its first private chat.
 */
export function shownRoom<Summary extends ProjectRoom>(
  rooms: ReadonlyArray<Summary>,
  selection: BotSelection | null,
  projectId: ProjectId | null,
): Summary | null {
  if (selection?.kind === "room")
    return rooms.find((summary) => summary.room.id === selection.roomId) ?? null;
  if (selection?.kind === "bot")
    return projectRooms(rooms, selection.projectId).directByBot.get(selection.botId) ?? null;
  const { groups, directByBot } = projectRooms(rooms, projectId);
  return groups[0] ?? directByBot.values().next().value ?? null;
}
