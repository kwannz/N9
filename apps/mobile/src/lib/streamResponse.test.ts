import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { withStreamBodies } from "./streamResponse";

/** React Native's Response: it turns a body it does not know into a string. */
class PlatformResponse extends Response {
  constructor(body?: BodyInit | null, init?: ResponseInit) {
    super(body instanceof ReadableStream ? String(body) : body, init);
  }
}
const Subject = withStreamBodies(PlatformResponse);

const streamOf = (chunks: ReadonlyArray<Uint8Array>) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

describe("withStreamBodies", () => {
  it("∀ bodies and ways to cut them up: every reader returns the bytes sent", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ unit: "grapheme" }),
        fc.array(fc.nat(12)),
        async (sent, cuts) => {
          const bytes = new TextEncoder().encode(sent);
          const chunks: Array<Uint8Array> = [];
          let at = 0;
          for (const size of cuts) {
            chunks.push(bytes.slice(at, at + size));
            at += size;
          }
          chunks.push(bytes.slice(at));
          const respond = () => new Subject(streamOf(chunks), { status: 201, headers: { a: "b" } });

          const response = respond();
          expect(response).toBeInstanceOf(Subject);
          expect([response.status, response.headers.get("a")]).toEqual([201, "b"]);
          expect(await response.text()).toBe(sent);
          expect(new Uint8Array(await respond().arrayBuffer())).toEqual(bytes);
          expect(await new Subject(streamOf([new TextEncoder().encode("[1]")])).json()).toEqual([
            1,
          ]);
          await expect(response.text()).rejects.toThrow("already been read");
        },
      ),
    );
  });

  it("leaves other bodies to the platform", async () => {
    expect(await new Subject("plain").text()).toBe("plain");
  });
});
