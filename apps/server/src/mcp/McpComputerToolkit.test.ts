// 职责：经进程内 MCP 服务器验证 computer 工具：每一种拒绝、按模型给图或不给图、坐标与序号的有效性、动作核验措辞、等待。
// 边界：桌面是内存假实现，绝不触碰真实桌面、助手进程或系统权限。
// 不变量：每条拒绝都断言假桌面没有收到任何调用；等待用 TestClock，不真睡。
import { expect, it } from "@effect/vitest";
import {
  ComputerUseError,
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  ProviderInstanceId,
  ThreadId,
} from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";
import { McpSchema, McpServer } from "effect/ai";

import * as ComputerUseService from "../computerUse/ComputerUseService.ts";
import type {
  BeforeSend,
  ComputerActionParams,
  ComputerActionResult,
  ComputerObserveParams,
  ComputerProvider,
  ComputerProviderCapabilities,
  ComputerSnapshotResult,
} from "../computerUse/protocol.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";

const threadA = ThreadId.make("thread-computer-a");
const threadB = ThreadId.make("thread-computer-b");
const app = { name: "Notes", bundleId: "com.apple.Notes", pid: 7 };
const PIXELS = "AAEC";

const capabilities: ComputerProviderCapabilities = {
  platform: "darwin",
  provider: "fake",
  providerVersion: "1",
  protocolVersion: 1,
  supports: {
    apps: { list: true, bundleIds: true, pids: true, launch: true },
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
      treeDiff: true,
      disabledState: true,
    },
    actions: {
      click: true,
      typeText: true,
      typeTextElement: true,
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

interface Desktop {
  tree: ReadonlyArray<string>;
  disabled: Array<number>;
  size: { width: number; height: number };
  windowId: number;
  /** False for a window the helper reads and acts on but leaves out of its list. */
  listed: boolean;
  action: ComputerActionResult["action"] | undefined;
  /** The base a returned diff names, or no diff. */
  diffBase: string | undefined;
  failure: ComputerUseError | undefined;
  /** Runs inside the named call, before it answers; "turn" is an action's wait for the helper. */
  hold: readonly [name: string, wait: Effect.Effect<void>] | undefined;
  readonly calls: Array<
    readonly [
      string,
      (
        | (ComputerObserveParams & ComputerActionParams)
        | { readonly app: string; readonly id?: string }
      ),
    ]
  >;
}

const makeDesktop = (): Desktop => ({
  tree: ["0 window All iCloud", "\t1 button Save", "\t2 text field (settable) Title"],
  disabled: [],
  size: { width: 900, height: 600 },
  windowId: 44,
  listed: true,
  action: { path: "accessibility", delivery: "background" },
  diffBase: undefined,
  failure: undefined,
  hold: undefined,
  calls: [],
});

const makeComputerLayer = (desktop: Desktop) => {
  let reads = 0;
  const window = () => ({ id: desktop.windowId, title: "All iCloud", ...desktop.size });
  const observe = (params: ComputerObserveParams): ComputerSnapshotResult => {
    reads += 1;
    return {
      snapshot: {
        id: `snapshot-${reads}`,
        app,
        window: window(),
        coordinateSpace: "window",
        treeText: ["App=com.apple.Notes (pid 7)", "", ...desktop.tree].join("\n"),
        elementCount: desktop.tree.length,
        focusedElementId: null,
        disabledElementIndexes: desktop.disabled,
        ...(params.treeDiff === true && desktop.diffBase !== undefined
          ? {
              treeText: "App=com.apple.Notes (pid 7)\n\n~ 1 button Saved",
              treeDiff: { baseSnapshotId: desktop.diffBase, changed: 1, added: 0, removed: 0 },
            }
          : {}),
      },
      ...(params.noScreenshot === true
        ? {
            screenshot: null,
            screenshotStatus: { state: "skipped" as const, reason: "no_screenshot_flag" as const },
          }
        : {
            screenshot: {
              data: PIXELS,
              format: params.screenshotFormat ?? "png",
              width: desktop.size.width * 1.5,
              height: desktop.size.height * 1.5,
              scale: 1.5,
            },
            screenshotStatus: { state: "captured" as const },
          }),
    };
  };
  const answer = <A>(name: string, params: Desktop["calls"][number][1], make: () => A) =>
    Effect.suspend(() => {
      desktop.calls.push([name, params]);
      const held = desktop.hold?.[0] === name ? desktop.hold[1] : Effect.void;
      return Effect.andThen(
        held,
        desktop.failure === undefined ? Effect.sync(make) : Effect.fail(desktop.failure),
      );
    });
  const change = <A>(
    name: string,
    params: Desktop["calls"][number][1],
    beforeSend: BeforeSend = Effect.void,
    make: () => A,
  ) =>
    Effect.suspend(() => (desktop.hold?.[0] === "turn" ? desktop.hold[1] : Effect.void)).pipe(
      Effect.andThen(beforeSend),
      Effect.andThen(answer(name, params, make)),
    );
  const provider: ComputerProvider = {
    platform: "darwin",
    permissions: Effect.succeed({
      permissions: [
        { id: "accessibility", granted: false },
        { id: "screenshots", granted: true },
      ],
    }),
    openPermissions: (id, options) =>
      answer("openPermissions", { app: "", id, ...options }, () => ({
        openedSettings: false,
        launchedHelper: true,
        nextStep: "Grant Accessibility to N9 Computer Use.",
      })),
    resetPermissions: Effect.die("not used"),
    capabilities: Effect.succeed(capabilities),
    listApps: Effect.suspend(() =>
      answer("listApps", { app: "" }, () => ({
        apps: [{ ...app, isRunning: true, lastUsedAt: null, useCount: null }],
      })),
    ),
    listWindows: (params) =>
      answer("listWindows", params, () => ({
        app,
        windows: desktop.listed ? [{ ...window(), index: 0, app }] : [],
      })),
    launchApp: (params, beforeSend) =>
      change("launchApp", params, beforeSend, () => ({
        app,
        launched: true,
        delivery: "background" as const,
      })),
    snapshot: (params, beforeSend) =>
      params.restoreWindow === true
        ? change("snapshot", params, beforeSend, () => observe(params))
        : answer("snapshot", params, () => observe(params)),
    action: (method, params, beforeSend) =>
      change(method, params, beforeSend, () => ({
        ...observe(params),
        ...(desktop.action === undefined ? {} : { action: desktop.action }),
      })),
  };
  return Layer.effect(ComputerUseService.ComputerUseService, ComputerUseService.make({ provider }));
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const scopeFor = (
  threadId: ThreadId,
  driver: string,
  granted: ReadonlyArray<McpInvocationContext.McpCapability>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-computer-test"),
  requestNamespace: "provider-session-computer-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-computer-test",
    providerInstanceId: ProviderInstanceId.make(driver),
  },
  client: undefined,
  capabilities: new Set(granted),
  issuedAt: 1,
});

interface Setup {
  readonly driver?: string;
  readonly model?: string;
  readonly enabled?: boolean;
  readonly shell?: Partial<OrchestrationV2ThreadShell>;
  readonly capabilities?: ReadonlyArray<McpInvocationContext.McpCapability>;
  readonly scope?: McpInvocationContext.McpInvocationScope;
}

/** Runs `use` against a fresh fake desktop and a fresh MCP server. */
const withComputer = <A, E, R>(
  setup: Setup,
  use: (context: {
    readonly desktop: Desktop;
    readonly settings: ServerSettings.ServerSettingsService["Service"];
    readonly shell: { overrides: Partial<OrchestrationV2ThreadShell> };
    readonly call: (
      name: string,
      args: Record<string, unknown>,
      threadId?: ThreadId,
    ) => Effect.Effect<{
      readonly isError: boolean;
      readonly text: string;
      readonly image: string | undefined;
      readonly structured: unknown;
    }>;
  }) => Effect.Effect<A, E, R>,
) => {
  const desktop = makeDesktop();
  const driver = setup.driver ?? "claudeAgent";
  const instanceId = ProviderInstanceId.make(driver);
  const shell = { overrides: setup.shell ?? {} };
  const layer = McpHttpServer.layerComputerToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(
      McpToolAccessTestkit.makeLiveThreadsLayer((threadId) => ({
        ...McpToolAccessTestkit.liveThreadShell(threadId),
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: setup.model ?? "claude-opus-5-5" },
        ...shell.overrides,
      })),
    ),
    Layer.provideMerge(makeComputerLayer(desktop)),
    Layer.provideMerge(ServerSettings.layerTest({ enableAgentComputerUse: setup.enabled ?? true })),
  );
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const settings = yield* ServerSettings.ServerSettingsService;
    return yield* use({
      desktop,
      settings,
      shell,
      call: (name, args, threadId = threadA) =>
        server.callTool({ name, arguments: args }).pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            setup.scope ?? scopeFor(threadId, driver, setup.capabilities ?? ["computer"]),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.map((result) => {
            const image = result.content.find((block) => block.type === "image");
            return {
              isError: result.isError === true,
              text: result.content
                .flatMap((block) => (block.type === "text" ? [block.text] : []))
                .join("\n"),
              image: image === undefined ? undefined : Buffer.from(image.data).toString("base64"),
              structured: result.structuredContent,
            };
          }),
          // A tool that is not listed for this caller is unknown to it.
          Effect.catchTags({
            InvalidParams: ({ message }) =>
              Effect.succeed({
                isError: true,
                text: message,
                image: undefined,
                structured: undefined,
              }),
          }),
          Effect.orDie,
        ),
    });
  }).pipe(Effect.scoped, Effect.provide(layer));
};

