import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { PROJECT_FILE_SCHEMA_URL, N9ProjectFile } from "@n9tools/contracts";

import { fromLenientJson } from "./schemaJson.ts";

export const N9ProjectFileFromJson = fromLenientJson(N9ProjectFile);

const decodeN9ProjectFile = Schema.decodeExit(N9ProjectFileFromJson);

export function parseN9ProjectFile(contents: string): N9ProjectFile | null {
  const decoded = decodeN9ProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}

export function buildN9ProjectFileJsonSchema(): Record<string, unknown> {
  const document = Schema.toJsonSchemaDocument(N9ProjectFile, { onExcessProperty: "error" });
  const jsonSchema: Record<string, unknown> = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: PROJECT_FILE_SCHEMA_URL,
    ...document.schema,
  };
  if (document.definitions && Object.keys(document.definitions).length > 0) {
    jsonSchema.$defs = document.definitions;
  }
  return jsonSchema;
}
