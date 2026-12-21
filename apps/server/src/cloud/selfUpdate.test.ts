// 职责：守护服务端远推更新状态机、策略限制、环境变量优先级、R2 回退与预检回滚行为。
// 边界：本地临时目录与 mock HttpClient/launcher；不访问公网或真实 N9 用户数据。
// 不变量：N9_RELEASE_BASE_URL 优先于 N9CODE_RELEASE_BASE_URL 且非受信 fail-closed；默认仅在非安全错误时回退 GitHub。
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ServerSelfUpdateError, type ManagedPolicyDocument } from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import {
  DEFAULT_MIRROR_RELEASE_FEED_URL,
  DEFAULT_RELEASE_FEED_URL,
} from "@n9tools/shared/cliRelease";
import { N9_HOSTED_SERVICES_ENABLED, N9_SELF_UPDATE_ENABLED } from "@n9tools/shared/personalBuild";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdate from "../desktopUpdate/DesktopAppUpdate.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";
import * as ServerSelfUpdate from "./selfUpdate.ts";

interface HarnessOptions {
  readonly mode?: "web" | "desktop";
  readonly managed?: boolean;
  readonly launcherProtocol?: 3 | typeof SERVICE_LAUNCHER_PROTOCOL;
  readonly preflight?: "ready" | "blocked";
  readonly preflightDuration?: Duration.Input;
  readonly preflightStarted?: Deferred.Deferred<void>;
  readonly beforeDownload?: Effect.Effect<void>;
  readonly httpClient?: HttpClient.HttpClient;
  readonly requestUpdate?: ServiceLauncherClient.ServiceLauncherClient["Service"]["requestUpdate"];
  readonly desktopAppUpdate?: DesktopAppUpdate.DesktopAppUpdate["Service"];
  readonly policy?: ManagedPolicyDocument;
  readonly env?: Record<string, string | undefined>;
}

const archiveBytes = new TextEncoder().encode("not really a tarball");
const releaseHttpClient = (order: string[], urls: string[], beforeDownload?: Effect.Effect<void>) =>
  HttpClient.make((request) =>
    Effect.gen(function* () {
      urls.push(request.url);
      if (request.url.endsWith("/SHA256SUMS")) {
        const digest = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", archiveBytes));
        const hex = Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
        return HttpClientResponse.fromWeb(
          request,
          new Response(`${hex}  n9-1.1.0-linux-x64.tar.gz\n`),
        );
      }
      if (beforeDownload) yield* beforeDownload;
      order.push("download");
      return HttpClientResponse.fromWeb(request, new Response(archiveBytes));
    }),
  );

const makeHarness = Effect.fn("test.make_self_update_harness")(function* (
  options: HarnessOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-self-update-test-" });
  const order: string[] = [];
  const urls: string[] = [];
  const preflightProtocols: Array<string | undefined> = [];
  const runner = ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.gen(function* () {
        if (input.command === "busctl") {
          // No user bus: the unit directory falls back to XDG_CONFIG_HOME or ~/.config.
          return {
            stdout: "",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(1),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        }
        if (input.command === "tar") {
          order.push("extract");
          const stagingDir = input.args[input.args.indexOf("-C") + 1];
          if (stagingDir === undefined) return yield* Effect.die("missing tar target");
          yield* fs.writeFileString(path.join(stagingDir, "n9"), "#!/bin/sh\n").pipe(Effect.orDie);
          return {
            stdout: "",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(0),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        }
        if (options.preflightStarted) yield* Deferred.succeed(options.preflightStarted, undefined);
        if (options.preflightDuration !== undefined) {
          // Like the real runner, fail once the caller's timeout elapses.
          const timeout = Duration.fromInputUnsafe(input.timeout ?? "60 seconds");
          const finished = yield* Effect.sleep(options.preflightDuration).pipe(
            Effect.timeoutOption(timeout),
          );
          if (finished._tag === "None") {
            return yield* new ProcessRunner.ProcessTimeoutError({
              command: input.command,
              argumentCount: input.args.length,
              timeoutMs: Duration.toMillis(timeout),
            });
          }
        }
        order.push("preflight");
        // Like a release, report back the launcher protocol the server named.
        const named = input.args[input.args.indexOf("--launcher-protocol") + 1];
        preflightProtocols.push(named);
        const result =
          options.preflight === "blocked"
            ? { status: "blocked", version: "1.1.0", reason: "local update required" }
            : { status: "ready", version: "1.1.0", launcherProtocol: Number(named) };
        return {
          stdout: JSON.stringify(result),
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }),
  });
  const managed = options.managed ?? true;
  const launcher = ServiceLauncherClient.ServiceLauncherClient.of({
    managed,
    protocol: managed ? (options.launcherProtocol ?? SERVICE_LAUNCHER_PROTOCOL) : undefined,
    requestUpdate:
      options.requestUpdate ??
      (() =>
        Effect.sync(() => {
          order.push("accept");
          return "launcher-id";
        })),
    prepareTrial: () => Effect.undefined,
  });
  const config = yield* ServerConfig.ServerConfig.pipe(
    Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
  );
  const selfUpdate = yield* ServerSelfUpdate.make().pipe(
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
    Effect.provideService(ServiceLauncherClient.ServiceLauncherClient, launcher),
    Effect.provideService(
      DesktopAppUpdate.DesktopAppUpdate,
      options.desktopAppUpdate ?? {
        available: false,
        run: () => Effect.die("unexpected desktop app update run"),
      },
    ),
    Effect.provideService(
      HttpClient.HttpClient,
      options.httpClient ?? releaseHttpClient(order, urls, options.beforeDownload),
    ),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.Architecture, "x64"),
    Effect.provideService(HostProcess.Environment, options.env ?? {}),
    Effect.provide(
      Layer.merge(
        ServerConfig.layer({ ...config, mode: options.mode ?? "web" }),
        ManagedPolicy.layerTest(options.policy),
      ),
    ),
  );
  return { selfUpdate, order, urls, baseDir, preflightProtocols };
});