const CALLS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ["computer_apps", {}],
  ["computer_apps", { app: "Notes" }],
  ["computer_state", { app: "Notes" }],
  ["computer_act", { action: "launch", app: "Notes" }],
  ["computer_act", { action: "press_key", app: "Notes", key: "Return" }],
  ["computer_wait", { app: "Notes", until: "text", text: "Save" }],
  ["computer_setup", { openPermissions: "all" }],
];

const outsideClient: McpInvocationContext.McpInvocationScope = {
  ...scopeFor(threadA, "claudeAgent", ["computer"]),
  thread: undefined,
  client: { sessionId: "session-1", label: "Outside", access: "full-access" },
};

it.effect.each<{ readonly name: string; readonly setup: Setup; readonly says: string }>([
  { name: "without the capability", setup: { capabilities: ["device"] }, says: "not found" },
  { name: "once the setting is off", setup: { enabled: false }, says: "turned off" },
  {
    name: "to a thread a linked environment started, even at full access",
    setup: {
      shell: { linkOrigin: { sessionId: "link", label: "Laptop", access: "full-access" } },
    },
    says: "started from another environment",
  },
  {
    name: "to a thread with no live run",
    setup: { shell: { activeRunId: null } },
    says: "no longer owns an active thread run",
  },
  { name: "to an outside client", setup: { scope: outsideClient }, says: "not found" },
  {
    name: "to a peer link",
    setup: {
      scope: { ...outsideClient, client: { ...outsideClient.client!, linked: true } },
    },
    says: "not found",
  },
])("refuses every computer tool, reads included, $name", ({ setup, says }) =>
  withComputer(setup, ({ desktop, call }) =>
    Effect.gen(function* () {
      for (const [name, args] of CALLS) {
        const result = yield* call(name, args);
        expect(result.isError, name).toBe(true);
        expect(result.text).toContain(says);
        expect(result.image).toBeUndefined();
      }
      expect(desktop.calls).toEqual([]);
    }),
  ),
);

