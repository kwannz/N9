// 职责：验证 ComputerUseService 对所有 provider 统一施加的校验、结果判定与树差异规则。
// 边界：provider 是内存中的假实现，不接触真实桌面。
// 不变量：未通过校验的动作不会到达 provider；被回读否定的写入不会以成功返回。
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ComputerUseService from "./ComputerUseService.ts";
import type {
  ComputerActionMethod,
  ComputerActionResult,
  ComputerProvider,
  ComputerProviderCapabilities,
  ComputerSnapshotResult,
} from "./protocol.ts";

const snapshot = (
  id: string,
  treeText: string,
  extra: Partial<ComputerSnapshotResult["snapshot"]> = {},
): ComputerSnapshotResult => ({
  snapshot: {
    id,
    app: { name: "Notes", bundleId: null, pid: 42 },
    window: { id: 7, title: "Notes", width: 100, height: 100 },
    coordinateSpace: "window",
    treeText,
    elementCount: 0,
    focusedElementId: null,
    ...extra,
  },
  screenshot: null,
  screenshotStatus: { state: "skipped", reason: "no_screenshot_flag" },
});

const CAPABILITIES: ComputerProviderCapabilities = {
  platform: "darwin",
  provider: "fake",
  providerVersion: "1",
  protocolVersion: 1,
  supports: {
    apps: { list: true, bundleIds: true, pids: true },
    windows: {
      list: true,
      targetById: true,
      targetByIndex: true,
      focus: true,
      moveResize: false,
    },
    observation: {
      screenshot: true,
      annotatedScreenshot: false,
      elementFrames: true,
      ocr: false,
    },
    actions: {
      click: true,
      typeText: true,
      pressKey: true,
      hotkey: true,
      pasteText: true,
      scroll: true,
      drag: true,
      setValue: true,
      performAction: true,
    },
    surfaces: { menus: true, dialogs: true, dock: false, menubar: false },
  },
};

const fakeProvider = (options: {
  readonly snapshots?: ReadonlyArray<ComputerSnapshotResult>;
  readonly result?: ComputerActionResult;
}) => {
  const snapshots = [...(options.snapshots ?? [])];
  const actions: Array<ComputerActionMethod> = [];
  const unused = Effect.die("not used by this test");
  const provider: ComputerProvider = {
    platform: "darwin",
    capabilities: Effect.succeed(CAPABILITIES),
    permissions: Effect.succeed({ permissions: [] }),
    openPermissions: () => unused,
    resetPermissions: unused,
    listApps: unused,
    launchApp: () => unused,
    listWindows: () => unused,
    snapshot: () => Effect.sync(() => snapshots.shift() ?? snapshot("last", "")),
    action: (method) =>
      Effect.sync(() => {
        actions.push(method);
        return options.result ?? snapshot("after", "");
      }),
  };
  return { layer: ComputerUseService.layerWith({ provider }), actions };
};

it.effect("never lets an unchecked action reach the provider", () => {
  const { layer, actions } = fakeProvider({});
  return Effect.gen(function* () {
    const service = yield* ComputerUseService.ComputerUseService;
    const codes = yield* Effect.forEach(
      [
        service.action("click", { app: "Notes" }),
        service.action("hotkey", { app: "Notes", key: "cmd+q" }),
        service.action("typeText", { app: "Notes", text: "hi", elementIndex: 1 }),
      ],
      (action) => Effect.map(Effect.flip(action), (error) => error.code),
    );
    expect(codes).toEqual([
      "invalid_argument",
      "system_shortcut_blocked",
      "unsupported_capability",
    ]);
    expect(actions).toEqual([]);

    yield* service.action("click", { app: "Notes", elementIndex: 1 });
    expect(actions).toEqual(["click"]);
  }).pipe(Effect.provide(layer));
});

it.effect("offers the Linux runtime once it is installed, and only with a desktop session", () => {
  let installed = false;
  const env: NodeJS.ProcessEnv = { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" };
  const layerHost = Layer.mergeAll(
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.Environment, env),
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Effect.die("no process may start in this test")),
    ),
    FileSystem.layerNoop({
      exists: (path) => Effect.succeed(installed && path.endsWith("runtime.py")),
    }),
    Path.layer,
    SecureRandom.layerWebCrypto,
  );
  return Effect.gen(function* () {
    const service = yield* ComputerUseService.ComputerUseService;
    expect(yield* service.available).toBe(false);
    expect(yield* service.status).toMatchObject({
      reason: expect.stringContaining("does not include the computer-use runtime"),
    });
    installed = true;
    expect(yield* service.available).toBe(false);
    expect(yield* service.status).toMatchObject({
      reason: expect.stringMatching(/requires an active desktop session; missing XDG_RUNTIME_DIR$/),
    });
    env.XDG_RUNTIME_DIR = "/run/user/1000";
    expect(yield* service.available).toBe(true);
    expect(yield* service.status).toMatchObject({
      reason: expect.stringContaining("needs python3"),
    });
  }).pipe(Effect.provide(ComputerUseService.layer.pipe(Layer.provideMerge(layerHost))));
});

it.effect(
  "fails a write whose read-back shows another value, and keeps that value out of traces",
  () => {
    const { layer } = fakeProvider({
      result: {
        ...snapshot("after", ""),
        action: {
          path: "accessibility",
          verification: {
            state: "unverified",
            reason: "value_mismatch",
            actualPreview: "card 4111",
          },
        },
      },
    });
    return Effect.gen(function* () {
      const service = yield* ComputerUseService.ComputerUseService;
      const error = yield* Effect.flip(
        service.action("setValue", { app: "Notes", elementIndex: 1, value: "new" }),
      );
      expect(error.code).toBe("verification_failed");
      expect(error.screenText).toContain('"card 4111"');
      // What a failed span records.
      expect(Cause.pretty(Cause.fail(error))).not.toContain("4111");
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "diffs against the last full tree of the same session, not a subtree read between",
  () => {
    const rows = (last: string) =>
      [
        "Window Notes",
        "",
        "0 window",
        ...Array.from({ length: 40 }, (_, row) => `\t${row + 1} row`),
      ]
        .concat(`\t41 button ${last}`)
        .join("\n");
    const { layer } = fakeProvider({
      snapshots: [
        snapshot("full", rows("Save")),
        snapshot("subtree", "\t41 button Save", { rootElementIndex: 41 }),
        snapshot("next", rows("Saved")),
        snapshot("other", rows("Saved")),
      ],
    });
    return Effect.gen(function* () {
      const service = yield* ComputerUseService.ComputerUseService;
      const read = (session: string, rootElementIndex?: number) =>
        service
          .snapshot({
            app: "Notes",
            session,
            treeDiff: true,
            ...(rootElementIndex === undefined ? {} : { rootElementIndex }),
          })
          .pipe(Effect.map((result) => result.snapshot));

      expect((yield* read("a")).treeDiff).toBeUndefined();
      expect((yield* read("a", 41)).treeText).toBe("\t41 button Save");
      const next = yield* read("a");
      expect(next.treeDiff).toEqual({ baseSnapshotId: "full", changed: 1, added: 0, removed: 0 });
      expect(next.treeText).toContain("~ \t41 button Saved");
      expect((yield* read("b")).treeDiff).toBeUndefined();
    }).pipe(Effect.provide(layer));
  },
);
