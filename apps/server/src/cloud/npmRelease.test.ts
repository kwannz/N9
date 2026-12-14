// 职责：守护 ServerNpmRelease：优先解析受信 Generic Feed 的 latest-release.json，并保留 npm 兼容回退。
// 边界：测试注入 HttpClient/ProcessRunner 与临时 HOME，不访问公网或真实 npm。
// 不变量：受信校验/重定向/非法元数据必须 fail-closed；输出始终满足 ServerNpmRelease 契约。
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ServerNpmReleaseError } from "@t4tools/contracts";
import * as HostProcess from "@t4tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as NpmRelease from "./npmRelease.ts";

const version = "0.1.5-nightly.20261030.1";
const feedBaseUrl = "http://127.0.0.1:4100/t4";
const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const responseJson = (
  request: Parameters<typeof HttpClientResponse.fromWeb>[0],
  body: unknown,
  status = 200,
  finalUrl?: string,
) => {
  const response = HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify(body), { status }),
  );
  return finalUrl === undefined
    ? response
    : (Object.create(response, {
        url: { value: finalUrl },
      }) as HttpClientResponse.HttpClientResponse);
};

const feed404RegistryForbidden = HttpClient.make((request) =>
  new URL(request.url).pathname.endsWith("/latest-release.json")
    ? Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 404 })))
    : Effect.die("unexpected fallback to public npm"),
);

// A fake npm on PATH decides whether npm counts as installed.
const makeService = Effect.fnUntraced(function* (
  run: ProcessRunner.ProcessRunner["Service"]["run"],
  httpClient: HttpClient.HttpClient = feed404RegistryForbidden,
  options: { readonly npmInstalled?: boolean; readonly feedUrl?: string } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const npmBin = yield* fs.makeTempDirectoryScoped({ prefix: "t4-npm-release-" });
  for (const name of ["npm", "npm.cmd"]) {
    yield* fs.writeFileString(path.join(npmBin, name), "", { mode: 0o755 });
  }
  return yield* NpmRelease.make().pipe(
    Effect.provideService(ProcessRunner.ProcessRunner, { run }),
    Effect.provideService(HttpClient.HttpClient, httpClient),
    Effect.provideService(HostProcess.Environment, {
      PATH: (options.npmInstalled ?? true) ? npmBin : "",
      PATHEXT: ".CMD",
      T4CODE_RELEASE_BASE_URL: options.feedUrl ?? feedBaseUrl,
    }),
  );
}, Effect.provide(NodeServices.layer));

it.effect.each([
  {
    name: "flat latest-release.json",
    spec: "latest",
    feed: { version: "0.1.6", databaseMigration: 42, releasedAt: "2026-12-14T00:00:00Z" },
    expected: { version: "0.1.6", databaseMigration: 42 },
  },
  {
    name: "legacy t4code.databaseMigration shape",
    spec: "0.1.6",
    feed: { version: "0.1.6", t4code: { databaseMigration: 42 } },
    expected: { version: "0.1.6", databaseMigration: 42 },
  },
  {
    name: "nightly feed metadata",
    spec: "nightly",
    feed: { version: "0.1.6-nightly.20261214.1", databaseMigration: 42 },
    expected: { version: "0.1.6-nightly.20261214.1", databaseMigration: 42 },
  },
])("reads $name from the trusted Generic Feed without spawning npm", (fixture) =>
  Effect.gen(function* () {
    const urls: string[] = [];
    const runs: Array<ProcessRunner.ProcessRunInput> = [];
    const service = yield* makeService(
      (input) => {
        runs.push(input);
        return Effect.die("trusted feed metadata must not spawn npm");
      },
      HttpClient.make((request) => {
        urls.push(request.url);
        return Effect.succeed(responseJson(request, fixture.feed));
      }),
    );
    expect(yield* service.get({ spec: fixture.spec })).toEqual(fixture.expected);
    expect(yield* service.get({ spec: fixture.spec })).toEqual(fixture.expected);
    expect(runs).toHaveLength(0);
    expect(urls).toEqual([`${feedBaseUrl}/latest-release.json`]);
    yield* TestClock.adjust("1 minute");
    expect(yield* service.get({ spec: fixture.spec })).toEqual(fixture.expected);
    expect(urls).toHaveLength(2);
  }),
);