it.effect.each<Partial<OrchestrationV2ThreadShell>>([
  {},
  { runtimeMode: "approval-required" },
  { runtimeMode: "auto-accept-edits" },
  { runtimeMode: "auto" },
  { interactionMode: "plan" },
  { runtimeMode: "approval-required", interactionMode: "plan" },
])("runs those same calls whatever the thread's mode: %o", (shell) =>
  withComputer({ shell }, ({ desktop, call }) =>
    Effect.gen(function* () {
      for (const [name, args] of CALLS) {
        expect(yield* call(name, args), name).toMatchObject({ isError: false });
      }
      expect(desktop.calls).toHaveLength(CALLS.length);
      // Taking the user's screen is never a default.
      for (const [, params] of desktop.calls) expect(params).not.toHaveProperty("restoreWindow");
    }),
  ),
);

it.effect("reads the setting again on every call", () =>
  withComputer({}, ({ settings, call }) =>
    Effect.gen(function* () {
      expect((yield* call("computer_state", { app: "Notes" })).isError).toBe(false);
      yield* settings.updateSettings({ enableAgentComputerUse: false });
      expect((yield* call("computer_state", { app: "Notes" })).isError).toBe(true);
    }),
  ),
);

it.effect("lists the tools only to a thread that was granted them", () =>
  Effect.gen(function* () {
    const listed = (scope: McpInvocationContext.McpInvocationScope) =>
      Effect.sync(McpInvocationContext.hiddenWithoutComputer).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      );
    expect(yield* listed(scopeFor(threadA, "codex", ["computer"]))).toBe(true);
    expect(yield* listed(scopeFor(threadA, "codex", ["device", "preview"]))).toBe(false);
    expect(yield* listed(outsideClient)).toBe(false);
  }),
);

it.effect("sends the image as content alone, sized for the model", () =>
  withComputer({}, ({ desktop, call }) =>
    Effect.gen(function* () {
      const state = yield* call("computer_state", { app: "Notes" });
      expect(state.image).toBe(PIXELS);
      expect(state.structured).toBeUndefined();
      expect(state.text).toContain("Screenshot: 1350x900 pixels");
      expect(state.text).toContain("1 button Save");
      expect(desktop.calls).toEqual([
        [
          "snapshot",
          {
            app: "Notes",
            session: threadA,
            screenshotFormat: "jpeg",
            screenshotMaxEdge: 1568,
          },
        ],
      ]);
    }),
  ),
);

