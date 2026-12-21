// 职责：执行四个 computer 工具：每次调用都重新授权，按模型画像观察窗口，校验并换算目标后再动作。
// 边界：只经 ComputerUseService 触碰桌面；文本与校验规则在同目录的纯模块里，MCP 内容块由 McpHttpServer 生成。
// 不变量：桌面全机共享，读与动作连同其有效性检查在同一把锁内完成；任何情况下都不请求前台输入（restoreWindow）。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import { type ComputerUseError, OrchestratorMcpFailure, type ThreadId } from "@n9tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";

import * as ComputerUseService from "../../../computerUse/ComputerUseService.ts";
import {
  computerModelProfile,
  type ComputerModelProfile,
} from "../../../computerUse/modelProfile.ts";
import type {
  ComputerActionResult,
  ComputerSnapshotResult,
  ComputerWindowListWindow,
} from "../../../computerUse/protocol.ts";
import { deriveProviderInstanceConfigMap } from "../../../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { callerLinkOrigin } from "../../linkOrigin.ts";
import { assertFullAccess, loadCaller } from "../../threadAccess.ts";
import { type ComputerActionPlan, planComputerAction } from "./actions.ts";
import {
  insideScreenshot,
  type Point,
  type ScreenshotFrame,
  screenshotPointToWindow,
  windowSizeUnchanged,
} from "./coordinates.ts";
import {
  describeAction,
  describeApps,
  describeLaunch,
  describeSnapshot,
  describeUnreadable,
  describeWindows,
} from "./format.ts";
import { computerFailure, type ComputerToolFailure, fromComputerUseError } from "./recovery.ts";
import {
  type ComputerActInput,
  type ComputerStateInput,
  type ComputerToolResult,
  ComputerToolkit,
  type ComputerWaitInput,
  DEFAULT_WAIT_MS,
  MAX_WAIT_MS,
} from "./tools.ts";
import {
  capComputerTreeText,
  computerTreeElementsMatching,
  type ComputerTreeSelection,
  isComputerTreeElementDisabled,
  parseComputerTreeText,
  selectComputerTreeText,
  textBytes,
} from "./treeText.ts";
import { makeWindowRecords, type WindowTarget, type WindowView } from "./windowRecords.ts";

const POLL_INTERVAL_MS = 250;
/** A read started near the deadline still gets long enough to answer for a large window. */
const MIN_READ_TIMEOUT_MS = 2_000;
/** Room for the note that says how to read the rest of a cut tree. */
const CUT_NOTE_BYTES = 240;
/** The app or window may not exist yet; waiting for it to appear is part of the wait. */
const NOT_YET: ReadonlySet<string> = new Set([
  "app_not_found",
  "window_not_found",
  "window_stale",
] satisfies ReadonlyArray<ComputerUseError["code"]>);

const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

const TURNED_OFF =
  "Agent computer use is turned off for this environment. Only the user can turn it on, in N9's settings; it applies when the agent session next starts, such as in a new thread.";
const NEEDS_FULL_ACCESS =
  "Computer tools, reads included, need this thread in full access mode and not in plan mode, because they reach every app on the machine. Ask the user to change the mode, or work without them.";

interface Access {
  readonly threadId: ThreadId;
  readonly profile: ComputerModelProfile;
}

const requireComputerAccess = Effect.fn("ComputerToolkit.requireAccess")(function* () {
  const { thread } = yield* McpInvocationContext.requireThreadMcpCapability("computer").pipe(
    Effect.mapError(() => denied(TURNED_OFF)),
  );
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const settings = yield* serverSettings.getSettings.pipe(
    Effect.mapError(() => denied("N9 could not read its settings, so computer use stays off.")),
  );
  if (!settings.enableAgentComputerUse) return yield* denied(TURNED_OFF);
  const caller = yield* loadCaller();
  const origin = callerLinkOrigin(caller);
  if (origin !== undefined && origin.adopted !== true) {
    return yield* denied(
      "This thread was started from another environment through a link, so it cannot use the desktop apps of this machine.",
    );
  }
  yield* assertFullAccess(caller, NEEDS_FULL_ACCESS);
  const model = caller.caller?.modelSelection;
  return {
    threadId: thread.threadId,
    profile: computerModelProfile({
      driver: deriveProviderInstanceConfigMap(settings)[thread.providerInstanceId]?.driver,
      model: model?.model ?? "",
    }),
  } satisfies Access;
});

