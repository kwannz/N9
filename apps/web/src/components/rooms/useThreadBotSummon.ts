import { scopedThreadKey } from "@n9tools/client-runtime/environment";
import { isBotMemberThread, leadingBotSummon } from "@n9tools/client-runtime/state/rooms";
import type { ScopedThreadRef } from "@n9tools/contracts";

import { useRightPanelStore } from "../../rightPanelStore";
import { randomUUID } from "../../lib/utils";
import { useAtomCommand } from "../../state/use-atom-command";
import { rememberPreferredRoom } from "../chat/threadN9BotsPanel.logic";
import {
  fetchBotList,
  fetchInstantiatedBotList,
  fetchRoomList,
  roomEnvironment,
} from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";

export interface ThreadBotSummon {
  /** The bot a message opening with `@Name` summons, or null for an ordinary message. */
  readonly match: (text: string) => Promise<{ readonly name: string } | null>;
  /** Posts the message to the thread's room; resolves to the failure text (empty when interrupted), or null once sent. */
  readonly summon: (text: string) => Promise<string | null>;
}

/** Talking to bots from an ordinary thread: `@Name …` joins them to the thread's room and posts there. */
export function useThreadBotSummon(
  threadRef: ScopedThreadRef | null,
  enabled: boolean,
): ThreadBotSummon | undefined {
  const fetchBots = useAtomCommand(fetchBotList, { reportFailure: false });
  const fetchInstantiatedBots = useAtomCommand(fetchInstantiatedBotList, {
    reportFailure: false,
  });
  const fetchRooms = useAtomCommand(fetchRoomList, { reportFailure: false });
  const summonCommand = useAtomCommand(roomEnvironment.summon, { reportFailure: false });
  if (!enabled || threadRef === null) return undefined;
  return {
    match: async (text) => {
      const mention = /^@(\S*)/u.exec(text.trimStart());
      // Path mentions (`@src/a.ts`) never name a bot, so they skip the bot list fetch.
      if (mention === null || (mention[1] ?? "").includes("/")) return null;
      const instantiated = await fetchInstantiatedBots({
        environmentId: threadRef.environmentId,
        input: {},
      });
      const instantiatedMatch =
        instantiated._tag === "Success" ? leadingBotSummon(text, instantiated.value.bots) : null;
      if (instantiatedMatch !== null) return instantiatedMatch;
      const legacy = await fetchBots({
        environmentId: threadRef.environmentId,
        input: {},
      });
      if (legacy._tag !== "Success") return null;
      const legacyMatch = leadingBotSummon(text, legacy.value.bots);
      if (legacyMatch === null) return null;
      const rooms = await fetchRooms({
        environmentId: threadRef.environmentId,
        input: {},
      });
      if (rooms._tag === "Success" && isBotMemberThread(rooms.value.rooms, threadRef.threadId)) {
        return null;
      }
      return legacyMatch;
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
