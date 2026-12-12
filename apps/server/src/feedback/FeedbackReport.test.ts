import { describe, expect, it } from "@effect/vitest";
import type { Command } from "effect/cli";

import { makeCli } from "../binCli.ts";
import { resolveFeedbackSubject } from "./FeedbackReport.ts";

const listedPaths = (command: Command.Command.Any, prefix: string): ReadonlyArray<string> => {
  const path = prefix === "" ? command.name : `${prefix} ${command.name}`;
  return [
    path,
    ...command.subcommands.flatMap((group) =>
      group.commands
        .filter((child) => !child.unlisted)
        .flatMap((child) => listedPaths(child, path)),
    ),
  ];
};

describe("resolveFeedbackSubject", () => {
  it("keeps every listed t4 command as the subject", () => {
    const paths = listedPaths(makeCli({ cloudEnabled: true }), "");
    expect(paths).toContain("t4 thread send");
    expect(paths.filter((path) => resolveFeedbackSubject(path, []) !== path)).toEqual([]);
  });

  it("resolves an unlisted T4 tool under single- or double-underscore prefixes", () => {
    const tools = ["t4_feedback", "tool_search", "tool_call"];
    for (const [name, subject] of [
      ["mcp_t4-code_tool_search", "tool_search"],
      ["t4-code_t4_feedback", "t4_feedback"],
      ["t4-code-direct.tool_call", "tool_call"],
      ["mcp_t4-code_not_a_tool", "general"],
      ["t4-code-thread_1_not_a_tool", "general"],
    ] as const) {
      expect(resolveFeedbackSubject(name, tools), name).toBe(subject);
    }
  });
});
