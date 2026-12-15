import { defaultE2eeRouter } from "@t4tools/client-runtime/e2ee";
import * as Schema from "effect/Schema";
import type { File } from "expo-file-system";

const TUNNEL_FILE_DIRECTORY = "t4-e2ee-tunnel";

/** The largest copy a render path writes; larger media fails instead of filling the disk. */
const TUNNEL_FILE_MAX_BYTES = 512 * 1024 * 1024;

/** Receives a tunneled body chunk by chunk. */
export interface TunnelFileSink {
  readonly write: (chunk: Uint8Array) => Promise<void>;
  /** Finishes the file and returns its `file://` URI. */
  readonly close: () => string;
  readonly discard: () => void;
}

export interface TunnelFileDeps {
  readonly isPinned: (url: string) => boolean;
  /** Fetches through the tunnel only. */
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Creates a new cache file. */
  readonly create: (name: string) => Promise<TunnelFileSink>;
}

class TunnelFetchStatusError extends Schema.TaggedError<TunnelFetchStatusError>()(
  "TunnelFetchStatusError",
  { status: Schema.Number },
) {
  override get message(): string {
    return `The environment answered ${this.status}.`;
  }
}

export class TunnelFileTooLargeError extends Schema.TaggedError<TunnelFileTooLargeError>()(
  "TunnelFileTooLargeError",
  { limit: Schema.Number },
) {
  override get message(): string {
    return "This file is too large to open.";
  }
}

const TYPE_EXTENSIONS = new Map(
  Object.entries({
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/avif": ".avif",
    "image/heic": ".heic",
    "image/bmp": ".bmp",
    "image/x-icon": ".ico",
    "image/vnd.microsoft.icon": ".ico",
    "image/svg+xml": ".svg",
    "video/mp4": ".mp4",
    "video/quicktime": ".mov",
    "video/webm": ".webm",
    "audio/mpeg": ".mp3",
    "audio/mp4": ".m4a",
    "audio/aac": ".aac",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/ogg": ".ogg",
    "application/pdf": ".pdf",
    "application/zip": ".zip",
    "application/epub+zip": ".epub",
    "application/json": ".json",
    "text/plain": ".txt",
    "text/csv": ".csv",
    "text/markdown": ".md",
  }),
);

// Types a WebView would run as a document. The server sandboxes them with a CSP header that a
// local file cannot carry, so their copies get an inert extension.
const isDocumentType = (type: string) =>
  type === "text/html" ||
  type === "application/xhtml+xml" ||
  (type !== "image/svg+xml" && /(?:\/xml|\+xml)$/.test(type));

const DOCUMENT_EXTENSION = /^\.(?:x?html?|xht|xml|xslt?|svgz?|mht(?:ml)?|shtml)$/i;

const urlExtension = (url: string) => {
  try {
    return /\.[a-z0-9]{1,8}$/i.exec(new URL(url).pathname)?.[0] ?? "";
  } catch {
    return "";
  }
};

const mediaType = (contentType: string | null) =>
  contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";

/**
 * Native loaders pick decoders by extension, so a copy is named after the type the server
 * answered with. The URL's extension is only a fallback, and never one a WebView would run.
 */
export function tunnelFileExtension(contentType: string | null, url: string): string {
  const type = mediaType(contentType);
  if (isDocumentType(type)) return ".txt";
  const known = TYPE_EXTENSIONS.get(type);
  if (known !== undefined) return known;
  const fallback = urlExtension(url);
  return DOCUMENT_EXTENSION.test(fallback) ? ".bin" : fallback;
}

const cancelBody = (response: Response) => void response.body?.cancel().catch(() => undefined);

const abortReason = (signal: AbortSignal): unknown =>
  signal.reason ?? Object.assign(new Error("The operation was aborted."), { name: "AbortError" });

interface Download {
  readonly file: Promise<string>;
  readonly controller: AbortController;
  waiting: number;
  settled: boolean;
}

/**
 * Native image, video and WebView loaders fetch URLs themselves, outside the E2EE tunnel. For a
 * pinned origin these read the URL through the tunnel and hand back a local file instead.
 */
