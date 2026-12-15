// 职责：属性测试固化 t4 → n9 弃用提示的触发边界。
// 边界：只测纯函数 legacyCliNotice。
// 不变量：仅「npm 的 t4 别名 + 交互终端 + 用户命令」提示；其余组合一律静默。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { legacyCliNotice } from "./cliName.ts";

const dir = fc.constantFrom(
  "/usr/local/bin",
  "C:\\Users\\a\\AppData\\Roaming\\npm",
  "/x/node_modules/.bin",
);
const userCommand = fc.option(fc.constantFrom("serve", "pair", "up", "update", "doctor"), {
  nil: undefined,
});
const internalCommand = fc.constantFrom(
  "__service-launcher",
  "__speech-worker",
  "acp-mcp-bridge",
  "acp-mcp-call",
  "--version",
  "-v",
);
const legacyEntry = fc
  .tuple(dir, fc.constantFrom("t4", "T4", "t4.cmd", "t4.mjs"))
  .map(([d, name]) => `${d}/${name}`);
const otherEntry = fc
  .tuple(dir, fc.constantFrom("n9", "n9.cmd", "bin.mjs", "t4x", "t44"))
  .map(([d, name]) => `${d}/${name}`);
const argv = (entry: string, command: string | undefined) =>
  ["node", entry, ...(command === undefined ? [] : [command])] as const;

describe("legacyCliNotice", () => {
  it("names n9 when the t4 alias runs a user command in a terminal", () => {
    fc.assert(
      fc.property(legacyEntry, userCommand, (entry, command) => {
        expect(
          legacyCliNotice({ argv: argv(entry, command), isExecutable: false, interactive: true }),
        ).toContain("`n9`");
      }),
    );
  });

  it("stays silent for internal commands, other names, executables and pipes", () => {
    fc.assert(
      fc.property(
        fc.oneof(legacyEntry, otherEntry),
        fc.oneof(userCommand, internalCommand),
        fc.boolean(),
        fc.boolean(),
        (entry, command, isExecutable, interactive) => {
          const notice = legacyCliNotice({ argv: argv(entry, command), isExecutable, interactive });
          const legacy = /[\\/]t4(?:\.cmd|\.mjs)?$/i.test(entry);
          const internal = command !== undefined && /^(?:__|acp-mcp-|-)/.test(command);
          expect(notice !== undefined).toBe(legacy && !internal && !isExecutable && interactive);
        },
      ),
    );
  });
});
