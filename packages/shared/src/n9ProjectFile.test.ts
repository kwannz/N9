// oxlint-disable effecttsgo/node-builtin-import -- compares the published schema file with the code that defines it.
import * as NodeFS from "node:fs";

import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { buildN9ProjectFileJsonSchema, N9ProjectFileFromJson } from "./n9ProjectFile.ts";

const decodeJson = Schema.decodeUnknownSync(N9ProjectFileFromJson);

describe("N9ProjectFileFromJson", () => {
  it("decodes lenient JSONC with comments and trailing commas", () => {
    const decoded = decodeJson(`{
      // team scripts
      "iconPath": "assets/logo.svg",
      "scripts": [
        { "name": "Dev", "command": "pnpm dev", "stopOnSettle": true, },
      ],
    }`);

    expect(decoded.iconPath).toBe("assets/logo.svg");
    expect(decoded.scripts?.[0]).toEqual({ name: "Dev", command: "pnpm dev", stopOnSettle: true });
  });

  // Editors load the checked-in file from the repository, so it has to follow the code.
  it("matches the published n9.schema.json", () => {
    const published = NodeFS.readFileSync(
      new URL("../../../n9.schema.json", import.meta.url),
      "utf8",
    );
    expect(JSON.parse(published)).toEqual(
      JSON.parse(JSON.stringify(buildN9ProjectFileJsonSchema())),
    );
  });
});
