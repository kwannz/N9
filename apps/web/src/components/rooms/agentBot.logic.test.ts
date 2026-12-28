// 职责：固化私聊的认定：∀ 房间顺序，有固定编号的认固定编号，没有则认最早的，其余未归档房间都留在群聊里。
// 边界：只测纯逻辑；同一项目同一 Bot 只建一个房间由服务端 RoomService 的属性测试保证。
// 不变量：每个未归档房间恰好出现一次，不会因为重复而从界面上消失。
import { BotId, directRoomId, ProjectId, RoomId } from "@n9tools/contracts";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { projectRooms, type ProjectRoom } from "./agentBot.logic";

const projectId = ProjectId.make("project");
const botId = BotId.make("bot:architect");
const summary = (id: RoomId, minute: number, members: ProjectRoom["members"]): ProjectRoom => ({
  room: {
    id,
    name: "Architect",
    projectId,
    folders: [projectId],
    replyPolicy: "all",
    archivedAt: null,
    createdAt: new Date(minute * 60_000).toISOString(),
  },
  members,
});

describe("private chats", () => {
  it("picks one room per bot and keeps every other room listed", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.nat({ max: 999 }), { minLength: 1, maxLength: 6 }),
        fc.option(fc.record({ minute: fc.nat({ max: 999 }), at: fc.nat({ max: 6 }) })),
        (minutes, fixed) => {
          const rooms = minutes.map((minute) =>
            summary(RoomId.make(`room:${minute}`), minute, [
              { kind: "bot", botId, name: "Architect" },
            ]),
          );
          // Its bot was removed: the fixed id still says whose chat it is.
          if (fixed !== null)
            rooms.splice(fixed.at, 0, summary(directRoomId(projectId, botId), fixed.minute, []));
          const { directByBot, groups } = projectRooms(rooms, projectId);
          const expected =
            fixed === null ? `room:${Math.min(...minutes)}` : directRoomId(projectId, botId);
          expect(directByBot.get(botId)?.room.id).toBe(expected);
          expect(groups).toEqual(rooms.filter(({ room }) => room.id !== expected));
        },
      ),
    );
  });
});
