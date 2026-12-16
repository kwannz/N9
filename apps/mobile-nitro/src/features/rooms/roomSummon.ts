/**
 * 职责：Nitro 线程输入框里以 @Bot 开头的消息：把 Bot 召唤进该线程的群聊并发言，而不是开始一轮对话。
 * 边界：只有草稿以 @ 开头时才读一次 Bot 列表；不认识的名字或不支持群聊的服务端都回落为普通发送。
 * 核心不变量：同一次发送带同一个 commandId，服务端重试不会发两次言。
 */
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import { leadingBotSummon } from "@n9tools/client-runtime/state/rooms";
import { runAtomCommand } from "@n9tools/client-runtime/state/runtime";
import type { RoomId, ScopedThreadRef } from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { roomBotsLookup, roomEnvironment } from "./roomAtoms.ts";

export type RoomSummonOutcome =
  | { readonly _tag: "NotSummon" }
  | { readonly _tag: "Summoned"; readonly roomId: RoomId }
  | { readonly _tag: "Failed"; readonly message: string };

export async function summonFromThread(
  threadRef: ScopedThreadRef,
  text: string,
  resolve: MessageResolver,
): Promise<RoomSummonOutcome> {
  if (!text.trimStart().startsWith("@")) return { _tag: "NotSummon" };
  const listed = await runAtomCommand(appAtomRegistry, roomBotsLookup, {
    environmentId: threadRef.environmentId,
    input: {},
  });
  if (listed._tag !== "Success" || leadingBotSummon(text, listed.value.bots) === null) {
    return { _tag: "NotSummon" };
  }
  const summoned = await runAtomCommand(appAtomRegistry, roomEnvironment.summon, {
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId, text, commandId: randomUUID() },
  });
  if (summoned._tag === "Success") return { _tag: "Summoned", roomId: summoned.value.room.room.id };
  return {
    _tag: "Failed",
    message:
      (summoned._tag === "Failure"
        ? errorDisplayMessage(Cause.squash(summoned.cause), resolve)
        : null) ?? resolve(msg("The room request failed.")),
  };
}
