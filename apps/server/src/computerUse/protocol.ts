// 职责：computer use 的助手协议类型（移植自 Orca 的 computer-use-runtime-types.ts）与各平台 provider 必须实现的接口。
// 边界：只有类型，没有运行时逻辑；macOS 客户端与 Linux/Windows 脚本客户端都实现 ComputerProvider，MCP 层只经 ComputerUseService 使用。
// 不变量：坐标一律是窗口内的点（window points），不是截图像素；换算由 MCP 层的模型适配完成。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import type {
  ComputerUseError,
  ComputerUseOpenPermissionsResult,
  ComputerUsePermission,
  ComputerUsePermissionId,
} from "@n9tools/contracts";
import type * as Effect from "effect/Effect";

export type ComputerAppInfo = {
  name: string;
  bundleId: string | null;
  pid: number;
};

export type ComputerWindowInfo = {
  id?: number | null;
  index?: number | null;
  title: string;
  x?: number | null;
  y?: number | null;
  width: number;
  height: number;
  isMinimized?: boolean | null;
  isOffscreen?: boolean | null;
  screenIndex?: number | null;
  platform?: Record<string, unknown>;
};

export type ComputerSnapshotData = {
  id: string;
  app: ComputerAppInfo;
  window: ComputerWindowInfo;
  coordinateSpace: "window";
  treeText: string;
  elementCount: number;
  focusedElementId: number | null;
  // Elements rendered with the `(disabled)` trait; a label can hold the same text. Absent from older hosts.
  disabledElementIndexes?: number[];
  // Present only when treeText is the subtree of this element, read with rootElementIndex.
  rootElementIndex?: number;
  // Present only when treeText is a diff against the previous snapshot of the same window.
  treeDiff?: {
    baseSnapshotId: string;
    changed: number;
    added: number;
    removed: number;
  };
  truncation?: {
    truncated: boolean;
    maxNodes?: number;
    maxDepth?: number;
    maxDepthReached?: boolean;
  };
};

export type ComputerScreenshotData = {
  data?: string;
  format: "png" | "jpeg";
  width: number;
  height: number;
  scale: number;
  path?: string;
  dataOmitted?: boolean;
  expiresAt?: string;
};

export type ComputerScreenshotMetadata = {
  engine?: "screenCaptureKit" | "cgWindowList" | "unknown";
  windowId?: number | null;
};

export type ComputerScreenshotStatus =
  | { state: "captured"; metadata?: ComputerScreenshotMetadata }
  | { state: "skipped"; reason: "no_screenshot_flag" }
  | {
      state: "failed";
      code: ComputerUseError["code"];
      message: string;
      metadata?: ComputerScreenshotMetadata;
    };

export type ComputerScrollPosition = {
  axis: "vertical" | "horizontal";
  before: number;
  after: number;
};

export type ComputerActionMetadata = {
  path: "accessibility" | "synthetic" | "clipboard";
  actionName?: string | null;
  fallbackReason?: string | null;
  targetWindowId?: number | null;
  targetWindowIndex?: number | null;
  // Absent from providers that predate background input (Linux, older Windows and macOS helpers).
  delivery?: "background" | "foreground";
  // Present when scroll observed a scroll bar before and after the action.
  scrollPosition?: ComputerScrollPosition;
  verification?: ComputerActionVerification;
};

export type ComputerActionVerification =
  | {
      state: "verified";
      property: "focusedText" | "elementText" | "selection" | "value" | "scrollPosition";
    }
  | {
      state: "unverified";
      reason:
        | "synthetic_input"
        | "clipboard_paste"
        | "accessibility_action_unasserted"
        | "provider_unavailable"
        | "readback_unsupported"
        | "window_changed"
        | "value_mismatch"
        // The accessibility call succeeded but the window and the app's windows looked the same about a second later.
        | "suspected_noop"
        // Typed or pasted text was read back and the focused field does not hold what inserting it should produce.
        | "text_mismatch"
        // Scroll moved the scroll bar opposite the requested direction.
        | "scroll_direction_mismatch"
        // Text was typed while a control (a list, tab or button) had the focus, not a text field.
        | "focus_not_text_field";
      // Only on value_mismatch from a non-secure field; results never repeat the requested value.
      actualPreview?: string | null;
    };

export type ComputerSnapshotResult = {
  snapshot: ComputerSnapshotData;
  screenshot: ComputerScreenshotData | null;
  screenshotStatus: ComputerScreenshotStatus;
};

export type ComputerActionResult = ComputerSnapshotResult & {
  action?: ComputerActionMetadata;
};

export type ComputerProviderCapabilities = {
  platform: NodeJS.Platform;
  provider: string;
  providerVersion: string;
  protocolVersion: number;
  supports: {
    apps: {
      list: boolean;
      bundleIds: boolean;
      pids: boolean;
      // Starts a closed app without taking the foreground. Absent from providers that predate launch-app.
      launch?: boolean;
    };
    windows: {
      list: boolean;
      targetById: boolean;
      targetByIndex: boolean;
      focus: boolean;
      moveResize: boolean;
    };
    observation: {
      screenshot: boolean;
      annotatedScreenshot: boolean;
      elementFrames: boolean;
      ocr: boolean;
      // Absent from runtimes that predate action-result tree diffs.
      treeDiff?: boolean;
      // Tree lines mark disabled elements with a `(disabled)` trait. Absent from older Linux and Windows providers.
      disabledState?: boolean;
    };
    actions: {
      click: boolean;
      typeText: boolean;
      // Absent from providers that predate element-targeted typing; they type at focus and ignore the element.
      typeTextElement?: boolean;
      pressKey: boolean;
      hotkey: boolean;
      pasteText: boolean;
      scroll: boolean;
      drag: boolean;
      setValue: boolean;
      performAction: boolean;
    };
    surfaces: {
      menus: boolean;
      dialogs: boolean;
      dock: boolean;
      menubar: boolean;
    };
    // Absent from providers that predate background input.
    input?: {
      background: boolean;
    };
  };
};

