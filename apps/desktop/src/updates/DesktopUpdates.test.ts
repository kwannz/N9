import { assert, describe, it } from "@effect/vitest";
import { DESKTOP_UPDATE_RESTART_MARKER_FILE, DesktopUpdateStateSchema } from "@n9tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as References from "effect/References";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";

import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import { flushCallbacks, makeHarness, type UpdatesHarnessOptions } from "./updatesTestHarness.ts";

const encodeUpdateState = Schema.encodeEffect(DesktopUpdateStateSchema);

// Subscribes before emitting, so the state the emit publishes is the one awaited, not a scheduler yield.
const nextPublishedState = (emit: () => void) =>
  Effect.gen(function* () {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    const { changes } = yield* updates.subscribe;
    const published = yield* Stream.runHead(changes).pipe(Effect.forkChild);
    emit();
    yield* Fiber.join(published);
    return yield* updates.getState;
  });

describe("DesktopUpdates", () => {
  it.effect("updates Linux .deb installs and leaves other non-AppImage installs off", () =>
    Effect.gen(function* () {
      const linuxState = (packageType: string | undefined) =>
        Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            const desktopState = yield* DesktopState.DesktopState;
            yield* updates.configure;
            return {
              state: yield* updates.getState,
              canInstallUpdates: yield* Ref.get(desktopState.canInstallUpdates),
            };
          }),
        ).pipe(Effect.provide(makeHarness({ platform: "linux", packageType }).layer));

      const deb = yield* linuxState("deb\n");
      assert.equal(deb.state.status, "idle");
      assert.isTrue(deb.canInstallUpdates);

      const unmarked = yield* linuxState(undefined);
      assert.equal(unmarked.state.status, "disabled");
      assert.isFalse(unmarked.canInstallUpdates);
    }),
  );

  it.effect("re-checks an offered update without announcing it again", () => {
    const harness = makeHarness({ automaticUpdates: false });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.emit("update-available", {
          version: "1.2.4",
          releaseNotes: "## What's changed\n- fix: queued update",
        });
        yield* flushCallbacks;
        const offeredStates = harness.sentStates.length;

        yield* updates.check("poll");
        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;
        assert.equal(harness.sentStates.length, offeredStates);

        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;
        const downloadedStates = harness.sentStates.length;

        const result = yield* updates.check("poll");
        assert.isTrue(result.checked);

        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;
        assert.equal(harness.sentStates.length, downloadedStates);

        const unchangedState = yield* updates.getState;
        assert.equal(unchangedState.status, "downloaded");
        assert.equal(unchangedState.downloadedVersion, "1.2.4");
        assert.deepEqual(unchangedState.releaseNotes, [
          { version: "1.2.4", items: ["fix: queued update"], totalItems: 1 },
        ]);
        assert.equal(unchangedState.omittedReleaseCount, 0);

        const nextResult = yield* updates.check("poll");
        assert.isTrue(nextResult.checked);

        harness.emit("update-available", { version: "1.2.5" });
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "available");
        assert.equal(state.availableVersion, "1.2.5");
        assert.isNull(state.downloadedVersion);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("preserves a queued installer when the feed has no update", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.emit("update-available", {
          version: "1.2.4",
          releaseNotes: "## What's changed\n- fix: queued update",
        });
        yield* flushCallbacks;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        yield* updates.check("poll");
        harness.emit("update-not-available");
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "downloaded");
        assert.equal(state.availableVersion, "1.2.4");
        assert.equal(state.downloadedVersion, "1.2.4");
        assert.deepEqual(state.releaseNotes, [
          { version: "1.2.4", items: ["fix: queued update"], totalItems: 1 },
        ]);
        assert.equal(state.omittedReleaseCount, 0);
        assert.equal(state.downloadPercent, 100);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("checks shortly after startup, every 15 minutes, after a wake, and on focus", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        yield* TestClock.adjust("15 seconds");
        assert.equal(harness.checkCount(), 1);

        harness.emit("browser-window-focus");
        yield* TestClock.adjust("14 minutes");
        assert.equal(harness.checkCount(), 1);

        yield* TestClock.adjust("1 minute");
        assert.equal(harness.checkCount(), 2);

        harness.emit("resume");
        yield* TestClock.adjust("15 seconds");
        assert.equal(harness.checkCount(), 3);

        yield* TestClock.adjust("5 minutes");
        harness.emit("browser-window-focus");
        harness.emit("browser-window-focus");
        yield* flushCallbacks;
        yield* TestClock.adjust("1 second");
        assert.equal(harness.checkCount(), 4);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("keeps an offered update and retries once when a poll fails", () => {
    let online = true;
    const harness = makeHarness({
      checkForUpdates: Effect.suspend(() =>
        online
          ? Effect.void
          : Effect.fail(
              new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
                channel: null,
                cause: new Error("net::ERR_INTERNET_DISCONNECTED"),
              }),
            ),
      ),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-available", {
          version: "1.2.4",
          releaseNotes: "## What's changed\n- fix: queued update",
        });
        yield* flushCallbacks;

        online = false;
        yield* TestClock.adjust("15 seconds");
        assert.equal(harness.checkCount(), 1);
        const state = yield* updates.getState;
        assert.equal(state.status, "available");
        assert.equal(state.availableVersion, "1.2.4");
        assert.isNull(state.message);
        assert.lengthOf(state.releaseNotes, 1);

        online = true;
        yield* TestClock.adjust("2 minutes");
        assert.equal(harness.checkCount(), 2);
        yield* TestClock.adjust("2 minutes");
        assert.equal(harness.checkCount(), 2);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect.each([
    { action: "download", offer: "update-available", found: "1.2.5", accepted: true },
    { action: "install", offer: "update-downloaded", found: "1.2.5", accepted: false },
  ] as const)(
    "a $action waiting out a refresh check acts on what it found ($found)",
    ({ action, offer, found, accepted }) =>
      Effect.gen(function* () {
        const checkStarted = yield* Deferred.make<void>();
        const releaseCheck = yield* Deferred.make<void>();
        const harness = makeHarness({
          checkForUpdates: Deferred.succeed(checkStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseCheck)),
            // electron-updater emits the check's outcome before its promise resolves.
            Effect.andThen(
              Effect.sync(() => {
                if (found !== null) harness.emit("update-available", { version: found });
              }),
            ),
          ),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            harness.emit(offer, { version: "1.2.4" });
            yield* flushCallbacks;

            const checkFiber = yield* updates.check("poll").pipe(Effect.forkScoped);
            yield* Deferred.await(checkStarted);
            const actionFiber = yield* updates[action].pipe(Effect.forkScoped);
            yield* flushCallbacks;

            yield* Deferred.succeed(releaseCheck, undefined);
            assert.isTrue((yield* Fiber.join(checkFiber)).checked);
            assert.equal((yield* Fiber.join(actionFiber)).accepted, accepted);
            const state = yield* updates.getState;
            assert.equal(state.availableVersion, found ?? "1.2.4");
            if (action === "download") assert.equal(state.status, "downloading");
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
      }),
  );

  it.effect("preserves a queued installer after a background updater error", () => {
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => harness.emit("update-not-available")),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        harness.emit("error", new Error("background updater failure"));
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "error");
        assert.equal(state.downloadedVersion, "1.2.4");
        assert.isNull(state.errorContext);

        const result = yield* updates.install;
        assert.isTrue(result.accepted);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("logs the redacted cause of a rejected update check", () => {
    const cause = Object.assign(
      new Error("request failed for https://user:secret@example.com/update?token=secret"),
      { code: "ERR_UPDATER_LATEST_VERSION_NOT_FOUND" },
    );
    const updaterError = new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
      channel: null,
      cause,
    });
    const harness = makeHarness({ checkForUpdates: Effect.fail(updaterError) });
    const loggedAnnotations: Array<Record<string, unknown>> = [];
    const logger = Logger.make(({ fiber }) => {
      const annotations = fiber.getRef(References.CurrentLogAnnotations);
      if (annotations.errorTag === "ElectronUpdaterCheckForUpdatesError") {
        loggedAnnotations.push(annotations);
      }
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        yield* updates.check("manual");

        const state = yield* updates.getState;
        const loggedAnnotation = loggedAnnotations.at(-1);
        assert.isDefined(loggedAnnotation);
        assert.equal(loggedAnnotation.errorTag, "ElectronUpdaterCheckForUpdatesError");
        assert.isNull(loggedAnnotation.channel);
        assert.equal(
          loggedAnnotation.cause,
          "Error [ERR_UPDATER_LATEST_VERSION_NOT_FOUND]: request failed for [redacted URL]",
        );
        assert.notProperty(loggedAnnotation, "error");
        assert.notInclude(Object.values(loggedAnnotation).map(String).join(" "), "secret");
        assert.equal(
          state.message,
          "Electron updater failed to check for updates on channel default. Error [ERR_UPDATER_LATEST_VERSION_NOT_FOUND]: request failed for [redacted URL]",
        );
        assert.notInclude(state.message ?? "", "secret");
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          TestClock.layer(),
          harness.layer,
          Logger.layer([logger], { mergeWithExisting: false }),
        ),
      ),
    );
  });

  it.effect("downloads the newest release published since the last check", () => {
    // electron-updater downloads the release its last checkForUpdates found.
    let published = "1.2.4";
    let lastChecked: string | undefined;
    const harness = makeHarness({
      automaticUpdates: false,
      checkForUpdates: Effect.sync(() => {
        lastChecked = published;
        harness.emit("update-available", { version: published });
      }),
      downloadUpdate: Effect.sync(() => {
        harness.emit("update-downloaded", { version: lastChecked });
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("poll");
        yield* flushCallbacks;
        assert.equal((yield* updates.getState).availableVersion, "1.2.4");

        published = "1.2.5";
        const result = yield* updates.download;
        yield* flushCallbacks;
        assert.isTrue(result.completed);
        assert.equal((yield* updates.getState).downloadedVersion, "1.2.5");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("installs the retained download when a stale feed offers an older release", () => {
    let published: string | null = "1.2.5";
    let installedVersion: string | null | undefined;
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: published })),
      downloadUpdate: Effect.sync(() => harness.emit("update-downloaded", { version: "1.2.5" })),
      quitAndInstall: Effect.sync(() => {
        installedVersion = harness.sentStates.at(-1)?.downloadedVersion;
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("poll");
        yield* updates.download;
        yield* flushCallbacks;

        published = "1.2.4";
        const result = yield* updates.installPrepared("1.2.5");
        assert.isTrue(result.accepted);
        assert.equal(harness.downloadCount(), 1);
        assert.equal(installedVersion, "1.2.5");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("restores download state and permits retry after interruption", () =>
    Effect.gen(function* () {
      const actionStarted = yield* Deferred.make<void>();
      let disableDifferentialCalls = 0;
      const harness = makeHarness({
        setDisableDifferentialDownload: Effect.suspend(() => {
          disableDifferentialCalls += 1;
          if (disableDifferentialCalls === 1) {
            return Effect.void;
          }
          if (disableDifferentialCalls === 2) {
            return Deferred.succeed(actionStarted, undefined).pipe(Effect.andThen(Effect.never));
          }
          return Effect.void;
        }),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          harness.emit("update-available", { version: "1.2.4" });
          yield* flushCallbacks;

          const downloadFiber = yield* updates.download.pipe(Effect.forkScoped);
          yield* Deferred.await(actionStarted);
          yield* Fiber.interrupt(downloadFiber);

          const interruptedState = yield* updates.getState;
          assert.equal(interruptedState.status, "available");
          assert.isNull(interruptedState.message);

          const retry = yield* updates.download;
          assert.isTrue(retry.accepted);
          assert.isTrue(retry.completed);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  it.effect("marks the backend stop for an install as an update restart", () => {
    let markersAtStop: ReadonlyArray<string> = [];
    let inProgressAtStop: string | undefined;
    const harness = makeHarness({
      stopBackend: Effect.sync(() => {
        markersAtStop = [...harness.updateRestartMarkers];
        inProgressAtStop = harness.updateInProgressMarker();
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000);
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        assert.isTrue((yield* updates.install).accepted);
        assert.deepEqual(markersAtStop, [
          environment.path.join(environment.baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE),
        ]);
        // SSH launchers wait on this until the replacement backend publishes its runtime.
        assert.deepEqual(JSON.parse(inProgressAtStop ?? "null"), {
          startedAt: 1_000,
          expiresAt: 61_000,
        });
        assert.isDefined(harness.updateInProgressMarker());
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("flags an install that did not apply and keeps the flag through checks", () => {
    const harness = makeHarness({
      installRecord: JSON.stringify({ fromVersion: "1.2.3", targetVersion: "1.2.4" }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.equal((yield* updates.getState).notAppliedVersion, "1.2.4");
        assert.isDefined(harness.previousInstallRecord());

        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;
        const state = yield* updates.getState;
        assert.equal(state.status, "available");
        assert.equal(state.notAppliedVersion, "1.2.4");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  // regression: #52086 a launch while the Windows installer was still running flagged a failure
  it.effect("waits for a recent install to finish before flagging it as not applied", () => {
    const harness = makeHarness({
      installRecord: JSON.stringify({
        fromVersion: "1.2.3",
        targetVersion: "1.2.4",
        startedAt: 1_000,
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(31_000);
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.isUndefined((yield* updates.getState).notAppliedVersion);
        assert.isDefined(harness.previousInstallRecord());

        yield* TestClock.adjust("5 minutes");
        assert.equal((yield* updates.getState).notAppliedVersion, "1.2.4");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  // regression: #19291 an install that did apply was still flagged as not applied
  it.effect("does not flag an install that applied", () => {
    const harness = makeHarness({
      installRecord: JSON.stringify({ fromVersion: "1.2.2", targetVersion: "1.2.3" }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.isUndefined((yield* updates.getState).notAppliedVersion);
        assert.isUndefined(harness.previousInstallRecord());
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("keeps windows and restarts backends when quitAndInstall fails", () => {
    const harness = makeHarness({
      quitAndInstall: Effect.fail(
        new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
          channel: "latest",
          isSilent: true,
          isForceRunAfter: true,
          cause: new Error("installer refused"),
        }),
      ),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const desktopState = yield* DesktopState.DesktopState;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        const result = yield* updates.install;
        assert.isTrue(result.accepted);
        assert.isFalse(yield* Ref.get(desktopState.quitting));
        assert.deepEqual(harness.installSteps, [
          "closeSshTunnels",
          "quitAndInstall",
          "startBackend",
        ]);
        assert.equal(harness.updateRestartMarkers.size, 0);
        assert.isUndefined(harness.updateInProgressMarker());
        assert.equal(harness.installRecords.size, 0);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("restores only desired-running instances after an installer error event", () => {
    const starts: string[] = [];
    const stops: string[] = [];
    const makeInstance = (id: DesktopBackendPool.BackendInstanceId, initiallyRunning: boolean) => {
      let desiredRunning = initiallyRunning;
      return {
        id,
        label: Effect.succeed(id),
        currentConfig: Effect.succeedNone,
        start: Effect.sync(() => {
          starts.push(id);
          desiredRunning = true;
        }),
        stop: () =>
          Effect.sync(() => {
            stops.push(id);
            desiredRunning = false;
          }),
        snapshot: Effect.sync(() => ({
          desiredRunning,
          ready: false,
          activePid: Option.none(),
          restartAttempt: 0,
          restartScheduled: false,
        })),
        waitForReady: () => Effect.succeed(true),
      } satisfies DesktopBackendPool.DesktopBackendInstance;
    };
    const primary = makeInstance(DesktopBackendPool.PRIMARY_INSTANCE_ID, false);
    const wsl = makeInstance(DesktopBackendPool.BackendInstanceId("wsl:default"), true);
    const harness = makeHarness({ backendInstances: [primary, wsl] });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        yield* updates.install;
        assert.sameMembers(stops, [primary.id, wsl.id]);
        assert.isFalse((yield* wsl.snapshot).desiredRunning);
        const { changes } = yield* updates.subscribe;
        const recovered = yield* Stream.runHead(changes).pipe(Effect.forkChild);
        yield* flushCallbacks;
        harness.emit("error", new Error("native installer refused"));
        assert.equal(Option.getOrThrow(yield* Fiber.join(recovered)).errorContext, "install");

        assert.deepEqual(starts, [wsl.id]);
        assert.isFalse((yield* primary.snapshot).desiredRunning);
        assert.isTrue((yield* wsl.snapshot).desiredRunning);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("persists channel changes through the settings service", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        const state = yield* updates.setChannel("nightly");
        const persistedSettings = yield* settings.get;

        assert.equal(state.channel, "nightly");
        assert.equal(persistedSettings.updateChannel, "nightly");
        assert.equal(persistedSettings.updateChannelConfiguredByUser, true);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("offers older releases only to checks that leave the running build's track", () => {
    const harness = makeHarness({ beforeSetUpdateChannel: Effect.void });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        const before = harness.checkAllowedDowngrade.length;
        yield* updates.setChannel("nightly");
        yield* updates.setChannel("latest");
        yield* updates.check("remote-update", { allowDowngrade: true });

        // Back on its own Stable track the build never needs an older release.
        assert.deepEqual(harness.checkAllowedDowngrade.slice(before), [true, false, true]);
        assert.isFalse(harness.allowDowngrade());
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("offers nothing below a track switch's checked release", () => {
    const harness = makeHarness({
      appVersion: "1.2.4-nightly.20261027.1",
      beforeSetUpdateChannel: Effect.void,
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.setChannel("latest", { minimumVersion: "1.2.3" });

        harness.emit("update-available", { version: "1.2.2" });
        yield* flushCallbacks;
        assert.isNull((yield* updates.getState).availableVersion);
        harness.emit("update-downloaded", { version: "1.2.2" });
        yield* flushCallbacks;
        assert.isNull((yield* updates.getState).downloadedVersion);

        harness.emit("update-available", { version: "1.2.3" });
        yield* flushCallbacks;
        assert.equal((yield* updates.getState).availableVersion, "1.2.3");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("keeps a saved Nightly track across a restart without crossing on its own", () => {
    // A Stable build whose switch to Nightly was refused before the app quit; its floor is gone.
    const harness = makeHarness({ savedChannel: "nightly" });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("startup");
        const state = yield* nextPublishedState(() =>
          harness.emit("update-available", { version: "1.2.4-nightly.20261027.1" }),
        );
        assert.equal(state.channel, "nightly");
        assert.isNull(state.availableVersion);
        assert.equal(state.status, "error");
        assert.equal(state.errorContext, "check");
        assert.isTrue(state.canRetry);
        assert.deepEqual(state.trackMismatch, { buildChannel: "latest" });
        assert.deepEqual(harness.checkAllowedDowngrade, [false]);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });
});

describe("automatic desktop updates", () => {
  const message = "Example Corp manages N9 updates.";
  const updateDownloads = (options: UpdatesHarnessOptions = {}) => {
    const harness: ReturnType<typeof makeHarness> = makeHarness({
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: "1.2.4" })),
      downloadUpdate: Effect.sync(() => harness.emit("update-downloaded", { version: "1.2.4" })),
      ...options,
    });
    return harness;
  };

  it.effect("installs on quit only what the user, the policy, and the build all allow", () =>
    Effect.gen(function* () {
      const booleans = [true, false];
      let installed = 0;
      for (const automatic of booleans)
        for (const managed of booleans)
          for (const cannotReplaceApp of booleans)
            for (const failedBefore of booleans)
              for (const quits of booleans) {
                const harness = updateDownloads({
                  automaticUpdates: automatic,
                  cannotReplaceApp,
                  installRecord: failedBefore
                    ? '{"fromVersion":"1.2.3","targetVersion":"1.2.4"}'
                    : undefined,
                  policy: managed
                    ? {
                        ...DesktopUpdatePolicy.unmanagedUpdatePolicy,
                        message,
                        feedUrl: "https://updates.example.com/n9",
                      }
                    : DesktopUpdatePolicy.unmanagedUpdatePolicy,
                });
                yield* Effect.scoped(
                  Effect.gen(function* () {
                    const updates = yield* DesktopUpdates.DesktopUpdates;
                    yield* updates.configure;
                    yield* TestClock.adjust("15 seconds");
                    const downloads = automatic && !managed && !cannotReplaceApp && !failedBefore;
                    assert.equal(harness.downloadCount(), downloads ? 1 : 0);
                    assert.equal(
                      (yield* updates.getState).status,
                      downloads ? "downloaded" : "available",
                    );
                    // A relaunch shuts down without this event, and must not start an installer.
                    if (quits) harness.emit("before-quit");
                  }),
                ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));

                const expected =
                  automatic && !managed && !cannotReplaceApp && !failedBefore && quits;
                assert.equal(harness.installsOnQuit(), expected ? 1 : 0);
                assert.equal(harness.installRecords.size, expected ? 1 : 0);
                assert.equal(harness.quitAndInstalls(), 0);
                installed += harness.installsOnQuit();
              }
      assert.equal(installed, 1);
    }),
  );

  it.effect("retries a failing background download hourly, not on every check", () => {
    const harness = updateDownloads({
      downloadUpdate: Effect.fail(
        new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
          channel: null,
          cause: new Error("sha512 checksum mismatch"),
        }),
      ),
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* TestClock.adjust("46 minutes");
        assert.equal(harness.checkCount(), 4);
        assert.equal(harness.downloadCount(), 1);
        assert.include((yield* updates.getState).message ?? "", "checksum mismatch");
        yield* TestClock.adjust("30 minutes");
        assert.equal(harness.downloadCount(), 2);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("opens the download page when the build cannot replace itself", () => {
    const harness = updateDownloads({ cannotReplaceApp: true });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        const desktopState = yield* DesktopState.DesktopState;
        yield* updates.configure;
        assert.isFalse(yield* Ref.get(desktopState.canInstallUpdates));
        yield* TestClock.adjust("2 hours");
        assert.deepEqual(harness.openedUrls, []);
        assert.isTrue((yield* updates.getState).manualInstall);

        const result = yield* updates.download;
        assert.isTrue(result.accepted);
        assert.isFalse(result.completed);
        assert.deepEqual(harness.openedUrls, ["https://download.berserkapi.com/v1.2.4/"]);
        assert.equal(harness.downloadCount(), 0);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("downloads a waiting offer once turned on, and a click joins that download", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const harness = updateDownloads({
        automaticUpdates: false,
        downloadUpdate: Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.andThen(
            Effect.sync(() => harness.emit("update-downloaded", { version: "1.2.4" })),
          ),
        ),
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          yield* TestClock.adjust("1 hour");
          assert.equal(harness.downloadCount(), 0);

          assert.isTrue((yield* updates.setAutomatic(true)).automaticUpdates);
          yield* Deferred.await(started);
          const click = yield* updates.download.pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.succeed(finish, undefined);
          assert.isTrue((yield* Fiber.join(click)).completed);
          assert.equal(harness.downloadCount(), 1);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );
});

describe("app-update.yml feed parsing", () => {
  it.effect("accepts only provider=generic trusted HTTPS app-update.yml files", () =>
    Effect.gen(function* () {
      const parsed = yield* DesktopUpdates.parseAppUpdateYml(
        "provider: generic\nurl: https://feed.example.com/n9/\nupdaterCacheDirName: n9-updater\n",
      );
      assert.deepEqual(Option.getOrUndefined(parsed), {
        provider: "generic",
        url: "https://feed.example.com/n9",
        updaterCacheDirName: "n9-updater",
      });
      assert.deepEqual(
        yield* DesktopUpdates.parseAppUpdateYml("provider: github\nurl: https://github.com/a/b\n"),
        Option.none(),
      );
      assert.deepEqual(
        yield* DesktopUpdates.parseAppUpdateYml("provider: generic\nurl: http://evil.example/n9\n"),
        Option.none(),
      );
      assert.deepEqual(
        yield* DesktopUpdates.parseAppUpdateYml(
          "provider: generic\nurl: http://127.0.0.1:4100/n9\n",
        ),
        Option.some({ provider: "generic", url: "http://127.0.0.1:4100/n9" }),
      );
    }),
  );
});

describe("describeUpdateErrorCause", () => {
  it("removes URLs, credentials, response bodies, and headers from summaries", () => {
    const messages = [
      "Cannot download https://user:url-secret@example.com/update?token=query-secret, status 403",
      "Request failed: Bearer bearer-secret",
      "Request failed: Basic basic-secret",
      "Request failed: Authorization: Bearer header-secret",
      "Request failed: Cookie=session-secret",
      "Request failed: api_key=\"key-secret\" password='password-secret' access_token=token-secret",
      '404 Not Found\n{"body":"body-secret"}\nHeaders: cookie=header-secret',
      "Request failed\rHeaders: cookie=header-secret",
    ];

    for (const message of messages) {
      const summary = DesktopUpdates.describeUpdateErrorCause(new Error(message));
      assert.include(summary, "Error:");
      assert.notInclude(summary, "secret");
      assert.notInclude(summary, "https://");
      assert.notInclude(summary, "Headers:");
    }
    assert.equal(
      DesktopUpdates.describeUpdateErrorCause("404 Not Found\nbody-secret"),
      "404 Not Found",
    );
  });

  it("formats invalid update manifest errors with the error code and actionable proxy hint", () => {
    const codedError = Object.assign(
      new Error(
        "Cannot parse update info from latest-mac.yml in the latest release artifacts: https://user:secret@example.com/latest-mac.yml",
      ),
      { code: "ERR_UPDATER_INVALID_UPDATE_INFO" },
    );
    const codedSummary = DesktopUpdates.describeUpdateErrorCause(codedError);
    assert.include(codedSummary, "[ERR_UPDATER_INVALID_UPDATE_INFO]");
    assert.include(codedSummary, "latest-mac.yml");
    assert.include(codedSummary.toLowerCase(), "proxy");
    assert.notInclude(codedSummary, "secret");
    assert.notInclude(codedSummary, "https://");

    const yamlError = Object.assign(
      new Error("end of the stream or a document separator is expected"),
      { name: "YAMLException" },
    );
    const yamlSummary = DesktopUpdates.describeUpdateErrorCause(yamlError);
    assert.include(yamlSummary, "[ERR_UPDATER_INVALID_UPDATE_INFO]");
    assert.include(yamlSummary, "latest.yml");
    assert.include(yamlSummary.toLowerCase(), "corrupted");

    const uncodedManifestError = new Error("Cannot parse update info from latest.yml");
    const uncodedSummary = DesktopUpdates.describeUpdateErrorCause(uncodedManifestError);
    assert.include(uncodedSummary, "[ERR_UPDATER_INVALID_UPDATE_INFO]");
    assert.include(uncodedSummary, "latest.yml");

    const multilineUrlError = Object.assign(
      new Error(
        "Update manifest fetch failed\nhttps://user:secret@example.com/releases/latest-linux-arm64.yml?token=secret",
      ),
      { code: "ERR_UPDATER_INVALID_UPDATE_INFO" },
    );
    const multilineSummary = DesktopUpdates.describeUpdateErrorCause(multilineUrlError);
    assert.include(multilineSummary, "[ERR_UPDATER_INVALID_UPDATE_INFO]");
    assert.include(multilineSummary, "latest-linux-arm64.yml");
    assert.notInclude(multilineSummary, "secret");
    assert.notInclude(multilineSummary, "https://");
  });

  it("property: preserves ERR_UPDATER_INVALID_UPDATE_INFO clarity and never leaks secrets", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("latest.yml", "latest-mac.yml", "latest-linux.yml", "nightly-mac.yml"),
        fc.string({ minLength: 4, maxLength: 24 }).filter((value) => !value.includes("\n")),
        fc.boolean(),
        (manifest, secret, withCode) => {
          const message = `Cannot parse update info from ${manifest} at https://user:${encodeURIComponent(secret)}@example.com/${manifest}?token=${encodeURIComponent(secret)}\nHeaders: cookie=${encodeURIComponent(secret)}`;
          const error = withCode
            ? Object.assign(new Error(message), { code: "ERR_UPDATER_INVALID_UPDATE_INFO" })
            : new Error(message);
          const summary = DesktopUpdates.describeUpdateErrorCause(error);
          assert.include(summary, "[ERR_UPDATER_INVALID_UPDATE_INFO]");
          assert.include(summary, manifest);
          assert.notInclude(summary, "https://");
          assert.notInclude(summary, "Headers:");
          assert.notInclude(summary, `token=${encodeURIComponent(secret)}`);
          assert.notInclude(summary, `cookie=${encodeURIComponent(secret)}`);
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("concurrent manual update checks", () => {
  it.effect(
    "joins an in-flight check and returns its terminal state without running a duplicate check",
    () =>
      Effect.gen(function* () {
        const checkStarted = yield* Deferred.make<void>();
        const releaseCheck = yield* Deferred.make<void>();
        const harness = makeHarness({
          checkForUpdates: Deferred.succeed(checkStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseCheck)),
            Effect.andThen(
              Effect.sync(() => {
                harness.emit("update-not-available");
              }),
            ),
          ),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            const activeFiber = yield* updates.check("startup").pipe(Effect.forkScoped);
            yield* Deferred.await(checkStarted);

            const menuFiber = yield* updates.check("menu").pipe(Effect.forkScoped);
            const manualFiber = yield* updates.check("manual").pipe(Effect.forkScoped);
            yield* flushCallbacks;

            yield* Deferred.succeed(releaseCheck, undefined);

            const [activeResult, menuResult, manualResult] = yield* Effect.all([
              Fiber.join(activeFiber),
              Fiber.join(menuFiber),
              Fiber.join(manualFiber),
            ]);
            assert.equal(harness.checkCount(), 1);
            assert.isTrue(activeResult.checked);
            assert.isTrue(menuResult.checked);
            assert.isTrue(manualResult.checked);
            assert.equal(menuResult.state.status, "up-to-date");
            assert.equal(manualResult.state.status, "up-to-date");
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
      }),
  );

  it.effect(
    "returns ephemeral check failure on manual checks without polluting persistent offered state",
    () =>
      Effect.gen(function* () {
        let shouldFail = true;
        const harness = makeHarness({
          checkForUpdates: Effect.suspend(() =>
            shouldFail
              ? Effect.fail(
                  new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
                    channel: null,
                    cause: Object.assign(
                      new Error("Cannot parse update info from latest-mac.yml"),
                      { code: "ERR_UPDATER_INVALID_UPDATE_INFO" },
                    ),
                  }),
                )
              : Effect.sync(() => {
                  harness.emit("update-available", { version: "1.2.4" });
                }),
          ),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            harness.emit("update-available", {
              version: "1.2.4",
              releaseNotes: "## What's changed\n- fix: queued update",
            });
            yield* flushCallbacks;

            const failed = yield* updates.check("manual");
            assert.isTrue(failed.checked);
            assert.equal(failed.state.status, "available");
            assert.equal(failed.state.availableVersion, "1.2.4");
            assert.equal(failed.state.errorContext, "check");
            assert.include(failed.state.message ?? "", "[ERR_UPDATER_INVALID_UPDATE_INFO]");
            assert.lengthOf(failed.state.releaseNotes, 1);

            const persistedAvailable = yield* updates.getState;
            assert.equal(persistedAvailable.status, "available");
            assert.isNull(persistedAvailable.errorContext);
            assert.isNull(persistedAvailable.message);

            shouldFail = false;
            const recovered = yield* updates.check("manual");
            assert.isTrue(recovered.checked);
            assert.equal(recovered.state.status, "available");
            assert.equal(recovered.state.availableVersion, "1.2.4");
            assert.isNull(recovered.state.errorContext);
            assert.isNull(recovered.state.message);
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
      }),
  );

  it.effect(
    "reports check failure when a manual check joins a failing poll while available or downloaded",
    () =>
      Effect.forEach(["available", "downloaded"] as const, (offeredStatus) =>
        Effect.gen(function* () {
          const checkStarted = yield* Deferred.make<void>();
          const releaseCheck = yield* Deferred.make<void>();
          const harness = makeHarness({
            checkForUpdates: Deferred.succeed(checkStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseCheck)),
              Effect.andThen(
                Effect.fail(
                  new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
                    channel: null,
                    cause: Object.assign(
                      new Error("Cannot parse update info from latest-mac.yml"),
                      { code: "ERR_UPDATER_INVALID_UPDATE_INFO" },
                    ),
                  }),
                ),
              ),
            ),
          });

          yield* Effect.scoped(
            Effect.gen(function* () {
              const updates = yield* DesktopUpdates.DesktopUpdates;
              yield* updates.configure;
              harness.emit("update-available", { version: "1.2.4" });
              if (offeredStatus === "downloaded") {
                harness.emit("update-downloaded", { version: "1.2.4" });
              }
              yield* flushCallbacks;

              const pollFiber = yield* updates.check("poll").pipe(Effect.forkScoped);
              yield* Deferred.await(checkStarted);
              const menuFiber = yield* updates.check("menu").pipe(Effect.forkScoped);
              yield* flushCallbacks;
              yield* Deferred.succeed(releaseCheck, undefined);

              const [pollResult, menuResult] = yield* Effect.all([
                Fiber.join(pollFiber),
                Fiber.join(menuFiber),
              ]);
              assert.isTrue(pollResult.checked);
              assert.isTrue(menuResult.checked);
              assert.equal(menuResult.state.status, offeredStatus);
              assert.equal(menuResult.state.errorContext, "check");
              assert.include(menuResult.state.message ?? "", "[ERR_UPDATER_INVALID_UPDATE_INFO]");

              const persisted = yield* updates.getState;
              assert.equal(persisted.status, offeredStatus);
              assert.isNull(persisted.errorContext);
              assert.isNull(persisted.message);
            }),
          ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
        }),
      ),
  );

  it.effect("returns checked=false when quitting cancels waiters on an active check", () =>
    Effect.gen(function* () {
      const checkStarted = yield* Deferred.make<void>();
      const releaseCheck = yield* Deferred.make<void>();
      const harness = makeHarness({
        checkForUpdates: Deferred.succeed(checkStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseCheck)),
        ),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          const desktopState = yield* DesktopState.DesktopState;
          yield* updates.configure;

          const activeFiber = yield* updates.check("poll").pipe(Effect.forkScoped);
          yield* Deferred.await(checkStarted);
          const waiterFiber = yield* updates.check("menu").pipe(Effect.forkScoped);
          yield* flushCallbacks;

          yield* Ref.set(desktopState.quitting, true);
          yield* Deferred.succeed(releaseCheck, undefined);

          assert.isTrue((yield* Fiber.join(activeFiber)).checked);
          assert.isFalse((yield* Fiber.join(waiterFiber)).checked);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  it.effect("interrupting a waiter leaves the in-flight check running to completion", () =>
    Effect.gen(function* () {
      const checkStarted = yield* Deferred.make<void>();
      const releaseCheck = yield* Deferred.make<void>();
      const harness = makeHarness({
        checkForUpdates: Deferred.succeed(checkStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseCheck)),
          Effect.andThen(Effect.sync(() => harness.emit("update-not-available"))),
        ),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          const activeFiber = yield* updates.check("poll").pipe(Effect.forkScoped);
          yield* Deferred.await(checkStarted);
          const waiterFiber = yield* updates.check("menu").pipe(Effect.forkScoped);
          yield* flushCallbacks;

          yield* Fiber.interrupt(waiterFiber);
          yield* Deferred.succeed(releaseCheck, undefined);

          const activeResult = yield* Fiber.join(activeFiber);
          assert.isTrue(activeResult.checked);
          assert.equal(activeResult.state.status, "up-to-date");
          assert.equal(harness.checkCount(), 1);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  it.effect(
    "property: all concurrent callers joining an active check observe the same single execution",
    () =>
      Effect.forEach(
        fc.sample(
          fc.tuple(
            fc.integer({ min: 1, max: 5 }),
            fc.constantFrom("up-to-date" as const, "available" as const, "error" as const),
          ),
          { numRuns: 20 },
        ),
        ([waiterCount, outcome]) =>
          Effect.gen(function* () {
            const checkStarted = yield* Deferred.make<void>();
            const releaseCheck = yield* Deferred.make<void>();
            const harness = makeHarness({
              checkForUpdates: Deferred.succeed(checkStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseCheck)),
                Effect.andThen(
                  outcome === "error"
                    ? Effect.fail(
                        new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
                          channel: null,
                          cause: new Error("net::ERR_TIMED_OUT"),
                        }),
                      )
                    : Effect.sync(() => {
                        if (outcome === "available") {
                          harness.emit("update-available", { version: "1.2.4" });
                        } else {
                          harness.emit("update-not-available");
                        }
                      }),
                ),
              ),
            });

            yield* Effect.scoped(
              Effect.gen(function* () {
                const updates = yield* DesktopUpdates.DesktopUpdates;
                yield* updates.configure;

                const activeFiber = yield* updates.check("poll").pipe(Effect.forkScoped);
                yield* Deferred.await(checkStarted);
                const waiters = yield* Effect.forEach(
                  Array.from({ length: waiterCount }, (_, idx) =>
                    idx % 2 === 0 ? "menu" : "manual",
                  ),
                  (reason) => updates.check(reason).pipe(Effect.forkScoped),
                );
                yield* flushCallbacks;

                yield* Deferred.succeed(releaseCheck, undefined);
                const results = yield* Effect.all([
                  Fiber.join(activeFiber),
                  ...waiters.map((fiber) => Fiber.join(fiber)),
                ]);

                const label = JSON.stringify({ waiterCount, outcome });
                assert.equal(harness.checkCount(), 1, label);
                for (const result of results) {
                  assert.isTrue(result.checked, label);
                  assert.equal(result.state.status, outcome, label);
                }
              }),
            ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
          }),
      ),
  );
});

describe("DesktopUpdates under a managed policy", () => {
  const message = "Example Corp manages N9 updates.";
  const managed = (
    policy: Partial<DesktopUpdatePolicy.UpdatePolicy>,
  ): DesktopUpdatePolicy.UpdatePolicy => ({
    ...DesktopUpdatePolicy.unmanagedUpdatePolicy,
    message,
    ...policy,
  });

  it.effect("never checks when updates are off", () => {
    const harness = makeHarness({ policy: managed({ mode: "off" }) });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* TestClock.adjust("10 minutes");

        const state = yield* updates.getState;
        assert.equal(state.status, "disabled");
        assert.equal(state.message, message);
        assert.isFalse((yield* updates.check("menu")).checked);
        assert.deepEqual(yield* updates.disabledReason, Option.some(message));
        assert.equal(harness.checkCount(), 0);
        assert.equal(harness.listenerCount(), 0);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("updates from the administrator's feed", () => {
    const harness = makeHarness({
      // Any user can set the mock flag; it must not redirect a managed feed.
      env: { N9CODE_DESKTOP_MOCK_UPDATES: "true" },
      policy: managed({ feedUrl: "https://github.com/example/n9/releases" }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.equal((yield* updates.getState).status, "idle");
        assert.deepEqual(harness.feedUrls(), [
          { provider: "generic", url: "https://github.com/example/n9/releases/latest/download" },
        ]);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("refuses the nightly channel without nightly", () => {
    const harness = makeHarness({ policy: managed({ allowNightly: false }) });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        const error = yield* updates.setChannel("nightly").pipe(Effect.flip);
        assert.equal(error._tag, "DesktopUpdateChannelManagedError");
        assert.equal((yield* updates.getState).channel, "latest");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("holds a nightly install until its user switches to stable", () => {
    const harness = makeHarness({
      appVersion: "1.2.3-nightly.20261028.1",
      // A managed app ignores the mock feed, so give it a real one.
      policy: managed({ allowNightly: false, feedUrl: "https://updates.example.com/n9code" }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* TestClock.adjust("10 minutes");

        const held = yield* updates.getState;
        assert.equal(held.channel, "nightly");
        assert.equal(held.status, "disabled");
        assert.include(held.message ?? "", message);
        assert.isTrue(held.channelBlockedByPolicy);
        assert.isTrue((yield* encodeUpdateState(held)).channelBlockedByPolicy);
        assert.isFalse((yield* updates.check("menu")).checked);
        assert.equal(harness.checkCount(), 0);

        const stable = yield* updates.setChannel("latest");
        assert.equal(stable.channel, "latest");
        assert.isTrue(stable.enabled);
        assert.isUndefined(stable.channelBlockedByPolicy);
        assert.equal(harness.checkCount(), 1);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });
});

describe("DesktopUpdates R2 mirror-first and GitHub fallback", () => {
  const makeFeedLayer = (
    harness: ReturnType<typeof makeHarness>,
    appUpdateYml: string | undefined,
    policy?: DesktopUpdatePolicy.UpdatePolicy,
  ) => {
    const fileSystem = FileSystem.layerNoop({
      readFileString: (path) =>
        path === "/missing/resources/app-update.yml" && appUpdateYml !== undefined
          ? Effect.succeed(appUpdateYml)
          : Effect.fail(
              PlatformError.systemError({
                module: "FileSystem",
                method: "readFileString",
                _tag: "NotFound",
                pathOrDescriptor: path,
              }),
            ),
      exists: () => Effect.succeed(true),
      makeDirectory: () => Effect.void,
      writeFileString: () => Effect.void,
      rename: () => Effect.void,
      remove: () => Effect.void,
    });
    return Layer.fresh(DesktopUpdates.layer).pipe(
      Layer.provide(fileSystem),
      Layer.provide(DesktopUpdatePolicy.layerTest(policy)),
      Layer.provide(harness.layer),
    );
  };

  it("property: isBuiltInDefaultFeedUrl matches only canonical mirror and GitHub default feeds", () => {
    const builtInArb = fc.constantFrom(
      "https://download.berserkapi.com",
      "https://download.berserkapi.com/",
      "https://github.com/kwannz/N9/releases",
      "https://github.com/kwannz/N9/releases/",
      "https://github.com/kwannz/N9/releases/latest/download",
      "https://github.com/kwannz/N9/releases/latest/download/",
    );
    const nonDefaultArb = fc.constantFrom(
      "https://releases.n9.codes",
      "https://n9.codes/n9",
      "https://updates.example.com",
      "https://github.com/other/fork/releases",
      "https://download.berserkapi.com/subpath",
      "https://download.berserkapi.com.evil.example",
      "http://download.berserkapi.com",
      "https://download.berserkapi.com?override=1",
      "",
      undefined,
    );

    fc.assert(
      fc.property(builtInArb, nonDefaultArb, (builtIn, nonDefault) => {
        assert.isTrue(DesktopUpdates.isBuiltInDefaultFeedUrl(builtIn), builtIn);
        assert.isFalse(DesktopUpdates.isBuiltInDefaultFeedUrl(nonDefault), String(nonDefault));
      }),
      { numRuns: 50 },
    );
  });

  it.effect(
    "switches from R2 mirror to GitHub on check failure and surfaces double ERR_UPDATER_INVALID_UPDATE_INFO",
    () =>
      Effect.gen(function* () {
        let attempts = 0;
        const harness: ReturnType<typeof makeHarness> = makeHarness({
          env: { N9CODE_DESKTOP_MOCK_UPDATES: "false" },
          checkForUpdates: Effect.suspend(() => {
            attempts += 1;
            return attempts === 1
              ? Effect.fail(
                  new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
                    channel: "latest",
                    cause: new Error("R2 edge 502"),
                  }),
                )
              : Effect.sync(() => harness.emit("update-available", { version: "1.2.4" }));
          }),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            const result = yield* updates.check("menu");
            assert.isTrue(result.checked, JSON.stringify(result.state));
            assert.equal(result.state.status, "available");
            assert.equal(result.state.availableVersion, "1.2.4");
            assert.deepEqual(harness.feedUrls(), [
              { provider: "generic", url: "https://download.berserkapi.com" },
              {
                provider: "generic",
                url: "https://github.com/kwannz/N9/releases/latest/download",
              },
            ]);
          }),
        ).pipe(
          Effect.provide(
            Layer.merge(
              TestClock.layer(),
              makeFeedLayer(
                harness,
                "provider: generic\nurl: https://github.com/kwannz/N9/releases/latest/download\n",
              ),
            ),
          ),
        );

        const yamlHarness = makeHarness({
          env: { N9CODE_DESKTOP_MOCK_UPDATES: "false" },
          checkForUpdates: Effect.fail(
            new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
              channel: "latest",
              cause: Object.assign(new Error("Cannot parse update info from latest.yml"), {
                code: "ERR_UPDATER_INVALID_UPDATE_INFO",
              }),
            }),
          ),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            const failed = yield* updates.check("menu");
            assert.isTrue(failed.checked);
            assert.equal(failed.state.status, "error");
            assert.equal(failed.state.errorContext, "check");
            assert.include(failed.state.message ?? "", "[ERR_UPDATER_INVALID_UPDATE_INFO]");
            assert.equal(yamlHarness.checkCount(), 2);
          }),
        ).pipe(
          Effect.provide(
            Layer.merge(
              TestClock.layer(),
              makeFeedLayer(
                yamlHarness,
                "provider: generic\nurl: https://download.berserkapi.com\n",
              ),
            ),
          ),
        );
      }),
  );

  it.effect(
    "switches from R2 mirror to GitHub and re-checks before retrying downloadUpdate failure",
    () =>
      Effect.gen(function* () {
        let downloadAttempts = 0;
        const harness: ReturnType<typeof makeHarness> = makeHarness({
          env: { N9CODE_DESKTOP_MOCK_UPDATES: "false" },
          automaticUpdates: false,
          checkForUpdates: Effect.sync(() =>
            harness.emit("update-available", { version: "1.2.4" }),
          ),
          downloadUpdate: Effect.suspend(() => {
            downloadAttempts += 1;
            return downloadAttempts === 1
              ? Effect.fail(
                  new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
                    channel: "latest",
                    cause: new Error("R2 download reset"),
                  }),
                )
              : Effect.sync(() => harness.emit("update-downloaded", { version: "1.2.4" }));
          }),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            yield* updates.check("menu");
            assert.equal(harness.checkCount(), 1);
            const result = yield* updates.download;
            assert.isTrue(result.accepted);
            assert.isTrue(result.completed);
            assert.equal(result.state.status, "downloaded");
            // 1 initial check + 1 refresh check in downloadAvailableUpdate + 1 GitHub re-check after fallback.
            assert.equal(harness.checkCount(), 3);
            assert.equal(harness.downloadCount(), 2);
            assert.deepEqual(harness.feedUrls(), [
              { provider: "generic", url: "https://download.berserkapi.com" },
              {
                provider: "generic",
                url: "https://github.com/kwannz/N9/releases/latest/download",
              },
            ]);
          }),
        ).pipe(
          Effect.provide(
            Layer.merge(
              TestClock.layer(),
              makeFeedLayer(harness, "provider: generic\nurl: https://download.berserkapi.com\n"),
            ),
          ),
        );
      }),
  );

  it.effect("keeps custom and nightly feeds single-source and routes manual download pages", () =>
    Effect.gen(function* () {
      const scenarios = [
        {
          label: "custom feed",
          appUpdateYml: "provider: generic\nurl: https://updates.example.com\n",
          savedChannel: "latest" as const,
          version: "1.2.4",
          expectedFeedUrls: [] as readonly ElectronUpdater.ElectronUpdaterFeedUrl[],
          expectedChecks: 1,
          expectedPage: "https://updates.example.com/v1.2.4/",
        },
        {
          label: "default nightly feed",
          appUpdateYml: "provider: generic\nurl: https://download.berserkapi.com\n",
          savedChannel: "nightly" as const,
          version: "1.2.4-nightly.20261028.1",
          expectedFeedUrls: [
            {
              provider: "generic",
              url: "https://github.com/kwannz/N9/releases/latest/download",
            },
          ] as readonly ElectronUpdater.ElectronUpdaterFeedUrl[],
          expectedChecks: 1,
          expectedPage: "https://github.com/kwannz/N9/releases/tag/v1.2.4-nightly.20261028.1",
        },
        {
          label: "default stable feed",
          appUpdateYml: "provider: generic\nurl: https://github.com/kwannz/N9/releases\n",
          savedChannel: "latest" as const,
          version: "1.2.4",
          expectedFeedUrls: [
            { provider: "generic", url: "https://download.berserkapi.com" },
            {
              provider: "generic",
              url: "https://github.com/kwannz/N9/releases/latest/download",
            },
          ] as readonly ElectronUpdater.ElectronUpdaterFeedUrl[],
          expectedChecks: 2,
          expectedPage: "https://github.com/kwannz/N9/releases/tag/v1.2.4",
        },
      ] as const;

      for (const scenario of scenarios) {
        const harness = makeHarness({
          env: { N9CODE_DESKTOP_MOCK_UPDATES: "false" },
          savedChannel: scenario.savedChannel,
          appVersion: scenario.savedChannel === "nightly" ? "1.2.3-nightly.20261020.1" : "1.2.3",
          cannotReplaceApp: true,
          checkForUpdates: Effect.fail(
            new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
              channel: scenario.savedChannel,
              cause: new Error("upstream failed"),
            }),
          ),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            yield* updates.check("menu");
            assert.deepEqual(harness.feedUrls(), [...scenario.expectedFeedUrls], scenario.label);
            assert.equal(harness.checkCount(), scenario.expectedChecks, scenario.label);
            harness.emit("update-available", { version: scenario.version });
            yield* flushCallbacks;
            yield* updates.download;
            assert.deepEqual(harness.openedUrls, [scenario.expectedPage], scenario.label);
          }),
        ).pipe(
          Effect.provide(
            Layer.merge(TestClock.layer(), makeFeedLayer(harness, scenario.appUpdateYml)),
          ),
        );
      }
    }),
  );

  it.effect("property: mirror fallback occurs iff default feed + latest channel", () =>
    Effect.forEach(
      fc.sample(
        fc.record({
          feedKind: fc.constantFrom("mirror" as const, "github" as const, "custom" as const),
          channel: fc.constantFrom("latest" as const, "nightly" as const),
          mirrorFails: fc.boolean(),
        }),
        { numRuns: 24 },
      ),
      ({ feedKind, channel, mirrorFails }) => {
        const appUpdateYml =
          feedKind === "mirror"
            ? "provider: generic\nurl: https://download.berserkapi.com\n"
            : feedKind === "github"
              ? "provider: generic\nurl: https://github.com/kwannz/N9/releases/latest/download\n"
              : "provider: generic\nurl: https://releases.example.com\n";
        let calls = 0;
        const harness = makeHarness({
          env: { N9CODE_DESKTOP_MOCK_UPDATES: "false" },
          savedChannel: channel,
          appVersion: channel === "nightly" ? "1.2.3-nightly.20261020.1" : "1.2.3",
          checkForUpdates: Effect.suspend(() => {
            calls += 1;
            return mirrorFails && calls === 1
              ? Effect.fail(
                  new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
                    channel,
                    cause: new Error("primary failed"),
                  }),
                )
              : Effect.void;
          }),
        });
        const shouldFallback = feedKind !== "custom" && channel === "latest" && mirrorFails;
        return Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            yield* updates.check("menu");
            assert.equal(
              harness.checkCount(),
              shouldFallback ? 2 : 1,
              JSON.stringify({ feedKind, channel, mirrorFails }),
            );
            assert.equal(
              harness.feedUrls().length,
              feedKind === "custom" ? 0 : shouldFallback ? 2 : 1,
              JSON.stringify({ feedKind, channel, mirrorFails }),
            );
          }),
        ).pipe(
          Effect.provide(Layer.merge(TestClock.layer(), makeFeedLayer(harness, appUpdateYml))),
        );
      },
    ),
  );

  it.effect(
    "resets back to R2 mirror on subsequent checks and opens GitHub manual download after fallback",
    () =>
      Effect.gen(function* () {
        let checkAttempt = 0;
        const harness: ReturnType<typeof makeHarness> = makeHarness({
          env: { N9CODE_DESKTOP_MOCK_UPDATES: "false" },
          cannotReplaceApp: true,
          checkForUpdates: Effect.suspend(() => {
            checkAttempt += 1;
            if (checkAttempt === 1) {
              return Effect.fail(
                new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
                  channel: "latest",
                  cause: new Error("R2 offline"),
                }),
              );
            }
            return Effect.sync(() => harness.emit("update-available", { version: "1.2.4" }));
          }),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            yield* updates.check("menu");
            yield* flushCallbacks;
            yield* updates.download;
            assert.deepEqual(harness.openedUrls, [
              "https://github.com/kwannz/N9/releases/tag/v1.2.4",
            ]);

            yield* updates.check("menu");
            yield* flushCallbacks;
            yield* updates.download;
            assert.deepEqual(harness.openedUrls, [
              "https://github.com/kwannz/N9/releases/tag/v1.2.4",
              "https://download.berserkapi.com/v1.2.4/",
            ]);
            assert.deepEqual(harness.feedUrls(), [
              { provider: "generic", url: "https://download.berserkapi.com" },
              {
                provider: "generic",
                url: "https://github.com/kwannz/N9/releases/latest/download",
              },
              { provider: "generic", url: "https://download.berserkapi.com" },
            ]);
          }),
        ).pipe(
          Effect.provide(
            Layer.merge(
              TestClock.layer(),
              makeFeedLayer(harness, "provider: generic\nurl: https://download.berserkapi.com\n"),
            ),
          ),
        );
      }),
  );
});
