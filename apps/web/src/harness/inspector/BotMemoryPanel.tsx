import type { EnvironmentId } from "@n9tools/contracts";
import { msg, T } from "gt-react";
import { StickyNoteIcon } from "lucide-react";

import { BotMemoryEditor } from "../../components/rooms/BotMemoryEditor";
import {
  registerRightPanelExtension,
  type ExtensionPanelProps,
} from "../registries/rightPanelRegistry";

export const BOT_MEMORY_EXTENSION_ID = "harness:bot-memory";

export function botMemorySurfaceId(botId: string): `ext:${string}` {
  return `ext:${BOT_MEMORY_EXTENSION_ID}:${botId}`;
}

function BotMemoryPanel(props: ExtensionPanelProps) {
  const botId = props.surface.params.botId;
  if (!botId) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 items-center justify-center p-6 text-center">
        <p className="text-muted-foreground text-sm">
          <T>No Bot selected.</T>
        </p>
      </div>
    );
  }
  const environmentId =
    (props.surface.params.environmentId as EnvironmentId | undefined) ?? props.environmentId;
  const readOnly = props.surface.params.readOnly === "true";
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
