// 职责：验证房间列表按归档状态拆分。
// 边界：只用最小的房间形状，不依赖 React 或网络。
// 不变量：活动房间保序，已归档房间按归档时间倒序，两侧合起来正好是输入。
import { describe, expect, it } from "vite-plus/test";

import { splitArchivedRooms } from "./roomList.logic";

const room = (id: string, archivedAt: string | null) => ({ id, room: { archivedAt } });

describe("splitArchivedRooms", () => {
  it("keeps active rooms in order and lists the most recently archived first", () => {
    const { active, archived } = splitArchivedRooms([
      room("a", null),
      room("old", "2026-01-01T00:00:00.000Z"),
      room("b", null),
      room("new", "2026-03-01T00:00:00.000Z"),
    ]);
    expect(active.map((summary) => summary.id)).toEqual(["a", "b"]);
    expect(archived.map((summary) => summary.id)).toEqual(["new", "old"]);
  });
});
