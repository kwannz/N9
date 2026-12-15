import { useAtomMount, useAtomSubscribe, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import { resolveFilesystemReadAccess } from "@n9tools/client-runtime/state/filesystem";
import {
  assetUrlStateFromResult,
  blockedAssetUrlState,
  createAssetEnvironmentAtoms,
  createProjectFaviconUrlAtomFamily,
  EMPTY_ASSET_URL_ATOM,
  makeRevisionedAssetUrlFamily,
} from "@n9tools/client-runtime/state/assets";
import { executeAtomQuery, squashAtomCommandFailure } from "@n9tools/client-runtime/state/runtime";
import { msg, useMessages } from "gt-react-native";
import { m } from "../i18n/messages";
import type { AssetResource, EnvironmentId } from "@n9tools/contracts";
import { MCP_APP_MAX_HTML_BYTES } from "@n9tools/shared/mcpApp";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom, AsyncResult } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { tunnelFiles } from "../lib/e2eeTunnelFiles";
import { projectFaviconDatabaseCache } from "../lib/projectFaviconDatabaseCache";
import { type AssetUrlState, deriveAssetUrlState } from "./asset-url-state";
import { appAtomRegistry } from "./atom-registry";
import { environmentProjectCloneListAtom } from "./projectClones";
import { environmentSession, usePreparedConnection } from "./session";
import { useEnvironmentPresentation } from "./presentation";
import { useEnvironmentQuery } from "./query";
import { useAtomQueryRunner } from "./use-atom-query-runner";

export type { AssetUrlFailureReason, AssetUrlState } from "./asset-url-state";

export const assetEnvironment = createAssetEnvironmentAtoms(connectionAtomRuntime);

const sharedProjectFaviconUrlAtom = createProjectFaviconUrlAtomFamily({
  imageCache: projectFaviconDatabaseCache,
  createUrl: assetEnvironment.createUrl,
  preparedConnection: environmentSession.preparedConnectionValueAtom,
  projectClones: environmentProjectCloneListAtom,
});

const revisionedAssetUrl = makeRevisionedAssetUrlFamily(assetEnvironment.createUrl);

class AssetTunnelReadError extends Schema.TaggedError<AssetTunnelReadError>()(
  "AssetTunnelReadError",
  { cause: Schema.Defect() },
) {}

// Native loaders would fetch an E2EE route's URL in the clear, so they get a tunneled copy.
const tunnelFileAtom = Atom.family((url: string) =>
  Atom.make(
    Effect.tryPromise({
      try: (signal) => tunnelFiles.localUri(url, signal),
      catch: (cause) => new AssetTunnelReadError({ cause }),
    }),
  ).pipe(Atom.withLabel("asset-url:e2ee-tunnel-file")),
);

// The shared cache falls back to the signed URL when it cannot inline the icon.
const tunneledProjectFaviconUrl = Atom.family((source: Atom.Atom<string | null>) =>
  Atom.make((get): string | null => {
    const url = get(source);
    if (url === null || !tunnelFiles.isTunneled(url)) return url;
    return AsyncResult.getOrElse(get(tunnelFileAtom(url)), () => null);
  }).pipe(Atom.withLabel("project-favicon-url:e2ee-tunnel-file")),
);

export const projectFaviconUrlAtom = (
  target: Parameters<typeof sharedProjectFaviconUrlAtom>[0],
): Atom.Atom<string | null> => tunneledProjectFaviconUrl(sharedProjectFaviconUrlAtom(target));

const tunneledHtmlAtom = Atom.family((uri: string) =>
  Atom.make(
    Effect.tryPromise({
      try: async () => {
        const { File } = await import("expo-file-system");
        return new File(uri.split("#", 1)[0]!).text();
      },
      catch: (cause) => new AssetTunnelReadError({ cause }),
    }),
  ).pipe(Atom.withLabel("asset-url:e2ee-tunnel-html")),
);

const noTunneledHtml = Atom.make(AsyncResult.initial<string, AssetTunnelReadError>()).pipe(
  Atom.withLabel("asset-url:e2ee-tunnel-html:none"),
);

/**
 * The text of a tunneled HTML copy, which must render inside a sandbox; null for any other URI,
 * which a WebView may load directly.
 */
