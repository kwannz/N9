import { assert, it } from "@effect/vitest";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeCodexSkillsProbe, probeCodexCliVersion } from "./CodexProvider.ts";
import { cleanProviderChildEnvironment } from "./ProviderChildEnvironment.ts";

function effectiveChildEnvironment(spawn: {
  readonly env?: unknown;
  readonly extendEnv: boolean | undefined;
}): NodeJS.ProcessEnv {
  if (spawn.extendEnv !== true) return (spawn.env as NodeJS.ProcessEnv | undefined) ?? {};
  return { ...process.env, ...(spawn.env as NodeJS.ProcessEnv | undefined) };
}

function makeVersionSpawner() {
  const spawns: Array<{
    readonly env: unknown;
    readonly extendEnv: boolean | undefined;
  }> = [];
  const spawner = ChildProcessSpawner.make((command) => {
    if (command._tag === "StandardCommand") {
      spawns.push({
        env: command.options.env,
        extendEnv: command.options.extendEnv,
      });
    }
    const code = ChildProcessSpawner.ExitCode(0);
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(900_000_100),
        exitCode: Effect.succeed(code),
        exitStatus: Effect.succeed({ _tag: "Exited", code } as const),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode("codex-cli 0.156.1\n")),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
  return { spawns, spawner };
}

function makeSkillsSpawner() {
  const helpers: Array<{
    readonly environment: unknown;
    readonly extendEnv: boolean | undefined;
  }> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const output = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const crash = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(1)).pipe(
        Effect.andThen(Queue.end(output)),
        Effect.asVoid,
      );
      const commandOptions = command._tag === "StandardCommand" ? command.options : undefined;
      helpers.push({
        environment: commandOptions?.env,
        extendEnv: commandOptions?.extendEnv,
      });
      const respond = (id: unknown, result: unknown) =>
        Queue.offer(output, new TextEncoder().encode(`${JSON.stringify({ id, result })}\n`));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(900_000_200 + helpers.length),
        exitCode: Deferred.await(exited),
        exitStatus: Effect.map(Deferred.await(exited), (code) => ({ _tag: "Exited", code })),
        isRunning: Effect.map(Deferred.isDone(exited), (done) => !done),
        kill: () => crash,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: string | Uint8Array) =>
          Effect.forEach(
            (typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
              .split("\n")
              .filter(Boolean),
            (line) => {
              const frame = JSON.parse(line) as {
                readonly id?: number;
                readonly method: string;
                readonly params?: { readonly cwds: ReadonlyArray<string> };
              };
              if (frame.id === undefined) return Effect.void;
              if (frame.method === "initialize") {
                return respond(frame.id, {
                  codexHome: "/codex-home",
                  platformFamily: "unix",
                  platformOs: "linux",
                  userAgent: "codex/0.0.0",
                });
              }
              return respond(frame.id, {
                data: (frame.params?.cwds ?? []).map((cwd) => ({
                  cwd,
                  errors: [],
                  skills: [
                    {
                      name: `skill-in-${cwd}`,
                      path: `${cwd}/SKILL.md`,
                      enabled: true,
                      description: "",
                      scope: "repo",
                    },
                  ],
                })),
              });
            },
            { discard: true },
          ),
        ),
        stdout: Stream.fromQueue(output),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { helpers, spawner };
}

it("strips ambient Codex override keys and AppImage variables while keeping system keys", () => {
  const cleaned = cleanProviderChildEnvironment(
    {
      PATH: "/custom/bin",
      HOME: "/home/ada",
      USERPROFILE: "C:\\Users\\ada",
      TMPDIR: "/tmp/ada",
      SystemRoot: "C:\\Windows",
      APPIMAGE: "/home/ada/N9.AppImage",
      APPDIR: "/tmp/.mount_N9",
      OPENAI_API_KEY: "ambient-key",
      OPENAI_BASE_URL: "https://ambient.example.test/v1",
      ACCESS_TOKEN: "ambient-token",
      N9CODE_CODEX_LAUNCH_ARGS: "--config model_provider=ambient",
      T4CODE_CODEX_LAUNCH_ARGS: "--config model_provider=legacy",
      KEEP_ME: "yes",
    },
    { EXTRA_VAR: "1", OPENAI_API_KEY: "override-ambient-key" },
  );
  assert.notProperty(cleaned, "OPENAI_API_KEY");
  assert.notProperty(cleaned, "OPENAI_BASE_URL");
  assert.notProperty(cleaned, "ACCESS_TOKEN");
  assert.notProperty(cleaned, "N9CODE_CODEX_LAUNCH_ARGS");
  assert.notProperty(cleaned, "T4CODE_CODEX_LAUNCH_ARGS");
  assert.notProperty(cleaned, "APPIMAGE");
  assert.notProperty(cleaned, "APPDIR");
  assert.strictEqual(cleaned.PATH, "/custom/bin");
  assert.strictEqual(cleaned.HOME, "/home/ada");
  assert.strictEqual(cleaned.KEEP_ME, "yes");
  assert.strictEqual(cleaned.EXTRA_VAR, "1");
});

