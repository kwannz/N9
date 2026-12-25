// oxlint-disable effecttsgo/node-builtin-import -- the probe under test speaks raw node:http, so the test serves a real truncated response.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodePty from "node-pty";
import { vi } from "vite-plus/test";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { keptServerVersion, probe, serverHasRunningWork } from "./sshHelper.ts";

const runtime = (fields: Record<string, unknown>) =>
  JSON.stringify({ version: 1, pid: 42, port: 3773, ...fields });

it("keeps a same-or-newer server and replaces an older or unidentified one", () => {
  assert.strictEqual(keptServerVersion(runtime({ serverVersion: "0.1.6" }), 42, "0.1.6"), "same");
  assert.strictEqual(
    keptServerVersion(runtime({ serverVersion: "0.1.7-nightly.20261102.4080" }), 42, "0.1.6"),
    "newer",
  );
  assert.isNull(
    keptServerVersion(runtime({ serverVersion: "0.1.7-nightly.20261102.4080" }), 42, "0.1.7"),
  );
  assert.isNull(keptServerVersion(runtime({ serverVersion: "0.1.5" }), 42, "0.1.6"));
  assert.isNull(keptServerVersion(runtime({ serverVersion: "0.1.6" }), 7, "0.1.6"));
  assert.isNull(keptServerVersion(runtime({}), 42, "0.1.6"));
  assert.isNull(keptServerVersion(runtime({ serverVersion: "latest" }), 42, "0.1.6"));
  assert.isNull(keptServerVersion("", 42, "0.1.6"));
});

it("treats a response cut off mid-body as not ready", async () => {
  const server = NodeHttp.createServer((_request, response) => {
    response.writeHead(200);
    response.write("partial", () => response.socket?.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as NodeNet.AddressInfo;
    assert.strictEqual(await probe(port, 500), "not-ready");
  } finally {
    server.close();
  }
});

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "an update may stop a server only between its turns, background tasks and terminal commands",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "n9-server-idle-" });
      const hasWork = (pid = process.pid) =>
        Effect.promise(() => serverHasRunningWork(home, pid).catch(() => "unknown"));
      assert.strictEqual(yield* hasWork(), "unknown");

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const at = "2026-12-25T00:00:00.000Z";
        assert.isFalse(yield* hasWork());
        assert.strictEqual(yield* hasWork(2 ** 30), "unknown");

        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
          VALUES ('run', 'thread', 1, 'codex', 'queued', ${at}, '{}')`;
        for (const [status, working] of [
          ["queued", false],
          ["preparing", true],
          ["starting", true],
          ["running", true],
          ["waiting", true],
          ["completed", false],
          ["interrupted", false],
          ["failed", false],
          ["cancelled", false],
          ["rolled_back", false],
        ] as const) {
          yield* sql`UPDATE orchestration_v2_projection_runs SET status = ${status}`;
          assert.strictEqual(yield* hasWork(), working, status);
        }

        yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json)
          VALUES ('provider-thread', 'thread', 'codex', 'idle', ${at},
            '{"pendingBackgroundTasks":[{"kind":"command"}]}')`;
        assert.isTrue(yield* hasWork());
        yield* sql`UPDATE orchestration_v2_projection_provider_threads
          SET payload_json = '{"pendingBackgroundTasks":[]}'`;
        assert.isFalse(yield* hasWork());

        // This process stands in for the server that owns the terminal.
        const terminal = yield* Effect.acquireRelease(
          Effect.sync(() => NodePty.spawn("/bin/sh", ["-i"], { env: { PATH: "/usr/bin:/bin" } })),
          (pty) => Effect.sync(() => pty.kill("SIGKILL")),
        );
        const untilWork = (expected: boolean) =>
          Effect.promise(() =>
            vi.waitFor(
              async () =>
                assert.strictEqual(await serverHasRunningWork(home, process.pid), expected),
              { timeout: 4000, interval: 50 },
            ),
          );
        yield* untilWork(false);
        terminal.write("sleep 600\r");
        yield* untilWork(true);
        terminal.write("\u0003");
        yield* untilWork(false);
      }).pipe(Effect.provide(SqlitePersistence.layerFromPath(`${home}/userdata/statev2.sqlite`)));
    }).pipe(Effect.provide(NodeServices.layer)),
);
