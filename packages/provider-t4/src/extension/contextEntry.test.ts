// 职责：上下文入口的两个纯辅助：appContext 文件命名与 tool_result 目标路径提取。
// 边界：不启动 Pi；只测命名、分段拼装的容错与事件字段映射。
// 不变量：不同线程 ID 永不映射到同一文件；任一段抛错都不得丢掉其余段。
import { describe, expect, it } from "vite-plus/test";

import { appContextFilePath, assembleSystemPrompt, toolResultFilePath } from "./contextEntry.ts";

describe("appContextFilePath", () => {
  it("keeps distinct thread ids in distinct files", () => {
    const slash = appContextFilePath("/ctx", "thread/a");
    const underscore = appContextFilePath("/ctx", "thread_a");
    expect(slash).toMatch(/^\/ctx\/dGhyZWFkL2E\.[0-9a-f]{8}\.json$/u);
    expect(underscore).not.toBe(slash);
  });

  it("escapes path separators instead of letting them traverse", () => {
    const path = appContextFilePath("/ctx", "../other");
    expect(path).toMatch(/^\/ctx\/[A-Za-z0-9_.-]+\.json$/u);
    expect(path).not.toContain("..json");
    expect(path).not.toContain("../");
  });

  it("omits the path without both a directory and a thread id", () => {
    expect(appContextFilePath(undefined, "thread")).toBeUndefined();
    expect(appContextFilePath("/ctx", undefined)).toBeUndefined();
    expect(appContextFilePath("  ", "thread")).toBeUndefined();
    expect(appContextFilePath("/ctx", " ")).toBeUndefined();
  });
});

describe("assembleSystemPrompt", () => {
  it("keeps identity and appContext when another part throws", () => {
    const assembled = assembleSystemPrompt({
      systemPrompt: "base",
      prefix: () => {
        throw new Error("prefix broke");
      },
      instructions: () => "instructions",
      appContext: () => "app context",
    });
    expect(assembled).toBe("base\n\ninstructions\n\napp context");
  });

  it("skips empty parts and drops a fully broken turn to undefined", () => {
    expect(assembleSystemPrompt({ systemPrompt: "base", prefix: () => "  " })).toBe("base");
    expect(
      assembleSystemPrompt({
        systemPrompt: undefined,
        prefix: () => {
          throw new Error("prefix broke");
        },
        appContext: () => {
          throw new Error("appContext broke");
        },
      }),
    ).toBe("");
  });
});

describe("toolResultFilePath", () => {
  it("uses filePath when Pi provides it", () => {
    expect(toolResultFilePath({ filePath: "/ws/a.ts" })).toBe("/ws/a.ts");
  });

  it("falls back to the file tools' input path fields", () => {
    expect(toolResultFilePath({ input: { path: "src/a.ts" } })).toBe("src/a.ts");
    expect(toolResultFilePath({ input: { file_path: "/ws/b.ts" } })).toBe("/ws/b.ts");
    expect(toolResultFilePath({ input: { filePath: "c.ts" } })).toBe("c.ts");
    expect(toolResultFilePath({ input: { command: "ls" } })).toBeUndefined();
  });
});
