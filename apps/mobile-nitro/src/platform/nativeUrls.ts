import { defaultE2eeRouter } from "@t4tools/client-runtime/e2ee";

// Native views, players, the share sheet and the browser fetch URLs themselves, in the clear.
// A URL on an E2EE-pinned origin must only go through its tunnel, so none of them get one.

export const isPinnedUrl = (url: string): boolean => defaultE2eeRouter.isPinned(url);

/** `url` when native code may load it itself; "" when only the E2EE tunnel may reach it. */
export const nativeUrl = (url: string): string => (isPinnedUrl(url) ? "" : url);

export const nativeUrls = (urls: ReadonlyArray<string>): Array<string> =>
  urls.filter((url) => !isPinnedUrl(url));

/** Whether a WebView source would load from, or run with the origin of, a pinned host. */
export const isPinnedWebViewSource = (source: {
  readonly url?: string;
  readonly baseURL?: string;
}): boolean =>
  (source.url !== undefined && isPinnedUrl(source.url)) ||
  (source.baseURL !== undefined && isPinnedUrl(source.baseURL));

/** Whether a stream page would talk to a pinned host from its own fetch or WebSocket. */
export const isPinnedAccess = (access: {
  readonly httpBase: string;
  readonly wsBase: string;
}): boolean => isPinnedUrl(access.httpBase) || isPinnedUrl(access.wsBase);
