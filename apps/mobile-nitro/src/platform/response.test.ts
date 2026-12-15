import * as fc from "fast-check";
import { describe, expect, it } from "@effect/vitest";

import { NitroResponse } from "./response.ts";

const streamOf = (chunks: ReadonlyArray<Uint8Array>) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

describe("NitroResponse", () => {
  it("reads back any byte or stream body, once, and clones before reading", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.uint8Array({ maxLength: 64 }), { maxLength: 6 }),
        fc.boolean(),
        async (chunks, streamed) => {
          const expected = Uint8Array.from(chunks.flatMap((chunk) => [...chunk]));
          const response = new NitroResponse(streamed ? streamOf(chunks) : expected);
          const copy = response.clone();
          expect(new Uint8Array(await response.arrayBuffer())).toEqual(expected);
          expect(response.bodyUsed).toBe(true);
          await expect(response.arrayBuffer()).rejects.toThrow(TypeError);
          expect(await copy.bytes()).toEqual(expected);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("matches the platform Response for text, status and headers", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string(),
        fc.integer({ min: 200, max: 599 }).filter((status) => ![204, 205, 304].includes(status)),
        async (text, status) => {
          const ours = new NitroResponse(text, { status, headers: { "x-a": "1" } });
          const platform = new Response(text, { status, headers: { "x-a": "1" } });
          expect(ours.ok).toBe(platform.ok);
          expect(ours.headers.get("content-type")).toBe(platform.headers.get("content-type"));
          expect(ours.headers.get("x-a")).toBe("1");
          expect(await ours.text()).toBe(await platform.text());
        },
      ),
      { numRuns: 50 },
    );
  });

  it("has no body for null-body statuses and rejects unsupported bodies", async () => {
    const empty = new NitroResponse(null, { status: 204 });
    expect(empty.body).toBeNull();
    expect(await empty.text()).toBe("");
    expect(() => new NitroResponse("x", { status: 204 })).toThrow(TypeError);
    expect(() => new NitroResponse(new FormData())).toThrow(TypeError);
  });
});
