import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as fc from "fast-check";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import { resolveDesktopBaseDir } from "./DesktopStatePaths.ts";

const defaultInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.0.22",
  appPath: "/Applications/T4.app/Contents/Resources/app.asar",
  isPackaged: false,
  resourcesPath: "/Applications/T4.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) =>
  DesktopEnvironment.layer({
    ...defaultInput,
    ...overrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest(env)),
    ),
  );

const makeEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) => DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(layerEnvironment(overrides, env)));

describe("DesktopEnvironment", () => {
  it.effect("uses the packaged Windows server sidecar as the backend root", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment({
        platform: "win32",
        isPackaged: true,
        appPath: "/install/resources/app.asar",
        resourcesPath: "/install/resources",
      });

      assert.equal(environment.appRoot, "/install/resources/app.asar");
      assert.equal(environment.serverRoot, "/install/resources/server.asar");
      assert.equal(
        environment.backendEntryPath,
        "/install/resources/server.asar/apps/server/dist/bin.mjs",
      );
      assert.equal(
        environment.clientAssetsDir,
        "/install/resources/server.asar/apps/server/dist/client",
      );
    }),
  );

  it.effect("keeps implicit development state separate from production state", () =>
    Effect.gen(function* () {
      const development = yield* makeEnvironment(
        {},
        { VITE_DEV_SERVER_URL: "http://localhost:5173" },
      );
      const production = yield* makeEnvironment();

      assert.equal(development.stateDir, "/Users/alice/.n9/dev");
      assert.equal(production.stateDir, "/Users/alice/.n9/userdata");
    }),
  );

  it.effect("keeps a pre-rename ~/.t4 home until ~/.n9 exists", () =>
    Effect.gen(function* () {
      const legacy = yield* makeEnvironment({
        pathExists: (path) => path === "/Users/alice/.t4",
      });
      assert.equal(legacy.baseDir, "/Users/alice/.t4");
    }),
  );

  it("resolves the base dir from T4CODE_HOME, then ~/.n9, then a legacy-only ~/.t4", () => {
    const segment = fc.stringMatching(/^[A-Za-z0-9._-]{1,12}$/u);
    fc.assert(
      fc.property(
        fc.array(segment, { minLength: 1, maxLength: 3 }),
        fc.option(fc.string(), { nil: undefined }),
        fc.boolean(),
        fc.boolean(),
        (homeSegments, configured, hasHome, hasLegacy) => {
          const homeDirectory = `/${homeSegments.join("/")}`;
          const existing = new Set([
            ...(hasHome ? [`${homeDirectory}/.n9`] : []),
            ...(hasLegacy ? [`${homeDirectory}/.t4`] : []),
          ]);
          const baseDir = resolveDesktopBaseDir({
            homeDirectory,
            joinPath: (first, ...rest) => [first, ...rest].join("/"),
            t4Home: Option.fromUndefinedOr(configured),
            pathExists: (path) => existing.has(path),
          });
          const trimmed = configured?.trim() ?? "";
          const expected =
            trimmed.length > 0
              ? trimmed
              : !hasHome && hasLegacy
                ? `${homeDirectory}/.t4`
                : `${homeDirectory}/.n9`;
          assert.equal(baseDir, expected);
        },
      ),
    );
  });
});
