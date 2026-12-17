// oxlint-disable effecttsgo/node-builtin-import -- the spill test needs a real state directory; the module under test is still pure.
// 职责：守住工具结果预算：模型可见文本不越预算，超长原文只落在状态目录并按行号指回。
// 边界：属性测试用真实临时目录验证落盘内容；产品路径绝不使用系统临时目录。
// 不变量：输出 UTF-8 字节数不超过 maxBytes；溢出文件内容与原文逐字节相等；stateDir 缺失时不落 tmp。

import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_TOOL_RESULT_BUDGET_BYTES,
  applyToolResultBudget,
  toolResultBudgetBytes,
} from "./resultBudget.ts";

/** 固定种子的 xorshift32，给属性测试提供可复现的任意输入。 */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

const pick = <T>(random: () => number, values: ReadonlyArray<T>): T =>
  values[Math.floor(random() * values.length)]!;

describe("toolResultBudgetBytes", () => {
  it("uses a fixed default when the model window is unknown", () => {
    expect(toolResultBudgetBytes(undefined)).toBe(DEFAULT_TOOL_RESULT_BUDGET_BYTES);
    expect(toolResultBudgetBytes(0)).toBe(DEFAULT_TOOL_RESULT_BUDGET_BYTES);
  });

  it("scales with the window, clamps at both ends, and never decreases", () => {
    const windows = [1_024, 8_192, 32_768, 128_000, 200_000, 1_000_000];
    const budgets = windows.map((window) => toolResultBudgetBytes(window));
    for (let index = 1; index < budgets.length; index++) {
      expect(budgets[index]!).toBeGreaterThanOrEqual(budgets[index - 1]!);
    }
    expect(budgets[0]).toBe(8 * 1024);
    expect(budgets.at(-1)).toBe(64 * 1024);
  });
});

describe("applyToolResultBudget", () => {
  it("leaves a result at or under budget byte-for-byte unchanged", async () => {
    const text = "small result\n".repeat(10);
    const output = await applyToolResultBudget({
      text,
      maxBytes: Buffer.byteLength(text, "utf8"),
      stateDir: undefined,
      fileStem: "call",
    });
    expect(output).toEqual({ text, truncated: false });
  });

  it("truncates without spilling when the state directory is unavailable", async () => {
    const text = "line\n".repeat(10_000);
    const output = await applyToolResultBudget({
      text,
      maxBytes: 2_048,
      stateDir: undefined,
      fileStem: "call",
    });
    expect(output.truncated).toBe(true);
    expect(output.spillPath).toBeUndefined();
    expect(Buffer.byteLength(output.text, "utf8")).toBeLessThanOrEqual(2_048);
    expect(output.text).not.toContain(NodeOS.tmpdir());
    expect(output.text).toContain("truncated");
  });

  it("spills the full original into the state directory and points back with line numbers", async () => {
    const stateDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n9-budget-"));
    try {
      const text = Array.from({ length: 400 }, (_, index) => `line ${index + 1}`).join("\n");
      const output = await applyToolResultBudget({
        text,
        maxBytes: 1_024,
        stateDir,
        fileStem: "call-1",
      });
      expect(output.truncated).toBe(true);
      expect(output.spillPath).toBeDefined();
      const spillPath = output.spillPath!;
      expect(spillPath.startsWith(NodePath.join(stateDir, "tool-results") + NodePath.sep)).toBe(
        true,
      );
      expect(await NodeFSP.readFile(spillPath, "utf8")).toBe(text);
      expect(Buffer.byteLength(output.text, "utf8")).toBeLessThanOrEqual(1_024);
      expect(output.text).toContain(spillPath);
      expect(output.text).toMatch(/lines 1-\d+/);
      expect(output.text).toMatch(/of 400/);
    } finally {
      await NodeFSP.rm(stateDir, { recursive: true, force: true });
    }
  });

  it("keeps model-visible output within budget and preserves UTF-8 across random sizes", async () => {
    const random = seededRandom(33);
    const stateDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n9-budget-"));
    try {
      const pieces = ["a", "b", " ", "\n", "→", "中", "é", "🙂"];
      for (let run = 0; run < 40; run++) {
        const length = Math.floor(random() * 40_000);
        let text = "";
        while (Buffer.byteLength(text, "utf8") < length) {
          text += pick(random, pieces);
        }
        const maxBytes = 512 + Math.floor(random() * 12_000);
        const output = await applyToolResultBudget({
          text,
          maxBytes,
          stateDir,
          fileStem: `call-${run}`,
        });
        expect(Buffer.byteLength(output.text, "utf8")).toBeLessThanOrEqual(maxBytes);
        expect(output.text.includes("�")).toBe(false);
        if (output.truncated) {
          expect(output.spillPath).toBeDefined();
          expect(await NodeFSP.readFile(output.spillPath!, "utf8")).toBe(text);
        } else {
          expect(output.text).toBe(text);
        }
      }
    } finally {
      await NodeFSP.rm(stateDir, { recursive: true, force: true });
    }
  });
});