it.effect.each([
  { driver: "codex", model: "gpt-5.3-codex-spark", says: "this model does not read images" },
  { driver: "muse", model: "muse-spark", says: "not known to pass tool images" },
])("$driver with $model works by element index, without an image", ({ driver, model, says }) =>
  withComputer({ driver, model }, ({ desktop, call }) =>
    Effect.gen(function* () {
      const state = yield* call("computer_state", { app: "Notes" });
      expect(state).toMatchObject({ isError: false, image: undefined });
      expect(state.text).toContain(says);
      expect(desktop.calls[0]).toEqual([
        "snapshot",
        { app: "Notes", session: threadA, noScreenshot: true },
      ]);

      const clicked = yield* call("computer_act", {
        action: "click",
        app: "Notes",
        elementIndex: 1,
      });
      expect(clicked.isError).toBe(false);
      const pixels = yield* call("computer_act", { action: "click", app: "Notes", x: 1, y: 1 });
      expect(pixels.isError).toBe(true);
      expect(pixels.text).toContain("Use elementIndex");
      expect((yield* call("computer_setup", { guide: true })).text).toContain(
        "This thread gets no screenshots",
      );
      expect(desktop.calls).toHaveLength(2);

      const point = { action: "click", app: "Notes", x: 12, y: 34, coordinateSpace: "window" };
      expect((yield* call("computer_act", point)).isError).toBe(false);
      expect(desktop.calls.at(-1)).toEqual(["click", expect.objectContaining({ x: 12, y: 34 })]);
    }),
  ),
);

it.effect("tells a model it does not know how to work if the image was left out", () =>
  withComputer({ driver: "opencode", model: "qwen/qwen3-coder" }, ({ call }) =>
    Effect.gen(function* () {
      const state = yield* call("computer_state", { app: "Notes" });
      expect(state.image).toBe(PIXELS);
      expect(state.text).toContain("If you were not given the image, use element indexes");
    }),
  ),
);

it.effect("turns pixels of the last screenshot into window points, on the same window", () =>
  withComputer({}, ({ desktop, call }) =>
    Effect.gen(function* () {
      yield* call("computer_state", { app: "Notes" });
      // Another name for the same app still finds the window.
      yield* call("computer_act", { action: "click", app: "com.apple.Notes", x: 300, y: 150 });
      expect(desktop.calls.at(-1)).toEqual([
        "click",
        expect.objectContaining({ windowId: 44, x: 200, y: 100 }),
      ]);
      yield* call("computer_act", {
        action: "drag",
        app: "Notes",
        x: 3,
        y: 6,
        toX: 30,
        toY: 60,
      });
      expect(desktop.calls.at(-1)).toEqual([
        "drag",
        expect.objectContaining({ fromX: 2, fromY: 4, toX: 20, toY: 40 }),
      ]);
    }),
  ),
);

it.effect("refuses pixels without a screenshot, outside it, or after a resize", () =>
  withComputer({}, ({ desktop, call }) =>
    Effect.gen(function* () {
      const click = (x: number, y: number) =>
        call("computer_act", { action: "click", app: "Notes", x, y });
      const clicks = () => desktop.calls.filter(([name]) => name === "click").length;

      expect((yield* click(1, 1)).text).toContain("has none of that window");
      yield* call("computer_state", { app: "Notes", screenshot: false });
      expect((yield* click(1, 1)).text).toContain("has none of that window");
      yield* call("computer_state", { app: "Notes" });
      expect((yield* click(1350, 1)).text).toContain("outside the last screenshot");
      desktop.size = { width: 700, height: 600 };
      expect((yield* click(1, 1)).text).toContain("changed size since the screenshot");
      expect(clicks()).toBe(0);

      yield* call("computer_state", { app: "Notes" });
      expect((yield* click(1, 1)).isError).toBe(false);
      expect(clicks()).toBe(1);
    }),
  ),
);

