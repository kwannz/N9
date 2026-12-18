import * as fc from "fast-check";
import { expect, it } from "vite-plus/test";

import { multipartBody } from "./multipartBody";

it("builds a body a multipart parser reads back file for file", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(
        fc.record({
          fileName: fc.string({ minLength: 1 }).filter((name) => !/["\r\n\\]/.test(name)),
          type: fc.constantFrom("application/octet-stream", "image/png", "text/plain"),
          bytes: fc.uint8Array({ maxLength: 512 }),
        }),
        { minLength: 1, maxLength: 4 },
      ),
      async (files) => {
        const boundary = "n9-boundary-0d5f";
        const { body, contentType } = multipartBody(
          files.map((file) => ({ ...file, field: "file" })),
          boundary,
        );
        const form = await new Response(body, {
          headers: { "content-type": contentType },
        }).formData();
        const parsed = form.getAll("file").filter((value) => value instanceof File);
        expect(parsed.map((file) => file.name)).toEqual(files.map((file) => file.fileName));
        for (const [index, file] of parsed.entries()) {
          expect(new Uint8Array(await file.arrayBuffer())).toEqual(files[index]!.bytes);
        }
      },
    ),
    { numRuns: 50 },
  );
});
