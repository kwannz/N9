import * as fc from "fast-check";
import { expect, it } from "vite-plus/test";

import { HTML_SANDBOX, sandboxedHtmlDocument } from "./sandboxedHtml";

it("keeps any page inside the sandboxed frame's srcdoc, byte for byte", () => {
  fc.assert(
    fc.property(
      fc.oneof(fc.string(), fc.constantFrom('"><script>alert(1)</script>', "&quot;</iframe>")),
      fc.jsonValue(),
      (html, first) => {
        const document = sandboxedHtmlDocument(html, first);
        const frame =
          /<iframe id="page" sandbox="([^"]*)" referrerpolicy="no-referrer" srcdoc="([^"]*)"><\/iframe>\n<script>/.exec(
            document,
          );
        expect(frame?.[1]).toBe(HTML_SANDBOX);
        expect(frame![2]!.replace(/&quot;/g, '"').replace(/&amp;/g, "&")).toBe(html);
      },
    ),
  );
});
