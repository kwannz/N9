// 职责：runtime.py 与 runtime.ps1 共用的 JSON 请求/响应类型，以及响应信封的解析。
// 边界：只描述脚本协议；对外的 computer use 类型在 ../protocol.ts。
// 不变量：只有带布尔 ok 或 ready 的对象才算响应；其余字段由随包发布的脚本保证，可能为 null。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import type { ComputerUseError } from "@n9tools/contracts";
import { decodeJsonResult } from "@n9tools/shared/schemaJson";
import type * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { ComputerActionMetadata, ComputerProviderCapabilities } from "../protocol.ts";

export const REQUEST_TIMEOUT_MS = 30_000;
/** Large enough for a full tree with a screenshot; both runtimes cap the screenshot near 1 MB. */
export const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;

interface BridgeFrame {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface BridgeElement {
  readonly index: number;
  readonly runtimeId?: unknown;
  readonly automationId?: string | null;
  readonly name?: string | null;
  readonly controlType?: string | null;
  readonly value?: string | null;
  readonly isDisabled?: boolean | null;
  readonly frame?: BridgeFrame | null;
  readonly actions?: ReadonlyArray<string> | null;
}

export interface BridgeApp {
  readonly name: string;
  readonly bundleIdentifier?: string | null;
  readonly bundleId?: string | null;
  readonly pid: number;
}

export interface BridgeSnapshot {
  readonly snapshotId?: string | null;
  readonly app: BridgeApp;
  readonly windowTitle?: string | null;
  readonly windowId?: number | null;
  readonly windowIndex?: number | null;
  readonly windowBounds?: BridgeFrame | null;
  readonly screenshotBase64?: string | null;
  readonly screenshotFormat?: "png" | "jpeg" | null;
  readonly screenshotWidth?: number | null;
  readonly screenshotHeight?: number | null;
  readonly screenshotScale?: number | null;
  readonly screenshotError?: { readonly message?: string | null } | null;
  readonly truncation?: {
    readonly truncated?: boolean;
    readonly maxNodes?: number | null;
    readonly maxDepth?: number | null;
    readonly maxDepthReached?: boolean;
  } | null;
  readonly treeLines?: ReadonlyArray<string> | null;
  readonly focusedSummary?: string | null;
  readonly focusedElementId?: number | null;
  readonly selectedText?: string | null;
  readonly elements?: ReadonlyArray<BridgeElement> | null;
}

export interface BridgeWindow {
  readonly index: number;
  readonly app: BridgeApp;
  readonly id?: number | null;
  readonly title: string;
  readonly x?: number | null;
  readonly y?: number | null;
  readonly width: number;
  readonly height: number;
  readonly isMinimized?: boolean | null;
  readonly isOffscreen?: boolean | null;
  readonly screenIndex?: number | null;
  readonly platform?: Record<string, unknown> | null;
}

export interface BridgeResponse {
  readonly ok?: boolean | undefined;
  readonly error?: string | null | undefined;
  /** Only the persistent Windows helper sends this, once, before it reads any request. */
  readonly ready?: boolean | undefined;
  readonly requestId?: number | undefined;
  readonly capabilities?: ComputerProviderCapabilities;
  readonly apps?: ReadonlyArray<BridgeApp>;
  readonly app?: BridgeApp;
  readonly windows?: ReadonlyArray<BridgeWindow>;
  readonly launched?: boolean;
  readonly delivery?: "background" | "foreground";
  readonly snapshot?: BridgeSnapshot;
  readonly action?: ComputerActionMetadata;
}

export interface BridgeRequest {
  readonly tool: string;
  readonly app?: string;
  readonly activate?: boolean;
  readonly element?: BridgeElement | undefined;
  /** get_app_state renders only this element's subtree. */
  readonly root?: BridgeElement;
  readonly fromElement?: BridgeElement | undefined;
  readonly toElement?: BridgeElement | undefined;
  readonly x?: number | undefined;
  readonly y?: number | undefined;
  readonly from_x?: number | undefined;
  readonly from_y?: number | undefined;
  readonly to_x?: number | undefined;
  readonly to_y?: number | undefined;
  readonly click_count?: number | undefined;
  readonly mouse_button?: string | undefined;
  readonly modifiers?: string | undefined;
  readonly action?: string | undefined;
  readonly direction?: string | undefined;
  readonly pages?: number | undefined;
  readonly text?: string | undefined;
  readonly key?: string | undefined;
  readonly value?: string | undefined;
  readonly windowId?: number | undefined;
  readonly windowIndex?: number | undefined;
  readonly noScreenshot?: boolean;
  readonly screenshotFormat?: "jpeg" | undefined;
  readonly screenshotScale?: number | undefined;
  readonly screenshotMaxEdge?: number | undefined;
  readonly restoreWindow?: boolean;
}

export type Bridge = (request: BridgeRequest) => Effect.Effect<BridgeResponse, ComputerUseError>;

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = decodeJsonResult(Schema.Unknown);

export function encodeBridgeRequest(
  request: BridgeRequest & { readonly requestId?: number },
): string {
  return encodeJson(request);
}

/** `undefined` when the text is not a response, such as console noise from a shell profile. */
export function parseBridgeResponse(text: string): BridgeResponse | undefined {
  const value = Result.getOrUndefined(decodeJson(text));
  if (typeof value !== "object" || value === null) return undefined;
  const isReply = "ok" in value && typeof value.ok === "boolean";
  const isReady = "ready" in value && value.ready === true;
  return isReply || isReady ? (value as BridgeResponse) : undefined;
}
