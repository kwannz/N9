import type { AtomCommandResult } from "@n9tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@n9tools/contracts";
import type { ReactNode } from "react";

import type { ChatConversationAdapter } from "../../components/chat/conversationAdapter";
import { roomCommandFailure } from "../../components/rooms/roomCommandResult";
import type { ExtensionSurfaceTarget } from "../../rightPanelStore";
import { BOT_MEMORY_EXTENSION_ID, botMemorySurfaceId } from "../inspector/BotMemoryPanel";

export interface BotSendMessageInput {
  readonly environmentId: EnvironmentId;
  readonly input: {
    readonly botId: string;
    readonly text: string;
  };
}

export interface BotChatAdapterInput {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
  readonly sendMessage: (
    input: BotSendMessageInput,
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly renderContextBanner?: (() => ReactNode) | undefined;
  readonly onMessageSent?: (() => void) | undefined;
}

export function createBotChatAdapter(input: BotChatAdapterInput): ChatConversationAdapter {
  return {
    onSendMessage: async (payload) => {
      const text = payload.text.trim();
      if (text.length === 0) return null;
      const result = await input.sendMessage({
        environmentId: input.environmentId,
        input: { botId: input.botId, text },
      });
      const failure = roomCommandFailure(result);
      if (failure !== null) return failure;
      input.onMessageSent?.();
      return null;
    },
    ...(input.renderContextBanner === undefined
      ? {}
      : { renderContextBanner: input.renderContextBanner }),
    capabilities: {
      branchToolbar: false,
      revert: false,
      modelPicker: false,
    },
  };
}

export function buildBotMemoryExtensionTarget(input: {
  readonly botId: string;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly readOnly?: boolean | undefined;
}): ExtensionSurfaceTarget {
  return {
    id: botMemorySurfaceId(input.botId),
    extensionId: BOT_MEMORY_EXTENSION_ID,
    title: input.title,
    params: {
      botId: input.botId,
      environmentId: input.environmentId,
      ...(input.readOnly ? { readOnly: "true" } : {}),
    },
  };
}
