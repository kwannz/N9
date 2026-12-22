// 职责：把脚本返回的快照渲染成对外的 ComputerSnapshotResult（树文本、窗口、截图状态）。
// 边界：纯函数；不发请求也不碰缓存。
// 不变量：截图尺寸可能被缩小，窗口尺寸始终是原始窗口点数，动作坐标只对应后者。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import type { ComputerAppInfo, ComputerSnapshotResult } from "../protocol.ts";
import type { BridgeApp, BridgeSnapshot } from "./bridgeProtocol.ts";

export function renderSnapshot(
  snapshot: BridgeSnapshot,
  options: { readonly noScreenshot: boolean; readonly rootElementIndex?: number },
): ComputerSnapshotResult {
  const bounds = snapshot.windowBounds;
  const elements = snapshot.elements ?? [];
  const { focusedElementId, truncation } = snapshot;
  const { rootElementIndex } = options;
  return {
    snapshot: {
      id: snapshot.snapshotId ?? fallbackSnapshotId(snapshot),
      app: renderApp(snapshot.app),
      window: {
        title: snapshot.windowTitle ?? snapshot.app.name,
        id: snapshot.windowId ?? null,
        index: snapshot.windowIndex ?? null,
        x: bounds ? Math.round(bounds.x) : null,
        y: bounds ? Math.round(bounds.y) : null,
        width: Math.max(0, Math.round(bounds?.width ?? 0)),
        height: Math.max(0, Math.round(bounds?.height ?? 0)),
        isMinimized: null,
        isOffscreen: null,
        screenIndex: null,
      },
      coordinateSpace: "window",
      treeText: renderTreeText(snapshot, rootElementIndex),
      elementCount: elements.length,
      focusedElementId:
        focusedElementId != null && elements.some((element) => element.index === focusedElementId)
          ? focusedElementId
          : null,
      disabledElementIndexes: elements.flatMap((element) =>
        element.isDisabled === true ? [element.index] : [],
      ),
      ...(rootElementIndex === undefined ? {} : { rootElementIndex }),
      truncation: {
        truncated: truncation?.truncated === true,
        ...(truncation?.maxNodes == null ? {} : { maxNodes: truncation.maxNodes }),
        ...(truncation?.maxDepth == null ? {} : { maxDepth: truncation.maxDepth }),
        maxDepthReached: truncation?.maxDepthReached === true,
      },
    },
    ...renderScreenshot(snapshot, options.noScreenshot),
  };
}

export function renderApp(app: BridgeApp): ComputerAppInfo {
  return { name: app.name, bundleId: app.bundleId ?? app.bundleIdentifier ?? null, pid: app.pid };
}

function renderScreenshot(
  snapshot: BridgeSnapshot,
  noScreenshot: boolean,
): Pick<ComputerSnapshotResult, "screenshot" | "screenshotStatus"> {
  const { screenshotBase64: data, windowBounds: bounds } = snapshot;
  if (data) {
    return {
      screenshot: {
        data,
        format: snapshot.screenshotFormat === "jpeg" ? "jpeg" : "png",
        width: positivePixels(snapshot.screenshotWidth, bounds?.width),
        height: positivePixels(snapshot.screenshotHeight, bounds?.height),
        scale:
          snapshot.screenshotScale && snapshot.screenshotScale > 0 ? snapshot.screenshotScale : 1,
      },
      screenshotStatus: {
        state: "captured",
        metadata: { engine: "unknown", windowId: snapshot.windowId ?? null },
      },
    };
  }
  return {
    screenshot: null,
    screenshotStatus: noScreenshot
      ? { state: "skipped", reason: "no_screenshot_flag" }
      : {
          state: "failed",
          code: "screenshot_failed",
          message:
            snapshot.screenshotError?.message ||
            "The computer-use runtime returned no image; use screenshot=false to read accessibility state only.",
        },
  };
}

function positivePixels(value: number | null | undefined, fallback: number | undefined): number {
  return Math.max(1, Math.round(value && value > 0 ? value : (fallback ?? 1)));
}

function fallbackSnapshotId(snapshot: BridgeSnapshot): string {
  const { app, windowId, windowIndex } = snapshot;
  const window =
    windowId != null
      ? String(windowId)
      : windowIndex != null
        ? `window-index:${windowIndex}`
        : "window";
  return `${appRef(app)}:${app.pid}:${window}`;
}

function appRef(app: BridgeApp): string {
  return app.bundleId ?? app.bundleIdentifier ?? app.name;
}

function renderTreeText(snapshot: BridgeSnapshot, rootElementIndex: number | undefined): string {
  const { app, selectedText, focusedSummary } = snapshot;
  const lines = [
    `App=${appRef(app)} (pid ${app.pid})`,
    `Window: "${singleLine(snapshot.windowTitle ?? app.name)}", App: ${singleLine(app.name)}.`,
    ...(rootElementIndex === undefined
      ? []
      : [`Showing element ${rootElementIndex} and its descendants.`]),
    "",
    ...(snapshot.treeLines ?? []),
  ];
  if (selectedText) {
    lines.push("", `Selected text: [${singleLine(selectedText)}]`);
  } else if (focusedSummary) {
    lines.push("", `The focused UI element is ${singleLine(focusedSummary)}.`);
  }
  return lines.join("\n");
}

function singleLine(value: string): string {
  return value.replaceAll(/[\r\n]/g, " ");
}
