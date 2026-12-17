// A test of an eval script, which works on plain file paths.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodePath from "node:path";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import type { HttpClientRequest } from "effect/http";

import { expect, it } from "@effect/vitest";

import { cases } from "./cases.ts";
import { grade } from "./grade.ts";
import { callWorkflowAuthoringModel } from "./run.ts";

const fixture = (name: string) => NodePath.join(import.meta.dirname, "fixtures", `${name}.ts`);
const entry = (id: string) => cases.find((candidate) => candidate.id === id)!;

it.each(cases.map((candidate) => candidate.id))("a correct answer to %s passes", async (id) => {
  expect(await grade(fixture(id), entry(id))).toEqual([]);
});

it("a body that reads the clock outside a step fails the replay case", async () => {
  expect(
    await grade(fixture("replay-reads-outside-a-step"), entry("replay-keeps-what-it-read")),
  ).toEqual([
    "restart while waiting: The time it returned was read again after the restart, not kept from the start.",
  ]);
});

it("a body that keeps the time in a module variable fails the replay case", async () => {
  expect(
    await grade(fixture("replay-keeps-in-a-module"), entry("replay-keeps-what-it-read")),
  ).toEqual([
    "restart while waiting: The time it returned was read again after the restart, not kept from the start.",
  ]);
});

it("an answer to another task fails with the reason", async () => {
  expect(
    await grade(fixture("webhook-filter-and-dedupe"), entry("replay-keeps-what-it-read")),
  ).toEqual(["restart while waiting: No workflow named stamp is defined."]);
});

const runCaptured = (
  model: string,
  env: Readonly<Record<string, string>>,
): Effect.Effect<{
  readonly requests: ReadonlyArray<HttpClientRequest.HttpClientRequest>;
  readonly exit: Exit.Exit<{ readonly reply: string; readonly tokens: number }, unknown>;
}> =>
  Effect.gen(function* () {
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const fakeClient = HttpClient.make((request) => {
      requests.push(request);
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify({
              content: [{ type: "text", text: "```ts\nexport default [];\n```" }],
              stop_reason: "end_turn",
              usage: { input_tokens: 12, output_tokens: 8 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        ),
      );
    });
    const testLayer = Layer.merge(
      Layer.succeed(HttpClient.HttpClient, fakeClient),
      ConfigProvider.layer(ConfigProvider.fromUnknown(env)),
    );
    const exit = yield* Effect.exit(
      callWorkflowAuthoringModel({
        model,
        instructions: "system",
        task: "write workflow",
        reasoning: "low",
      }).pipe(Effect.provide(testLayer)),
    );
    return { requests, exit };
  });

it.effect(
  "routes DeepSeek and Claude models to their paired endpoints and enforces all four guards",
  () =>
    Effect.gen(function* () {
      const antPrefix = ["sk", "ant", ""].join("-");
      const dsKey = "ds_fixture_token";
      const antKey = `${antPrefix}fixture`;
      const lineSep = String.fromCharCode(8232);

      const okDs = yield* runCaptured("deepseek-flash", {
        DEEPSEEK_API_KEY: dsKey,
        ANTHROPIC_API_KEY: antKey,
        N9CODE_EVAL_ANTHROPIC_URL: "https://custom-proxy.example/v1",
      });
      expect(Exit.isSuccess(okDs.exit)).toBe(true);
      expect(okDs.requests).toHaveLength(1);
      expect(okDs.requests[0]!.url).toBe("https://api.deepseek.com/anthropic/v1/messages");
      expect(okDs.requests[0]!.headers["x-api-key"]).toBe(dsKey);

      const proxiedDs = yield* runCaptured("deepseek-flash", {
        DEEPSEEK_API_KEY: dsKey,
        N9CODE_EVAL_DEEPSEEK_URL: "https://deepseek-proxy.example/anthropic/v1/",
      });
      expect(Exit.isSuccess(proxiedDs.exit)).toBe(true);
      expect(proxiedDs.requests[0]!.url).toBe(
        "https://deepseek-proxy.example/anthropic/v1/messages",
      );

      const dsToAnt = yield* runCaptured("deepseek-flash", {
        DEEPSEEK_API_KEY: dsKey,
        N9CODE_EVAL_DEEPSEEK_URL: "https://api.anthropic.com/v1",
      });
      expect(Exit.isFailure(dsToAnt.exit)).toBe(true);
      expect(dsToAnt.requests).toHaveLength(0);

      const missingDs = yield* runCaptured("deepseek-v4-pro", { ANTHROPIC_API_KEY: antKey });
      expect(Exit.isFailure(missingDs.exit)).toBe(true);
      expect(String(missingDs.exit)).toContain("DEEPSEEK_API_KEY");
      expect(missingDs.requests).toHaveLength(0);

      const missingAnt = yield* runCaptured("claude-sonnet-5-5", { DEEPSEEK_API_KEY: dsKey });
      expect(Exit.isFailure(missingAnt.exit)).toBe(true);
      expect(String(missingAnt.exit)).toContain("ANTHROPIC_API_KEY");
      expect(missingAnt.requests).toHaveLength(0);

      const dsKeyToAnt = yield* runCaptured("claude-sonnet-5-5", { ANTHROPIC_API_KEY: dsKey });
      expect(Exit.isFailure(dsKeyToAnt.exit)).toBe(true);
      expect(dsKeyToAnt.requests).toHaveLength(0);

      const antKeyToDs = yield* runCaptured("deepseek-flash", { DEEPSEEK_API_KEY: antKey });
      expect(Exit.isFailure(antKeyToDs.exit)).toBe(true);
      expect(antKeyToDs.requests).toHaveLength(0);

      const claudeToDs = yield* runCaptured("claude-opus-5-5", {
        ANTHROPIC_API_KEY: antKey,
        N9CODE_EVAL_ANTHROPIC_URL: "https://api.deepseek.com/anthropic/v1",
      });
      expect(Exit.isFailure(claudeToDs.exit)).toBe(true);
      expect(claudeToDs.requests).toHaveLength(0);

      const dirtyMarker = "dirty_value_99182";
      const dirty = yield* runCaptured("deepseek-flash", {
        DEEPSEEK_API_KEY: `${dirtyMarker}${lineSep}`,
      });
      expect(Exit.isFailure(dirty.exit)).toBe(true);
      expect(String(dirty.exit)).toContain("DEEPSEEK_API_KEY");
      expect(String(dirty.exit)).not.toContain(dirtyMarker);
      expect(dirty.requests).toHaveLength(0);
    }),
);
