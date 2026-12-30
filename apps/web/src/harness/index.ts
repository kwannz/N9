import { registerBotMemoryPanel } from "./inspector/BotMemoryPanel";
import { registerRoomTaskLedgerPanel } from "./inspector/RoomTaskLedgerPanel";

/**
 * Registers built-in Harness UI extensions. Safe to call repeatedly across HMR
 * reloads and test runs.
 */
export function registerDefaultHarnessExtensions(): void {
  registerBotMemoryPanel();
  registerRoomTaskLedgerPanel();
}
