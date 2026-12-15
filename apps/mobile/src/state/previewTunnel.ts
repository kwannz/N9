import { defaultE2eeRouter } from "@n9tools/client-runtime/e2ee";
import { createPreviewTunnelUrlReader } from "@n9tools/client-runtime/state/previewTunnel";
import type { EnvironmentId } from "@n9tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { environmentSession } from "./session";

const readTunnelUrl = createPreviewTunnelUrlReader({
  runtime: connectionAtomRuntime,
  registry: appAtomRegistry,
  preparedConnectionAtom: environmentSession.preparedConnectionValueAtom,
});

/**
 * The environment's tunnel WebSocket URL with a live media ticket, or null when unreachable.
 * The native preview proxy dials this URL itself, outside the E2EE tunnel, so an E2EE route
 * gets null rather than a plaintext connection.
 */
export const readPreviewTunnelUrl = async (environmentId: EnvironmentId) => {
  const url = await readTunnelUrl(environmentId);
  return url !== null && defaultE2eeRouter.isPinned(url) ? null : url;
};
