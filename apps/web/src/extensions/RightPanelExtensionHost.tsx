import type { EnvironmentId, ScopedThreadRef } from "@n9tools/contracts";
import { T, Var } from "gt-react";
import { useSyncExternalStore } from "react";

import { RenderErrorBoundary } from "../components/RenderErrorBoundary";
import { Button } from "../components/ui/button";
import {
  getRightPanelExtension,
  subscribeRightPanelExtensions,
  type RightPanelExtensionSurface,
} from "./rightPanelRegistry";

export function RightPanelExtensionHost(props: {
  readonly surface: RightPanelExtensionSurface;
  readonly threadRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly visible: boolean;
  readonly onClose: () => void;
}) {
  const { surface, threadRef, environmentId, visible, onClose } = props;
  const extension = useSyncExternalStore(
    subscribeRightPanelExtensions,
    () => getRightPanelExtension(surface.extensionId),
    () => getRightPanelExtension(surface.extensionId),
  );
  if (extension === undefined) {
    return (
      <div
        role="status"
        data-testid="right-panel-extension-unavailable"
        className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center"
      >
        <p className="font-medium text-foreground text-sm">
          <T>Extension panel unavailable</T>
        </p>
        <p className="max-w-xs text-muted-foreground text-xs">
          <T>
            No panel is registered for <Var>{surface.extensionId}</Var>.
          </T>
        </p>
        <Button type="button" size="compact" variant="outline" onClick={onClose}>
          <T>Close</T>
        </Button>
      </div>
    );
  }
  const ExtensionComponent = extension.component;
  const crashFallback = (
    <div
      role="alert"
      data-testid="right-panel-extension-error"
      className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center"
    >
      <p className="font-medium text-destructive text-sm">
        <T>Extension panel crashed</T>
      </p>
      <p className="max-w-xs text-muted-foreground text-xs">
        <T>
          Something went wrong while rendering <Var>{surface.extensionId}</Var>.
        </T>
      </p>
      <Button type="button" size="compact" variant="outline" onClick={onClose}>
        <T>Close</T>
      </Button>
    </div>
  );
  return (
    <RenderErrorBoundary resetKeys={[surface.id, surface.extensionId]} fallback={crashFallback}>
      <ExtensionComponent
        surface={surface}
        threadRef={threadRef}
        environmentId={environmentId}
        visible={visible}
        onClose={onClose}
      />
    </RenderErrorBoundary>
  );
}