export function useTunneledHtml(
  uri: string | null,
): AsyncResult.AsyncResult<string, AssetTunnelReadError> | null {
  const html = uri !== null && tunnelFiles.isHtmlDocument(uri);
  const result = useAtomValue(html ? tunneledHtmlAtom(uri) : noTunneledHtml);
  return html ? result : null;
}

const noTunnelFile = Atom.make(AsyncResult.initial<string, AssetTunnelReadError>()).pipe(
  Atom.withLabel("asset-url:e2ee-tunnel-file:none"),
);

function useTunneledAssetUrlState(state: AssetUrlState): AssetUrlState {
  const tunneled = state._tag === "Success" && tunnelFiles.isTunneled(state.url);
  const file = useAtomValue(tunneled ? tunnelFileAtom(state.url) : noTunnelFile);
  if (!tunneled || state._tag !== "Success") return state;
  if (AsyncResult.isSuccess(file)) return { ...state, url: file.value };
  return AsyncResult.isFailure(file) ? { _tag: "Failure", reason: "failed" } : { _tag: "Loading" };
}

const tunneledDocumentAtom = Atom.family((url: string) =>
  Atom.make(
    Effect.tryPromise({
      try: async (signal) =>
        new TextDecoder().decode(
          await tunnelFiles.readBytes(url, { signal, maxBytes: MCP_APP_MAX_HTML_BYTES })!,
        ),
      catch: (cause) => new AssetTunnelReadError({ cause }),
    }),
  ).pipe(Atom.withLabel("asset-url:e2ee-tunnel-document")),
);

/**
 * An MCP app document read through an E2EE route's tunnel, for a frame's `srcdoc`; null when
 * the URL is not tunneled and a frame may load it directly.
 */
export function useTunneledMcpAppDocument(
  url: string | null,
): AsyncResult.AsyncResult<string, AssetTunnelReadError> | null {
  const tunneled = url !== null && tunnelFiles.isTunneled(url);
  const result = useAtomValue(tunneled ? tunneledDocumentAtom(url) : noTunneledHtml);
  return tunneled ? result : null;
}

/**
 * Pass `revision` for a host file whose bytes can change under the same path; each new
 * revision re-mints the URL so the image reloads. On an E2EE route the URL is a local copy.
 */
export function useAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision?: string | null,
): AssetUrlState {
  return useTunneledAssetUrlState(useHostAssetUrlState(environmentId, resource, revision));
}

/** {@link useAssetUrlState} with the host's URL, for callers that read it through the tunnel. */
export function useHostAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision?: string | null,
): AssetUrlState {
  const fileAccessSession = useEnvironmentQuery(
    environmentId === null ? null : environmentSession.sessionStateAtom(environmentId),
  );
  const messages = useMessages();
  const fileEnvironment = useEnvironmentPresentation(environmentId);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.presentation?.connection ?? null,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    messages,
  );
  const blocked = blockedAssetUrlState(resource, fileAccess);
  const preparedConnection = usePreparedConnection(environmentId);
  const connectionPhase = fileEnvironment.presentation?.connection.phase ?? "available";
  const result = useAtomValue(
    blocked !== null || environmentId === null || resource === null
      ? EMPTY_ASSET_URL_ATOM
      : revision === undefined
        ? assetEnvironment.createUrl({ environmentId, input: { resource } })
        : revisionedAssetUrl({ environmentId, input: { resource }, revision }),
  );
  const shared =
    blocked ??
    assetUrlStateFromResult(
      result,
      preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : null,
    );
  return deriveAssetUrlState({
    connectionPhase,
    shared: shared._tag === "Failure" && result.waiting ? { _tag: "Loading" } : shared,
  });
}

export function useAssetUrl(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): string | null {
  const state = useAssetUrlState(environmentId, resource);
  return state._tag === "Success" ? state.url : null;
}

/** Explicit playback and sharing must reauthorize files that may have been replaced on disk. */
export function useRefreshAssetUrl(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): (signal?: AbortSignal) => Promise<string | null> {
  const refresh = useRefreshAssetUrlSuccess(environmentId, resource);
  return async (signal) => (await refresh(signal))?.url ?? null;
}

/** {@link useRefreshAssetUrl} that also returns the server's file revision. */
export function useRefreshAssetUrlSuccess(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
) {
  const connection = usePreparedConnection(environmentId);
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    refresh: true,
    reportFailure: false,
  });
  return async (signal?: AbortSignal) => {
    if (environmentId === null || resource === null || httpBaseUrl === null) return null;
    const state = assetUrlStateFromResult(
      await createUrl({ environmentId, input: { resource } }),
      httpBaseUrl,
    );
    return state._tag === "Success"
      ? { ...state, url: await tunnelFiles.localUri(state.url, signal) }
      : null;
  };
}

