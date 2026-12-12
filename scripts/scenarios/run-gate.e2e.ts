// 职责：场景证明：回合结束后门禁先失败并自动续跑，修好后同一线程的下一次门禁通过。
// 边界：只在真实 web 客户端里驱动 Replay (dev) 线程；门禁脚本与 t4.json 由场景写入隔离项目。
// 不变量：失败行、续跑消息与通过行按时间线出现；场景不接触用户数据目录与持久设置。
// oxlint-disable effecttsgo/node-builtin-import -- The scenario stages a failing project gate and removes its marker between turns.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { T4_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t4.ts";

const GATE = `const fs = require("node:fs");
if (fs.existsSync("broken.marker")) {
  console.error("FAIL src/demo.test.ts");
  console.error("  expected 1 to be 2");
  process.exitCode = 1;
} else {
  console.log("PASS src/demo.test.ts");
}
`;

test(
  "A failing turn-end gate continues the thread, and the next turn passes",
  WEB,
  async ({ t4, app, screen }) => {
    const project = await t4.project("turn-end-gate", {
      "gate.cjs": GATE,
      "broken.marker": "",
      "t4.json": JSON.stringify({
        scripts: [{ name: "Gate", command: "node gate.cjs", icon: "test", runOnTurnEnd: true }],
      }),
    });
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T4_HOME, app.baseUrl);
        yield* client["server.updateSettings"]({
          patch: {
            defaultProjectScripts: [
              {
                id: "gate-action",
                name: "Gate",
                command: "node gate.cjs",
                icon: "test",
                runOnWorktreeCreate: false,
              },
            ],
          },
        });
        // Wait until the replay provider is listed, as the setup-script scenario does.
        yield* client.subscribeServerConfig({}).pipe(
          Stream.filter((event) => {
            const providers =
              event.type === "snapshot"
                ? event.config.providers
                : event.type === "providerStatuses"
                  ? event.payload.providers
                  : [];
            return providers.some(
              (provider) =>
                provider.instanceId === "devReplay" &&
                provider.models.some((model) => model.slug === "showcase"),
            );
          }),
          Stream.runHead,
        );
      }).pipe(Effect.scoped, Effect.timeout("30 seconds")),
    );

    const { cli } = makeState(T4_HOME);
    const { stdout } = await runPromise(
      cli([
        "thread",
        "start",
        project,
        "Implement the demo",
        "--provider",
        "devReplay",
        "--model",
        "showcase",
        "--wait",
        "--json",
      ]),
    );
    const thread = JSON.parse(stdout) as { threadId: string };
    await t4.open(thread);
    await screen.getByText("Implement the demo", { exact: true }).last().waitFor();

    // The first turn's gate fails and the server sends the failing output back as a follow-up turn.
    await screen.getByText("Acceptance gate failed · attempt 1 of 4", { exact: true }).waitFor({
      timeout: 60_000,
    });
    await app.screenshot("turn-end-gate-failed");
    await screen
      .getByText(/The acceptance gate failed: .*exited with code 1/)
      .last()
      .waitFor({ timeout: 30_000 });

    // Repair the check while the agent's follow-up turn is in flight; a later gate passes.
    await NodeFSP.rm(NodePath.join(project, "broken.marker"));
    await screen
      .getByText(/Acceptance gate passed · attempt \d of 4/)
      .last()
      .waitFor({ timeout: 60_000 });
    await app.screenshot("turn-end-gate-passed");

    await expect(screen.getByText(/Acceptance gate passed · attempt \d of 4/).last()).toBeVisible();
  },
);