const observeOptions = (profile: ComputerModelProfile, screenshot: boolean | undefined) =>
  profile.images.readable && screenshot !== false
    ? {
        screenshotFormat: profile.screenshotFormat,
        screenshotMaxEdge: profile.screenshotMaxEdge,
      }
    : { noScreenshot: true };

const windowTarget = ({ windowId, windowIndex }: Omit<WindowTarget, "app">) => ({
  ...(windowId === undefined ? {} : { windowId }),
  ...(windowIndex === undefined ? {} : { windowIndex }),
});

/** Providers take one selector, and an id outlives a change in window order. */
const viewTarget = ({ windowId, windowIndex }: WindowView) =>
  windowTarget(windowId === undefined ? { windowIndex } : { windowId });

const checkWindowTarget = (target: WindowTarget) =>
  target.windowId !== undefined && target.windowIndex !== undefined
    ? Effect.fail(computerFailure("invalid_argument", "Pass windowId or windowIndex, not both."))
    : Effect.void;

const matchingWindows = (windows: ReadonlyArray<ComputerWindowListWindow>, title: string) =>
  windows.filter((window) => window.title.toLowerCase().includes(title.toLowerCase()));

const windowTitleMiss = (windows: ReadonlyArray<ComputerWindowListWindow>, title: string) => {
  if (matchingWindows(windows, title).length > 0) return undefined;
  if (windows.length > 0 && windows.every((window) => window.title === "")) {
    return "every window title is empty (macOS gives titles only with the Screen Recording permission)";
  }
  return `its windows are ${windows.map((window) => `"${window.title}"`).join(", ") || "none"}`;
};

const snapshotMiss = (
  until: "text" | "enabled",
  text: string,
  { treeText, disabledElementIndexes }: ComputerSnapshotResult["snapshot"],
) => {
  const matches = computerTreeElementsMatching(parseComputerTreeText(treeText).elements, text);
  if (matches.length === 0) return `no element contains "${text}"`;
  if (until === "text") return undefined;
  const indexes = disabledElementIndexes && new Set(disabledElementIndexes);
  const disabled = matches.filter((element) => isComputerTreeElementDisabled(element, indexes));
  return disabled.length === 0
    ? undefined
    : `${disabled.length} of ${matches.length} matching elements are disabled, such as ${disabled[0]!.lines[0]!.trim().slice(0, 120)}`;
};