it.layer(NodeServices.layer)("server self update", (it) => {
  it.effect.each([{ asset: "checksums", status: 504 }])(
    "reports an HTTP $status downloading $asset and allows retry",
    ({ asset, status }) =>
      Effect.gen(function* () {
        let failDownload = true;
        const downloadFailed = yield* Deferred.make<void>();
        const { selfUpdate, order, baseDir } = yield* makeHarness({
          httpClient: releaseHttpClient([], []).pipe(
            HttpClient.transform((response, request) => {
              if (!failDownload || request.url.endsWith("/SHA256SUMS") !== (asset === "checksums"))
                return response;
              Deferred.doneUnsafe(downloadFailed, Effect.void);
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  HttpClientRequest.get("https://user:password@cdn.example/private?token=secret"),
                  new Response("private response body", { status }),
                ),
              );
            }),
          ),
        });
        const failing = yield* selfUpdate
          .update({ targetVersion: "1.1.0" })
          .pipe(Effect.flip, Effect.forkScoped);
        yield* Deferred.await(downloadFailed);
        // A 5xx is retried after 2, 4, then 8 seconds per default candidate (R2, then GitHub).
        yield* TestClock.adjust("14 seconds");
        yield* TestClock.adjust("14 seconds");
        const error = yield* Fiber.join(failing);
        expect(error.reason).toBe(
          `Could not prepare N9 1.1.0 while downloading the N9 release ${asset} (HTTP ${status} from cdn.example).`,
        );
        expect(order).toEqual([]);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        expect(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions"))).toEqual([]);
        failDownload = false;
        expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
        expect(order).toEqual(["extract", "preflight", "accept"]);
      }),
  );

  // regression: #34502 a remote update never replaces the launcher, so it can be older than the server
  it.effect("names its launcher's protocol to the staged preflight, not its own", () =>
    Effect.gen(function* () {
      const { selfUpdate, preflightProtocols, baseDir } = yield* makeHarness({
        launcherProtocol: 3,
      });
      yield* TestClock.setTime(5_000);
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
      expect(preflightProtocols).toEqual(["3"]);
      // That launcher holds no lock between its servers; SSH launches wait on this marker instead.
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      expect(
        JSON.parse(
          yield* fs.readFileString(path.join(baseDir, "runtime", "desktop-update-in-progress")),
        ),
      ).toEqual({ startedAt: 5_000, expiresAt: 65_000 });
    }),
  );

  it.effect("refuses every update when the managed policy turns updates off", () =>
    Effect.gen(function* () {
      const policy: ManagedPolicyDocument = {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { updates: { mode: "off" } },
      };
      const service = yield* makeHarness({ policy });
      const desktop = yield* makeHarness({
        mode: "desktop",
        policy,
        desktopAppUpdate: {
          available: true,
          run: () => Effect.die("unexpected desktop app update run"),
          commit: () => Effect.never,
        },
      });
      for (const harness of [service, desktop]) {
        expect(
          (yield* harness.selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip)).reason,
        ).toBe("Example Corp manages N9 updates.");
      }
      expect([...service.order, ...desktop.order]).toEqual([]);
    }),
  );

  it.effect("lets a user start an update, but only to stable without nightly", () =>
    Effect.gen(function* () {
      const { selfUpdate, order, urls } = yield* makeHarness({
        policy: {
          schemaVersion: 1,
          organization: "Example Corp",
          limits: {
            updates: {
              mode: "auto",
              allowNightly: false,
              feedUrl: "https://updates.example.com/n9code/",
            },
          },
        },
      });
      expect(
        (yield* selfUpdate.update({ targetVersion: "1.2.0-nightly.20261028.1" }).pipe(Effect.flip))
          .reason,
      ).toBe("Example Corp manages N9 updates. Only stable releases can be installed.");
      expect(order).toEqual([]);
      // The mirror lists only 1.1.0's archive.
      expect((yield* selfUpdate.update({ targetVersion: "1.2.0" }).pipe(Effect.flip)).reason).toBe(
        "Example Corp's update mirror has no N9 1.2.0 for this machine.",
      );
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
      // The release comes from the policy's mirror, not GitHub.
      expect(urls.length).toBeGreaterThan(0);
      for (const url of urls)
        expect(url).toMatch(/^https:\/\/updates\.example\.com\/n9code\/v1\.[12]\.0\//);
    }),
  );

  it.effect("enables updates from a trusted loopback feed while hosted services stay off", () =>
    Effect.gen(function* () {
      const { selfUpdate, order, urls } = yield* makeHarness({
        env: { N9CODE_RELEASE_BASE_URL: "http://127.0.0.1:4100/n9" },
      });
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
      expect(order).toEqual(["download", "extract", "preflight", "accept"]);
      expect(urls.length).toBeGreaterThan(0);
      for (const url of urls) expect(url).toMatch(/^http:\/\/127\.0\.0\.1:4100\/n9\/v1\.1\.0\//);
    }),
  );

  it.effect("fails closed on an untrusted feed URL before any download", () =>
    Effect.gen(function* () {
      const requested: string[] = [];
      const { selfUpdate, order } = yield* makeHarness({
        env: { N9CODE_RELEASE_BASE_URL: "https://evil.example/n9" },
        httpClient: HttpClient.make((request) => {
          requested.push(request.url);
          return Effect.die("untrusted feed must not be requested");
        }),
      });
      const error = yield* selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip);
      expect(error.reason).toBe("The configured update feed URL is not a trusted HTTPS source.");
      expect(order).toEqual([]);
      expect(requested).toEqual([]);
    }),
  );

  it.effect(
    "prefers N9_RELEASE_BASE_URL over N9CODE_RELEASE_BASE_URL and fails closed when untrusted",
    () =>
      Effect.gen(function* () {
        const overridden = yield* makeHarness({
          env: {
            N9_RELEASE_BASE_URL: "http://127.0.0.1:4200/preferred",
            N9CODE_RELEASE_BASE_URL: "http://127.0.0.1:4100/legacy",
          },
        });
        expect((yield* overridden.selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe(
          "launcher-id",
        );
        expect(overridden.urls.length).toBeGreaterThan(0);
        for (const url of overridden.urls) {
          expect(url).toMatch(/^http:\/\/127\.0\.0\.1:4200\/preferred\/v1\.1\.0\//);
        }

        const requested: string[] = [];
        const rejected = yield* makeHarness({
          env: {
            N9_RELEASE_BASE_URL: "https://evil.example/n9",
            N9CODE_RELEASE_BASE_URL: "http://127.0.0.1:4100/legacy",
          },
          httpClient: HttpClient.make((request) => {
            requested.push(request.url);
            return Effect.die("untrusted N9_RELEASE_BASE_URL must not be requested");
          }),
        });
        const error = yield* rejected.selfUpdate
          .update({ targetVersion: "1.1.0" })
          .pipe(Effect.flip);
        expect(error.reason).toBe("The configured update feed URL is not a trusted HTTPS source.");
        expect(requested).toEqual([]);
      }),
  );

  it.effect(
    "uses R2 mirror first by default and falls back to GitHub only on non-security errors",
    () =>
      Effect.gen(function* () {
        const mirrorOrigin = new URL(DEFAULT_MIRROR_RELEASE_FEED_URL).origin;
        const githubOrigin = new URL(DEFAULT_RELEASE_FEED_URL).origin;

        const r2Ok = yield* makeHarness({});
        expect((yield* r2Ok.selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe(
          "launcher-id",
        );
        expect(r2Ok.urls).toEqual([
          `${DEFAULT_MIRROR_RELEASE_FEED_URL}/v1.1.0/SHA256SUMS`,
          `${DEFAULT_MIRROR_RELEASE_FEED_URL}/v1.1.0/n9-1.1.0-linux-x64.tar.gz`,
        ]);

        const fallbackOrder: string[] = [];
        const fallbackUrls: string[] = [];
        const r2Missing = yield* makeHarness({
          httpClient: releaseHttpClient(fallbackOrder, fallbackUrls).pipe(
            HttpClient.transform((response, request) =>
              new URL(request.url).origin === mirrorOrigin
                ? Effect.succeed(
                    HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
                  )
                : response,
            ),
          ),
        });
        expect((yield* r2Missing.selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe(
          "launcher-id",
        );
        expect(fallbackUrls.filter((url) => new URL(url).origin === githubOrigin)).toEqual([
          `${DEFAULT_RELEASE_FEED_URL}/download/v1.1.0/SHA256SUMS`,
          `${DEFAULT_RELEASE_FEED_URL}/download/v1.1.0/n9-1.1.0-linux-x64.tar.gz`,
        ]);

        const hijackUrls: string[] = [];
        const hijacked = yield* makeHarness({
          httpClient: HttpClient.make((request) => {
            hijackUrls.push(request.url);
            const response = HttpClientResponse.fromWeb(
              request,
              new Response("moved", { status: 200 }),
            );
            return Effect.succeed(
              Object.create(response, {
                url: { value: "https://evil.example/v1.1.0/SHA256SUMS" },
              }) as HttpClientResponse.HttpClientResponse,
            );
          }),
        });
        const hijackError = yield* hijacked.selfUpdate
          .update({ targetVersion: "1.1.0" })
          .pipe(Effect.flip);
        expect(hijackError.reason).toContain("untrusted redirect");
        expect(hijackUrls.every((url) => new URL(url).origin === mirrorOrigin)).toBe(true);
      }),
  );

  it.effect("fails closed when a feed response redirects to an untrusted origin", () =>
    Effect.gen(function* () {
      const { selfUpdate, order, baseDir } = yield* makeHarness({
        env: { N9CODE_RELEASE_BASE_URL: "http://127.0.0.1:4100/n9" },
        httpClient: HttpClient.make((request) => {
          const response = HttpClientResponse.fromWeb(
            request,
            new Response("moved", { status: 200 }),
          );
          return Effect.succeed(
            Object.create(response, {
              url: { value: "https://evil.example/n9/v1.1.0/SHA256SUMS" },
            }) as HttpClientResponse.HttpClientResponse,
          );
        }),
      });
      const error = yield* selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip);
      expect(error.reason).toContain("untrusted redirect");
      expect(order).toEqual([]);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      expect(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions"))).toEqual([]);
    }),
  );

  it.effect("refuses downgrade target versions before downloading", () =>
    Effect.gen(function* () {
      const { selfUpdate, order } = yield* makeHarness();
      const error = yield* selfUpdate.update({ targetVersion: "0.1.15" }).pipe(Effect.flip);
      expect(error.reason).toBe("Remote updates must select a newer server version.");
      expect(order).toEqual([]);
    }),
  );

  it.effect("leaves no published runtime or launcher request when staged preflight blocks", () =>
    Effect.gen(function* () {
      const { selfUpdate, order, baseDir } = yield* makeHarness({ preflight: "blocked" });
      const error = yield* selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip);
      expect(error.reason).toBe("local update required");
      expect(order).toEqual(["download", "extract", "preflight"]);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      expect(yield* fs.readDirectory(path.join(baseDir, "runtime", "versions"))).toEqual([]);
    }),
  );

  it.effect("hands off the desktop-managed two-phase update token to commitDesktopUpdate", () =>
    Effect.gen(function* () {
      const commits: Array<{ requestId: string; handoffAccepted: boolean }> = [];
      const { selfUpdate, order } = yield* makeHarness({
        mode: "desktop",
        desktopAppUpdate: {
          available: true,
          run: (reportProgress) =>
            reportProgress("downloading").pipe(
              Effect.andThen(reportProgress("installing")),
              Effect.as({
                targetVersion: "1.2.0",
                method: "desktop-app" as const,
                desktopUpdateToken: "prepared-request-token",
              }),
            ),
          commit: (requestId, onHandoffAccepted) =>
            Effect.gen(function* () {
              commits.push({ requestId, handoffAccepted: false });
              yield* onHandoffAccepted?.() ?? Effect.void;
              commits.push({ requestId, handoffAccepted: true });
              return yield* new ServerSelfUpdateError({ reason: "handoff-verified" });
            }),
        },
      });
      const result = yield* selfUpdate.update({ targetVersion: "1.2.0" });
      expect(result).toEqual({
        targetVersion: "1.2.0",
        method: "desktop-app",
        desktopUpdateToken: "prepared-request-token",
      });
      let handoffCalled = false;
      const commitError = yield* selfUpdate
        .commitDesktopUpdate(result.desktopUpdateToken ?? "", () =>
          Effect.sync(() => {
            handoffCalled = true;
          }),
        )
        .pipe(Effect.flip);
      expect(commitError.reason).toBe("handoff-verified");
      expect(handoffCalled).toBe(true);
      expect(commits).toEqual([
        { requestId: "prepared-request-token", handoffAccepted: false },
        { requestId: "prepared-request-token", handoffAccepted: true },
      ]);
      expect(order).toEqual([]);
    }),
  );

  it.effect("delegates desktop-managed updates to the desktop app when available", () =>
    Effect.gen(function* () {
      const stages: string[] = [];
      const { selfUpdate, order } = yield* makeHarness({
        mode: "desktop",
        desktopAppUpdate: {
          available: true,
          run: (reportProgress) =>
            reportProgress("downloading").pipe(
              Effect.andThen(reportProgress("installing")),
              Effect.as({ targetVersion: "1.2.0", method: "desktop-app" as const }),
            ),
          commit: () => Effect.never,
        },
      });
      const result = yield* selfUpdate.update({ targetVersion: "1.1.0" }, (stage) =>
        Effect.sync(() => void stages.push(stage)),
      );
      expect(result).toEqual({ targetVersion: "1.2.0", method: "desktop-app" });
      expect(stages).toEqual(["downloading", "installing"]);
      expect(order).toEqual([]);
    }),
  );

  it.effect("allows only one update at a time", () =>
    Effect.gen(function* () {
      const requested = yield* Deferred.make<void>();
      const accepted = yield* Deferred.make<string>();
      const { selfUpdate } = yield* makeHarness({
        requestUpdate: () =>
          Deferred.succeed(requested, undefined).pipe(Effect.andThen(Deferred.await(accepted))),
      });
      const first = yield* Effect.forkChild(selfUpdate.update({ targetVersion: "1.1.0" }), {
        startImmediately: true,
      });
      yield* Deferred.await(requested);
      expect((yield* selfUpdate.update({ targetVersion: "1.1.1" }).pipe(Effect.flip)).reason).toBe(
        "A server update is already in progress.",
      );
      yield* Deferred.succeed(accepted, "launcher-id");
      expect((yield* Fiber.join(first)).updateId).toBe("launcher-id");
    }),
  );

  it.effect("stages the runtime without asking the launcher to restart", () =>
    Effect.gen(function* () {
      const { selfUpdate, order } = yield* makeHarness();
      expect(yield* selfUpdate.update({ targetVersion: "1.1.0", stageOnly: true })).toEqual({
        targetVersion: "1.1.0",
        method: "boot-service",
      });
      expect(order).toEqual(["download", "extract", "preflight"]);
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" })).updateId).toBe("launcher-id");
      expect(order).toEqual(["download", "extract", "preflight", "preflight", "accept"]);
    }),
  );

  it.effect("keeps preparing after the progress stream closes", () =>
    Effect.gen(function* () {
      const releaseDownload = yield* Deferred.make<void>();
      const sawDownloading = yield* Deferred.make<void>();
      const accepted = yield* Deferred.make<void>();
      const { selfUpdate, order } = yield* makeHarness({
        beforeDownload: Deferred.await(releaseDownload),
        requestUpdate: () =>
          Effect.sync(() => {
            order.push("accept");
          }).pipe(Effect.andThen(Deferred.succeed(accepted, undefined)), Effect.as("launcher-id")),
      });

      const consumed = yield* ServerSelfUpdate.updateProgressStream(selfUpdate, {
        targetVersion: "1.1.0",
      }).pipe(
        Stream.tap((event) =>
          event.type === "progress" && event.stage === "downloading"
            ? Deferred.succeed(sawDownloading, undefined)
            : Effect.void,
        ),
        Stream.runDrain,
        Effect.forkChild,
      );

      yield* Deferred.await(sawDownloading);
      yield* Fiber.interrupt(consumed);
      expect((yield* selfUpdate.update({ targetVersion: "1.2.0" }).pipe(Effect.flip)).reason).toBe(
        "A server update is already in progress.",
      );

      yield* Deferred.succeed(releaseDownload, undefined);
      yield* Deferred.await(accepted);
      expect(order).toEqual(["download", "extract", "preflight", "accept"]);
      expect((yield* selfUpdate.update({ targetVersion: "1.1.0" }).pipe(Effect.flip)).reason).toBe(
        "A server update is already in progress.",
      );
    }),
  );
});

it("keeps hosted services off while self-update unlocks only for trusted feed URLs", () => {
  expect(N9_HOSTED_SERVICES_ENABLED).toBe(false);
  expect(N9_SELF_UPDATE_ENABLED).toBe(true);
  expect(
    ServerSelfUpdate.resolveServerSelfUpdateCapability({
      desktopManaged: true,
      launcherManaged: true,
    }),
  ).toBe("desktop-managed");
  expect(
    ServerSelfUpdate.resolveServerSelfUpdateCapability({
      desktopManaged: true,
      launcherManaged: true,
      feedUrl: "https://evil.example/n9",
    }),
  ).toBe("desktop-managed");
  expect(
    ServerSelfUpdate.resolveServerSelfUpdateCapability({
      desktopManaged: false,
      launcherManaged: true,
      feedUrl: "http://127.0.0.1:4100/n9",
    }),
  ).toBe("boot-service");
  expect(
    ServerSelfUpdate.resolveServerSelfUpdateCapability({
      desktopManaged: false,
      launcherManaged: true,
      feedUrl: "https://updates.example.com/n9",
      configuredByPolicy: true,
    }),
  ).toBe("boot-service");
  expect(
    ServerSelfUpdate.resolveServerSelfUpdateCapability({
      desktopManaged: false,
      launcherManaged: true,
      feedUrl: "https://evil.example/n9",
    }),
  ).toBeNull();
});

it.layer(NodeServices.layer)("pruning runtimes on start", (it) => {
  const staleVersion = "0.0.1";
  const otherProcesses = ProcessRunner.ProcessRunner.of({
    run: () =>
      Effect.succeed({
        stdout: "p42\nftxt\nn/bin/sh\n",
        stderr: "",
        code: ChildProcessSpawner.ExitCode(0),
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      }),
  });

  const pruneOnStart = Effect.fn("test.prune_on_start")(function* (input: {
    readonly executable: "own runtime" | "elsewhere";
    readonly managed?: boolean;
    readonly symlinkedHome?: boolean;
    readonly servicePlistStarts?: string;
    readonly servicePlistThroughLink?: boolean;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-prune-on-start-" });
    const realHome = path.join(tempDir, "home");
    const baseDir = input.symlinkedHome ? path.join(tempDir, "linked-home") : realHome;
    const versionsDir = path.join(baseDir, "runtime", "versions");
    yield* TestClock.setTime(24 * 60 * 60 * 1000);
    for (const version of [staleVersion, packageJson.version]) {
      const directory = path.join(realHome, "runtime", "versions", version);
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(path.join(directory, "n9"), "");
      const sentinel = path.join(directory, ".install-complete");
      yield* fs.writeFileString(sentinel, `${version}\n`);
      yield* fs.utimes(sentinel, 0, 0);
    }
    if (input.symlinkedHome) yield* fs.symlink(realHome, baseDir);
    const userHome = path.join(tempDir, "user");
    if (input.servicePlistStarts !== undefined) {
      const agentsDir = path.join(userHome, "Library", "LaunchAgents");
      yield* fs.makeDirectory(agentsDir, { recursive: true });
      const programHome = input.servicePlistThroughLink
        ? path.join(tempDir, "alias-home")
        : baseDir;
      if (input.servicePlistThroughLink) yield* fs.symlink(realHome, programHome);
      const program = path.join(programHome, "runtime", "versions", input.servicePlistStarts, "n9");
      yield* fs.writeFileString(
        path.join(agentsDir, "com.n9tools.n9.service.plist"),
        `<plist><dict>\n<key>ProgramArguments</key>\n<array>\n<string>${program}</string>\n<string>__service-launcher</string>\n</array>\n</dict></plist>\n`,
      );
    }
    // Like `process.execPath`, the running runtime is reported by its real path.
    const executablePath =
      input.executable === "own runtime"
        ? yield* fs.realPath(path.join(versionsDir, packageJson.version, "n9"))
        : "/usr/local/bin/node";
    const removed = yield* ServerSelfUpdate.pruneRuntimesOnStart({
      baseDir,
      managed: input.managed ?? false,
    }).pipe(
      Effect.provideService(HostProcess.ExecutablePath, executablePath),
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(HostProcess.HomeDirectory, userHome),
      Effect.provideService(ProcessRunner.ProcessRunner, otherProcesses),
    );
    return { removed, remaining: (yield* fs.readDirectory(versionsDir)).toSorted() };
  });

  // The SSH launcher runs `n9 serve` straight from the pinned runtime, with no boot service.
  it.effect("prunes for a server started from its home's pinned runtime", () =>
    Effect.gen(function* () {
      const { removed, remaining } = yield* pruneOnStart({ executable: "own runtime" });
      expect(removed).toEqual([staleVersion]);
      expect(remaining).toEqual([packageJson.version]);
    }),
  );

  it.effect("prunes for a boot-service server wherever it runs from", () =>
    Effect.gen(function* () {
      const { removed } = yield* pruneOnStart({ executable: "elsewhere", managed: true });
      expect(removed).toEqual([staleVersion]);
    }),
  );

  // In-place updates move the active version but leave the launch agent on the launcher's runtime.
  it.effect.each([{ name: "", throughLink: false }])(
    "keeps the runtime a stopped service's launch agent starts$name",
    ({ throughLink }) =>
      Effect.gen(function* () {
        const { removed, remaining } = yield* pruneOnStart({
          executable: "own runtime",
          servicePlistStarts: staleVersion,
          servicePlistThroughLink: throughLink,
        });
        expect(removed).toEqual([]);
        expect(remaining).toEqual([staleVersion, packageJson.version].toSorted());
      }),
  );

  it.effect("leaves runtimes alone for an unmanaged server started elsewhere", () =>
    Effect.gen(function* () {
      const { removed, remaining } = yield* pruneOnStart({ executable: "elsewhere" });
      expect(removed).toEqual([]);
      expect(remaining).toEqual([staleVersion, packageJson.version].toSorted());
    }),
  );
});

it("a host crosses tracks only to a release that knows its whole database", () => {
  const cross = (
    serverVersion: string,
    targetVersion: string,
    targetDatabaseMigration: number | undefined,
    databaseMigration = 72,
  ) =>
    ServerSelfUpdate.trackSwitchBlockReason({
      serverVersion,
      targetVersion,
      targetDatabaseMigration,
      databaseMigration: () => databaseMigration,
    });
  const nightly = "0.1.4-nightly.20261027.3796";

  expect(cross(nightly, "0.1.4", 72)).toBeNull();
  // Another client moved this host to a newer Nightly after the switch was planned.
  expect(cross(nightly, "0.1.4", 72, 73)).toContain("does not support yet");
  expect(cross(nightly, "0.1.4", undefined)).toContain("Cannot confirm");
  // A Stable tag can carry a migration the latest Nightly lacks.
  expect(cross("0.1.4", nightly, 72, 73)).toContain("does not support yet");
  expect(cross("0.1.3", "0.1.4", undefined)).toBeNull();
  // A database that exists but cannot be read proves nothing.
  expect(
    ServerSelfUpdate.trackSwitchBlockReason({
      serverVersion: nightly,
      targetVersion: "0.1.4",
      targetDatabaseMigration: 72,
      databaseMigration: () => undefined,
    }),
  ).toContain("Cannot confirm");
});
