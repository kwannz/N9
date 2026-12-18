// 职责：证明密钥在服务端的边界：下发快照不含字面量（I1），改地址后旧密钥不再可用（I2），含环境变量。
// 边界：直接测试 settingsSecrets 的纯函数与内置驱动登记表，不启动服务、不读真实设置。
// 不变量：每个内置驱动的密码字段都登记；配置与环境变量地址变更清空保留密钥，新密钥与等价地址保留。
import {
  ProviderDriverKind,
  SecretProviderId,
  ServerSettings,
  secretSettingsFields,
} from "@n9tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as fc from "fast-check";
import * as Schema from "effect/Schema";

import { BUILT_IN_DRIVERS } from "./provider/builtInDrivers.ts";
import { makeManagedProviders } from "./policy/managedProviders.ts";
import { redactServerSettingsForClient } from "./serverSettings.ts";
import {
  providerSecretDestinationFor,
  providerSecretFieldsForDriver,
  SECRET_REDACTED,
  withoutRedirectedSecrets,
} from "./settingsSecrets.ts";

const N9_DRIVER = ProviderDriverKind.make("n9");
const decodeSettings = Schema.decodeUnknownSync(ServerSettings);

const providerSecretReference = (reference: string) => ({
  provider: SecretProviderId.make("personal"),
  reference,
});

type EnvironmentVariableInput = {
  readonly name: string;
  readonly value: string | ReturnType<typeof providerSecretReference>;
  readonly sensitive: boolean;
  readonly valueRedacted?: boolean;
};

function settingsWithEnvironment(
  environment: ReadonlyArray<EnvironmentVariableInput>,
  baseUrl = "https://api.deepseek.com",
): ServerSettings {
  return decodeSettings({
    providerInstances: {
      "n9-probe": {
        driver: "n9",
        config: {
          enabled: true,
          binaryPath: "pi",
          baseUrl,
          protocol: "openai-chat",
          apiKey: "saved-key",
          customModels: ["deepseek-flash"],
        },
        environment: environment.map((variable) =>
          typeof variable.value === "string"
            ? variable
            : {
                name: variable.name,
                value: "",
                sensitive: variable.sensitive,
                ...(variable.valueRedacted === undefined
                  ? {}
                  : { valueRedacted: variable.valueRedacted }),
                secret: variable.value,
              },
        ),
      },
    },
  });
}

function environmentOf(settings: ServerSettings) {
  return (
    settings.providerInstances["n9-probe" as keyof typeof settings.providerInstances]
      ?.environment ?? []
  );
}

function settingsWithN9(apiKey: string, baseUrl: string): ServerSettings {
  return decodeSettings({
    providerInstances: {
      "n9-probe": {
        driver: "n9",
        config: {
          enabled: true,
          binaryPath: "pi",
          baseUrl,
          protocol: "openai-chat",
          apiKey,
          customModels: ["deepseek-flash"],
        },
      },
    },
  });
}

function n9Config(settings: ServerSettings): Record<string, unknown> {
  return settings.providerInstances["n9-probe" as keyof typeof settings.providerInstances]!
    .config as Record<string, unknown>;
}

