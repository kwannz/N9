/**
 * 职责：在全新 Node 进程里 import 服务器入口，证明启动期不加载任何 adapter、文本生成器或 SDK。
 * 边界：只 import 不启动服务器；HOME 指向临时目录，不触碰真实的 ~/.n9。
 * 不变量：禁止列表里的每一项都必须在磁盘上存在，且各 driver 必须已加载，避免断言空真。
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const decodeUrls = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

const listModules = (entry: string) => `
import { registerHooks } from "node:module";
const urls = [];
registerHooks({ load: (url, context, next) => (urls.push(url), next(url, context)) });
await import(${JSON.stringify(entry)});
process.stdout.write(JSON.stringify(urls), () => process.exit(0));
`;

const PROVIDER_PACKAGES = ["cursor", "fx", "kiro", "muse", "opencode", "pi", "acp-registry"];

const LAZY_SOURCES = [
  "apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts",
  "apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts",
  "apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts",
  "apps/server/src/textGeneration/AntigravityTextGeneration.ts",
  "apps/server/src/textGeneration/ClaudeTextGeneration.ts",
  "apps/server/src/textGeneration/CodexTextGeneration.ts",
  "packages/effect-acp/src/_generated/schema.gen.ts",
  "packages/effect-codex-app-server/src/_generated/schema.gen.ts",
  "packages/provider-acp/src/server/AcpSessionRuntime.ts",
  "packages/provider-acp/src/server/adapter.ts",
  "packages/provider-opencode/src/server/v2/adapter.ts",
  "packages/provider-opencode/src/server/v2/OpenCode2Client.ts",
  "packages/provider-n9/src/extension/harnessExtensions.generated.ts",
  ...PROVIDER_PACKAGES.map((name) => `packages/provider-${name}/src/server/adapter.ts`),
  ...["cursor", "muse", "opencode", "pi", "acp-registry"].map(
    (name) => `packages/provider-${name}/src/server/textGeneration.ts`,
  ),
];

/** The package that depends on each SDK, so a renamed SDK fails the test instead of passing it. */
const SDKS = [
  ["apps/server", "@anthropic-ai/claude-agent-sdk"],
  ["packages/provider-cursor", "@cursor/sdk"],
  ["packages/provider-muse", "@muse-code/sdk"],
  ["packages/provider-opencode", "@opencode-ai/sdk"],
  ["packages/provider-opencode", "@opencode/client"],
  ["packages/provider-opencode", "@opencode/protocol"],
] as const;

// oxlint-disable-next-line n9code/no-test-timeout-or-unreasoned-skip -- a cold Node process compiles the whole server graph; there is no earlier milestone to await.
it.live(
  "importing the server entry loads no adapter, text generator or provider SDK",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* path.fromFileUrl(new URL("../../../../", import.meta.url));
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "n9-startup-modules-" });
      for (const file of LAZY_SOURCES) assert.isTrue(yield* fs.exists(path.join(root, file)), file);
      for (const [owner, sdk] of SDKS) {
        assert.isTrue(yield* fs.exists(path.join(root, owner, "node_modules", sdk)), sdk);
      }

      const script = path.join(home, "list.mjs");
      yield* fs.writeFileString(script, listModules(new URL("../server.ts", import.meta.url).href));
      const output = yield* spawner.string(
        ChildProcess.make(yield* HostProcess.ExecutablePath, [script], {
          cwd: home,
          env: { HOME: home, USERPROFILE: home },
          extendEnv: true,
        }),
      );
      const loaded = (yield* decodeUrls(output)).map((url) => decodeURI(url));

      for (const name of ["Antigravity", "Claude", "Codex"]) {
        assert.isTrue(
          loaded.some((url) => url.endsWith(`/provider/Drivers/${name}Driver.ts`)),
          name,
        );
      }
      for (const name of [...PROVIDER_PACKAGES, "n9"]) {
        assert.isTrue(
          loaded.some((url) => url.endsWith(`/packages/provider-${name}/src/server/driver.ts`)),
          name,
        );
      }
      assert.deepStrictEqual(
        loaded.filter(
          (url) =>
            LAZY_SOURCES.some((file) => url.endsWith(`/${file}`)) ||
            SDKS.some(([, sdk]) => url.includes(`/node_modules/${sdk}/`)),
        ),
        [],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000,
);
