import { E2eeRouter } from "@t4tools/client-runtime/e2ee";
import { encodeHostKeyParam } from "@t4tools/shared/remoteE2ee/tunnel";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { makeTunnelFiles, tunnelFileExtension } from "./e2eeTunnelFiles";

const PINNED = "https://desktop.example.com";

function harness(answer: (url: string) => Response = (url) => new Response(url)) {
  const router = new E2eeRouter();
  router.pin(PINNED, encodeHostKeyParam(new Uint8Array(32).fill(9)));
  const fetched: Array<{ readonly url: string; readonly signal: AbortSignal | undefined }> = [];
  const written = new Map<string, Uint8Array[]>();
  const discarded: string[] = [];
  const files = makeTunnelFiles({
    isPinned: (url) => router.isPinned(url),
    fetch: async (url, init) => {
      fetched.push({ url, signal: init.signal ?? undefined });
      return answer(url);
    },
    create: async (name) => {
      const chunks: Uint8Array[] = [];
      written.set(name, chunks);
      return {
        write: async (chunk) => {
          chunks.push(chunk);
        },
        close: () => `file:///cache/t4-e2ee-tunnel/${name}`,
        discard: () => {
          discarded.push(name);
          written.delete(name);
        },
      };
    },
  });
  return { files, fetched, written, discarded };
}

const html = (url: string) =>
  new Response(`<script>${url}</script>`, { headers: { "content-type": "text/html" } });

describe("makeTunnelFiles", () => {
  it("passes unpinned URLs through without fetching them", async () => {
    const { files, fetched } = harness();
    await fc.assert(
      fc.asyncProperty(fc.webUrl(), async (url) => {
        fc.pre(!url.startsWith(`${PINNED}/`) && url !== PINNED);
        expect(await files.localUri(url)).toBe(url);
        expect(files.readBytes(url, { maxBytes: 1 })).toBeNull();
      }),
    );
    expect(fetched).toEqual([]);
  });

  it("streams a pinned URL into one shared local file named after its served type", async () => {
    const { files, fetched, written } = harness(
      () => new Response("png bytes", { headers: { "content-type": "image/png" } }),
    );
    const url = `${PINNED}/api/assets/token/photo%20one.bin`;
    const [first, second] = await Promise.all([files.localUri(url), files.localUri(url)]);
    expect(first).toBe(second);
    expect(first).toMatch(/^file:\/\/\/cache\/t4-e2ee-tunnel\/\d+\.png$/);
    expect(fetched.map((request) => request.url)).toEqual([url]);
    expect(new TextDecoder().decode(Buffer.concat([...written.values()][0]!))).toBe("png bytes");
    expect(files.isHtmlDocument(first)).toBe(false);
  });

  it("never hands out a tunneled HTML response as a file a WebView would run", async () => {
    const { files } = harness(html);
    await fc.assert(
      fc.asyncProperty(
        fc.webPath(),
        fc.constantFrom(".html", ".htm", ".svg", ".png", ""),
        async (path, ext) => {
          const uri = await files.localUri(`${PINNED}/${path}x${ext}`);
          expect(uri).toMatch(/\.txt$/);
          expect(files.isHtmlDocument(`${uri}#t4-theme=1`)).toBe(true);
        },
      ),
    );
  });

  it("never names a copy with a document extension unless the server said SVG", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom(
            "text/html; charset=utf-8",
            "application/xhtml+xml",
            "text/xml",
            "application/rss+xml",
            "application/octet-stream",
            "",
          ),
          fc.string(),
        ),
        fc.webPath(),
        fc.constantFrom(".html", ".xhtml", ".xml", ".svg", ".mht", ".mp4", ".png"),
        (type, path, ext) => {
          const extension = tunnelFileExtension(type, `${PINNED}/${path}x${ext}`);
          expect(extension).not.toMatch(/^\.(?:x?html?|xht|xml|xslt?|svgz?|mht(?:ml)?|shtml)$/i);
        },
      ),
    );
    expect(tunnelFileExtension("image/svg+xml", `${PINNED}/a.html`)).toBe(".svg");
    expect(tunnelFileExtension("application/octet-stream", `${PINNED}/clip.mkv`)).toBe(".mkv");
  });

  it("refuses an error status and retries on the next request", async () => {
    const { files, fetched, written } = harness(() => new Response("no", { status: 403 }));
    const url = `${PINNED}/api/assets/token/page.html`;
    await expect(files.localUri(url)).rejects.toMatchObject({ status: 403 });
    await expect(files.localUri(url)).rejects.toMatchObject({ status: 403 });
    expect(fetched).toHaveLength(2);
    expect(written.size).toBe(0);
  });

  it("stops a body past the size limit and discards the partial copy", async () => {
    const { files } = harness(() => new Response(new Uint8Array(10)));
    await expect(files.readBytes(`${PINNED}/a`, { maxBytes: 9 })).rejects.toMatchObject({
      _tag: "TunnelFileTooLargeError",
    });
    await expect(files.readBytes(`${PINNED}/a`, { maxBytes: 10 })).resolves.toHaveLength(10);
    const declared = harness(
      () => new Response(new Uint8Array(1), { headers: { "content-length": "99" } }),
    );
    await expect(declared.files.readBytes(`${PINNED}/a`, { maxBytes: 10 })).rejects.toMatchObject({
      _tag: "TunnelFileTooLargeError",
    });
  });

  it("aborts the download only once every waiting caller has left", async () => {
    let release!: () => void;
    const { files, fetched } = harness(
      () =>
        new Response(
          new ReadableStream({
            start: (controller) => {
              release = () => {
                controller.enqueue(new Uint8Array(1));
                controller.close();
              };
            },
          }),
        ),
    );
    const url = `${PINNED}/video.mp4`;
    const first = new AbortController();
    const second = new AbortController();
    const reads = [files.localUri(url, first.signal), files.localUri(url, second.signal)];
    await Promise.resolve();
    first.abort();
    await expect(reads[0]).rejects.toBeDefined();
    expect(fetched[0]!.signal!.aborted).toBe(false);
    second.abort();
    await expect(reads[1]).rejects.toBeDefined();
    expect(fetched[0]!.signal!.aborted).toBe(true);

    const third = new AbortController();
    const kept = files.localUri(url);
    void files.localUri(url, third.signal).catch(() => undefined);
    third.abort();
    expect(fetched).toHaveLength(2);
    expect(fetched[1]!.signal!.aborted).toBe(false);
    await Promise.resolve();
    release();
    await expect(kept).resolves.toMatch(/\.mp4$/);
  });
});