describe("N9 Harness secret registration", () => {
  it.effect(
    "every built-in driver registers its secret fields and is known to managed policy",
    () =>
      Effect.sync(() => {
        for (const driver of BUILT_IN_DRIVERS) {
          const registered = providerSecretFieldsForDriver(driver.driverKind);
          const schema = driver.configSchema as unknown as Parameters<
            typeof secretSettingsFields
          >[0];
          for (const field of secretSettingsFields(schema)) {
            assert.include(registered, field);
          }
          const managed = makeManagedProviders(
            { allowedDrivers: [driver.driverKind] },
            undefined,
            "darwin",
          );
          assert.equal(managed._tag, "Valid");
        }
        assert.include(providerSecretFieldsForDriver(N9_DRIVER), "apiKey");
        assert.deepEqual(providerSecretDestinationFor(N9_DRIVER), ["apiKey", "baseUrl"]);
      }),
  );

  it.effect("I1 property: a client snapshot never contains an instance key literal", () =>
    Effect.sync(() => {
      let state = 31415926;
      const pick = <T>(items: ReadonlyArray<T>): T => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return items[state % items.length]!;
      };
      const keys = [
        "sk-alpha",
        "deepseek-key-0123456789",
        "anthropic-key-abcdef",
        "key with space",
        "key separator",
        "短密钥",
      ];
      const bases = [
        "https://api.deepseek.com",
        "https://gateway.example/v1",
        "http://127.0.0.1:9999",
      ];
      for (let i = 0; i < 200; i += 1) {
        const key = pick(keys);
        const settings = settingsWithN9(key, pick(bases));
        // Prove the fixture would catch a leak: the stored settings do contain the key.
        assert.include(JSON.stringify(settings), key);
        const redacted = redactServerSettingsForClient(settings, {
          secretReferences: pick([true, false]),
          httpUsageLimitSources: true,
        });
        const wire = JSON.stringify(redacted);
        assert.isFalse(wire.includes(key), `key leaked into the client snapshot at sample ${i}`);
        assert.include(wire, "••••••");
      }
    }),
  );

  it.effect("I2 property: changing baseUrl drops the saved key; equivalent URLs keep it", () =>
    Effect.sync(() => {
      let state = 27182818;
      const pick = <T>(items: ReadonlyArray<T>): T => {
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        return items[state % items.length]!;
      };
      const origins = [
        "https://api.deepseek.com",
        "https://api.deepseek.com/anthropic",
        "https://gateway.example/v1",
        "http://127.0.0.1:9999",
      ];
      const equivalentSuffixes = ["", "/"];
      for (let i = 0; i < 250; i += 1) {
        const savedUrl = pick(origins);
        const sameOrigin = pick([true, false]);
        const nextUrl = sameOrigin
          ? `${savedUrl}${pick(equivalentSuffixes)}`
          : pick(origins.filter((url) => url !== savedUrl));
        const current = settingsWithN9("saved-key-value", savedUrl);
        const next = settingsWithN9("••••••", nextUrl);
        const vetted = withoutRedirectedSecrets(current, next);
        const config = n9Config(vetted);
        if (sameOrigin) {
          assert.equal(config.apiKey, "••••••", `equivalent URL cleared the key: ${nextUrl}`);
        } else {
          assert.equal(config.apiKey, "", `changed URL kept the key: ${savedUrl} -> ${nextUrl}`);
          assert.isFalse(JSON.stringify(vetted).includes("saved-key-value"));
        }
      }
      // A newly typed key stays even when the address changed.
      const current = settingsWithN9("saved-key-value", origins[0]!);
      const next = settingsWithN9("newly-typed-key", origins[1]!);
      assert.equal(n9Config(withoutRedirectedSecrets(current, next)).apiKey, "newly-typed-key");
    }),
  );
});