export function makeTunnelFiles(deps: TunnelFileDeps) {
  const downloads = new Map<string, Download>();
  const htmlFiles = new Set<string>();
  let written = 0;

  const receive = async (
    url: string,
    options: { readonly signal?: AbortSignal; readonly maxBytes: number },
    open: (response: Response) => Promise<TunnelFileSink>,
  ): Promise<string> => {
    const response = await deps.fetch(url, options.signal ? { signal: options.signal } : {});
    if (!response.ok) {
      cancelBody(response);
      throw new TunnelFetchStatusError({ status: response.status });
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isSafeInteger(declared) && declared > options.maxBytes) {
      cancelBody(response);
      throw new TunnelFileTooLargeError({ limit: options.maxBytes });
    }
    const sink = await open(response);
    const reader = response.body?.getReader();
    const stop = () => void reader?.cancel().catch(() => undefined);
    options.signal?.addEventListener("abort", stop);
    let size = 0;
    try {
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > options.maxBytes) throw new TunnelFileTooLargeError({ limit: options.maxBytes });
        await sink.write(value);
      }
      // A cancelled read ends like a finished one.
      options.signal?.throwIfAborted();
      return sink.close();
    } catch (cause) {
      stop();
      sink.discard();
      throw cause;
    } finally {
      options.signal?.removeEventListener("abort", stop);
    }
  };

  const start = (url: string): Download => {
    const controller = new AbortController();
    let html = false;
    const file = receive(
      url,
      { signal: controller.signal, maxBytes: TUNNEL_FILE_MAX_BYTES },
      (response) => {
        const contentType = response.headers.get("content-type");
        html = mediaType(contentType) === "text/html";
        return deps.create(`${++written}${tunnelFileExtension(contentType, url)}`);
      },
    ).then((uri) => {
      if (html) htmlFiles.add(uri);
      return uri;
    });
    const download: Download = { file, controller, waiting: 0, settled: false };
    void file.then(
      () => {
        download.settled = true;
      },
      () => {
        download.settled = true;
        // A failed or abandoned read is retried by the next caller rather than cached.
        if (downloads.get(url) === download) downloads.delete(url);
      },
    );
    return download;
  };

  const join = (download: Download, signal: AbortSignal | undefined): Promise<string> => {
    if (download.settled) return download.file;
    download.waiting += 1;
    // A caller without a signal never leaves, so the download always finishes for it.
    if (signal === undefined) return download.file;
    return new Promise((resolve, reject) => {
      const leave = () => signal.removeEventListener("abort", onAbort);
      const onAbort = () => {
        leave();
        reject(abortReason(signal));
        // The last caller leaving stops a download nobody waits for.
        if (--download.waiting === 0 && !download.settled) download.controller.abort();
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort);
      download.file.then(
        (uri) => {
          leave();
          resolve(uri);
        },
        (cause: unknown) => {
          leave();
          reject(cause);
        },
      );
    });
  };

  return {
    isTunneled: (url: string) => deps.isPinned(url),

    /**
     * A local `file://` copy of a pinned URL, written as it streams in and shared by every
     * caller; other URLs pass through. The download stops once every caller's signal aborted.
     */
    localUri(url: string, signal?: AbortSignal): Promise<string> {
      if (!deps.isPinned(url)) return Promise.resolve(url);
      let download = downloads.get(url);
      if (download === undefined) {
        download = start(url);
        downloads.set(url, download);
      }
      return join(download, signal);
    },

    /** Whether a {@link localUri} copy holds HTML that must only render inside a sandbox. */
    isHtmlDocument: (uri: string) => htmlFiles.has(uri.split("#", 1)[0]!),

    /** Reads a pinned URL through the tunnel into memory; null when the URL is not pinned. */
    readBytes(
      url: string,
      options: { readonly signal?: AbortSignal; readonly maxBytes: number },
    ): Promise<Uint8Array> | null {
      if (!deps.isPinned(url)) return null;
      const chunks: Uint8Array[] = [];
      return receive(url, options, async () => ({
        write: async (chunk) => {
          chunks.push(chunk);
        },
        close: () => "",
        discard: () => {
          chunks.length = 0;
        },
      })).then(() => {
        const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return bytes;
      });
    },

    /** Streams a pinned URL into the sink `open` makes once it answers; null when not pinned. */
    writeTo(url: string, open: () => TunnelFileSink, signal: AbortSignal): Promise<string> | null {
      return deps.isPinned(url)
        ? receive(url, { signal, maxBytes: Number.POSITIVE_INFINITY }, async () => open())
        : null;
    },
  };
}

/** Writes chunks into `file` through one open handle. */
function fileSink(file: File): TunnelFileSink {
  file.create({ overwrite: true });
  const handle = file.open();
  let open = true;
  const close = () => {
    if (open) handle.close();
    open = false;
  };
  return {
    write: (chunk) => handle.writeBytes(chunk),
    close: () => {
      close();
      return file.uri;
    },
    discard: () => {
      close();
      if (file.exists) file.delete();
    },
  };
}

let directoryReady: Promise<InstanceType<typeof import("expo-file-system").Directory>> | null =
  null;

// Emptied once per launch: the copies are only for this run's signed URLs.
const tunnelDirectory = () =>
  (directoryReady ??= import("expo-file-system").then(({ Directory, Paths }) => {
    const directory = new Directory(Paths.cache, TUNNEL_FILE_DIRECTORY);
    if (directory.exists) directory.delete();
    directory.create({ intermediates: true });
    return directory;
  }));

export const tunnelFiles = makeTunnelFiles({
  isPinned: (url) => defaultE2eeRouter.isPinned(url),
  fetch: (url, init) => defaultE2eeRouter.tunnelFetch(url, init),
  create: async (name) => {
    const [{ File }, directory] = await Promise.all([
      import("expo-file-system"),
      tunnelDirectory(),
    ]);
    return fileSink(new File(directory, name));
  },
});

/** `File.downloadFileAsync` that keeps a pinned URL inside the E2EE tunnel. */
export async function downloadFile(url: string, target: File, signal: AbortSignal): Promise<void> {
  if (!tunnelFiles.isTunneled(url)) {
    const { File } = await import("expo-file-system");
    await File.downloadFileAsync(url, target, { signal });
    return;
  }
  await tunnelFiles.writeTo(url, () => fileSink(target), signal);
}
