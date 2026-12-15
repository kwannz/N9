import * as NodeOS from "node:os";

import type { ProviderInstanceEnvironment } from "@t4tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as fc from "fast-check";

import {
  claudeCustomEndpointKeySuffixes,
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  resolveClaudeHomePath,
} from "./ClaudeHome.ts";

it.layer(NodeServices.layer)("ClaudeHome", (it) => {
  describe("Claude home resolution", () => {
    it.effect("resolves configured Claude HOME and stamps continuation/cache keys with it", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homePath = "~/.claude-work";
        const resolved = path.resolve(NodeOS.homedir(), ".claude-work");

        expect(yield* resolveClaudeHomePath({ homePath })).toBe(resolved);
        expect((yield* makeClaudeEnvironment({ homePath })).CLAUDE_CONFIG_DIR).toBe(resolved);
        expect(yield* makeClaudeContinuationGroupKey({ homePath })).toBe(`claude:home:${resolved}`);
        expect(yield* makeClaudeCapabilitiesCacheKey({ binaryPath: "claude", homePath })).toBe(
          `claude\0${resolved}\0`,
        );
      }),
    );

    it.effect("uses inherited CLAUDE_CONFIG_DIR when homePath is empty", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const inherited = path.resolve("/tmp/claude-inherited");
        const environment = { CLAUDE_CONFIG_DIR: inherited };

        expect(yield* resolveClaudeHomePath({ homePath: "" }, environment)).toBe(inherited);
        expect(yield* makeClaudeContinuationGroupKey({ homePath: "" }, environment)).toBe(
          `claude:home:${inherited}`,
        );

        const explicit = path.resolve(NodeOS.homedir(), ".claude-work");
        expect(yield* resolveClaudeHomePath({ homePath: "~/.claude-work" }, environment)).toBe(
          explicit,
        );
      }),
    );
  });

  it.effect(
    "drops the launching Claude session and Electron's run-as-Node flag, and labels processes t4-code unless overridden, without reading settings while turned off",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t4-claude-home-" });
        const host = {
          CLAUDE_CODE_ENTRYPOINT: "claude-desktop",
          CLAUDECODE: "1",
          CLAUDE_CODE_SESSION_ID: "host-session",
          CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/host-claude.sock",
          CLAUDE_EFFORT: "high",
          ELECTRON_RUN_AS_NODE: "1",
          KEEP: "1",
        };
        const instance = [
          { name: "CLAUDE_CODE_ENTRYPOINT", value: "instance", sensitive: false },
          { name: "CLAUDE_EFFORT", value: "low", sensitive: false },
        ];

        expect(
          yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, undefined, host),
        ).toEqual({
          CLAUDE_CODE_ENTRYPOINT: "t4-code",
          KEEP: "1",
        });
        expect(
          yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, instance, host),
        ).toEqual({
          CLAUDE_CODE_ENTRYPOINT: "instance",
          CLAUDE_EFFORT: "low",
          KEEP: "1",
        });

        yield* fileSystem.writeFileString(
          path.join(homePath, "settings.json"),
          JSON.stringify({ env: { CLAUDE_CODE_ENTRYPOINT: "custom" } }),
        );
        expect(
          (yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, instance, host))
            .CLAUDE_CODE_ENTRYPOINT,
        ).toBe("custom");
        expect(
          (yield* mergeClaudeProcessEnvironment({ homePath, enabled: false }, instance, host))
            .CLAUDE_CODE_ENTRYPOINT,
        ).toBe("instance");
      }),
  );

  describe("Claude endpoint isolation", () => {
    it.effect(
      "appends normalized custom endpoint origin to continuation and capabilities keys",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const homePath = path.resolve("/tmp/t4-claude-home-custom-endpoint");
          const environment = {
            ANTHROPIC_BASE_URL: "  HTTPS://API.DEEPSEEK.COM:443/anthropic/v1  ",
            ANTHROPIC_MODEL: "deepseek-flash[1m]",
            ANTHROPIC_AUTH_TOKEN: "test-token",
          };
          expect(yield* makeClaudeContinuationGroupKey({ homePath }, environment)).toBe(
            `claude:home:${homePath}:endpoint:https://api.deepseek.com`,
          );
          const cacheKey = yield* makeClaudeCapabilitiesCacheKey(
            { binaryPath: "claude", homePath },
            "/workspace",
            environment,
          );
          expect(cacheKey).toContain(
            `claude\0${homePath}\0/workspace:endpoint:https://api.deepseek.com:model:deepseek-flash[1m]:auth:`,
          );
          expect(cacheKey).not.toContain("test-token");
        }),
    );

    it.effect("keeps first-party and unset endpoints on the exact legacy key format", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homePath = path.resolve("/tmp/t4-claude-home-first-party");
        const environment = {
          ANTHROPIC_BASE_URL: "https://api.anthropic.com/v1",
          ANTHROPIC_MODEL: "claude-opus-5-5",
          ANTHROPIC_AUTH_TOKEN: "test-token",
        };
        expect(yield* makeClaudeContinuationGroupKey({ homePath }, environment)).toBe(
          `claude:home:${homePath}`,
        );
        expect(
          yield* makeClaudeCapabilitiesCacheKey(
            { binaryPath: "claude", homePath },
            "/workspace",
            environment,
          ),
        ).toBe(`claude\0${homePath}\0/workspace`);
        expect(yield* makeClaudeContinuationGroupKey({ homePath }, {})).toBe(
          `claude:home:${homePath}`,
        );
      }),
    );

    it.effect("keeps endpoint suffix isolation stable for arbitrary credentials and hosts", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homePath = path.resolve("/tmp/t4-claude-home-endpoint-property");
        expect(
          yield* makeClaudeContinuationGroupKey(
            { homePath },
            { ANTHROPIC_BASE_URL: "https://first.example.test/anthropic" },
          ),
        ).not.toBe(
          yield* makeClaudeContinuationGroupKey(
            { homePath },
            { ANTHROPIC_BASE_URL: "https://second.example.test/anthropic" },
          ),
        );
        const baseUrlArb = fc.constantFrom(
          "https://api.deepseek.com/anthropic",
          "https://API.DEEPSEEK.COM:443/anthropic/v1/",
          "https://gateway.example.test/anthropic",
          "http://127.0.0.1:8080/v1",
          "https://api.anthropic.com",
          "https://api.anthropic.com/v1",
          "",
          "not-a-url",
          undefined,
        );
        const tokenArb = fc.oneof(
          fc.constant(undefined),
          fc.stringMatching(/^token-[a-z0-9]{4,12}$/u).map((token) => `synthetic-${token}`),
        );
        const modelArb = fc.oneof(
          fc.constant(undefined),
          fc.constantFrom("deepseek-flash[1m]", "deepseek-flash", "deepseek-v4-pro"),
        );
        yield* Effect.sync(() => {
          fc.assert(
            fc.property(baseUrlArb, tokenArb, modelArb, (baseUrl, token, model) => {
              const environment: NodeJS.ProcessEnv = {
                ...(baseUrl === undefined ? {} : { ANTHROPIC_BASE_URL: baseUrl }),
                ...(token === undefined ? {} : { ANTHROPIC_AUTH_TOKEN: token }),
                ...(model === undefined ? {} : { ANTHROPIC_MODEL: model }),
              };
              const parsed = baseUrl === undefined ? null : URL.parse(baseUrl.trim());
              const expectedOrigin =
                parsed !== null &&
                (parsed.protocol === "http:" || parsed.protocol === "https:") &&
                parsed.hostname !== "" &&
                parsed.hostname !== "api.anthropic.com"
                  ? parsed.origin.toLowerCase()
                  : undefined;
              const suffixes = claudeCustomEndpointKeySuffixes(environment);
              if (expectedOrigin === undefined) {
                expect(suffixes).toEqual({ continuation: "", capabilities: "" });
                return;
              }
              expect(suffixes.continuation).toBe(`:endpoint:${expectedOrigin}`);
              const capabilityPrefix = `:endpoint:${expectedOrigin}:model:${model ?? ""}:auth:`;
              expect(suffixes.capabilities.startsWith(capabilityPrefix)).toBe(true);
              const authHash = suffixes.capabilities.slice(capabilityPrefix.length);
              if (token === undefined) {
                expect(authHash).toBe("none");
              } else {
                expect(authHash).toMatch(/^[a-f0-9]{16}$/u);
                expect(suffixes.capabilities).not.toContain(token);
              }
              expect(suffixes).toEqual(claudeCustomEndpointKeySuffixes(environment));
            }),
            { numRuns: 250 },
          );
        });
      }),
    );
  });

  describe("Claude process environment credential isolation", () => {
    const instanceVariable = (
      name: string,
      value: string,
    ): ProviderInstanceEnvironment[number] => ({
      name,
      value,
      sensitive: false,
    });
    const mergeEnvironment = (
      instanceEnvironment: ProviderInstanceEnvironment | undefined,
      hostEnvironment: NodeJS.ProcessEnv,
    ) =>
      mergeClaudeProcessEnvironment(
        { homePath: "", enabled: false },
        instanceEnvironment,
        hostEnvironment,
      );

    it.effect(
      "drops inherited Anthropic API keys for a custom endpoint with an instance auth token",
      () =>
        Effect.gen(function* () {
          const environment = yield* mergeEnvironment(
            [
              instanceVariable("ANTHROPIC_BASE_URL", "https://gateway.example.test/anthropic"),
              instanceVariable("ANTHROPIC_AUTH_TOKEN", "instance-token"),
            ],
            {
              ANTHROPIC_API_KEY: "host-key",
              anthropic_api_key: "host-lower-key",
              KEEP: "1",
            },
          );
          expect(environment).toEqual({
            ANTHROPIC_BASE_URL: "https://gateway.example.test/anthropic",
            ANTHROPIC_AUTH_TOKEN: "instance-token",
            CLAUDE_CODE_ENTRYPOINT: "t4-code",
            KEEP: "1",
          });
        }),
    );

    it.effect(
      "keeps inherited API keys for first-party, invalid, blank-token, or explicit-key instances",
      () =>
        Effect.gen(function* () {
          const host = { ANTHROPIC_API_KEY: "host-key", KEEP: "1" };
          for (const baseUrl of [
            "https://api.anthropic.com/v1",
            "not-a-url",
            "",
            "  https://api.anthropic.com  ",
          ]) {
            const environment = yield* mergeEnvironment(
              [
                instanceVariable("ANTHROPIC_BASE_URL", baseUrl),
                instanceVariable("ANTHROPIC_AUTH_TOKEN", "instance-token"),
              ],
              host,
            );
            expect(environment.ANTHROPIC_API_KEY).toBe("host-key");
          }
          for (const tokenEntries of [
            [] as ProviderInstanceEnvironment,
            [instanceVariable("ANTHROPIC_AUTH_TOKEN", "   ")],
            [
              instanceVariable("ANTHROPIC_AUTH_TOKEN", "instance-token"),
              instanceVariable("ANTHROPIC_AUTH_TOKEN", "  "),
            ],
          ]) {
            const environment = yield* mergeEnvironment(
              [
                instanceVariable("ANTHROPIC_BASE_URL", "https://gateway.example.test/anthropic"),
                ...tokenEntries,
              ],
              host,
            );
            expect(environment.ANTHROPIC_API_KEY).toBe("host-key");
          }
          const explicit = yield* mergeEnvironment(
            [
              instanceVariable("ANTHROPIC_BASE_URL", "https://gateway.example.test/anthropic"),
              instanceVariable("ANTHROPIC_AUTH_TOKEN", "instance-token"),
              instanceVariable("ANTHROPIC_API_KEY", "instance-key"),
            ],
            host,
          );
          expect(explicit.ANTHROPIC_API_KEY).toBe("instance-key");
          const lastWins = yield* mergeEnvironment(
            [
              instanceVariable("ANTHROPIC_BASE_URL", "https://api.anthropic.com"),
              instanceVariable("ANTHROPIC_BASE_URL", "https://gateway.example.test/anthropic"),
              instanceVariable("ANTHROPIC_AUTH_TOKEN", "  "),
              instanceVariable("ANTHROPIC_AUTH_TOKEN", "instance-token"),
            ],
            host,
          );
          expect(lastWins.ANTHROPIC_API_KEY).toBeUndefined();
        }),
    );

    it.effect(
      "keeps endpoint credential isolation across arbitrary instance and host combinations",
      () =>
        Effect.gen(function* () {
          const tokenArb = fc.option(fc.constantFrom("tok-a", "tok-b", "", "   "), {
            nil: undefined,
          });
          const baseUrlArb = fc.option(
            fc.constantFrom(
              "https://api.deepseek.com/anthropic",
              "https://gateway.example.test/anthropic",
              "http://127.0.0.1:8080/v1",
              "https://api.anthropic.com/v1",
              "not-a-url",
              "   ",
            ),
            { nil: undefined },
          );
          const apiKeyArb = fc.option(fc.constantFrom("instance-key", "", "   "), {
            nil: undefined,
          });
          const hostKeyArb = fc.constantFrom("host-key", "host-other-key");
          const buildEntries = (
            token: string | undefined,
            baseUrl: string | undefined,
            apiKey: string | undefined,
            duplicate: boolean,
          ): ProviderInstanceEnvironment => {
            const entries: Array<ProviderInstanceEnvironment[number]> = [];
            if (duplicate) {
              entries.push(
                instanceVariable("ANTHROPIC_AUTH_TOKEN", "stale-token"),
                instanceVariable("ANTHROPIC_BASE_URL", "https://api.anthropic.com/stale"),
              );
            }
            if (token !== undefined) entries.push(instanceVariable("ANTHROPIC_AUTH_TOKEN", token));
            if (baseUrl !== undefined) {
              entries.push(instanceVariable("ANTHROPIC_BASE_URL", baseUrl));
            }
            if (apiKey !== undefined) entries.push(instanceVariable("ANTHROPIC_API_KEY", apiKey));
            entries.push(instanceVariable("KEEP_INSTANCE", "1"));
            return entries;
          };
          const customEndpoint = (baseUrl: string | undefined): boolean => {
            if (baseUrl === undefined) return false;
            const parsed = URL.parse(baseUrl.trim());
            return (
              parsed !== null &&
              (parsed.protocol === "http:" || parsed.protocol === "https:") &&
              parsed.hostname !== "" &&
              parsed.hostname !== "api.anthropic.com"
            );
          };
          // oxlint-disable-next-line t4code/no-manual-effect-runtime-in-tests -- fast-check 异步属性回调需要复用当前测试的服务上下文。
          const runPromise = Effect.runPromiseWith(
            yield* Effect.context<FileSystem.FileSystem | Path.Path>(),
          );
          yield* Effect.promise(() =>
            fc.assert(
              fc.asyncProperty(
                tokenArb,
                baseUrlArb,
                apiKeyArb,
                hostKeyArb,
                fc.boolean(),
                async (token, baseUrl, apiKey, hostKey, duplicate) => {
                  const instance = buildEntries(token, baseUrl, apiKey, duplicate);
                  const merged = await runPromise(
                    mergeClaudeProcessEnvironment({ homePath: "", enabled: false }, instance, {
                      ANTHROPIC_API_KEY: hostKey,
                      anthropic_api_key: `lower-${hostKey}`,
                      KEEP_HOST: "1",
                    }),
                  );
                  const lastEntry = (name: string) =>
                    instance.findLast((entry) => entry.name.toUpperCase() === name);
                  const tokenEntry = lastEntry("ANTHROPIC_AUTH_TOKEN");
                  const baseEntry = lastEntry("ANTHROPIC_BASE_URL");
                  const apiKeyEntry = lastEntry("ANTHROPIC_API_KEY");
                  const tokenValue =
                    typeof tokenEntry?.value === "string" ? tokenEntry.value : undefined;
                  const baseUrlValue =
                    typeof baseEntry?.value === "string" ? baseEntry.value : undefined;
                  const cleanup =
                    tokenValue !== undefined &&
                    tokenValue.trim().length > 0 &&
                    customEndpoint(baseUrlValue) &&
                    apiKeyEntry === undefined;
                  if (cleanup) {
                    expect(merged.ANTHROPIC_API_KEY).toBeUndefined();
                    expect(merged.anthropic_api_key).toBeUndefined();
                    expect(merged.ANTHROPIC_AUTH_TOKEN).toBe(tokenValue);
                    expect(merged.ANTHROPIC_BASE_URL).toBe(baseUrlValue);
                  } else if (apiKeyEntry === undefined) {
                    expect(merged.ANTHROPIC_API_KEY).toBe(hostKey);
                  } else {
                    expect(merged.ANTHROPIC_API_KEY).toBe(apiKeyEntry.value);
                  }
                  expect(merged.KEEP_INSTANCE).toBe("1");
                  expect(merged.KEEP_HOST).toBe("1");
                },
              ),
              { numRuns: 250 },
            ),
          );
        }),
    );
  });
});