describe("provider environment secret redirect protection", () => {
  it.effect(
    "clears retained env secrets when a URL destination changes while keeping equivalent addresses and new secrets",
    () =>
      Effect.sync(() => {
        const reference = providerSecretReference("op://Private/Token");
        const saved = settingsWithEnvironment([
          { name: "OPENAI_BASE_URL", value: "https://api.example/v1", sensitive: false },
          { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
          { name: "AUTH_TOKEN", value: reference, sensitive: true },
          { name: "LITERAL", value: "kept", sensitive: false },
        ]);
        const equivalent = settingsWithEnvironment([
          { name: "OPENAI_BASE_URL", value: "https://API.example:443/v1/", sensitive: false },
          { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
          { name: "AUTH_TOKEN", value: reference, sensitive: true },
          { name: "LITERAL", value: "kept", sensitive: false },
        ]);
        const kept = environmentOf(withoutRedirectedSecrets(saved, equivalent));
        assert.equal(kept.find((variable) => variable.name === "API_TOKEN")?.valueRedacted, true);
        assert.deepEqual(kept.find((variable) => variable.name === "AUTH_TOKEN")?.value, reference);

        const moved = settingsWithEnvironment([
          { name: "OPENAI_BASE_URL", value: "https://api.example/v2", sensitive: false },
          { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
          { name: "AUTH_TOKEN", value: reference, sensitive: true },
          { name: "LITERAL", value: "kept", sensitive: false },
        ]);
        const cleared = environmentOf(withoutRedirectedSecrets(saved, moved));
        assert.equal(cleared.find((variable) => variable.name === "API_TOKEN")?.value, "");
        assert.equal(
          cleared.find((variable) => variable.name === "API_TOKEN")?.valueRedacted,
          false,
        );
        assert.equal(cleared.find((variable) => variable.name === "AUTH_TOKEN")?.value, "");
        assert.equal(
          cleared.find((variable) => variable.name === "AUTH_TOKEN")?.valueRedacted,
          false,
        );
        assert.equal(cleared.find((variable) => variable.name === "LITERAL")?.value, "kept");

        const fresh = settingsWithEnvironment([
          { name: "OPENAI_BASE_URL", value: "https://api.example/v2", sensitive: false },
          { name: "API_TOKEN", value: "new-key", sensitive: true },
          {
            name: "AUTH_TOKEN",
            value: providerSecretReference("op://Private/New"),
            sensitive: true,
          },
        ]);
        const freshEnv = environmentOf(withoutRedirectedSecrets(saved, fresh));
        assert.equal(freshEnv.find((variable) => variable.name === "API_TOKEN")?.value, "new-key");
        assert.deepEqual(
          freshEnv.find((variable) => variable.name === "AUTH_TOKEN")?.value,
          providerSecretReference("op://Private/New"),
        );

        const marker = settingsWithEnvironment([
          { name: "OPENAI_BASE_URL", value: "https://api.example/v2", sensitive: false },
          { name: "API_TOKEN", value: SECRET_REDACTED, sensitive: true },
        ]);
        assert.equal(
          environmentOf(withoutRedirectedSecrets(saved, marker)).find(
            (variable) => variable.name === "API_TOKEN",
          )?.value,
          "",
        );

        // Expo hosts have no URL field, so their saved token is not a redirect candidate.
        const eas = (accessToken: string) =>
          decodeSettings({
            easDeviceHosts: [
              {
                kind: "eas",
                id: "eas",
                label: "Expo Simulators",
                accessToken,
                maxSessionMinutes: 30,
                idleMinutes: 10,
                maxConcurrentSessions: 2,
              },
            ],
          });
        assert.equal(
          withoutRedirectedSecrets(eas("saved"), eas(SECRET_REDACTED)).easDeviceHosts[0]
            ?.accessToken,
          SECRET_REDACTED,
        );
      }),
  );

  it.effect(
    "matches URL env names case-insensitively, treats added or removed URLs as redirected, and uses last-wins duplicates",
    () =>
      Effect.sync(() => {
        const names = [
          "BASE_URL",
          "API_BASE",
          "ENDPOINT",
          "URL",
          "CUSTOM_BASE_URL",
          "x_api_base",
          "SERVICE_ENDPOINT",
          "base_url",
        ];
        for (const name of names) {
          const current = settingsWithEnvironment([
            { name, value: "https://one.example", sensitive: false },
            { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
          ]);
          const same = settingsWithEnvironment([
            { name, value: "https://one.example/", sensitive: false },
            { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
          ]);
          assert.equal(
            environmentOf(withoutRedirectedSecrets(current, same)).find(
              (variable) => variable.name === "API_TOKEN",
            )?.valueRedacted,
            true,
            name,
          );
          const changed = settingsWithEnvironment([
            { name, value: "https://two.example", sensitive: false },
            { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
          ]);
          const cleared = environmentOf(withoutRedirectedSecrets(current, changed)).find(
            (variable) => variable.name === "API_TOKEN",
          );
          assert.equal(cleared?.value, "", name);
          assert.equal(cleared?.valueRedacted, false, name);
        }

        const noUrl = settingsWithEnvironment([
          { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
        ]);
        const added = settingsWithEnvironment([
          { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
          { name: "SERVICE_URL", value: "https://two.example", sensitive: false },
        ]);
        assert.equal(
          environmentOf(withoutRedirectedSecrets(noUrl, added)).find(
            (variable) => variable.name === "API_TOKEN",
          )?.valueRedacted,
          false,
        );
        const withUrl = settingsWithEnvironment([
          { name: "SERVICE_URL", value: "https://one.example", sensitive: false },
          { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
        ]);
        assert.equal(
          environmentOf(withoutRedirectedSecrets(withUrl, noUrl)).find(
            (variable) => variable.name === "API_TOKEN",
          )?.valueRedacted,
          false,
        );

        const duplicateSame = settingsWithEnvironment([
          { name: "SERVICE_URL", value: "https://one.example", sensitive: false },
          { name: "SERVICE_URL", value: "https://two.example", sensitive: false },
          { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
        ]);
        const duplicateSameNext = settingsWithEnvironment([
          { name: "SERVICE_URL", value: "https://three.example", sensitive: false },
          { name: "SERVICE_URL", value: "https://two.example/", sensitive: false },
          { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
        ]);
        assert.equal(
          environmentOf(withoutRedirectedSecrets(duplicateSame, duplicateSameNext)).find(
            (variable) => variable.name === "API_TOKEN",
          )?.valueRedacted,
          true,
        );
        const duplicateChanged = settingsWithEnvironment([
          { name: "SERVICE_URL", value: "https://one.example", sensitive: false },
          { name: "SERVICE_URL", value: "https://three.example", sensitive: false },
          { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
        ]);
        assert.equal(
          environmentOf(withoutRedirectedSecrets(duplicateSame, duplicateChanged)).find(
            (variable) => variable.name === "API_TOKEN",
          )?.valueRedacted,
          false,
        );

        const nonUrlCurrent = settingsWithEnvironment([
          { name: "BASE_URLS", value: "https://one.example", sensitive: false },
          { name: "MYURL", value: "https://one.example", sensitive: false },
          { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
        ]);
        const nonUrlNext = settingsWithEnvironment([
          { name: "BASE_URLS", value: "https://two.example", sensitive: false },
          { name: "MYURL", value: "https://two.example", sensitive: false },
          { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
        ]);
        assert.equal(
          environmentOf(withoutRedirectedSecrets(nonUrlCurrent, nonUrlNext)).find(
            (variable) => variable.name === "API_TOKEN",
          )?.valueRedacted,
          true,
        );
      }),
  );

  it.effect(
    "property: environment URL redirects clear retained secrets and preserve new ones",
    () =>
      Effect.sync(() => {
        const urlNames = [
          "BASE_URL",
          "API_BASE",
          "ENDPOINT",
          "URL",
          "OPENAI_BASE_URL",
          "x_api_base",
          "SERVICE_ENDPOINT",
          "base_url",
        ];
        const origins = [
          "https://api.example",
          "https://api.example/v1",
          "http://127.0.0.1:8080/api",
        ];
        const reference = providerSecretReference("op://Private/Token");
        fc.assert(
          fc.property(
            fc.constantFrom(...urlNames),
            fc.constantFrom(...origins),
            fc.boolean(),
            fc.constantFrom("redacted", "reference" as const),
            fc.constantFrom("redacted", "reference", "literal", "new-reference" as const),
            (urlName, savedUrl, same, savedKind, nextKind) => {
              const nextUrl = same
                ? `${savedUrl}${savedUrl.endsWith("/") ? "" : "/"}`
                : `${savedUrl}/moved`;
              const savedVariable: EnvironmentVariableInput =
                savedKind === "redacted"
                  ? { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true }
                  : { name: "API_TOKEN", value: reference, sensitive: true };
              const nextVariable: EnvironmentVariableInput =
                nextKind === "redacted"
                  ? { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true }
                  : nextKind === "reference"
                    ? { name: "API_TOKEN", value: reference, sensitive: true }
                    : nextKind === "literal"
                      ? { name: "API_TOKEN", value: "new-key", sensitive: true }
                      : {
                          name: "API_TOKEN",
                          value: providerSecretReference("op://Private/Other"),
                          sensitive: true,
                        };
              const current = settingsWithEnvironment([
                { name: urlName, value: savedUrl, sensitive: false },
                savedVariable,
              ]);
              const next = settingsWithEnvironment([
                { name: urlName, value: nextUrl, sensitive: false },
                nextVariable,
              ]);
              const result = environmentOf(withoutRedirectedSecrets(current, next)).find(
                (variable) => variable.name === "API_TOKEN",
              )!;
              const retained =
                nextKind === "redacted" || (nextKind === "reference" && savedKind === "reference");
              if (!same && retained) {
                assert.equal(result.value, "");
                assert.equal(result.valueRedacted, false);
              } else if (nextKind === "redacted") {
                assert.equal(result.value, "");
                assert.equal(result.valueRedacted, true);
              } else if (nextKind === "reference") {
                assert.deepEqual(result.value, reference);
              } else if (nextKind === "literal") {
                assert.equal(result.value, "new-key");
              } else {
                assert.deepEqual(result.value, providerSecretReference("op://Private/Other"));
              }
            },
          ),
          { numRuns: 200 },
        );
      }),
  );
});
