/**
 * 职责：线程输入框里以 @Bot 开头的消息：把 Bot 召唤进该线程的群聊并发言，成功后打开那个群聊。
 * 边界：只有草稿以 @ 开头时才读一次 Bot 列表；不认识的名字或不支持群聊的服务端都回落为普通发送。
 * 核心不变量：同一次发送带同一个 commandId，服务端重试不会发两次言；失败时草稿原样留下。
 */
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import { isBotMemberThread, leadingBotSummon } from "@n9tools/client-runtime/state/rooms";
import type { EnvironmentId, ThreadId } from "@n9tools/contracts";
import { useNavigation } from "@react-navigation/native";
import * as Cause from "effect/Cause";
import { msg, useMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { useAtomCommand } from "../../state/use-atom-command";
import { roomBotsLookup, roomEnvironment, roomListLookup } from "./roomAtoms";

/** On `summoned` the room is open and the caller clears the draft; `failed` already told the person. */
export type RoomSummonOutcome = "not-summon" | "summoned" | "failed";

export function useRoomSummon() {
  const m = useMessages();
  const navigation = useNavigation();
  const lookupBots = useAtomCommand(roomBotsLookup, { reportFailure: false });
  const lookupRooms = useAtomCommand(roomListLookup, { reportFailure: false });
  const summon = useAtomCommand(roomEnvironment.summon, { reportFailure: false });
  return async (
    thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId },
    text: string,
  ): Promise<RoomSummonOutcome> => {
    if (!text.trimStart().startsWith("@")) return "not-summon";
    const listed = await lookupBots({ environmentId: thread.environmentId, input: {} });
    if (listed._tag !== "Success" || leadingBotSummon(text, listed.value.bots) === null) {
      return "not-summon";
    }
    const rooms = await lookupRooms({ environmentId: thread.environmentId, input: {} });
    // The server refuses summons from a bot's own thread; there the text is a turn for that bot.
    if (rooms._tag === "Success" && isBotMemberThread(rooms.value.rooms, thread.id)) {
      return "not-summon";
    }
    const summoned = await summon({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, text, commandId: uuidv4() },
    });
    if (summoned._tag === "Success") {
      navigation.navigate("SettingsRooms", {
        environmentId: thread.environmentId,
        roomId: summoned.value.room.room.id,
        openId: uuidv4(),
      });
      return "summoned";
    }
    Dialog.alert(
      m(msg("The room request failed.")),
      (summoned._tag === "Failure" ? errorDisplayMessage(Cause.squash(summoned.cause), m) : null) ??
        undefined,
    );
    return "failed";
  };
}
