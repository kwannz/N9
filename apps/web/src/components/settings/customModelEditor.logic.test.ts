// 职责：验证自定义模型编辑器的纯逻辑：草稿往返、contextWindow 校验与存储往返、选项校验。
// 边界：只测纯函数，不发请求、不依赖 React。
// 不变量：正整数 contextWindow 经草稿与存储往返后保持不变；空值省略；非法值一律拦截。
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  definitionFromDraft,
  draftFromDefinition,
  formatContextWindow,
  parseContextWindowInput,
  readCustomModelsWithWindow,
  toCustomModelSettingWithWindow,
  validateDraft,
  type CustomModelDraft,
} from "./customModelEditor.logic";

const draft = (overrides: Partial<CustomModelDraft>): CustomModelDraft => ({
  slug: "my-model",
  name: "",
  contextWindow: "",
  descriptors: [],
  ...overrides,
});

describe("customModelEditor.logic", () => {
  it("round-trips a definition through the draft, marking the current value as default", () => {
    const definition = definitionFromDraft(
      draft({
        name: " My Model ",
        descriptors: [
          {
            key: "a",
            type: "select",
            id: "reasoningEffort",
            label: "Reasoning",
            choices: [
              { key: "a1", id: "low", label: "Low", isDefault: false },
              { key: "a2", id: "high", label: "", isDefault: true },
            ],
          },
          { key: "b", type: "boolean", id: "fastMode", label: "Fast Mode", choices: [] },
        ],
      }),
    );

    expect(definition).toEqual({
      slug: "my-model",
      name: "My Model",
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "low", label: "Low" },
              { id: "high", label: "high", isDefault: true },
            ],
            currentValue: "high",
          },
          { id: "fastMode", label: "Fast Mode", type: "boolean" },
        ],
      },
    });

    expect(definition.contextWindow).toBeUndefined();

    const reopened = draftFromDefinition(definition);
    expect(reopened.name).toBe("My Model");
    expect(reopened.contextWindow).toBe("");
    expect(reopened.descriptors.map((descriptor) => descriptor.id)).toEqual([
      "reasoningEffort",
      "fastMode",
    ]);
    expect(reopened.descriptors[0]!.choices.map((choice) => choice.isDefault)).toEqual([
      false,
      true,
    ]);
  });
});

describe("custom model context window", () => {
  it("round-trips a positive window through the draft and the stored setting", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 10_000_000 }), (tokens) => {
        const definition = definitionFromDraft(draft({ contextWindow: String(tokens) }));
        expect(definition.contextWindow).toBe(tokens);
        expect(draftFromDefinition(definition).contextWindow).toBe(String(tokens));
        const read = readCustomModelsWithWindow([toCustomModelSettingWithWindow(definition)]);
        expect(read).toHaveLength(1);
        expect(read[0]?.contextWindow).toBe(tokens);
        expect(readCustomModelsWithWindow([definition])[0]?.contextWindow).toBe(tokens);
      }),
    );
  });

  it("keeps the window on an entry that only has a slug", () => {
    const read = readCustomModelsWithWindow([{ slug: "my-model", contextWindow: 32_000 }]);
    expect(read).toEqual([
      { slug: "my-model", name: "my-model", capabilities: null, contextWindow: 32_000 },
    ]);
    expect(toCustomModelSettingWithWindow(read[0]!)).toEqual({
      slug: "my-model",
      contextWindow: 32_000,
    });
  });

  it("rejects zero, negative, fractional and non-numeric windows", () => {
    const invalid = fc.oneof(
      fc.constantFrom("0", "-1", "1.5", "abc", "1e3", "+4", "-0"),
      fc.integer({ min: -1_000_000, max: 0 }).map(String),
    );
    fc.assert(
      fc.property(invalid, (text) => {
        expect(parseContextWindowInput(text).valid).toBe(false);
        expect(validateDraft(draft({ contextWindow: text }))).not.toBeNull();
        expect(definitionFromDraft(draft({ contextWindow: text })).contextWindow).toBeUndefined();
      }),
    );
  });

  it("treats an empty or whitespace window as absent", () => {
    fc.assert(
      fc.property(fc.constantFrom("", " ", "\t", "\n"), (text) => {
        expect(parseContextWindowInput(text)).toEqual({ value: null, valid: true });
        expect(validateDraft(draft({ contextWindow: text }))).toBeNull();
        expect(definitionFromDraft(draft({ contextWindow: text })).contextWindow).toBeUndefined();
      }),
    );
  });

  it("formats exact thousands compactly and other counts plainly", () => {
    expect(formatContextWindow(32_000)).toBe("32k");
    expect(formatContextWindow(1_000)).toBe("1k");
    expect(formatContextWindow(32_768)).toBe("32768");
    expect(formatContextWindow(999)).toBe("999");
  });

  it("keeps the first entry for a duplicated slug", () => {
    const read = readCustomModelsWithWindow([
      { slug: "a", contextWindow: 1_000 },
      { slug: "a", contextWindow: 2_000 },
    ]);
    expect(read).toHaveLength(1);
    expect(read[0]?.contextWindow).toBe(1_000);
  });
});
