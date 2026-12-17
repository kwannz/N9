// 职责：用示例与 fast-check 属性测试固化设置表单字段派生、配置写入与命令参数草稿的不变量。
// 边界：只测 ProviderSettingsForm 的纯函数，不挂载 React、不触网。
// 不变量：字段按 schema 顺序稳定派生，excludeKeys 仅按 key 过滤且保留其余字段与顺序。
import { describe, expect, it } from "vite-plus/test";
import {
  makeProviderSettingsSchema,
  ProviderDriverKind,
  SettingsSecretValue,
  TrimmedString,
} from "@n9tools/contracts";
import * as Schema from "effect/Schema";
import * as fc from "fast-check";

import { m, type MessageResolver } from "../../i18n/messages";
import { providerClients } from "./providerDriverMeta";
import {
  deriveProviderSettingsFields,
  nextProviderConfigWithFieldValue,
  reconcileRowsDraft,
  seedRowsDraft,
  toCommandArgumentRows,
  type ProviderSettingsFieldModel,
} from "./ProviderSettingsForm";

describe("ProviderSettingsForm helpers", () => {
  it("keeps every masked field as a stored secret and offers a reference only where typed so", () => {
    const settingsSchema = makeProviderSettingsSchema({
      token: TrimmedString.pipe(
        Schema.annotateKey({ providerSettingsForm: { control: "password" } }),
      ),
      apiKey: SettingsSecretValue,
    });

    expect(
      deriveProviderSettingsFields({ settingsSchema }).map(
        ({ key, secret, acceptsSecretReference }) => ({ key, secret, acceptsSecretReference }),
      ),
    ).toEqual([
      { key: "token", secret: true, acceptsSecretReference: undefined },
      { key: "apiKey", secret: true, acceptsSecretReference: true },
    ]);
  });

  it("preserves unknown config keys while omitting empty configurable fields", () => {
    const opencode = providerClients.get(ProviderDriverKind.make("opencode"));
    expect(opencode).toBeDefined();

    const serverUrl = deriveProviderSettingsFields(opencode!).find(
      (field) => field.key === "serverUrl",
    );
    expect(serverUrl).toBeDefined();

    const next = nextProviderConfigWithFieldValue(
      { forkOwned: 1, serverUrl: "http://127.0.0.1:4096" },
      serverUrl!,
      "",
    );

    expect(next).toEqual({ forkOwned: 1 });
  });

  it("resolves titleized fallback labels through the translated field text table", () => {
    const settingsSchema = makeProviderSettingsSchema({ token: TrimmedString });
    const translated: string[] = [];
    const translate = m as unknown as (message: unknown) => string;
    const resolve = ((message: unknown) => {
      const text = translate(message);
      translated.push(text);
      return text;
    }) as unknown as MessageResolver;

    const [field] = deriveProviderSettingsFields({ settingsSchema }, undefined, resolve);
    expect(field?.label).toBe("Token");
    expect(translated).toEqual(["Token"]);
  });

  it("does not store a text value its field's schema rejects", () => {
    const claude = providerClients.get(ProviderDriverKind.make("claudeAgent"));
    expect(claude).toBeDefined();
    const autoCompactWindow = deriveProviderSettingsFields(claude!).find(
      (field) => field.key === "autoCompactWindow",
    );
    expect(autoCompactWindow).toBeDefined();

    for (const invalid of ["300k", "50000"]) {
      expect(
        nextProviderConfigWithFieldValue({ launchArgs: "--x" }, autoCompactWindow!, invalid),
      ).toEqual({ launchArgs: "--x" });
    }
    expect(
      nextProviderConfigWithFieldValue({ launchArgs: "--x" }, autoCompactWindow!, "300000"),
    ).toEqual({ launchArgs: "--x", autoCompactWindow: "300000" });
  });
});

describe("reconcileRowsDraft", () => {
  let nextId = 0;
  const toRows = (values: ReadonlyArray<string>) =>
    values.map((value) => ({ id: nextId++, value }));
  const equal = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
    left.length === right.length && left.every((value, index) => value === right[index]);

  it("keeps row ids when the published value echoes back", () => {
    const seeded = seedRowsDraft(["a"], toRows);
    const edited = { rows: [...seeded.rows, { id: 99, value: "" }], seen: seeded.seen };
    const draft = { ...edited, lastPublished: ["a", ""] };
    const next = reconcileRowsDraft(draft, ["a", ""], equal, toRows);
    expect(next.rows).toBe(draft.rows);
    expect(next.seen).toEqual(["a", ""]);
    expect(next.lastPublished).toBeUndefined();
  });

  it("reseeds rows when the value changes from outside", () => {
    const draft = { ...seedRowsDraft(["a"], toRows), lastPublished: ["b"] };
    const next = reconcileRowsDraft(draft, ["c"], equal, toRows);
    expect(next.rows.map((row) => row.value)).toEqual(["c"]);
    expect(next.lastPublished).toBeUndefined();
  });
});

describe("toCommandArgumentRows", () => {
  it("keeps row ids across an outside edit unless a duplicate value lost a copy", () => {
    const rows = toCommandArgumentRows(["--a", "--b", "--x", "--x"]);
    const ids = rows.map((row) => row.id);

    expect(toCommandArgumentRows(["--b", "--x", "--x"], rows).map((row) => row.id)).toEqual(
      ids.slice(1),
    );
    const afterDuplicateRemoved = toCommandArgumentRows(["--a", "--b", "--x"], rows);
    expect(afterDuplicateRemoved.map((row) => row.id).slice(0, 2)).toEqual(ids.slice(0, 2));
    expect(ids).not.toContain(afterDuplicateRemoved[2]!.id);
  });
});

