// 职责：证明 T4 Harness 密钥在服务端的两条边界：下发快照不含字面量（I1），改地址后旧密钥不再可用（I2）。
// 边界：直接测试 settingsSecrets 的纯函数与内置驱动登记表，不启动服务、不读真实设置。
// 不变量：每个内置驱动的密码字段都登记；t4 的 apiKey 绑定 baseUrl；不同源地址会清空已存密钥。
import { ProviderDriverKind, ServerSettings, secretSettingsFields } from "@t4tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { BUILT_IN_DRIVERS } from "./provider/builtInDrivers.ts";
import { makeManagedProviders } from "./policy/managedProviders.ts";
import { redactServerSettingsForClient } from "./serverSettings.ts";
import {
  providerSecretDestinationFor,
  providerSecretFieldsForDriver,
  withoutRedirectedSecrets,
} from "./settingsSecrets.ts";

const T4_DRIVER = ProviderDriverKind.make("t4");
const decodeSettings = Schema.decodeUnknownSync(ServerSettings);

function settingsWithT4(apiKey: string, baseUrl: string): ServerSettings {
  return decodeSettings({
    providerInstances: {
      "t4-probe": {
        driver: "t4",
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

function t4Config(settings: ServerSettings): Record<string, unknown> {
  return settings.providerInstances["t4-probe" as keyof typeof settings.providerInstances]!
    .config as Record<string, unknown>;
}

describe("T4 Harness secret registration", () => {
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
        assert.include(providerSecretFieldsForDriver(T4_DRIVER), "apiKey");
        assert.deepEqual(providerSecretDestinationFor(T4_DRIVER), ["apiKey", "baseUrl"]);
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
        const settings = settingsWithT4(key, pick(bases));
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
        const current = settingsWithT4("saved-key-value", savedUrl);
        const next = settingsWithT4("••••••", nextUrl);
        const vetted = withoutRedirectedSecrets(current, next);
        const config = t4Config(vetted);
        if (sameOrigin) {
          assert.equal(config.apiKey, "••••••", `equivalent URL cleared the key: ${nextUrl}`);
        } else {
          assert.equal(config.apiKey, "", `changed URL kept the key: ${savedUrl} -> ${nextUrl}`);
          assert.isFalse(JSON.stringify(vetted).includes("saved-key-value"));
        }
      }
      // A newly typed key stays even when the address changed.
      const current = settingsWithT4("saved-key-value", origins[0]!);
      const next = settingsWithT4("newly-typed-key", origins[1]!);
      assert.equal(t4Config(withoutRedirectedSecrets(current, next)).apiKey, "newly-typed-key");
    }),
  );
});
