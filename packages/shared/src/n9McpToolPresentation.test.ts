import { describe, expect, it } from "vite-plus/test";

import {
  N9_MCP_TOOL_NAMES,
  resolveN9McpSummaryAction,
  resolveN9McpToolPresentation,
} from "./n9McpToolPresentation.ts";

describe("resolveN9McpToolPresentation", () => {
  it("recognizes every N9 tool across provider prefixes and completion suffixes", () => {
    for (const tool of N9_MCP_TOOL_NAMES) {
      const presentation = resolveN9McpToolPresentation(tool);
      for (const prefix of [
        "mcp__n9-code__",
        "mcp__n9_code__",
        "mcp__n9code__",
        "N9-code.",
        "n9code.",
        "n9-code-direct.",
        "mcp__n9_code_direct__",
        "n9_code/",
        "n9code:",
        "mcp_n9-code_",
        "N9 ",
        "n9-code · ",
      ]) {
        expect(resolveN9McpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveN9McpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
});

describe("resolveN9McpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveN9McpSummaryAction("mcp__n9-code__n9_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveN9McpSummaryAction("n9_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveN9McpSummaryAction("n9_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveN9McpSummaryAction("n9_thread_configure", {})).toBe("thread-configuration");
    expect(resolveN9McpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveN9McpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
