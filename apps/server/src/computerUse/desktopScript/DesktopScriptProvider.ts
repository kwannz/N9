// 职责：Linux 与 Windows 的 ComputerProvider：找到运行时脚本，组装请求、渲染快照并维护元素缓存。
// 边界：动作参数合法性、按键黑名单与串行化由 ComputerUseService 负责；进程细节在两个 bridge 内。
// 不变量：运行时按需启动并随 scope 结束；元素序号只在缓存的快照里解析，查不到就拒绝而不是猜测。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import { ComputerUseError } from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import { windowsPowerShellPath } from "@n9tools/shared/windowsSystem";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type {
  BeforeSend,
  ComputerActionMethod,
  ComputerActionParams,
  ComputerObserveParams,
  ComputerProvider,
  ComputerProviderCapabilities,
} from "../protocol.ts";
import * as ActionRequest from "./actionRequest.ts";
import { mapBridgeError } from "./bridgeErrors.ts";
import type { BridgeRequest } from "./bridgeProtocol.ts";
import * as LinuxBridge from "./linuxBridge.ts";
import { renderApp, renderSnapshot } from "./snapshotRendering.ts";
import { findElement, SnapshotStore, type CachedSnapshot } from "./snapshotStore.ts";
import { indexSubtreeSnapshot } from "./subtreeSnapshot.ts";
import * as WindowsServeBridge from "./windowsServeBridge.ts";

const SCRIPT_OVERRIDE = "N9CODE_COMPUTER_USE_SCRIPT";
const CAPABILITIES_TTL_MS = 2 * 60 * 1000;

export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform !== "linux" && platform !== "win32") {
    return yield* unsupported("The computer-use runtime scripts support only Linux and Windows.");
  }
  const scriptPath = yield* findScript(platform);
  if (platform === "linux") yield* requireDesktopSession;
  const bridge = yield* platform === "linux"
    ? LinuxBridge.make(scriptPath)
    : findPowerShell.pipe(
        Effect.flatMap((command) => WindowsServeBridge.make({ command, scriptPath })),
      );

  const store = new SnapshotStore();
  let known: { readonly value: ComputerProviderCapabilities; readonly readAt: number } | undefined;

  const call = Effect.fn("DesktopScriptProvider.call")(function* (
    request: BridgeRequest,
    beforeSend: BeforeSend = Effect.void,
  ) {
    yield* Effect.annotateCurrentSpan("computerUse.tool", request.tool);
    const response = yield* bridge(request, beforeSend);
    return response.ok ? response : yield* mapBridgeError(response.error ?? "");
  });

  const handshake = Effect.gen(function* () {
    const { capabilities } = yield* call({ tool: "handshake" });
    const value = capabilities ?? (yield* missing("capabilities"));
    known = { value, readAt: yield* Clock.currentTimeMillis };
    return value;
  });
  const capabilities = Effect.flatMap(Clock.currentTimeMillis, (now) =>
    known && now - known.readAt < CAPABILITIES_TTL_MS ? Effect.succeed(known.value) : handshake,
  );
  // The user may have just installed the missing tool, so ask the runtime again before refusing.
  const requireSupport = Effect.fnUntraced(function* (
    isSupported: (supports: ComputerProviderCapabilities["supports"]) => boolean | undefined,
    refusal: (provider: string) => string,
  ) {
    if (known !== undefined && isSupported(known.value.supports) === true) return;
    const { provider, supports } = yield* handshake;
    if (isSupported(supports) !== true) return yield* unsupported(refusal(provider));
  });

  const resolveElement = Effect.fnUntraced(function* (
    snapshot: CachedSnapshot | null,
    index: number,
  ) {
    const element = findElement(snapshot, index);
    if (element) return element;
    return yield* new ComputerUseError({
      code: "element_not_found",
      reason: `Element ${index} is not in the latest snapshot of this window. Take a new snapshot and use a fresh element index.`,
    });
  });

  const readSubtree = Effect.fn("DesktopScriptProvider.readSubtree")(function* (
    params: ComputerObserveParams,
    rootElementIndex: number,
    beforeSend: BeforeSend | undefined,
  ) {
    const base = store.current(params.app, params, yield* Clock.currentTimeMillis);
    if (!base) {
      return yield* new ComputerUseError({
        code: "element_not_found",
        reason:
          "Reading one element needs a recent snapshot of this window. Take a full snapshot first.",
      });
    }
    const root = yield* resolveElement(base, rootElementIndex);
    const { snapshot } = yield* call(
      {
        ...ActionRequest.observeRequest(params),
        tool: "get_app_state",
        root,
        windowId: base.windowId ?? undefined,
        windowIndex: base.windowIndex ?? undefined,
      },
      beforeSend,
    );
    const { shown, cached } = indexSubtreeSnapshot(
      base,
      snapshot ?? (yield* missing("snapshot")),
      root,
    );
    store.remember(params.app, cached, params, yield* Clock.currentTimeMillis);
    return renderSnapshot(shown, { noScreenshot: params.noScreenshot === true, rootElementIndex });
  });

  const snapshot = Effect.fn("DesktopScriptProvider.snapshot")(function* (
    params: ComputerObserveParams,
    beforeSend?: BeforeSend,
  ) {
    if (params.rootElementIndex !== undefined) {
      return yield* readSubtree(params, params.rootElementIndex, beforeSend);
    }
    const response = yield* call(
      {
        ...ActionRequest.observeRequest(params),
        tool: "get_app_state",
        windowId: params.windowId,
        windowIndex: params.windowIndex,
      },
      beforeSend,
    );
    const observed = response.snapshot ?? (yield* missing("snapshot"));
    store.remember(params.app, observed, params, yield* Clock.currentTimeMillis);
    return renderSnapshot(observed, { noScreenshot: params.noScreenshot === true });
  });

  const action = Effect.fn("DesktopScriptProvider.action")(function* (
    method: ComputerActionMethod,
    params: ComputerActionParams,
    beforeSend?: BeforeSend,
  ) {
    const capability = ActionRequest.actionCapability(method);
    yield* requireSupport(
      ({ actions }) => actions[capability],
      (provider) => `${provider} does not support actions.${capability}.`,
    );
    const current = store.current(params.app, params, yield* Clock.currentTimeMillis);
    const [element, fromElement, toElement] = yield* Effect.forEach(
      [params.elementIndex, params.fromElementIndex, params.toElementIndex],
      (index) => (index === undefined ? Effect.undefined : resolveElement(current, index)),
    );
    const response = yield* call(
      ActionRequest.actionRequest(method, params, current, { element, fromElement, toElement }),
      beforeSend,
    );
    const observed = response.snapshot ?? (yield* missing("snapshot"));
    const metadata = ActionRequest.actionMetadata({
      method,
      params,
      reported: response.action,
      snapshot: observed,
      element,
    });
    // The action closed its window; the snapshot shows another one, so the old target must not alias it.
    const windowChanged = ActionRequest.isWindowChanged(metadata);
    if (windowChanged) store.forgetWindow(params.app, params, current);
    store.remember(
      params.app,
      observed,
      windowChanged ? { session: params.session } : params,
      yield* Clock.currentTimeMillis,
    );
    return {
      ...renderSnapshot(observed, { noScreenshot: params.noScreenshot === true }),
      action: metadata,
    };
  });

  return {
    platform,
    capabilities,
    // Nothing to grant here, but a fresh handshake makes the status show a missing package or desktop session.
    permissions: Effect.as(handshake, { permissions: [] }),
    openPermissions: () => unsupported("This system has no computer-use permissions to grant."),
    resetPermissions: unsupported("This system has no computer-use permissions to reset."),
    listApps: call({ tool: "list_apps" }).pipe(
      Effect.map(({ apps = [] }) => ({
        apps: apps.map((app) => ({
          ...renderApp(app),
          isRunning: true,
          lastUsedAt: null,
          useCount: null,
        })),
      })),
    ),
    launchApp: Effect.fn("DesktopScriptProvider.launchApp")(function* (
      { app, activate },
      beforeSend,
    ) {
      yield* requireSupport(
        ({ apps }) => apps.launch,
        (provider) => `${provider} cannot launch apps. Ask the user to open it.`,
      );
      const response = yield* call(
        { tool: "launch_app", app, activate: activate === true },
        beforeSend,
      );
      return {
        app: renderApp(response.app ?? (yield* missing("app"))),
        launched: response.launched === true,
        delivery: response.delivery === "foreground" ? "foreground" : "background",
      };
    }),
    listWindows: Effect.fn("DesktopScriptProvider.listWindows")(function* ({ app }) {
      const response = yield* call({ tool: "list_windows", app });
      return {
        app: renderApp(response.app ?? (yield* missing("app"))),
        windows: (response.windows ?? []).map(({ platform: details, ...window }) => ({
          ...window,
          app: renderApp(window.app),
          ...(details ? { platform: details } : {}),
        })),
      };
    }),
    snapshot,
    action,
  } satisfies ComputerProvider;
}).pipe(Effect.withSpan("DesktopScriptProvider.make"));

