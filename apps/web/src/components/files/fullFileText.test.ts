import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { FetchHttpClient } from "effect/http";

import type { SplitMarkdown } from "@t4tools/shared/markdownChunks";

import {
  countLineBreaks,
  createFullFileMarkdownResolver,
  downloadText,
  FULL_FILE_MARKDOWN_SYNC_LIMIT_CHARS,
  utf8ByteLength,
} from "./fullFileText";
import { RENDERED_MAX_LINES } from "./largeTextProtocol";

const encoder = new TextEncoder();

const downloadChunks = (chunks: ReadonlyArray<Uint8Array>) =>
  downloadText("http://localhost/assets/file.ts").pipe(
    Stream.runLast,
    Effect.map(Option.getOrThrow),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of chunks) {
                controller.enqueue(chunk.slice());
              }
              controller.close();
            },
          }),
        ),
      ),
    ),
  );

const download = (file: Uint8Array) => downloadChunks([file]);

describe("utf8ByteLength", () => {
  it("matches TextEncoder for ASCII, multi-byte and surrogate pairs", () => {
    const encoder = new TextEncoder();
    for (const text of ["", "abc", "é中", "😀́", "a\u0000b"]) {
      expect(utf8ByteLength(text)).toBe(encoder.encode(text).length);
    }
  });
});

describe("countLineBreaks", () => {
  it("counts a CRLF split across chunks once", () => {
    expect(countLineBreaks("a\r") + countLineBreaks("\nb\nc", true)).toBe(2);
    expect(countLineBreaks("a\r\nb\rc\n")).toBe(3);
  });
});

describe("downloadText", () => {
  it.effect("stops at the first text past the lines the main thread can lay out", () =>
    Effect.gen(function* () {
      const file = yield* download(encoder.encode("\n".repeat(RENDERED_MAX_LINES + 10)));
      expect(file.lines).toBeGreaterThan(RENDERED_MAX_LINES);
    }),
  );

  it.effect("reads GBK split across chunks whole, and other text that is not UTF-8 as before", () =>
    Effect.gen(function* () {
      const read = (...chunks: Array<ArrayLike<number>>) =>
        downloadChunks(chunks.map((chunk) => Uint8Array.from(chunk)));
      expect((yield* read([0x41, 0xd6], [0xd0, 0xce, 0xc4, 0x0a])).text).toBe("A中文\n");
      expect((yield* read([0x63, 0x61, 0x66, 0xe9, 0x20, 0x78])).text).toBe("caf\uFFFD x");
    }),
  );

  it.effect("keeps the signed asset URL out of spans", () =>
    Effect.gen(function* () {
      const spans: Array<string> = [];
      const tracer = Tracer.make({
        span: (options) => {
          spans.push(options.name);
          return new Tracer.NativeSpan(options);
        },
      });
      yield* download(encoder.encode("text\n")).pipe(Effect.withTracer(tracer));
      expect(spans).toEqual([]);
    }),
  );
});