describe("budget token conversion and tiny limits", () => {
  it("converts context window tokens to a conservative byte budget", () => {
    expect(toolResultBudgetBytes(60_000)).toBe(Math.floor(60_000 * 0.3 * 2));
    expect(toolResultBudgetBytes(128_000)).toBe(64 * 1024);
    expect(toolResultBudgetBytes(8_192)).toBe(8 * 1024);
  });

  it("keeps a truncation notice for every positive maxBytes and stays within budget", async () => {
    const text = "x".repeat(400);
    for (const maxBytes of [1, 4, 8, 12, 20, 40, 80, 160]) {
      const output = await applyToolResultBudget({
        text,
        maxBytes,
        stateDir: undefined,
        fileStem: "call",
      });
      expect(Buffer.byteLength(output.text, "utf8"), `maxBytes=${maxBytes}`).toBeLessThanOrEqual(
        maxBytes,
      );
      expect(output.truncated).toBe(true);
      if (maxBytes >= 12) {
        expect(output.text.toLowerCase(), `maxBytes=${maxBytes}`).toContain("truncat");
      }
    }
  });

  it("respects UTF-8 bytes for CJK text at random limits", async () => {
    const random = seededRandom(41);
    const pieces = ["中", "文", "🙂", "a", "\n", "→"];
    for (let run = 0; run < 20; run += 1) {
      let text = "";
      while (text.length < 1_500) text += pick(random, pieces);
      const maxBytes = 128 + Math.floor(random() * 4_000);
      const output = await applyToolResultBudget({
        text,
        maxBytes,
        stateDir: undefined,
        fileStem: "c",
      });
      expect(Buffer.byteLength(output.text, "utf8")).toBeLessThanOrEqual(maxBytes);
      expect(output.text.includes("\uFFFD")).toBe(false);
    }
  });
});

describe("invalid budgets and spill integrity", () => {
  it("∀ NaN/non-positive maxBytes: keeps a truncation hint and never writes spill files", async () => {
    const stateDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n9-budget-invalid-"));
    try {
      const budgets = fc.sample(
        fc.oneof(
          fc.constant(Number.NaN),
          fc.constant(Number.NEGATIVE_INFINITY),
          fc.integer({ min: -10_000, max: 0 }),
        ),
        { numRuns: 250, seed: 0x51ab_7e3d },
      );
      for (const [index, maxBytes] of budgets.entries()) {
        const output = await applyToolResultBudget({
          text: "line\n".repeat(1_000),
          maxBytes,
          stateDir,
          fileStem: `invalid-${index}`,
        });
        expect(output.truncated, `maxBytes=${String(maxBytes)}`).toBe(true);
        expect(output.text.length, `maxBytes=${String(maxBytes)}`).toBeGreaterThan(0);
        expect(output.text.toLowerCase(), `maxBytes=${String(maxBytes)}`).toContain("truncat");
        expect(output.spillPath, `maxBytes=${String(maxBytes)}`).toBeUndefined();
      }
      expect(await NodeFSP.readdir(stateDir)).toEqual([]);
    } finally {
      await NodeFSP.rm(stateDir, { recursive: true, force: true });
    }
  });

  it("verifies an existing spill file on EEXIST instead of delivering a corrupted path", async () => {
    const stateDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n9-budget-eexist-"));
    try {
      const text = "line\n".repeat(800);
      const input = {
        text,
        maxBytes: 512,
        stateDir,
        fileStem: "corrupt-check",
      };
      const first = await applyToolResultBudget(input);
      expect(first.spillPath).toBeDefined();
      const spillPath = first.spillPath!;
      expect(await NodeFSP.readFile(spillPath, "utf8")).toBe(text);

      await NodeFSP.writeFile(spillPath, "truncated leftover", "utf8");
      const corrupted = await applyToolResultBudget(input);
      expect(corrupted.truncated).toBe(true);
      expect(corrupted.spillPath).toBeUndefined();
      expect(corrupted.text).toContain("full output not saved");

      await NodeFSP.writeFile(spillPath, text, "utf8");
      const repaired = await applyToolResultBudget(input);
      expect(repaired.spillPath).toBe(spillPath);
      expect(await NodeFSP.readFile(spillPath, "utf8")).toBe(text);
    } finally {
      await NodeFSP.rm(stateDir, { recursive: true, force: true });
    }
  });
});
