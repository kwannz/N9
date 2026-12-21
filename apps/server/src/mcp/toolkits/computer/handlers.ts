// 职责：执行五个 computer 工具：每次调用都重新授权，按模型画像观察窗口，校验并换算目标后再动作。
// 边界：只经 ComputerUseService 触碰桌面；文本与校验规则在同目录的纯模块里，MCP 内容块由 McpHttpServer 生成。
// 不变量：桌面全机共享，读与动作连同其有效性检查在同一把锁内完成；每次快照与动作都以线程 id 作 session，线程之间互不作废序号。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import { ComputerUseError, OrchestratorMcpFailure, type ThreadId } from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ComputerUseService from "../../../computerUse/ComputerUseService.ts";
import {
  computerModelProfile,
  type ComputerModelProfile,
} from "../../../computerUse/modelProfile.ts";
import type {
  BeforeSend,
  ComputerActionResult,
  ComputerObserveParams,
  ComputerSnapshotResult,
  ComputerWindowListWindow,
} from "../../../computerUse/protocol.ts";
import { deriveProviderInstanceConfigMap } from "../../../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { callerLinkOrigin } from "../../linkOrigin.ts";
import { assertFullAccess, assertLiveCaller, loadCaller } from "../../threadAccess.ts";
import { type ComputerActionPlan, launchProblem, planComputerAction } from "./actions.ts";
import {
  insideScreenshot,
  type Point,
  screenshotPointToWindow,
  windowSizeUnchanged,
} from "./coordinates.ts";
import {
  describeAction,
  describeApps,
  describeCapabilities,
  describeLaunch,
  describePermissions,
  describeSetup,
  describeSnapshot,
  describeUnreadable,
  describeWindows,
} from "./format.ts";
import { computerGuide } from "./guide.ts";
import {
  COMPUTER_USE_SETTINGS,
  computerFailure,
  type ComputerToolFailure,
  fromComputerUseError,
} from "./recovery.ts";
import {
  type ComputerActInput,
  type ComputerSetupInput,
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

/** Refused before any input, so the app and the provider's snapshot are as this thread saw them. */
const NOTHING_SENT: ReadonlySet<string> = new Set([
  "app_blocked",
  "system_shortcut_blocked",
  "background_unavailable",
  "unsupported_capability",
  "provider_incompatible",
  "element_not_clickable",
  "element_not_enabled",
  "action_not_supported",
  "value_not_settable",
  "invalid_argument",
] satisfies ReadonlyArray<ComputerUseError["code"]>);

const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

const TURNED_OFF = `Agent computer use is turned off for this environment. Only the user can turn it on, in ${COMPUTER_USE_SETTINGS}; it applies when the agent session next starts, such as in a new thread.`;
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
  yield* assertLiveCaller(caller);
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

const isDenial = Schema.is(OrchestratorMcpFailure);

/**
 * The same check, for a provider to run when an action has its turn. Providers fail only with
 * `ComputerUseError`, so the refusal travels as its cause and `guarded` takes it out again.
 */
const accessBeforeSend = Effect.gen(function* () {
  const context =
    yield* Effect.context<Effect.Services<ReturnType<typeof requireComputerAccess>>>();
  const check: BeforeSend = requireComputerAccess().pipe(
    Effect.asVoid,
    Effect.mapError(
      (cause) =>
        new ComputerUseError({
          code: "permission_denied",
          reason: "This thread may no longer use computer tools. Nothing was sent.",
          cause,
        }),
    ),
    Effect.provideContext(context),
  );
  return check;
});

type ObserveInput = Pick<
  ComputerStateInput,
  "screenshot" | "screenshotFormat" | "screenshotScale" | "screenshotMaxEdge" | "restoreWindow"
>;

/** What the agent asks for wins; the model's profile fills in the rest. */
const observeOptions = ({ threadId, profile }: Access, input: ObserveInput) => {
  const { screenshotFormat = profile.screenshotFormat, screenshotScale } = input;
  const screenshotMaxEdge =
    input.screenshotMaxEdge ??
    (screenshotScale === undefined ? profile.screenshotMaxEdge : undefined);
  return {
    session: threadId,
    ...(input.restoreWindow === true ? { restoreWindow: true } : {}),
    ...(profile.images.readable && input.screenshot !== false
      ? {
          screenshotFormat,
          ...(screenshotScale === undefined ? {} : { screenshotScale }),
          ...(screenshotMaxEdge === undefined ? {} : { screenshotMaxEdge }),
        }
      : { noScreenshot: true }),
  };
};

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
        /** Set when the tree text is one element's branch, not the window. */
        readonly rootElementIndex?: number | undefined;
        /** The index the provider was given to pick the window; not every helper reports it back. */
        readonly windowIndex?: number | undefined;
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
          ? `Screenshot: ${image.width}x${image.height} pixels${image.scale > 0 ? `, ${Number(image.scale.toFixed(3))} per window point` : ""}. For this window give x and y in these pixels.${
              Math.max(image.width, image.height) > profile.screenshotMaxEdge
                ? " It is larger than the default for your model, which may see it scaled down: read it, but take a default screenshot before you give x and y."
                : ""
            }${
              profile.images.certain
                ? ""
                : " If you were not given the image, use element indexes, or window points with coordinateSpace=window."
            }`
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
          : `\n\nTree cut after element ${tree.lastElementIndex} of ${snapshot.elementCount} elements. Read the rest with computer_state: afterElementIndex=${tree.lastElementIndex}${
              options.rootElementIndex === undefined
                ? ", `text`, or rootElementIndex"
                : ` and rootElementIndex=${options.rootElementIndex} again`
            }.`;
      records.remember(access.threadId, requestedApp, snapshot, {
        windowIndex: options.windowIndex,
        fullTree:
          !tree.capped &&
          options.rootElementIndex === undefined &&
          selection.text === undefined &&
          selection.afterElementIndex === undefined &&
          selection.maxElements === undefined,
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

    const requireCurrentTree = (threadId: ThreadId, view: WindowView | undefined, app: string) =>
      view === undefined
        ? Effect.fail(
            computerFailure(
              "element_not_found",
              `This thread has not read that window of ${app}, so it has no element indexes for it.`,
            ),
          )
        : records.indexesAreCurrent(threadId, view)
          ? Effect.succeed(view)
          : Effect.fail(
              computerFailure(
                "element_not_found",
                "The window may have changed since this thread last saw its tree, so its element indexes may point elsewhere.",
              ),
            );

    /** A bare number is a process id here; the helpers want `pid:` in front of it. */
    const resolveApp = Effect.fn("ComputerToolkit.resolveApp")(function* (app: string) {
      const number = app.trim();
      if (!/^\d+$/u.test(number)) return app;
      const computer = yield* ComputerUseService.ComputerUseService;
      const { apps } = yield* computer.listApps;
      // Listing apps can take long enough for the user to narrow the thread.
      yield* requireComputerAccess();
      return apps.some((listed) => listed.isRunning && String(listed.pid) === number)
        ? `pid:${number}`
        : app;
    });

    /** A read whose caller gave up can still replace the provider's snapshot, and nobody saw the new one. */
    const readWindow = Effect.fn("ComputerToolkit.readWindow")(function* (
      target: WindowTarget,
      params: ComputerObserveParams & { readonly session: ThreadId },
    ) {
      const computer = yield* ComputerUseService.ComputerUseService;
      return yield* computer
        .snapshot(params, params.restoreWindow === true ? yield* accessBeforeSend : undefined)
        .pipe(
          Effect.onError((cause) =>
            Effect.sync(() => {
              const error = Option.getOrUndefined(Cause.findErrorOption(cause));
              if (error && (NOTHING_SENT.has(error.code) || NOT_YET.has(error.code))) return;
              records.outdateIndexes(params.session, target);
            }),
          ),
        );
    });

    const apps = Effect.fn("ComputerToolkit.apps")(function* (input: {
      readonly app?: string | undefined;
    }) {
      const computer = yield* ComputerUseService.ComputerUseService;
      const { app } = input;
      return yield* withDesktop(({ profile }) =>
        Effect.map(
          app === undefined
            ? Effect.map(computer.listApps, describeApps)
            : resolveApp(app).pipe(
                Effect.flatMap((app) => computer.listWindows({ app })),
                Effect.map(describeWindows),
              ),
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
      yield* checkWindowTarget(input);
      const { rootElementIndex, maxElements } = input;
      if (maxElements !== undefined && maxElements < 1) {
        return yield* computerFailure("invalid_argument", "maxElements must be 1 or more.");
      }
      return yield* withDesktop((access) =>
        Effect.gen(function* () {
          const app = yield* resolveApp(input.app);
          const seen =
            rootElementIndex === undefined
              ? undefined
              : yield* requireCurrentTree(
                  access.threadId,
                  records.find(access.threadId, { ...input, app }),
                  app,
                );
          const window = seen === undefined ? windowTarget(input) : viewTarget(seen);
          const result = yield* readWindow(
            { app, ...window },
            {
              app,
              ...window,
              ...observeOptions(access, input),
              ...(rootElementIndex === undefined ? {} : { rootElementIndex }),
            },
          );
          return present(access, app, result, {
            selection: {
              text: input.text,
              afterElementIndex: input.afterElementIndex,
              maxElements,
            },
            screenshot: input.screenshot,
            rootElementIndex,
            windowIndex: window.windowIndex,
          });
        }),
      );
    });

    const readUnlistedWindow = Effect.fn("ComputerToolkit.readUnlistedWindow")(function* (
      threadId: ThreadId,
      app: string,
      view: WindowView,
    ) {
      // Listing windows can take long enough for the user to narrow the thread.
      yield* requireComputerAccess();
      const target = { app, ...viewTarget(view) };
      const { snapshot } = yield* readWindow(target, {
        ...target,
        session: threadId,
        noScreenshot: true,
      });
      records.noteSnapshot(threadId, snapshot);
      return snapshot;
    });

    /** Turns pixels of the image this thread saw into window points, or refuses. */
    const windowPoints = Effect.fn("ComputerToolkit.windowPoints")(function* (
      access: Access,
      app: string,
      view: WindowView | undefined,
      points: NonNullable<ComputerActionPlan["points"]>,
    ) {
      const asParams = (from: Point, to: Point | undefined) =>
        to === undefined ? from : { fromX: from.x, fromY: from.y, toX: to.x, toY: to.y };
      if (points.space === "window") return asParams(points.from, points.to);
      const computer = yield* ComputerUseService.ComputerUseService;
      if (!access.profile.images.readable) {
        return yield* computerFailure(
          "invalid_argument",
          "x and y need a screenshot, and this thread gets none.",
          ["Use elementIndex from computer_state, or window points with coordinateSpace=window."],
        );
      }
      const frame = view?.screenshot;
      if (view === undefined || frame === undefined) {
        return yield* computerFailure(
          "invalid_argument",
          "x and y are pixels of a screenshot, and this thread has none of that window.",
          [
            "Call computer_state for the window first, or use elementIndex, or window points with coordinateSpace=window.",
          ],
        );
      }
      const outside = [points.from, ...(points.to === undefined ? [] : [points.to])].find(
        (point) => !insideScreenshot(frame, point),
      );
      if (outside !== undefined) {
        return yield* computerFailure(
          "invalid_argument",
          `x=${outside.x}, y=${outside.y} is outside the last screenshot, which is ${frame.width}x${frame.height} pixels.`,
        );
      }
      const windows = yield* computer.listWindows({ app }).pipe(
        Effect.map((listed): ReadonlyArray<ComputerWindowListWindow> => listed.windows),
        Effect.catchTags({
          ComputerUseError: (error) =>
            error.code === "window_not_found" ? Effect.succeed([]) : Effect.fail(error),
        }),
      );
      const listed = windows.find((window) =>
        view.windowId === undefined
          ? window.index === view.windowIndex
          : window.id === view.windowId,
      );
      // Helpers list fewer windows than they act on: no modal panels on macOS, one window on
      // Windows. Only a read of the window itself tells whether it is gone.
      const live = listed ?? (yield* readUnlistedWindow(access.threadId, app, view)).window;
      if (!windowSizeUnchanged(frame, live)) {
        return yield* computerFailure(
          "window_stale",
          "The window changed size since the screenshot, so x and y would land elsewhere.",
          ["Call computer_state for a new screenshot and read x and y from it."],
        );
      }
      return asParams(
        screenshotPointToWindow(frame, points.from),
        points.to === undefined ? undefined : screenshotPointToWindow(frame, points.to),
      );
    });

    /** A diff counts only against the tree this thread saw; otherwise the full tree replaces it. */
    const readableTree = Effect.fn("ComputerToolkit.readableTree")(function* (
      threadId: ThreadId,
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
        session: threadId,
        noScreenshot: true,
      });
      return { ...result, snapshot: { ...fresh.snapshot, window } };
    });

    const act = Effect.fn("ComputerToolkit.act")(function* (input: ComputerActInput) {
      const computer = yield* ComputerUseService.ComputerUseService;
      yield* checkWindowTarget(input);
      const { action } = input;
      if (action === "launch") {
        const problem = launchProblem(input);
        if (problem !== undefined) return yield* computerFailure("invalid_argument", problem);
        const { app, activate } = input;
        return yield* withDesktop(() =>
          Effect.map(
            Effect.flatMap(accessBeforeSend, (beforeSend) =>
              computer.launchApp({ app, ...(activate === true ? { activate } : {}) }, beforeSend),
            ),
            (launched): ComputerToolResult => ({
              text: describeLaunch(launched, activate === true),
            }),
          ),
        );
      }
      const planned = planComputerAction(action, input);
      if (Result.isFailure(planned)) {
        return yield* computerFailure("invalid_argument", planned.failure);
      }
      const plan = planned.success;
      return yield* withDesktop((access) =>
        Effect.gen(function* () {
          const { threadId } = access;
          const app = yield* resolveApp(input.app);
          const view = records.find(threadId, { ...input, app });
          if (plan.usesElements) yield* requireCurrentTree(threadId, view, app);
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
            plan.points === undefined ? {} : yield* windowPoints(access, app, view, plan.points);
          const base =
            view !== undefined && view.fullTree && records.indexesAreCurrent(threadId, view)
              ? view.snapshotId
              : undefined;
          // The window the agent was looking at, not whichever is in front now.
          const window = view === undefined ? windowTarget(input) : viewTarget(view);
          const result = yield* computer
            .action(
              plan.method,
              {
                app,
                ...window,
                ...plan.params,
                ...points,
                ...observeOptions(access, input),
                ...(access.profile.treeDiff && input.fullTree !== true && base !== undefined
                  ? { treeDiff: true }
                  : {}),
              },
              yield* accessBeforeSend,
            )
            .pipe(
              Effect.flatMap((acted) => readableTree(threadId, app, acted, base)),
              Effect.onError((cause) =>
                Effect.sync(() => {
                  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
                  if (view === undefined || (error && NOTHING_SENT.has(error.code))) return;
                  records.outdateIndexes(threadId, { app, ...viewTarget(view) });
                }),
              ),
            );
          return present(access, app, result, {
            lead: describeAction(action, result.action),
            screenshot: input.screenshot,
            windowIndex: window.windowIndex,
          });
        }),
      );
    });

    const wait = Effect.fn("ComputerToolkit.wait")(function* (input: ComputerWaitInput) {
      const computer = yield* ComputerUseService.ComputerUseService;
      yield* checkWindowTarget(input);
      const { until, text } = input;
      if (
        until === "window_title" &&
        (input.windowId !== undefined || input.windowIndex !== undefined)
      ) {
        return yield* computerFailure(
          "invalid_argument",
          "window_title looks at all of the app's windows. Drop windowId and windowIndex.",
        );
      }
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
          const app = yield* resolveApp(input.app);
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
          const read = yield* readWindow(
            { ...input, app },
            { app, ...windowTarget(input), session: access.threadId, noScreenshot: true },
          );
          records.noteSnapshot(access.threadId, read.snapshot);
          const miss = snapshotMiss(until, text, read.snapshot);
          if (miss !== undefined) return { miss };
          return {
            result: present(access, app, read, {
              lead: `Found after ${yield* elapsed} ms.`,
              selection: { text },
              screenshot: false,
              windowIndex: input.windowIndex,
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

    const setup = Effect.fn("ComputerToolkit.setup")(function* (input: ComputerSetupInput) {
      const computer = yield* ComputerUseService.ComputerUseService;
      const { guide, openPermissions } = input;
      return yield* withDesktop(({ profile }) =>
        Effect.gen(function* () {
          const status = yield* computer.status;
          const texts: Array<string> = [];
          if (status.state === "unavailable") {
            texts.push(`Computer use is not available on this machine: ${status.reason}`);
          } else if (openPermissions !== undefined && status.permissions.length > 0) {
            // Reading the status can start the helper, which takes seconds.
            yield* requireComputerAccess();
            const opened = yield* openPermissions === "all"
              ? computer.openPermissions(undefined)
              : computer.openPermissions(openPermissions, { skipGranted: true });
            texts.push(describeSetup(opened), describePermissions(status));
          } else if (openPermissions !== undefined || guide !== true) {
            const capabilities = yield* computer.capabilities.pipe(
              Effect.map(describeCapabilities),
              Effect.catchTags({
                ComputerUseError: ({ code, message }) =>
                  Effect.succeed(`The helper did not answer: ${code}: ${message}`),
              }),
            );
            texts.push(capabilities, describePermissions(status));
          }
          if (guide === true) {
            texts.push(
              computerGuide(
                status.state === "available" ? status.platform : undefined,
                profile.images.readable,
              ),
            );
          }
          return { text: texts.join("\n\n") } satisfies ComputerToolResult;
        }),
      );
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
            ComputerUseError: (error) =>
              Effect.fail(isDenial(error.cause) ? error.cause : fromComputerUseError(error)),
          }),
        ),
      );

    return {
      computer_apps: guarded(apps),
      computer_state: guarded(state),
      computer_act: guarded(act),
      computer_wait: guarded(wait),
      computer_setup: guarded(setup),
    };
  }),
);