it.effect("keeps ambient process.env overrides out of Codex probe and helper children", () =>
  Effect.gen(function* () {
    const ambientEntries = {
      OPENAI_BASE_URL: "https://ambient.example.test/v1",
      OPENAI_API_KEY: "ambient-openai-key",
      ACCESS_TOKEN: "ambient-access-token",
      N9CODE_CODEX_LAUNCH_ARGS: "--config model_provider=ambient",
      T4CODE_CODEX_LAUNCH_ARGS: "--config model_provider=legacy",
    } as const;
    const original = Object.fromEntries(
      Object.keys(ambientEntries).map((name) => [
        name,
        { present: Object.hasOwn(process.env, name), value: process.env[name] },
      ]),
    );
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        for (const [name, value] of Object.entries(ambientEntries)) process.env[name] = value;
      }),
      () =>
        Effect.sync(() => {
          for (const [name, entry] of Object.entries(original)) {
            if (entry.present) process.env[name] = entry.value;
            else delete process.env[name];
          }
        }),
    );

    const runtimeEnvironment: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      CODEX_HOME: "/managed/codex-home",
      MISE_OFFLINE: "1",
    };
    const { spawns: versionSpawns, spawner: versionSpawner } = makeVersionSpawner();
    const version = yield* probeCodexCliVersion({
      binaryPath: "codex",
      homePath: "/managed/codex-home",
      cwd: "/tmp",
      environment: runtimeEnvironment,
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, versionSpawner));
    assert.strictEqual(version, "0.156.1");
    assert.strictEqual(versionSpawns.length, 1);
    assert.strictEqual(versionSpawns[0]!.extendEnv, false);
    const versionEnv = effectiveChildEnvironment(versionSpawns[0]!);
    for (const name of Object.keys(ambientEntries)) {
      assert.notProperty(versionEnv, name);
    }
    assert.strictEqual(versionEnv.CODEX_HOME, "/managed/codex-home");

    const { helpers, spawner: helperSpawner } = makeSkillsSpawner();
    const providerScope = yield* Scope.make();
    const probe = yield* makeCodexSkillsProbe().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, helperSpawner),
      Scope.provide(providerScope),
    );
    const skills = yield* probe({
      binaryPath: "codex",
      homePath: "/managed/codex-home",
      cwd: "/workspace",
      environment: runtimeEnvironment,
    });
    assert.deepStrictEqual(
      skills.map((skill) => skill.name),
      ["skill-in-/workspace"],
    );
    assert.strictEqual(helpers.length, 1);
    assert.strictEqual(helpers[0]!.extendEnv, false);
    const helperEnv = effectiveChildEnvironment({
      env: helpers[0]!.environment,
      extendEnv: helpers[0]!.extendEnv,
    });
    for (const name of Object.keys(ambientEntries)) {
      assert.notProperty(helperEnv, name);
    }
    assert.strictEqual(helperEnv.CODEX_HOME, "/managed/codex-home");
    yield* Scope.close(providerScope, Exit.void);

    const hostEnvironment: NodeJS.ProcessEnv = {
      PATH: "/host/bin",
      HOME: "/host/home",
      USERPROFILE: "C:\\Users\\host",
      TMPDIR: "/host/tmp",
      SystemRoot: "C:\\Windows",
    };
    const { spawns: fallbackSpawns, spawner: fallbackSpawner } = makeVersionSpawner();
    const fallbackVersion = yield* probeCodexCliVersion({
      binaryPath: "codex",
      cwd: "/tmp",
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fallbackSpawner),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
    );
    assert.strictEqual(fallbackVersion, "0.156.1");
    assert.strictEqual(fallbackSpawns.length, 1);
    assert.strictEqual(fallbackSpawns[0]!.extendEnv, false);
    const fallbackEnv = effectiveChildEnvironment(fallbackSpawns[0]!);
    for (const name of Object.keys(ambientEntries)) {
      assert.notProperty(fallbackEnv, name);
    }
    assert.strictEqual(fallbackEnv.PATH, "/host/bin");
    assert.strictEqual(fallbackEnv.HOME, "/host/home");
  }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
);
