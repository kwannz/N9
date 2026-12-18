import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { N9_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./n9.ts";

const DEFINITION = `export default N9.workflow("slow-step", { version: 1, payload: Schema.Struct({}) },
  Effect.fn(function* () {
    yield* N9.step("Wait a bit", { returns: Schema.Void }, Effect.sleep("1500 millis"));
  }));
`;

test("A workflow step time uses the German decimal separator", WEB, async ({ n9, app, screen }) => {
  const definition = await runPromise(
    Effect.gen(function* () {
      return (yield* Path.Path).join(N9_HOME, "workflows", "slow-step.ts");
    }),
  );
  const workflowsOn = (on: boolean) =>
    runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(N9_HOME, app.baseUrl ?? "");
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: on } });
      }).pipe(Effect.scoped),
    );

  try {
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.dirname(definition), { recursive: true });
        yield* fs.writeFileString(definition, DEFINITION);
      }),
    );
    await n9.project("demo");
    await workflowsOn(true);
    await n9.open("/settings/general");
    await screen.getByLabel("Language", { exact: true }).tap();
    await screen.getByText("Deutsch", { exact: true }).tap();
    await screen.getByLabel("Sprache", { exact: true }).waitFor();

    const started = await runPromise(
      makeState(N9_HOME).cli(["workflow", "start", "slow-step", "--key", "one", "--json"]),
    );
    const { run } = JSON.parse(started.stdout);
    await n9.open(`/workflows?run=${run.runId}`);

    const step = screen.getByRole("button", /^Wait a bit/);
    await expect(step).toHaveText(/\d\D\d\s?s$/, { timeout: 30_000 });
    await app.screenshot("german-workflow-step-time");
    await expect(step).toHaveText(/\d,\d\s?s$/);
  } finally {
    await workflowsOn(false);
    await runPromise(
      Effect.gen(function* () {
        yield* (yield* FileSystem.FileSystem).remove(definition, { force: true });
      }),
    );
  }
});
