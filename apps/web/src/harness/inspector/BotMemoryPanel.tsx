import type { EnvironmentId } from "@n9tools/contracts";
import { msg, T } from "gt-react";
import { StickyNoteIcon } from "lucide-react";

import { BotMemoryEditor } from "../../components/rooms/BotMemoryEditor";
import { botEnvironment } from "../../components/rooms/roomAtoms";
import {
  registerRightPanelExtension,
  type ExtensionPanelProps,
} from "../../extensions/rightPanelRegistry";
import { useEnvironmentQuery } from "../../state/query";

export const BOT_MEMORY_EXTENSION_ID = "harness:bot-memory";

export function botMemorySurfaceId(botId: string): `ext:${string}` {
  return `ext:${BOT_MEMORY_EXTENSION_ID}:${botId}`;
}

function BotMemoryPanel(props: ExtensionPanelProps) {
  const params = props.surface.params;
  const hasParams = typeof params === "object" && params !== null;
  const botId = hasParams && typeof params.botId === "string" ? params.botId : "";
  const environmentId =
    hasParams && typeof params.environmentId === "string" && params.environmentId.length > 0
      ? (params.environmentId as EnvironmentId)
      : props.environmentId;
  const botQuery = useEnvironmentQuery(
    botId.length > 0 ? botEnvironment.get({ environmentId, input: { botId } }) : null,
  );
  if (botId.length === 0) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 items-center justify-center p-6 text-center">
        <p className="text-muted-foreground text-sm">
          <T>No Bot selected.</T>
        </p>
      </div>
    );
  }
  const forcedReadOnly = hasParams && params.readOnly === "true";
  const readOnly = forcedReadOnly || botQuery.data?.status === "deleted";
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-3" data-testid="bot-memory-extension-panel">
      <BotMemoryEditor environmentId={environmentId} botId={botId} readOnly={readOnly} />
    </div>
  );
}

export function registerBotMemoryPanel(): () => void {
  return registerRightPanelExtension({
    id: BOT_MEMORY_EXTENSION_ID,
    title: msg("Bot notes"),
    icon: StickyNoteIcon,
    component: BotMemoryPanel,
  });
}