export const layer = McpToolAccess.toLayer(
  ComputerToolkit,
  Effect.gen(function* () {
    const records = makeWindowRecords();
    const desktop = yield* Semaphore.make(1);

    /** Access is read inside the lock: a call can wait there while the user narrows the thread. */
    const withDesktop = <A, E, R>(use: (access: Access) => Effect.Effect<A, E, R>) =>
      desktop.withPermits(1)(Effect.flatMap(requireComputerAccess(), use));

    const present = (
      access: Access,
      requestedApp: string,
      result: ComputerSnapshotResult,
      options: {
        readonly lead?: string;
        readonly selection?: ComputerTreeSelection;
        readonly screenshot?: boolean | undefined;
        /** The tree text is part of the window: one element's branch. */
        readonly partial?: boolean;
      } = {},
    ): ComputerToolResult => {
      const { profile } = access;
      const { snapshot, screenshot, screenshotStatus } = result;
      const image =
        profile.images.readable && options.screenshot !== false && screenshot?.data
          ? { ...screenshot, data: screenshot.data }
          : undefined;
      const picture = !profile.images.readable
        ? describeUnreadable(profile.images.because)
        : image !== undefined
          ? `Screenshot: ${image.width}x${image.height} pixels. For this window give x and y in these pixels.`
          : options.screenshot === false
            ? "No screenshot was asked for."
            : screenshotStatus.state === "failed"
              ? `No screenshot (${screenshotStatus.code}): ${screenshotStatus.message} Work with element indexes.`
              : "No screenshot was returned. Work with element indexes.";
      const head = [
        ...(options.lead === undefined ? [] : [options.lead]),
        describeSnapshot(snapshot),
        picture,
      ].join("\n");
      const selection = options.selection ?? {};
      const tree = capComputerTreeText(
        selectComputerTreeText(snapshot.treeText, selection),
        Math.max(1_000, profile.textBudgetBytes - textBytes(head) - CUT_NOTE_BYTES),
      );
      const cut = !tree.capped
        ? ""
        : tree.lastElementIndex === undefined
          ? "\n\nTree cut. Call computer_state with `text` to find what you need."
          : `\n\nTree cut after element ${tree.lastElementIndex} of ${snapshot.elementCount} elements. Read the rest with computer_state: afterElementIndex=${tree.lastElementIndex}, \`text\`, or rootElementIndex.`;
      records.remember(access.threadId, requestedApp, snapshot, {
        fullTree:
          !tree.capped &&
          options.partial !== true &&
          selection.text === undefined &&
          selection.afterElementIndex === undefined,
        screenshot:
          image === undefined
            ? undefined
            : {
                width: image.width,
                height: image.height,
                scale: image.scale,
                windowWidth: snapshot.window.width,
                windowHeight: snapshot.window.height,
              },
      });
      return {
        text: `${head}\n\n${tree.text}${cut}`,
        ...(image === undefined
          ? {}
          : { image: { data: image.data, mimeType: `image/${image.format}` as const } }),
      };
    };

    const requireCurrentTree = (view: WindowView | undefined, app: string) =>
      view === undefined
        ? Effect.fail(
            computerFailure(
              "element_not_found",
              `This thread has not read that window of ${app}, so it has no element indexes for it.`,
            ),
          )
        : records.indexesAreCurrent(view)
          ? Effect.succeed(view)
          : Effect.fail(
              computerFailure(
                "element_not_found",
                "The window was read again since this thread last saw its tree, so its element indexes may have changed.",
              ),
            );

    const apps = Effect.fn("ComputerToolkit.apps")(function* (input: {
      readonly app?: string | undefined;
    }) {
      const computer = yield* ComputerUseService.ComputerUseService;
      const { app } = input;
      return yield* withDesktop(({ profile }) =>
        Effect.map(
          app === undefined
            ? Effect.map(computer.listApps, describeApps)
            : Effect.map(computer.listWindows({ app }), describeWindows),
          (listed): ComputerToolResult => {
            const { text, capped } = capComputerTreeText(
              listed,
              profile.textBudgetBytes - CUT_NOTE_BYTES,
            );
            return {
              text: capped ? `${text}\n\nList cut. Name the app you need directly.` : text,
            };
          },
        ),
      );
    });

    const state = Effect.fn("ComputerToolkit.state")(function* (input: ComputerStateInput) {
      const computer = yield* ComputerUseService.ComputerUseService;
      yield* checkWindowTarget(input);
      const { app, rootElementIndex } = input;
      return yield* withDesktop((access) =>
        Effect.gen(function* () {
          const seen =
            rootElementIndex === undefined
              ? undefined
              : yield* requireCurrentTree(records.find(access.threadId, input), app);
          const result = yield* computer.snapshot({
            app,
            ...(seen === undefined ? windowTarget(input) : viewTarget(seen)),
            ...observeOptions(access.profile, input.screenshot),
            ...(rootElementIndex === undefined ? {} : { rootElementIndex }),
          });
          return present(access, app, result, {
            selection: { text: input.text, afterElementIndex: input.afterElementIndex },
            screenshot: input.screenshot,
            partial: rootElementIndex !== undefined,
          });
        }),
      );
    });

    /** Turns the pixels of the image this thread saw into window points, or refuses. */
    const windowPoints = Effect.fn("ComputerToolkit.windowPoints")(function* (
      access: Access,
      app: string,
      view: WindowView | undefined,
      pixels: NonNullable<ComputerActionPlan["pixels"]>,
    ) {
      const computer = yield* ComputerUseService.ComputerUseService;
      if (!access.profile.images.readable) {
        return yield* computerFailure(
          "invalid_argument",
          "x and y need a screenshot, and this thread gets none.",
          ["Use elementIndex from computer_state."],
        );
      }
      const frame = view?.screenshot;
      if (view === undefined || frame === undefined) {
        return yield* computerFailure(
          "invalid_argument",
          "x and y are pixels of a screenshot, and this thread has none of that window.",
          ["Call computer_state for the window first, or use elementIndex."],
        );
      }
      const outside = [pixels.from, ...(pixels.to === undefined ? [] : [pixels.to])].find(
        (point) => !insideScreenshot(frame, point),
      );
      if (outside !== undefined) {
        return yield* computerFailure(
          "invalid_argument",
          `x=${outside.x}, y=${outside.y} is outside the last screenshot, which is ${frame.width}x${frame.height} pixels.`,
        );
      }
      const { windows } = yield* computer.listWindows({ app });
      const live = windows.find((window) =>
        view.windowId === undefined
          ? window.index === view.windowIndex
          : window.id === view.windowId,
      );
      if (live === undefined) {
        return yield* computerFailure("window_stale", "The window in the screenshot is gone.");
      }
      if (!windowSizeUnchanged(frame, live)) {
        return yield* computerFailure(
          "window_stale",
          "The window changed size since the screenshot, so x and y would land elsewhere.",
          ["Call computer_state for a new screenshot and read x and y from it."],
        );
      }
      const convert = (point: Point, at: ScreenshotFrame) => screenshotPointToWindow(at, point);
      const from = convert(pixels.from, frame);
      if (pixels.to === undefined) return from;
      const to = convert(pixels.to, frame);
      return { fromX: from.x, fromY: from.y, toX: to.x, toY: to.y };
    });

    /** A diff counts only against the tree this thread saw; otherwise the full tree replaces it. */
    const readableTree = Effect.fn("ComputerToolkit.readableTree")(function* (
      app: string,
      result: ComputerActionResult,
      base: string | undefined,
    ) {
      const { treeDiff, window } = result.snapshot;
      if (treeDiff === undefined || treeDiff.baseSnapshotId === base) return result;
      const computer = yield* ComputerUseService.ComputerUseService;
      const fresh = yield* computer.snapshot({
        app,
        ...windowTarget(
          window.id === null || window.id === undefined
            ? { windowIndex: window.index ?? undefined }
            : { windowId: window.id },
        ),
        noScreenshot: true,
      });
      return { ...result, snapshot: { ...fresh.snapshot, window } };
    });

    const act = Effect.fn("ComputerToolkit.act")(function* (input: ComputerActInput) {
      const computer = yield* ComputerUseService.ComputerUseService;
      yield* checkWindowTarget(input);
      const { action, app } = input;
      if (action === "launch") {
        return yield* withDesktop(() =>
          Effect.map(computer.launchApp({ app }), (launched): ComputerToolResult => ({
            text: describeLaunch(launched),
          })),
        );
      }
      const planned = planComputerAction(action, input);
      if (Result.isFailure(planned)) {
        return yield* computerFailure("invalid_argument", planned.failure);
      }
      const plan = planned.success;
      return yield* withDesktop((access) =>
        Effect.gen(function* () {
          const view = records.find(access.threadId, input);
          if (plan.usesElements) yield* requireCurrentTree(view, app);
          if (plan.method === "typeText" && plan.usesElements) {
            const { supports } = yield* computer.capabilities;
            if (supports.actions.typeTextElement !== true) {
              return yield* computerFailure(
                "unsupported_capability",
                "This machine's helper types only at the focus and would ignore elementIndex.",
                ["Click the field, then use action=type without elementIndex, or use set_value."],
              );
            }
          }
          const points =
            plan.pixels === undefined ? {} : yield* windowPoints(access, app, view, plan.pixels);
          const base =
            view !== undefined && view.fullTree && records.indexesAreCurrent(view)
              ? view.snapshotId
              : undefined;
          const result = yield* computer
            .action(plan.method, {
              app,
              // The window the agent was looking at, not whichever is in front now.
              ...(view === undefined ? windowTarget(input) : viewTarget(view)),
              ...plan.params,
              ...points,
              ...observeOptions(access.profile, input.screenshot),
              ...(access.profile.treeDiff && base !== undefined ? { treeDiff: true } : {}),
            })
            .pipe(Effect.flatMap((acted) => readableTree(app, acted, base)));
          return present(access, app, result, {
            lead: describeAction(action, result.action),
            screenshot: input.screenshot,
          });
        }),
      );
    });

    const wait = Effect.fn("ComputerToolkit.wait")(function* (input: ComputerWaitInput) {
      const computer = yield* ComputerUseService.ComputerUseService;
      yield* checkWindowTarget(input);
      const { app, until, text } = input;
      const timeoutMs = input.timeoutMs ?? DEFAULT_WAIT_MS;
      if (text.trim() === "") return yield* computerFailure("invalid_argument", "text is empty.");
      if (timeoutMs < 1 || timeoutMs > MAX_WAIT_MS) {
        return yield* computerFailure(
          "invalid_argument",
          `timeoutMs must be from 1 to ${MAX_WAIT_MS}. Call computer_wait again to wait longer.`,
        );
      }
      if (until === "enabled") {
        const { supports } = yield* withDesktop(() => computer.capabilities);
        // Without the trait every element reads as enabled, so the wait would pass at once.
        if (supports.observation.disabledState !== true) {
          return yield* computerFailure(
            "unsupported_capability",
            "This machine's helper does not report disabled elements.",
            ["Use until=text instead."],
          );
        }
      }
      const startedAt = yield* Clock.currentTimeMillis;
      const elapsed = Effect.map(Clock.currentTimeMillis, (now) => now - startedAt);

      /** Either the finished result or what the window showed instead. */
      const poll = withDesktop((access) =>
        Effect.gen(function* () {
          if (until === "window_title") {
            const found = yield* computer.listWindows({ app });
            const miss = windowTitleMiss(found.windows, text);
            if (miss !== undefined) return { miss };
            const windows = matchingWindows(found.windows, text);
            return {
              result: {
                text: `Found after ${yield* elapsed} ms.\n${describeWindows({ ...found, windows: [...windows] })}`,
              } satisfies ComputerToolResult,
            };
          }
          const read = yield* computer.snapshot({
            app,
            ...windowTarget(input),
            noScreenshot: true,
          });
          records.noteSnapshot(read.snapshot);
          const miss = snapshotMiss(until, text, read.snapshot);
          if (miss !== undefined) return { miss };
          return {
            result: present(access, app, read, {
              lead: `Found after ${yield* elapsed} ms.`,
              selection: { text },
              screenshot: false,
            }),
          };
        }),
      );

      for (;;) {
        const seen = yield* poll.pipe(
          Effect.timeoutOption(Math.max(timeoutMs - (yield* elapsed), MIN_READ_TIMEOUT_MS)),
          Effect.map(
            Option.getOrElse(() => ({ miss: "the last read did not answer before the deadline" })),
          ),
          Effect.catchTags({
            ComputerUseError: (error) =>
              NOT_YET.has(error.code)
                ? Effect.succeed({ miss: `${error.code}: ${error.message}` })
                : Effect.fail(error),
          }),
        );
        if ("result" in seen) return seen.result;
        const remaining = timeoutMs - (yield* elapsed);
        if (remaining <= 0) {
          return yield* computerFailure(
            "wait_timeout",
            `${timeoutMs} ms passed without ${
              until === "text"
                ? `an element containing "${text}"`
                : until === "enabled"
                  ? `every element containing "${text}" being enabled`
                  : `a window titled "${text}"`
            }. Last check: ${seen.miss}.`,
          );
        }
        yield* Effect.sleep(Math.min(POLL_INTERVAL_MS, remaining));
      }
    });

    const guarded = <P, R>(
      handle: (
        input: P,
      ) => Effect.Effect<
        ComputerToolResult,
        ComputerUseError | ComputerToolFailure | OrchestratorMcpFailure,
        R
      >,
    ) =>
      McpToolAccess.actsAsCaller((input: P) =>
        handle(input).pipe(
          Effect.catchTags({
            ComputerUseError: (error) => Effect.fail(fromComputerUseError(error)),
          }),
        ),
      );

    return {
      computer_apps: guarded(apps),
      computer_state: guarded(state),
      computer_act: guarded(act),
      computer_wait: guarded(wait),
    };
  }),
);