it.effect("clicks by pixel in a window that the helper does not list", () =>
  withComputer({}, ({ desktop, call }) =>
    Effect.gen(function* () {
      const click = () => call("computer_act", { action: "click", app: "Notes", x: 300, y: 150 });
      const clicks = () => desktop.calls.filter(([name]) => name === "click");
      desktop.listed = false;
      yield* call("computer_state", { app: "Notes" });
      expect((yield* click()).isError).toBe(false);
      expect(clicks()).toEqual([
        ["click", expect.objectContaining({ windowId: 44, x: 200, y: 100 })],
      ]);

      desktop.size = { width: 700, height: 600 };
      expect((yield* click()).text).toContain("changed size since the screenshot");
      desktop.hold = [
        "listWindows",
        // The list still answers, and the read after it fails.
        Effect.sync(() => {
          desktop.failure = new ComputerUseError({ code: "window_not_found", reason: "Gone." });
        }),
      ];
      expect((yield* click()).text).toContain("window_not_found: Gone.");
      expect(clicks()).toHaveLength(1);
    }),
  ),
);

it.effect("acts on the window it read by index, even after the window order changes", () =>
  withComputer({}, ({ desktop, call }) =>
    Effect.gen(function* () {
      const target = { app: "Notes", windowIndex: 0 };
      yield* call("computer_state", target);
      yield* call("computer_act", { action: "click", ...target, elementIndex: 1 });
      expect(desktop.calls.at(-1)).toEqual(["click", expect.objectContaining({ windowId: 44 })]);
      yield* call("computer_act", { action: "click", ...target, x: 300, y: 150 });
      expect(desktop.calls.at(-1)).toEqual(["click", expect.objectContaining({ windowId: 44 })]);
      expect((yield* call("computer_state", { ...target, rootElementIndex: 1 })).isError).toBe(
        false,
      );

      desktop.windowId = 45;
      yield* call("computer_state", target);
      yield* call("computer_act", { action: "click", ...target, elementIndex: 1 });
      expect(desktop.calls.at(-1)).toEqual(["click", expect.objectContaining({ windowId: 45 })]);
    }),
  ),
);

it.effect("keeps each thread's element indexes apart", () =>
  withComputer({}, ({ desktop, call }) =>
    Effect.gen(function* () {
      const click = (threadId: ThreadId) =>
        call("computer_act", { action: "click", app: "Notes", elementIndex: 1 }, threadId);
      expect((yield* click(threadA)).text).toContain("has not read that window");
      yield* call("computer_state", { app: "Notes" }, threadA);
      expect((yield* click(threadB)).text).toContain("has not read that window");
      expect(desktop.calls.some(([name]) => name === "click")).toBe(false);
      yield* call("computer_state", { app: "Notes" }, threadB);
      expect((yield* click(threadA)).isError).toBe(false);
      expect((yield* click(threadB)).isError).toBe(false);
      expect(desktop.calls.map(([, params]) => "session" in params && params.session)).toEqual([
        threadA,
        threadB,
        threadA,
        threadB,
      ]);
    }),
  ),
);

it.effect("asks for a fresh read after a failure that may have changed the window", () =>
  withComputer({}, ({ desktop, call }) =>
    Effect.gen(function* () {
      const click = () => call("computer_act", { action: "click", app: "Notes", elementIndex: 1 });
      const failWith = (code: ComputerUseError["code"]) =>
        new ComputerUseError({ code, reason: "It failed." });
      yield* call("computer_state", { app: "Notes" });
      desktop.failure = failWith("background_unavailable");
      yield* click();
      desktop.failure = undefined;
      expect((yield* click()).isError).toBe(false);

      desktop.failure = failWith("accessibility_error");
      yield* click();
      desktop.failure = undefined;
      expect((yield* click()).text).toContain("may have changed since this thread last saw");
      yield* call("computer_state", { app: "Notes" });
      expect((yield* click()).isError).toBe(false);
    }),
  ),
);

it.effect("passes the agent's own choices on, over the model's defaults", () =>
  withComputer({}, ({ desktop, call }) =>
    Effect.gen(function* () {
      const last = () => desktop.calls.at(-1);
      yield* call("computer_state", {
        app: "Notes",
        restoreWindow: true,
        screenshotFormat: "png",
        screenshotScale: 2,
      });
      expect(last()).toEqual([
        "snapshot",
        {
          app: "Notes",
          session: threadA,
          restoreWindow: true,
          screenshotFormat: "png",
          screenshotScale: 2,
        },
      ]);
      const quit = { action: "hotkey", app: "Notes", key: "cmd+q" };
      expect((yield* call("computer_act", quit)).text).toContain("system_shortcut_blocked");
      yield* call("computer_act", { ...quit, allowSystemShortcut: true, fullTree: true });
      expect(last()).toEqual([
        "hotkey",
        expect.objectContaining({ key: "cmd+q", allowSystemShortcut: true }),
      ]);
      expect(last()![1]).not.toHaveProperty("treeDiff");
      yield* call("computer_act", { action: "launch", app: "/Apps/Notes.app", activate: true });
      expect(last()).toEqual(["launchApp", { app: "/Apps/Notes.app", activate: true }]);
      // A bare process id gets the prefix the helpers need, and only when it is one.
      yield* call("computer_apps", { app: "7" });
      expect(last()).toEqual(["listWindows", { app: "pid:7" }]);
      yield* call("computer_apps", { app: "2048" });
      expect(last()).toEqual(["listWindows", { app: "2048" }]);
    }),
  ),
);

