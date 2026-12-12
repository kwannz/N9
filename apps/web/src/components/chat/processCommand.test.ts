// 职责：守住 composer 的流程命令识别，并与服务端 PROCESS_COMMANDS 逐项对照防漂移。
// 边界：纯字符串测试；不渲染组件、不发消息。
// 核心不变量：客户端入口与服务端命令表完全相同；路径或句中命令不被误认。

import { describe, expect, it } from "vite-plus/test";

import { PROCESS_COMMANDS } from "../../../../server/src/workflows/process/router.ts";
import { PROCESS_COMMAND_ENTRIES, readProcessCommandEntry } from "./processCommand.ts";

describe("composer process commands", () => {
  it("matches the server's command table exactly", () => {
    expect(PROCESS_COMMAND_ENTRIES).toEqual(PROCESS_COMMANDS);
  });

  it("takes the task after the command", () => {
    expect(readProcessCommandEntry("/bug-fix the login loop")).toEqual({
      command: "/bug-fix",
      route: "bug-fix",
      task: "the login loop",
    });
    expect(readProcessCommandEntry("/figure-it-out\nship the thing")?.task).toBe("ship the thing");
    expect(readProcessCommandEntry("/investigate")?.task).toBe("");
  });

  it("does not mistake paths or mid-sentence text for commands", () => {
    expect(readProcessCommandEntry("/bug-fixes are interesting")).toBeUndefined();
    expect(readProcessCommandEntry("look at /bug-fix")).toBeUndefined();
    expect(readProcessCommandEntry("please /perf it")).toBeUndefined();
  });
});