describe("N9 Harness package field text", () => {
  it("translates every displayed N9 Harness field text, description, placeholder and option", () => {
    const n9 = providerClients.get(ProviderDriverKind.make("n9"));
    expect(n9).toBeDefined();

    const translate = m as unknown as (message: unknown, values?: unknown) => string;
    const translated = new Set<string>();
    let resolveCalls = 0;
    const resolve = ((message: unknown, values?: unknown) => {
      const english = translate(message, values);
      translated.add(english);
      resolveCalls += 1;
      return english;
    }) as unknown as MessageResolver;
    const fields = deriveProviderSettingsFields(n9!, undefined, resolve);
    expect(fields.map((field) => field.key)).toEqual([
      "protocol",
      "baseUrl",
      "apiKey",
      "binaryPath",
    ]);

    let expectedResolveCalls = 0;
    for (const field of fields) {
      expect(translated.has(field.label)).toBe(true);
      expectedResolveCalls += 1;
      expect(field.description).toBeDefined();
      expect(translated.has(field.description!)).toBe(true);
      expectedResolveCalls += 1;
      if (field.placeholder !== undefined) {
        expect(translated.has(field.placeholder)).toBe(true);
        expectedResolveCalls += 1;
      }
      for (const option of field.options ?? []) {
        expect(translated.has(option.label)).toBe(true);
        expectedResolveCalls += 1;
      }
    }
    expect(resolveCalls).toBe(expectedResolveCalls);

    for (const expected of [
      "Protocol",
      "Relay endpoint URL",
      "Relay API key",
      "Pi binary path",
      "Wire protocol the relay speaks. Pick the one its documentation lists; only recorded protocols are offered.",
      "Base URL of the relay or custom API endpoint, for example https://api.deepseek.com/v1. Model discovery derives its /models address from it.",
      "Stored separately on the host and sent only to the endpoint URL it was saved for. Leave empty for a relay that needs no key.",
      "Path to the Pi binary that runs this endpoint. Leave empty to use the pi on the server's PATH.",
      "https://api.example.com/v1",
      "pi",
      "Optional",
      "OpenAI Chat Completions",
      "Anthropic Messages",
      "OpenAI Responses",
    ]) {
      expect(translated.has(expected)).toBe(true);
    }
  });
});

const snapSettingsFields = (fields: ReadonlyArray<ProviderSettingsFieldModel>) =>
  fields.map(({ accepts: _accepts, ...field }) => field);

const knownFieldKeys = Array.from(
  new Set(
    providerClients.definitions.flatMap((definition) =>
      Object.keys(definition.settingsSchema.fields),
    ),
  ),
);

const optionalOf = <T>(arbitrary: fc.Arbitrary<T>): fc.Arbitrary<T | undefined> =>
  fc.oneof(arbitrary, fc.constant(undefined));

describe("deriveProviderSettingsFields excludeKeys", () => {
  it("limits the quick N9 Harness Advanced form to protocol and binaryPath", () => {
    const n9 = providerClients.get(ProviderDriverKind.make("n9"));
    expect(n9).toBeDefined();
    expect(
      deriveProviderSettingsFields(n9!, undefined, m, new Set(["baseUrl", "apiKey"])).map(
        (field) => field.key,
      ),
    ).toEqual(["protocol", "binaryPath"]);
  });

  it("∀ definition, config and excludeKeys yields the ordered filtered subsequence", () => {
    const arbitraryConfig = fc.dictionary(
      fc.constantFrom("source", "commandPath", "authMethod", "baseUrl", "protocol"),
      fc.oneof(fc.string({ maxLength: 16 }), fc.boolean(), fc.constant(null)),
    );
    const arbitraryExcludedKeys = fc.array(fc.constantFrom(...knownFieldKeys, "unknown"), {
      maxLength: 8,
    });

    fc.assert(
      fc.property(
        fc.constantFrom(...providerClients.definitions),
        optionalOf(arbitraryConfig),
        arbitraryExcludedKeys,
        (definition, value, excludedList) => {
          const excludeKeys = new Set(excludedList);
          const all = deriveProviderSettingsFields(definition, value, m);
          const filtered = deriveProviderSettingsFields(definition, value, m, excludeKeys);
          const expected = all.filter((field) => !excludeKeys.has(field.key));

          expect(snapSettingsFields(filtered)).toEqual(snapSettingsFields(expected));
          expect(filtered.every((field) => !excludeKeys.has(field.key))).toBe(true);
          expect(
            filtered.every(
              (field, index) => typeof field.accepts === typeof expected[index]?.accepts,
            ),
          ).toBe(true);
          expect(
            snapSettingsFields(deriveProviderSettingsFields(definition, value, m, new Set())),
          ).toEqual(snapSettingsFields(all));
          expect(
            snapSettingsFields(deriveProviderSettingsFields(definition, value, m, undefined)),
          ).toEqual(snapSettingsFields(all));
        },
      ),
      { numRuns: 250 },
    );
  });
});