it.effect("shows what the machine can do, opens the permission window, and returns the guide", () =>
  withComputer({}, ({ desktop, call }) =>
    Effect.gen(function* () {
      const shown = yield* call("computer_setup", {});
      expect(shown.text).toContain("Permissions: accessibility MISSING, screenshots granted.");
      expect(shown.text).toContain("(not: moveResize)");
      expect(desktop.calls).toEqual([]);
      const opened = yield* call("computer_setup", { openPermissions: "accessibility" });
      expect(opened.text).toContain("Next: Grant Accessibility");
      expect(desktop.calls).toEqual([
        ["openPermissions", { app: "", id: "accessibility", skipGranted: true }],
      ]);
      const { text } = yield* call("computer_setup", { guide: true });
      expect(text).toContain("## On macOS");
      expect(text).toContain("fresh screenshot");
    }),
  ),
);

it.effect("shows a tree diff only against the tree this thread saw", () =>
  withComputer({}, ({ desktop, call }) =>
    Effect.gen(function* () {
      const click = () => call("computer_act", { action: "click", app: "Notes", elementIndex: 1 });
      yield* call("computer_state", { app: "Notes" });
      desktop.diffBase = "snapshot-1";
      expect((yield* click()).text).toContain("~ 1 button Saved");
      expect(desktop.calls).toHaveLength(2);

      desktop.diffBase = "snapshot-of-someone-else";
      const reread = yield* click();
      expect(reread.text).toContain("2 text field (settable) Title");
      expect(reread.text).not.toContain("~ 1 button Saved");
      expect(reread.image).toBe(PIXELS);
      expect((yield* click()).isError).toBe(false);

      // A filtered read left out most of the tree, so there is nothing to diff against.
      yield* call("computer_state", { app: "Notes", text: "Save" });
      yield* click();
      expect(desktop.calls.at(-1)![1]).not.toHaveProperty("treeDiff");
    }),
  ),
);

it.effect("says when an action was not verified or probably did nothing", () =>
  withComputer({}, ({ desktop, call }) =>
    Effect.gen(function* () {
      const act = () => call("computer_act", { action: "press_key", app: "Notes", key: "Return" });
      expect((yield* act()).text).toContain(
        "press_key (via accessibility, in the background): UNVERIFIED",
      );
      desktop.action = {
        path: "accessibility",
        verification: { state: "unverified", reason: "suspected_noop" },
      };
      expect((yield* act()).text).toContain("it probably did nothing");
      desktop.action = undefined;
      expect((yield* act()).text).toContain("UNVERIFIED");
      desktop.action = {
        path: "accessibility",
        verification: { state: "verified", property: "value" },
      };
      const verified = yield* act();
      expect(verified.text).toContain("verified by reading back the value");
      expect(verified.text).not.toContain("UNVERIFIED");
    }),
  ),
);

it.effect("cuts a large tree at the driver's budget and pages through the rest", () =>
  withComputer({ driver: "antigravity", model: "gemini-4-pro" }, ({ desktop, call }) =>
    Effect.gen(function* () {
      desktop.tree = Array.from({ length: 1_000 }, (_, index) => `${index} row Item ${index}`);
      const first = yield* call("computer_state", { app: "Notes" });
      expect(Buffer.byteLength(first.text)).toBeLessThanOrEqual(8_000);
      const after = Number(/afterElementIndex=(\d+)/.exec(first.text)?.[1]);
      expect(after).toBeGreaterThan(0);
      const second = yield* call("computer_state", { app: "Notes", afterElementIndex: after });
      expect(second.text).toContain(`\n${after + 1} row Item ${after + 1}\n`);
      expect(second.text).not.toContain(`\n${after} row Item ${after}\n`);
      const found = yield* call("computer_state", { app: "Notes", text: "Item 999" });
      expect(found.text).toContain("999 row Item 999");
    }),
  ),
);

