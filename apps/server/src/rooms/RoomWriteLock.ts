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

export const makeRoomWriteLock = (): RoomWriteLockShape => {
  const semaphores = new Map<string, Semaphore.Semaphore>();
  const getSemaphore = (roomId: string): Semaphore.Semaphore => {
    let semaphore = semaphores.get(roomId);
    if (semaphore === undefined) {
      semaphore = Semaphore.makeUnsafe(1);
      semaphores.set(roomId, semaphore);
    }
    return semaphore;
  };
  return {
    withRoomWrite: (roomId, effect) => getSemaphore(roomId).withPermits(1)(effect),
  };
};

export const layer = Layer.sync(RoomWriteLock, makeRoomWriteLock);
