// 职责：数据信封压缩策略的属性测试：只整块保留或整块丢弃，不拆开改写。
// 边界：纯字符串函数；随机文本由 Effect Schema Arbitrary 生成。
// 不变量：输出中开闭标签数量与标签名一一对应；保留下来的信封正文与原文逐字节相同。
import { describe, expect, it } from "vite-plus/test";

import { containsDataEnvelope, splitDataEnvelopes, truncateKeepingEnvelopes } from "./envelopes.ts";
import { serializeMessagesForSummary } from "./summary.ts";

const tag = (index: number) => index.toString(16).padStart(16, "0");
const envelope = (index: number, body: string) =>
  `<room-data-${tag(index)} author="bot" kind="tell">\n${body}\n</room-data-${tag(index)}>`;

const opens = (text: string) => [
  ...text.matchAll(/<room-data-([0-9a-f]{16}) author="[^"]*" kind="[^"]*">/gu),
];
const closes = (text: string) => [...text.matchAll(/<\/room-data-([0-9a-f]{16})>/gu)];

function expectWholeEnvelopes(output: string, originals: ReadonlyArray<string>) {
  const openTags = opens(output)
    .map((match) => match[1])
    .toSorted();
  const closeTags = closes(output)
    .map((match) => match[1])
    .toSorted();
  expect(openTags).toEqual(closeTags);
  const bodies = new Set(
    originals.map((original) =>
      original.slice(original.indexOf(">\n") + 2, original.lastIndexOf("\n</")),
    ),
  );
  for (const match of output.matchAll(
    /<room-data-([0-9a-f]{16})[^>]*>\n([\s\S]*?)\n<\/room-data-\1>/gu,
  )) {
    expect(bodies.has(match[2]!)).toBe(true);
  }
}

// Deterministic LCG keeps the property loop reproducible without pulling Effect into this package.
function* cases(count: number) {
  let seed = 0x12345678n;
  const next = (mod: number) => {
    seed = (seed * 0x5deece66dn + 0xbn) & 0xffffffffffffn;
    return Number((seed >> 16n) % BigInt(mod));
  };
  for (let index = 0; index < count; index += 1) {
    yield {
      body: "body ".repeat(next(20)),
      budget: next(400),
      before: "x".repeat(next(60)),
      after: "y".repeat(next(60)),
    };
  }
}

describe("data envelopes in compaction input", () => {
  it("splits text into whole envelopes and plain runs", () => {
    const first = envelope(1, "hello");
    const text = `before ${first} after`;
    const parts = splitDataEnvelopes(text);
    expect(parts.map((part) => part.kind)).toEqual(["text", "envelope", "text"]);
    expect(parts[1]?.text).toBe(first);
    expect(containsDataEnvelope(text)).toBe(true);
    expect(containsDataEnvelope("plain text")).toBe(false);
  });

  it("keeps an envelope whole when it fits and drops it whole when it does not", () => {
    const first = envelope(1, "a".repeat(40));
    const second = envelope(2, "b".repeat(40));
    const text = `${first}\n${second}`;
    const keptAll = truncateKeepingEnvelopes(text, 10_000, "[cut]");
    expect(keptAll).toBe(text);
    const keptOne = truncateKeepingEnvelopes(text, first.length + "[cut]".length + 4, "[cut]");
    expect(keptOne).toContain(first);
    expect(keptOne).not.toContain("room-data-0000000000000002");
    expectWholeEnvelopes(keptOne, [first, second]);
    const keptNone = truncateKeepingEnvelopes(text, 10, "");
    expect(keptNone).not.toContain("<room-data");
    expect(keptNone.length).toBeLessThanOrEqual(10);
  });

  it("never emits a partial envelope for any budget", () => {
    for (const sample of cases(60)) {
      const first = envelope(1, sample.body);
      const second = envelope(2, `${sample.body} second`);
      const text = `${sample.before}${first}${sample.after}${second}`;
      const marker = "[cut]";
      const output = truncateKeepingEnvelopes(text, sample.budget, marker);
      expect(output.length).toBeLessThanOrEqual(Math.max(sample.budget, 0));
      expectWholeEnvelopes(output, [first, second]);
      expect(truncateKeepingEnvelopes(text, sample.budget, marker)).toBe(output);
    }
  });

  it("the summary serializer never rewrites an envelope body", () => {
    const first = envelope(1, "the parser is the bottleneck");
    const messages = [{ role: "user", content: `${first}${"x".repeat(400)}` }];
    const serialized = serializeMessagesForSummary(messages, first.length + 60);
    expectWholeEnvelopes(serialized, [first]);
    expect(serialized).toContain(first);
  });
});
