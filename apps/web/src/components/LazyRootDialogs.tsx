import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useEffect } from "react";

import { finishCustomSnooze, useCustomSnoozeRequest } from "./customSnoozeDialogStore";
import { DialogWindow } from "./DialogWindow";
import { mcpAppDialogRequestAtom } from "./mcp/useInAnotherAppDialogStore";
import { clearBotCreateDialog, useBotCreateDialogRequest } from "./rooms/botCreateDialogStore";

const LazyCustomSnoozeDialog = lazy(() =>
  import("./CustomSnoozeDialog").then((module) => ({ default: module.CustomSnoozeDialog })),
);
const LazyUseInAnotherAppDialog = lazy(() =>
  import("./mcp/UseInAnotherAppDialog").then((module) => ({
    default: module.UseInAnotherAppDialog,
  })),
);
const LazyBotCreateDialog = lazy(() =>
  import("./rooms/BotCreateDialog").then((module) => ({
    default: module.BotCreateDialog,
  })),
);

export function CustomSnoozeDialogHost() {
  const request = useCustomSnoozeRequest((state) => state.request);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- resolves any pending snooze request promise with null when the dialog host unmounts
  useEffect(() => () => finishCustomSnooze(null), []);
  if (!request) return null;
  return (
    <DialogWindow onWindowClosed={() => finishCustomSnooze(null)}>
      <Suspense fallback={null}>
        <LazyCustomSnoozeDialog />
      </Suspense>
    </DialogWindow>
  );
}

/** Hosted once at the root, so Cmd-K and Settings can open it from anywhere. */
export function UseInAnotherAppDialogHost() {
  const request = useAtomValue(mcpAppDialogRequestAtom);
  if (request === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyUseInAnotherAppDialog requested={request.environmentId} />
    </Suspense>
  );
}

/** Hosts Bot creation once for the sidebar and command palette. */
export function BotCreateDialogHost() {
  const request = useBotCreateDialogRequest((state) => state.request);
  const navigate = useNavigate();
  if (request === null) return null;
  const close = () => clearBotCreateDialog(request);
  return (
    <DialogWindow key={request.key} onWindowClosed={close}>
      <Suspense fallback={null}>
        <LazyBotCreateDialog
          environmentId={request.environmentId}
          open
          onOpenChange={(open) => {
            if (!open) close();
          }}
          onCreated={(bot) => {
            clearBotCreateDialog(request);
            void navigate({
              to: "/bots/$botId",
              params: { botId: bot.botId },
              search: { env: request.environmentId },
            });
          }}
        />
      </Suspense>
    </DialogWindow>
  );
}
