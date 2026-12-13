// 职责：上下文入口的两个纯辅助：appContext 文件命名与 tool_result 目标路径提取。
// 边界：不启动 Pi；只测命名与事件字段映射。
// 不变量：不同线程 ID 永不映射到同一文件；文件工具的 input 路径总能被取到。

import { describe, expect, it } from "vite-plus/test";

import { appContextFilePath, toolResultFilePath } from "./contextEntry.ts";

describe("appContextFilePath", () => {
  it("keeps distinct thread ids in distinct files", () => {
    const slash = appContextFilePath("/ctx", "thread/a");
    const underscore = appContextFilePath("/ctx", "thread_a");
    expect(slash).toBe("/ctx/thread%2Fa.json");
    expect(underscore).toBe("/ctx/thread_a.json");
    expect(slash).not.toBe(underscore);
  });

  it("escapes path separators instead of letting them traverse", () => {
    expect(appContextFilePath("/ctx", "../other")).toBe("/ctx/..%2Fother.json");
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
