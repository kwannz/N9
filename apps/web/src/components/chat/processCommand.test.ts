// 职责：守住 composer 的流程命令识别，并与服务端 PROCESS_COMMANDS 逐项对照防漂移。
// 边界：纯字符串测试；不渲染组件、不发消息。
// 核心不变量：客户端入口与服务端命令表完全相同；路径或句中命令不被误认。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { PROCESS_COMMANDS } from "../../../../server/src/workflows/process/router.ts";
import type { ComposerSlashCommand } from "../../composer-logic.ts";
import {
  searchSlashCommandItems,
  slashCommandItemsForPromptPosition,
} from "./composerSlashCommandSearch.ts";
import { PROCESS_COMMAND_ENTRIES, readProcessCommandEntry } from "./processCommand.ts";

function processSlashItem(entry: (typeof PROCESS_COMMAND_ENTRIES)[number]) {
  return {
    id: `slash:${entry.command.slice(1)}`,
    type: "slash-command" as const,
    command: entry.command.slice(1) as ComposerSlashCommand,
    label: entry.command,
    description: `Run ${entry.command}`,
  };
}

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

describe("composer process slash commands", () => {
  it("keeps all eight process commands at the prompt start and only /model mid-prompt", () => {
    const processItems = PROCESS_COMMAND_ENTRIES.map(processSlashItem);
    const modelItem = {
      id: "slash:model",
      type: "slash-command" as const,
      command: "model" as const,
      label: "/model",
      description: "Switch response model for this thread",
    };
    const items = [modelItem, ...processItems];
    expect(slashCommandItemsForPromptPosition(items, true)).toEqual(items);
    expect(slashCommandItemsForPromptPosition(items, false)).toEqual([modelItem]);
  });

  it("finds every process command by its name with or without the leading slash", () => {
    for (const entry of PROCESS_COMMAND_ENTRIES) {
      for (const query of [entry.command, entry.command.slice(1)]) {
        expect(
          searchSlashCommandItems([processSlashItem(entry)], query).map((item) => item.id),
        ).toEqual([`slash:${entry.command.slice(1)}`]);
      }
    }
  });

  it("keeps exactly the process commands that live at the prompt start", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 0, max: PROCESS_COMMAND_ENTRIES.length - 1 }), {
          maxLength: PROCESS_COMMAND_ENTRIES.length,
        }),
        fc.boolean(),
        (indices, isAtPromptStart) => {
          const items = indices.map((index) => processSlashItem(PROCESS_COMMAND_ENTRIES[index]!));
          expect(slashCommandItemsForPromptPosition(items, isAtPromptStart)).toEqual(
            isAtPromptStart ? items : [],
          );
          for (const entry of indices.map((index) => PROCESS_COMMAND_ENTRIES[index]!)) {
            expect(
              searchSlashCommandItems(items, entry.command.slice(1)).some(
                (item) => item.id === `slash:${entry.command.slice(1)}`,
              ),
            ).toBe(true);
          }
        },
      ),
    );
  });
});