const findScript = Effect.fn("DesktopScriptProvider.findScript")(function* (
  platform: "linux" | "win32",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Only Electron sets this: the desktop app runs this server from its own binary.
  const { resourcesPath } = process as { readonly resourcesPath?: string };
  const override = (yield* HostProcess.Environment)[SCRIPT_OVERRIDE];
  const script =
    platform === "linux"
      ? path.join("computer-use-linux", "runtime.py")
      : path.join("computer-use-windows", "runtime.ps1");
  const candidates = override
    ? [override]
    : [
        ...(resourcesPath ? [path.join(resourcesPath, "computer-use", script)] : []),
        // The standalone CLI has no resources directory and ships the runtimes beside its bundle.
        path.resolve(import.meta.dirname, "computer-use", script),
        path.resolve(import.meta.dirname, "../computer-use", script),
        // From source, then from the bundled server in apps/server/dist.
        path.resolve(import.meta.dirname, "../../../../../native", script),
        path.resolve(import.meta.dirname, "../../../native", script),
      ];
  for (const candidate of candidates) {
    const found = yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false));
    if (found) return candidate;
  }
  return yield* unsupported(
    override
      ? `${SCRIPT_OVERRIDE} points to a file that does not exist.`
      : "This N9 installation does not include the computer-use runtime.",
  );
});

/** runtime.py refuses every operation without these, and it gets this same environment. */
const requireDesktopSession = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  const absent = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"].filter((name) => !env[name]);
  if (absent.length > 0) {
    return yield* unsupported(
      `Linux computer use requires an active desktop session; missing ${absent.join(", ")}`,
    );
  }
});

const findPowerShell = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const command = windowsPowerShellPath(yield* HostProcess.Environment);
  const found = yield* fileSystem.exists(command).pipe(Effect.orElseSucceed(() => false));
  return found
    ? command
    : yield* unsupported(
        "Computer use on Windows needs Windows PowerShell 5.1, which was not found.",
      );
});

function unsupported(reason: string) {
  return Effect.fail(new ComputerUseError({ code: "unsupported_capability", reason }));
}

function missing(part: "app" | "capabilities" | "snapshot") {
  return Effect.fail(
    new ComputerUseError({
      code: "accessibility_error",
      reason: `The computer-use runtime returned no ${part}.`,
    }),
  );
}