/**
 * {@link useRefreshAssetUrl} for async tasks that resolve several resources at once. Resolves
 * null without a connection and rejects with the server's error when it refuses the URL.
 */
export async function refreshAssetUrl(
  environmentId: EnvironmentId,
  resource: AssetResource,
  signal?: AbortSignal,
): Promise<string | null> {
  const connectionAtom = environmentSession.preparedConnectionValueAtom(environmentId);
  if (appAtomRegistry.get(connectionAtom)._tag === "None") return null;
  const atom = assetEnvironment.createUrl({ environmentId, input: { resource } });
  const result = await executeAtomQuery(appAtomRegistry, atom, {
    label: atom.label?.[0] ?? "asset url",
    refresh: true,
    reportFailure: false,
    ...(signal ? { signal } : {}),
  });
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  // A route can change while the query runs; resolve against the connection now current.
  const connection = appAtomRegistry.get(connectionAtom);
  if (connection._tag === "None") return null;
  const state = assetUrlStateFromResult(result, connection.value.httpBaseUrl);
  return state._tag === "Success" ? tunnelFiles.localUri(state.url, signal) : null;
}

export interface AuthorizedAssetUrl {
  readonly url: string;
  readonly authorizedAt: number;
}

interface FreshAssetUrlKey {
  readonly environmentId: EnvironmentId | null;
  readonly resource: AssetResource;
  /** A reconnect changes the base URL, and any URL minted against the old one is unusable. */
  readonly httpBaseUrl: string | null;
  /** Bumped by Retry so a file replaced on disk is reauthorized. */
  readonly revision: number;
}

class AssetUrlUnavailableError extends Schema.TaggedError<AssetUrlUnavailableError>()(
  "AssetUrlUnavailableError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

// Plain-object keys compare structurally (Effect `Equal`/`Hash`).
const freshAssetUrlFamily = Atom.family((key: FreshAssetUrlKey) =>
  Atom.make(
    Effect.tryPromise({
      try: async (signal) =>
        key.environmentId === null
          ? null
          : await refreshAssetUrl(key.environmentId, key.resource, signal).catch(() => null),
      catch: (cause) =>
        new AssetUrlUnavailableError({
          message: errorDisplayMessage(cause, m) ?? m(msg("The attachment is unavailable.")),
          cause,
        }),
    }).pipe(
      Effect.flatMap((url) =>
        url
          ? Effect.map(Clock.currentTimeMillis, (authorizedAt): AuthorizedAssetUrl => ({
              url,
              authorizedAt,
            }))
          : Effect.fail(
              new AssetUrlUnavailableError({
                message: m(msg("Reconnect to this environment and try again.")),
              }),
            ),
      ),
    ),
  ).pipe(Atom.withLabel("fresh-asset-url")),
);

const noFreshAssetUrl = Atom.make(
  AsyncResult.initial<AuthorizedAssetUrl, AssetUrlUnavailableError>(),
).pipe(Atom.withLabel("fresh-asset-url:none"));
const noSessionGeneration = Atom.make(0);

/**
 * A signed URL minted when the reader mounts, not a cached one: cached links can
 * expire while the client is suspended.
 */
export function useFreshAssetUrl(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision: number,
): AsyncResult.AsyncResult<AuthorizedAssetUrl, Error> {
  const connection = usePreparedConnection(environmentId);
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const atom =
    resource === null
      ? noFreshAssetUrl
      : freshAssetUrlFamily({ environmentId, resource, httpBaseUrl, revision });
  // Minting fails at once while the environment is unreachable; mint again once a new session is
  // up instead of keeping the error until Retry.
  const sessionGeneration =
    environmentId === null
      ? noSessionGeneration
      : environmentCatalog.sessionGenerationAtom(environmentId);
  // A listener alone does not compute the atom, so nothing would follow the connection.
  useAtomMount(sessionGeneration);
  useAtomSubscribe(sessionGeneration, () => {
    if (AsyncResult.isFailure(appAtomRegistry.get(atom))) appAtomRegistry.refresh(atom);
  });
  return useAtomValue(atom);
}
