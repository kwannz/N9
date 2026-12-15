import * as Base64 from "effect/encoding/Base64";
import { useEffect, useState } from "react";

import { environmentFetch } from "../platform/e2ee.ts";
import { isPinnedUrl, nativeUrl } from "../platform/nativeUrls.ts";

const MAX_TUNNELED_IMAGE_BYTES = 25 * 1024 * 1024;

/** A pinned image read through its E2EE tunnel as a data URL; "" when it cannot be. */
export async function tunneledDataUrl(url: string, signal: AbortSignal): Promise<string> {
  const response = await environmentFetch(url, { signal });
  if (!response.ok) return "";
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MAX_TUNNELED_IMAGE_BYTES) return "";
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim() || "image/*";
  return `data:${type};base64,${Base64.encode(bytes)}`;
}

/**
 * Image URLs a native view may load: pinned ones are read through the E2EE tunnel into data
 * URLs, and stay empty (no image) until then or if that fails.
 */
export function useTunneledImageUrls(urls: ReadonlyArray<string>): ReadonlyArray<string> {
  const key = urls.join("\n");
  const pinned = urls.some(isPinnedUrl);
  const [loaded, setLoaded] = useState<{ readonly key: string; readonly urls: Array<string> }>();
  useEffect(() => {
    if (!pinned) return;
    const abort = new AbortController();
    const sources = key.split("\n");
    void Promise.all(
      sources.map((url) =>
        isPinnedUrl(url) ? tunneledDataUrl(url, abort.signal).catch(() => "") : url,
      ),
    ).then((next) => {
      if (!abort.signal.aborted) setLoaded({ key, urls: next });
    });
    return () => abort.abort();
  }, [key, pinned]);
  if (!pinned) return urls;
  return loaded?.key === key ? loaded.urls : urls.map(nativeUrl);
}