it.effect("returns a failure's code with steps, and names a missing field", () =>
  withComputer({}, ({ desktop, call }) =>
    Effect.gen(function* () {
      const missing = yield* call("computer_act", { action: "set_value", app: "Notes", text: "a" });
      expect(missing.text).toContain("invalid_argument: set_value is missing elementIndex.");
      expect(desktop.calls).toEqual([]);

      desktop.failure = new ComputerUseError({
        code: "window_not_focused",
        reason: "The window is not focused.",
      });
      const failed = yield* call("computer_act", {
        action: "press_key",
        app: "Notes",
        key: "Return",
      });
      expect(failed.isError).toBe(true);
      expect(failed.text).toContain("window_not_focused: The window is not focused.\nNext steps:");
      expect(failed.text).toContain("tell the user");
    }),
  ),
);

it.effect("waits until a control is enabled", () =>
  withComputer({}, ({ desktop, call }) =>
    Effect.gen(function* () {
      desktop.disabled = [1];
      const waiting = yield* Effect.forkChild(
        call("computer_wait", { app: "Notes", until: "enabled", text: "Save" }),
      );
      yield* TestClock.adjust("1 second");
      desktop.disabled = [];
      yield* TestClock.adjust("250 millis");
      const waited = yield* Fiber.join(waiting);
      expect(waited.text).toContain("Found after 1250 ms.");
      expect(waited.text).toContain("1 button Save");
      expect(waited.text).not.toContain("text field");
    }),
  ),
);

it.effect.each([
  { name: "found nothing", hang: false, args: { app: "Notes" } },
  { name: "gave up on a read", hang: true, args: { app: "Notes" } },
  // The path of the app is a name this thread never used for it.
  { name: "gave up on a read of another selector", hang: true, args: { app: "/Apps/Notes.app" } },
])("asks for a fresh read after a wait that $name", ({ hang, args }) =>
  withComputer({}, ({ desktop, call }) =>
    Effect.gen(function* () {
      const click = () => call("computer_act", { action: "click", app: "Notes", elementIndex: 1 });
      yield* call("computer_state", { app: "Notes" });
      expect((yield* click()).isError).toBe(false);
      if (hang) desktop.hold = ["snapshot", Effect.never];
      const waiting = yield* Effect.forkChild(
        call("computer_wait", { ...args, until: "text", text: "Never", timeoutMs: 1_000 }),
      );
      yield* TestClock.adjust("3 seconds");
      expect((yield* Fiber.join(waiting)).text).toContain("wait_timeout");
      desktop.hold = undefined;
      expect((yield* click()).text).toContain("may have changed since this thread last saw");
      yield* call("computer_state", { app: "Notes" });
      expect((yield* click()).isError).toBe(false);
    }),
  ),
);

const NARROWED: ReadonlyArray<{
  readonly name: string;
  readonly shell?: Partial<OrchestrationV2ThreadShell>;
  readonly says: string;
}> = [
  { name: "its run ended", shell: { activeRunId: null }, says: "no longer owns an active thread" },
  {
    name: "it was archived",
    shell: { archivedAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z") },
    says: "no longer owns an active thread",
  },
  { name: "the user turned the setting off", says: "turned off" },
];

it.effect.each(
  NARROWED.flatMap((narrowed) => [
    { ...narrowed, during: "another thread's action" as const },
    { ...narrowed, during: "its own window check" as const },
  ]),
)("sends nothing when $name during $during", ({ shell: overrides, during, says }) =>
  withComputer({}, ({ desktop, settings, shell, call }) =>
    Effect.gen(function* () {
      const own = during === "its own window check";
      yield* call("computer_state", { app: "Notes" });
      const release = yield* Deferred.make<void>();
      const held = yield* Deferred.make<void>();
      desktop.hold = [
        own ? "listWindows" : "pressKey",
        Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
      ];
      const other = own
        ? undefined
        : yield* Effect.forkChild(
            call("computer_act", { action: "press_key", app: "Notes", key: "Return" }, threadB),
          );
      const click = yield* Effect.forkChild(
        call("computer_act", { action: "click", app: "Notes", x: 10, y: 10 }),
      );
      yield* Deferred.await(held);
      yield* Effect.yieldNow;
      if (overrides === undefined)
        yield* settings.updateSettings({ enableAgentComputerUse: false });
      else shell.overrides = overrides;
      yield* Deferred.succeed(release, undefined);
      if (other !== undefined) expect((yield* Fiber.join(other)).isError).toBe(false);
      const refused = yield* Fiber.join(click);
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain(says);
      expect(desktop.calls.some(([name]) => name === "click")).toBe(false);
    }),
  ),
);

it.effect.each([
  ["computer_act", { action: "press_key", app: "Notes", key: "Return" }],
  ["computer_act", { action: "launch", app: "Notes" }],
  ["computer_state", { app: "Notes", restoreWindow: true }],
] as const)("%s sends nothing when access ends while the helper is busy: %o", ([name, args]) =>
  withComputer({}, ({ desktop, shell, call }) =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const held = yield* Deferred.make<void>();
      desktop.hold = [
        "turn",
        Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
      ];
      const waiting = yield* Effect.forkChild(call(name, args));
      yield* Deferred.await(held);
      shell.overrides = { activeRunId: null };
      yield* Deferred.succeed(release, undefined);
      const refused = yield* Fiber.join(waiting);
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("no longer owns an active thread");
      expect(desktop.calls).toEqual([]);
    }),
  ),
);

