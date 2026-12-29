// 职责：为 RoomService 与 RoomMemberService 提供共享的每房间进程内串行写锁，消除 room_route_state 与实例表的并发竞态。
// 边界：纯进程内 Keyed Semaphore 协调层，不依赖 SqlClient 或持久化表。
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

export interface RoomWriteLockShape {
  readonly withRoomWrite: <A, E, R>(
    roomId: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
}

export class RoomWriteLock extends Context.Service<RoomWriteLock, RoomWriteLockShape>()(
  "n9/rooms/RoomWriteLock",
) {}

interface LockEntry {
  readonly semaphore: Semaphore.Semaphore;
  activeCount: number;
}

export const makeRoomWriteLock = (): RoomWriteLockShape => {
  const entries = new Map<string, LockEntry>();
  return {
    withRoomWrite: (roomId, effect) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          let entry = entries.get(roomId);
          if (entry === undefined) {
            entry = { semaphore: Semaphore.makeUnsafe(1), activeCount: 0 };
            entries.set(roomId, entry);
          }
          entry.activeCount += 1;
          return entry;
        }),
        (entry) => entry.semaphore.withPermits(1)(effect),
        (entry) =>
          Effect.sync(() => {
            entry.activeCount -= 1;
            if (entry.activeCount <= 0 && entries.get(roomId) === entry) {
              entries.delete(roomId);
            }
          }),
      ),
  };
};

export const layer = Layer.sync(RoomWriteLock, makeRoomWriteLock);