describe("createFullFileMarkdownResolver", () => {
  const makeSplit = (label: string, withFootnotes = false): SplitMarkdown => ({
    chunks: [{ text: label, lines: 1 }],
    definitions: `def:${label}\n`,
    ...(withFootnotes
      ? {
          footnotes: {
            stubs: `stub:${label}\n`,
            definitions: `foot:${label}\n`,
            definitionSpans: [[0, label.length]] as const,
            chunkRefs: [[label]],
          },
        }
      : {}),
  });

  it("returns lightweight previews synchronously and never blanks chunks while a progressive multi-MB file is pending", () => {
    const resolver = createFullFileMarkdownResolver();
    const src = "/assets/readme.md";
    const preview = "# Preview\n";
    const initial = resolver.resolve({
      src,
      math: false,
      text: preview,
      workerAvailable: true,
    });
    expect(initial).toEqual({ mode: "sync", text: preview });

    const previewResult = makeSplit("preview", true);
    resolver.remember(src, false, preview, previewResult);
    expect(resolver.resolve({ src, math: false, text: preview, workerAvailable: true })).toEqual({
      mode: "ready",
      result: previewResult,
      requestWorker: false,
    });

    // Progressive downloads keep pushing new text while `settled` is still false.
    const progressive = `${preview}${"x".repeat(FULL_FILE_MARKDOWN_SYNC_LIMIT_CHARS + 64)}`;
    const pending = resolver.resolve({
      src,
      math: false,
      text: progressive,
      workerAvailable: true,
    });
    expect(pending.mode).toBe("ready");
    if (pending.mode !== "ready") throw new Error("expected ready resolution");
    expect(pending.requestWorker).toBe(true);
    expect(pending.result.pending).toBe(true);
    expect(pending.result.chunks).toEqual(previewResult.chunks);
    expect(pending.result.definitions).toBe(previewResult.definitions);
    expect(pending.result.footnotes).toEqual(previewResult.footnotes);
    expect(pending.result.chunks.length).toBeGreaterThan(0);
  });

  it("keeps the previous chunks while the settled full file waits for the worker, then swaps to the final split", () => {
    const resolver = createFullFileMarkdownResolver();
    const src = "/assets/full.md";
    const preview = "# Preview\n";
    const previewResult = makeSplit("preview", true);
    resolver.remember(src, false, preview, previewResult);

    const partial = `${preview}${"a".repeat(FULL_FILE_MARKDOWN_SYNC_LIMIT_CHARS + 1)}`;
    const partialResult = makeSplit("partial-worker", true);
    resolver.remember(src, false, partial, partialResult);

    const settledFull = `${preview}${"b".repeat(FULL_FILE_MARKDOWN_SYNC_LIMIT_CHARS * 2)}`;
    const waiting = resolver.resolve({
      src,
      math: false,
      text: settledFull,
      workerAvailable: true,
    });
    expect(waiting.mode).toBe("ready");
    if (waiting.mode !== "ready") throw new Error("expected ready resolution");
    expect(waiting.requestWorker).toBe(true);
    expect(waiting.result.pending).toBe(true);
    expect(waiting.result.chunks).toEqual(partialResult.chunks);
    expect(waiting.result.chunks).not.toEqual([{ text: "", lines: 0 }]);
    expect(waiting.result.definitions).toBe(partialResult.definitions);
    expect(waiting.result.footnotes).toEqual(partialResult.footnotes);

    const finalResult = makeSplit("final-worker", true);
    resolver.remember(src, false, settledFull, finalResult);
    const ready = resolver.resolve({
      src,
      math: false,
      text: settledFull,
      workerAvailable: true,
    });
    expect(ready).toEqual({ mode: "ready", result: finalResult, requestWorker: false });
    expect(ready.mode === "ready" && ready.result.pending).toBe(undefined);
    expect(ready.mode === "ready" && ready.result.chunks).toEqual(finalResult.chunks);
  });

  it("isolates cached chunks across src and math switches and only syncs when allowed", () => {
    const resolver = createFullFileMarkdownResolver();
    const large = "z".repeat(FULL_FILE_MARKDOWN_SYNC_LIMIT_CHARS + 1);
    const oldResult = makeSplit("old-file", true);
    resolver.remember("/assets/a.md", false, large, oldResult);

    const nextFile = resolver.resolve({
      src: "/assets/b.md",
      math: false,
      text: large,
      workerAvailable: true,
    });
    expect(nextFile.mode).toBe("ready");
    if (nextFile.mode !== "ready") throw new Error("expected ready resolution");
    expect(nextFile.requestWorker).toBe(true);
    expect(nextFile.result.pending).toBe(true);
    expect(nextFile.result.chunks).toEqual([]);
    expect(nextFile.result.definitions).toBe("");
    expect(nextFile.result.chunks).not.toEqual(oldResult.chunks);

    const nextMath = resolver.resolve({
      src: "/assets/a.md",
      math: true,
      text: large,
      workerAvailable: true,
    });
    expect(nextMath.mode).toBe("ready");
    if (nextMath.mode !== "ready") throw new Error("expected ready resolution");
    expect(nextMath.requestWorker).toBe(true);
    expect(nextMath.result.chunks).toEqual([]);

    const thresholdText = "y".repeat(FULL_FILE_MARKDOWN_SYNC_LIMIT_CHARS);
    expect(
      resolver.resolve({
        src: "/assets/c.md",
        math: false,
        text: thresholdText,
        workerAvailable: true,
      }),
    ).toEqual({ mode: "sync", text: thresholdText });
    expect(
      resolver.resolve({
        src: "/assets/c.md",
        math: false,
        text: "large without worker",
        workerAvailable: false,
      }),
    ).toEqual({ mode: "sync", text: "large without worker" });
    expect(
      resolver.resolve({
        src: "/assets/c.md",
        math: false,
        text: large,
        workerAvailable: false,
      }),
    ).toEqual({ mode: "sync", text: large });
  });
});