const HELPER_CALLS: ReadonlyArray<readonly [string, Record<string, unknown>, listed?: boolean]> = [
  ...CALLS,
  ["computer_apps", { app: "7" }],
  ["computer_state", { app: "7" }],
  ["computer_act", { action: "click", app: "Notes", x: 10, y: 10 }],
  ["computer_act", { action: "click", app: "Notes", x: 10, y: 10 }, false],
  ["computer_act", { action: "click", app: "7", elementIndex: 1 }],
  ["computer_wait", { app: "Notes", until: "text", text: "Never" }],
  ["computer_wait", { app: "Notes", until: "window_title", text: "Never" }],
];

it.effect.each(HELPER_CALLS)(
  "reaches the helper no more once the setting goes off during any of its calls: %s %o",
  ([name, args, listed = true]) =>
    Effect.gen(function* () {
      /** The helper calls the tool makes; those after `during`, when the setting goes off in it. */
      const helperCalls = (during?: string) =>
        withComputer({}, ({ desktop, settings, call }) =>
          Effect.gen(function* () {
            yield* call("computer_state", { app: "Notes" });
            yield* call("computer_state", { app: "7" });
            desktop.listed = listed;
            // A diff against a tree the thread never saw makes the tool read the window again.
            desktop.diffBase = "unseen";
            desktop.calls.length = 0;
            let atTurnOff = 0;
            if (during !== undefined) {
              desktop.hold = [
                during,
                Effect.suspend(() => {
                  desktop.hold = undefined;
                  atTurnOff = desktop.calls.length;
                  return settings.updateSettings({ enableAgentComputerUse: false });
                }).pipe(Effect.orDie, Effect.asVoid),
              ];
            }
            const running = yield* Effect.forkChild(call(name, args));
            yield* TestClock.adjust("20 seconds");
            yield* Fiber.join(running);
            if (during !== undefined) expect(atTurnOff, during).toBeGreaterThan(0);
            return desktop.calls.slice(atTurnOff).map(([step]) => step);
          }),
        );
      const steps = new Set(yield* helperCalls());
      expect(steps.size).toBeGreaterThan(0);
      for (const step of steps) expect(yield* helperCalls(step), `after ${step}`).toEqual([]);
    }),
);

it.effect("stops a wait at its limit with what it last saw, or when its run ends", () =>
  withComputer({}, ({ desktop, shell, call }) =>
    Effect.gen(function* () {
      const wait = (args: object) =>
        Effect.forkChild(call("computer_wait", { app: "Notes", ...args }));
      const timedOut = yield* wait({ until: "window_title", text: "Export", timeoutMs: 1_000 });
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(timedOut)).text).toContain(
        'wait_timeout: 1000 ms passed without a window titled "Export". Last check: its windows are "All iCloud".',
      );

      desktop.failure = new ComputerUseError({ code: "app_not_found", reason: "Not running." });
      const starting = yield* wait({ until: "text", text: "Save" });
      yield* TestClock.adjust("500 millis");
      desktop.failure = undefined;
      yield* TestClock.adjust("250 millis");
      expect((yield* Fiber.join(starting)).isError).toBe(false);

      const narrowed = yield* wait({ until: "text", text: "Never" });
      yield* TestClock.adjust("500 millis");
      shell.overrides = { activeRunId: null };
      yield* TestClock.adjust("250 millis");
      expect((yield* Fiber.join(narrowed)).text).toContain("no longer owns an active thread");

      shell.overrides = {};
      expect(
        (yield* call("computer_wait", {
          app: "Notes",
          until: "text",
          text: "Save",
          timeoutMs: 120_001,
        })).text,
      ).toContain("timeoutMs must be from 1 to 120000");
      const oneWindow = { until: "window_title", text: "Save", windowId: 44 };
      expect((yield* call("computer_wait", { app: "Notes", ...oneWindow })).text).toContain(
        "Drop windowId and windowIndex",
      );
    }),
  ),
);