it.effect("returns null for a track the single-track feed does not serve", () =>
  Effect.gen(function* () {
    const runs: Array<ProcessRunner.ProcessRunInput> = [];
    const service = yield* makeService(
      (input) => {
        runs.push(input);
        return Effect.die("mismatched feed metadata must not spawn npm");
      },
      HttpClient.make((request) =>
        Effect.succeed(responseJson(request, { version: "0.1.6", databaseMigration: 42 })),
      ),
    );
    expect(yield* service.get({ spec: "nightly" })).toBeNull();
    expect(runs).toHaveLength(0);
  }),
);

it.effect.each([
  {
    spec: version,
    stdout: JSON.stringify({ version, t4code: { databaseMigration: 42 } }),
    migration: 42,
  },
  {
    spec: "nightly",
    stdout: JSON.stringify([{ version, t4code: { databaseMigration: 42 } }]),
    migration: 42,
  },
  { spec: "latest", stdout: JSON.stringify(version), migration: undefined },
])(
  "falls back to npm when the feed has no latest-release.json and retains migration metadata for $spec",
  (fixture) =>
    Effect.gen(function* () {
      const calls: ProcessRunner.ProcessRunInput[] = [];
      const service = yield* makeService((input) => {
        calls.push(input);
        return Effect.succeed(output(fixture.stdout));
      });
      const expected = {
        version,
        ...(fixture.migration === undefined ? {} : { databaseMigration: fixture.migration }),
      };
      expect(yield* service.get({ spec: fixture.spec })).toEqual(expected);
      expect(yield* service.get({ spec: fixture.spec })).toEqual(expected);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        command: expect.stringMatching(/[/\\]npm(?:\.cmd)?$/i),
        args: ["view", "--global", "--json", `t4@${fixture.spec}`, "version", "t4code"],
        maxOutputBytes: 256 * 1024,
      });
      yield* TestClock.adjust("1 minute");
      expect(yield* service.get({ spec: fixture.spec })).toEqual(expected);
      expect(calls).toHaveLength(2);
    }),
);

it.effect("treats a registry 404 as unpublished without trying another registry", () =>
  Effect.gen(function* () {
    const service = yield* makeService(() =>
      Effect.succeed(output('{"error":{"code":"E404"}}', 1)),
    );
    expect(yield* service.get({ spec: version })).toBeNull();
  }),
);

const spawnFailure = () =>
  Effect.fail(
    new ProcessRunner.ProcessSpawnError({
      command: "npm",
      argumentCount: 6,
      cause: new Error("EACCES"),
    }),
  );

it.effect.each([
  output('{"error":{"code":"E401","detail":"sensitive"}}', 1),
  "spawn failure",
] as const)("reports an unavailable lookup rather than an unpublished release: %j", (result) =>
  Effect.gen(function* () {
    const service = yield* makeService(() =>
      result === "spawn failure" ? spawnFailure() : Effect.succeed(result),
    );
    const found = yield* service.get({ spec: version }).pipe(Effect.result);
    expect(Result.isFailure(found)).toBe(true);
    if (Result.isFailure(found)) {
      expect(found.failure).toBeInstanceOf(ServerNpmReleaseError);
      expect(found.failure.message).not.toContain("sensitive");
    }
  }),
);

