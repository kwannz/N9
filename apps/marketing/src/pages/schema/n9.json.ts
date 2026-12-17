import type { APIRoute } from "astro";

import { buildN9ProjectFileJsonSchema } from "@n9tools/shared/n9ProjectFile";

export const GET: APIRoute = () =>
  new Response(`${JSON.stringify(buildN9ProjectFileJsonSchema(), null, 2)}\n`, {
    headers: { "Content-Type": "application/json" },
  });
