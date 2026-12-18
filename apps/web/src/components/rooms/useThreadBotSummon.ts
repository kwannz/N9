import { scopedThreadKey } from "@n9tools/client-runtime/environment";
import { isBotMemberThread, leadingBotSummon } from "@n9tools/client-runtime/state/rooms";
import type { RoomBot, ScopedThreadRef } from "@n9tools/contracts";

import { useRightPanelStore } from "../../rightPanelStore";
import { randomUUID } from "../../lib/utils";
import { useAtomCommand } from "../../state/use-atom-command";
import { rememberPreferredRoom } from "../chat/threadN9BotsPanel.logic";
import { fetchBotList, fetchRoomList, roomEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";

export interface ThreadBotSummon {
  /** The bot a message opening with `@Name` summons, or null for an ordinary message. */
  readonly match: (text: string) => Promise<RoomBot | null>;
  /** Posts the message to the thread's room; resolves to the failure text (empty when interrupted), or null once sent. */
  readonly summon: (text: string) => Promise<string | null>;
}

/** Talking to bots from an ordinary thread: `@Name …` joins them to the thread's room and posts there. */
export function useThreadBotSummon(
  threadRef: ScopedThreadRef | null,
  enabled: boolean,
): ThreadBotSummon | undefined {
  const fetchBots = useAtomCommand(fetchBotList, { reportFailure: false });
  const fetchRooms = useAtomCommand(fetchRoomList, { reportFailure: false });
  const summonCommand = useAtomCommand(roomEnvironment.summon, { reportFailure: false });
  if (!enabled || threadRef === null) return undefined;
  return {
    match: async (text) => {
      const mention = /^@(\S*)/u.exec(text.trimStart());
      // Path mentions (`@src/a.ts`) never name a bot, so they skip the bot list fetch.
      if (mention === null || (mention[1] ?? "").includes("/")) return null;
      const listed = await fetchBots({ environmentId: threadRef.environmentId, input: {} });
      // A server without rooms cannot summon; the message goes to the thread as usual.
      if (listed._tag !== "Success") return null;
      const bot = leadingBotSummon(text, listed.value.bots);
      if (bot === null) return null;
      const rooms = await fetchRooms({ environmentId: threadRef.environmentId, input: {} });
      // The server refuses summons from a bot's own thread; there the text is a turn for that bot.
      if (rooms._tag === "Success" && isBotMemberThread(rooms.value.rooms, threadRef.threadId)) {
        return null;
      }
      return bot;
    },
    summon: async (text) => {
      const result = await summonCommand({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, text, commandId: randomUUID() },
      });
      // An interrupted send has no failure text; the caller keeps the draft without a notice.
      if (result._tag !== "Success") return roomCommandFailure(result) ?? "";
      rememberPreferredRoom(scopedThreadKey(threadRef), result.value.room.room.id);
      useRightPanelStore.getState().open(threadRef, "n9-bots");
      return null;
    },
  };
}