export type ComputerWindowListWindow = ComputerWindowInfo & {
  app: ComputerAppInfo;
  index: number;
  isMain?: boolean | null;
};

export type ComputerListWindowsResult = {
  app: ComputerAppInfo;
  windows: ComputerWindowListWindow[];
};

export type ComputerLaunchAppResult = {
  app: ComputerAppInfo & { pid: number };
  // False when the app was already running and was left as it was.
  launched: boolean;
  // Measured after the launch: 'foreground' when the app ended up frontmost.
  delivery: "background" | "foreground";
};

export type ComputerListAppsResult = {
  apps: (ComputerAppInfo & {
    // macOS: the app has no Dock icon; it is listed only while it shows a window.
    accessory?: boolean;
    isRunning: boolean;
    lastUsedAt: string | null;
    useCount: number | null;
  })[];
};

export type ComputerActionMethod =
  | "click"
  | "performSecondaryAction"
  | "scroll"
  | "drag"
  | "typeText"
  | "pressKey"
  | "hotkey"
  | "pasteText"
  | "setValue";

export interface ComputerObserveParams {
  readonly app: string;
  /** Who is looking. Element indexes and tree diffs are kept apart per session. */
  readonly session?: string;
  readonly windowId?: number;
  readonly windowIndex?: number;
  readonly noScreenshot?: boolean;
  readonly screenshotFormat?: "png" | "jpeg";
  readonly screenshotScale?: number;
  readonly screenshotMaxEdge?: number;
  readonly rootElementIndex?: number;
  readonly treeDiff?: boolean;
  /** Takes the user's screen, keyboard and pointer. Only with the user's consent. */
  readonly restoreWindow?: boolean;
}

/** Method-specific fields keep Orca's names; ComputerUseService validates them before a provider sees them. */
export interface ComputerActionParams extends Omit<ComputerObserveParams, "rootElementIndex"> {
  readonly elementIndex?: number;
  readonly x?: number;
  readonly y?: number;
  readonly clickCount?: number;
  readonly mouseButton?: "left" | "right" | "middle";
  readonly modifiers?: string;
  readonly action?: string;
  readonly direction?: "up" | "down" | "left" | "right";
  readonly pages?: number;
  readonly fromElementIndex?: number;
  readonly toElementIndex?: number;
  readonly fromX?: number;
  readonly fromY?: number;
  readonly toX?: number;
  readonly toY?: number;
  readonly text?: string;
  readonly key?: string;
  readonly allowSystemShortcut?: boolean;
  readonly value?: string;
}

export interface OpenPermissionsOptions {
  /** Opens nothing when the named permission is already granted. */
  readonly skipGranted?: boolean | undefined;
  /** The app's UI language, for the text of the setup window. */
  readonly locale?: string | undefined;
}

/**
 * Runs when a request that changes the desktop has its turn, just before it is handed over. Its
 * failure withdraws the request. A call can wait long enough for the user to take access away.
 */
export type BeforeSend = Effect.Effect<void, ComputerUseError>;

export interface ComputerProvider {
  readonly platform: "darwin" | "linux" | "win32";
  readonly capabilities: Effect.Effect<ComputerProviderCapabilities, ComputerUseError>;
  readonly permissions: Effect.Effect<
    {
      readonly permissions: ReadonlyArray<ComputerUsePermission>;
      readonly sessionLocked?: boolean;
    },
    ComputerUseError
  >;
  readonly openPermissions: (
    id: ComputerUsePermissionId | undefined,
    options?: OpenPermissionsOptions,
  ) => Effect.Effect<ComputerUseOpenPermissionsResult, ComputerUseError>;
  /** Clears this app's OS grants so they can be given again. */
  readonly resetPermissions: Effect.Effect<void, ComputerUseError>;
  readonly listApps: Effect.Effect<ComputerListAppsResult, ComputerUseError>;
  readonly launchApp: (
    params: {
      readonly app: string;
      /** Brings the app forward and takes the keyboard. Only when the user asked for it. */
      readonly activate?: boolean;
    },
    beforeSend?: BeforeSend,
  ) => Effect.Effect<ComputerLaunchAppResult, ComputerUseError>;
  readonly listWindows: (params: {
    readonly app: string;
  }) => Effect.Effect<ComputerListWindowsResult, ComputerUseError>;
  readonly snapshot: (
    params: ComputerObserveParams,
    beforeSend?: BeforeSend,
  ) => Effect.Effect<ComputerSnapshotResult, ComputerUseError>;
  readonly action: (
    method: ComputerActionMethod,
    params: ComputerActionParams,
    beforeSend?: BeforeSend,
  ) => Effect.Effect<ComputerActionResult, ComputerUseError>;
}
