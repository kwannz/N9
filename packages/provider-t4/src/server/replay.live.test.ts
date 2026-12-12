// oxlint-disable effecttsgo/node-builtin-import -- A loopback fake endpoint and the real Pi binary are the fixture.
// 职责：用本地假端点与真实 Pi 进程证明 I27：内核只使用实例配置的密钥，忽略环境里的同厂商密钥。
// 边界：假端点是唯一网络目标；不读 .env，不使用真实凭据，不启动 T4 服务。
// 不变量：环境里所有厂商密钥为 K1、实例密钥为 K2 时，假端点只收到 K2；换成 K1 后回放成功。
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { T4HarnessSettings } from "../settings.ts";
import { writeT4HarnessModelsConfig } from "./modelsConfig.ts";

const ENV_KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "DEEPSEEK_API_KEY", "GEMINI_API_KEY"];
const ENV_KEY_VALUE = "K1-env-value";
const INSTANCE_KEY_VALUE = "K2-instance-value";

const piBinary = process.env.T4_PI_BIN ?? "pi";
const piAvailable = (() => {
  try {
    return (
      NodeChildProcess.spawnSync(piBinary, ["--version"], { encoding: "utf8", timeout: 10_000 })
        .status === 0
    );
  } catch {
    return false;
  }
})();

const decodeSettings = Schema.decodeSync(T4HarnessSettings);

function makeSettings(apiKey: string, baseUrl: string) {
  return decodeSettings({
    enabled: true,
    binaryPath: piBinary,
    baseUrl,
    protocol: "openai-chat",
    apiKey,
    customModels: ["test-model"],
  });
}

function requestKey(headers: NodeHttp.IncomingHttpHeaders): string | undefined {
  const authorization = headers.authorization;
  if (typeof authorization === "string" && authorization.startsWith("Bearer ")) {
    return authorization.slice("Bearer ".length);
  }
  const apiKey = headers["x-api-key"];
  return typeof apiKey === "string" ? apiKey : undefined;
}

async function makeFakeEndpoint(input: { readonly body: string; readonly acceptedKey: string }) {
  const requests: Array<{ readonly path: string; readonly key: string | undefined }> = [];
  const server = NodeHttp.createServer((request, response) => {
    const key = requestKey(request.headers);
    requests.push({ path: request.url ?? "", key });
    if (key !== input.acceptedKey) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "unauthorized" } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(input.body);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Fake endpoint did not bind a TCP port.");
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function runPi(input: {
  readonly agentDir: string;
  readonly cwd: string;
}): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(
      piBinary,
      [
        "--print",
        "--provider",
        "t4-harness",
        "--model",
        "test-model",
        "--no-session",
        "--no-tools",
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--no-approve",
        "Reply with the single word: ok",
      ],
      {
        cwd: input.cwd,
        // A piped stdin makes print mode wait for EOF instead of running the prompt argument.
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          PI_CODING_AGENT_DIR: input.agentDir,
          PI_OFFLINE: "1",
          PI_SKIP_VERSION_CHECK: "1",
          NO_COLOR: "1",
          ...Object.fromEntries(ENV_KEYS.map((name) => [name, ENV_KEY_VALUE])),
        },
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("T4 Harness endpoint replay", () => {
  it.live.skipIf(!piAvailable)(
    "I27: the kernel uses the instance key and ignores environment keys",
    () =>
      Effect.gen(function* () {
        const fixture = JSON.parse(
          yield* Effect.promise(() =>
            NodeFSP.readFile(new URL("../../fixtures/openai_chat.json", import.meta.url), "utf8"),
          ),
        ) as { body: string };
        const workspace = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t4-harness-i27-workspace-")),
        );
        const agentDir = NodePath.join(workspace, "agent");
        const endpoint = yield* Effect.promise(() =>
          makeFakeEndpoint({ body: fixture.body, acceptedKey: ENV_KEY_VALUE }),
        );
        yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* writeT4HarnessModelsConfig(
              agentDir,
              makeSettings(INSTANCE_KEY_VALUE, endpoint.url),
            );
            const rejected = yield* Effect.promise(() => runPi({ agentDir, cwd: workspace }));
            assert.isNotTrue(rejected.code === 0, "a key the endpoint rejects must fail the run");
            assert.isAtLeast(endpoint.requests.length, 1);
            assert.isTrue(
              endpoint.requests.every((request) => request.key === INSTANCE_KEY_VALUE),
              "the kernel sent the environment key instead of the instance key",
            );
            assert.isTrue(
              endpoint.requests.some((request) => request.path === "/chat/completions"),
            );

            endpoint.requests.length = 0;
            yield* writeT4HarnessModelsConfig(agentDir, makeSettings(ENV_KEY_VALUE, endpoint.url));
            const accepted = yield* Effect.promise(() => runPi({ agentDir, cwd: workspace }));
            assert.equal(accepted.code, 0, accepted.stderr.slice(0, 500));
            assert.isAtLeast(endpoint.requests.length, 1);
            assert.equal(endpoint.requests.at(-1)?.key, ENV_KEY_VALUE);
            assert.include(accepted.stdout, "ok");
          }),
          Effect.promise(async () => {
            await endpoint.close();
            await NodeFSP.rm(workspace, { recursive: true, force: true });
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("the writer keeps models.json private to its owner", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t4-harness-models-" });
      yield* writeT4HarnessModelsConfig(
        directory,
        decodeSettings({
          enabled: true,
          binaryPath: "pi",
          baseUrl: "https://api.deepseek.com",
          protocol: "anthropic",
          apiKey: "secret-in-file",
          customModels: ["deepseek-flash"],
        }),
      );
      const stat = yield* fs.stat(path.join(directory, "models.json"));
      assert.equal(stat.mode & 0o777, 0o600);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