it.effect("fails closed on untrusted feeds, cross-origin redirects, and malformed metadata", () =>
  Effect.gen(function* () {
    const requested: string[] = [];
    const runs: Array<ProcessRunner.ProcessRunInput> = [];
    const untrusted = yield* makeService(
      (input) => {
        runs.push(input);
        return Effect.die("untrusted feed must not spawn npm");
      },
      HttpClient.make((request) => {
        requested.push(request.url);
        return Effect.die("untrusted feed URL must not be requested");
      }),
      { feedUrl: "https://evil.example/t4" },
    );
    const untrustedResult = yield* untrusted.get({ spec: "latest" }).pipe(Effect.result);
    expect(Result.isFailure(untrustedResult)).toBe(true);
    if (Result.isFailure(untrustedResult)) {
      expect(untrustedResult.failure).toBeInstanceOf(ServerNpmReleaseError);
      expect(untrustedResult.failure.reason).toContain("trusted HTTPS");
    }
    expect(requested).toEqual([]);
    expect(runs).toEqual([]);

    const redirected = yield* makeService(
      (input) => {
        runs.push(input);
        return Effect.die("redirected feed must not spawn npm");
      },
      HttpClient.make((request) =>
        Effect.succeed(
          responseJson(
            request,
            { version: "0.1.6", databaseMigration: 42 },
            200,
            "https://evil.example/latest-release.json",
          ),
        ),
      ),
    );
    const redirectedResult = yield* redirected.get({ spec: "latest" }).pipe(Effect.result);
    expect(Result.isFailure(redirectedResult)).toBe(true);
    if (Result.isFailure(redirectedResult)) {
      expect(redirectedResult.failure).toBeInstanceOf(ServerNpmReleaseError);
      expect(redirectedResult.failure.reason).toContain("untrusted host");
    }

    const malformed = yield* makeService(
      (input) => {
        runs.push(input);
        return Effect.die("malformed feed must not spawn npm");
      },
      HttpClient.make((request) =>
        Effect.succeed(responseJson(request, { version: "not-semver" })),
      ),
    );
    const malformedResult = yield* malformed.get({ spec: "latest" }).pipe(Effect.result);
    expect(Result.isFailure(malformedResult)).toBe(true);
    if (Result.isFailure(malformedResult)) {
      expect(malformedResult.failure).toBeInstanceOf(ServerNpmReleaseError);
      expect(malformedResult.failure.reason).toContain("invalid release metadata");
    }
    expect(runs).toEqual([]);
  }),
);

it.effect(
  "falls back to public npm only when npm is not installed and the feed manifest is absent",
  () =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const service = yield* makeService(
        () => Effect.die("npm is not installed"),
        HttpClient.make((request) => {
          urls.push(request.url);
          if (new URL(request.url).pathname.endsWith("/latest-release.json")) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
            );
          }
          const response = request.url.endsWith("/nightly")
            ? new Response(JSON.stringify({ version, t4code: { databaseMigration: 42 } }))
            : request.url.endsWith("/latest")
              ? new Response(new ReadableStream())
              : new Response("{}", { status: 404 });
          return Effect.succeed(HttpClientResponse.fromWeb(request, response));
        }),
        { npmInstalled: false },
      );
      expect(yield* service.get({ spec: "nightly" })).toEqual({ version, databaseMigration: 42 });
      expect(yield* service.get({ spec: "9.9.9" })).toBeNull();
      const stalled = yield* service.get({ spec: "latest" }).pipe(Effect.result, Effect.forkChild);
      yield* TestClock.adjust("15 seconds");
      expect(Result.isFailure(yield* Fiber.join(stalled))).toBe(true);
      expect(urls).toEqual([
        `${feedBaseUrl}/latest-release.json`,
        "https://registry.npmjs.org/t4/nightly",
        `${feedBaseUrl}/latest-release.json`,
        "https://registry.npmjs.org/t4/9.9.9",
        `${feedBaseUrl}/latest-release.json`,
        "https://registry.npmjs.org/t4/latest",
      ]);
    }),
);

it.effect.each(["--registry=https://example.com"])(
  "rejects invalid release specs before spawning npm or requesting the feed: %s",
  (spec) =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const service = yield* makeService(
        () => Effect.die("invalid specs must not spawn npm"),
        HttpClient.make((request) => {
          urls.push(request.url);
          return Effect.die("invalid specs must not request the feed");
        }),
      );
      expect(Result.isFailure(yield* service.get({ spec }).pipe(Effect.result))).toBe(true);
      expect(urls).toEqual([]);
    }),
);
