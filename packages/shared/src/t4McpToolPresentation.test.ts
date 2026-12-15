import { describe, expect, it } from "vite-plus/test";

import {
  T4_MCP_TOOL_NAMES,
  resolveT4McpSummaryAction,
  resolveT4McpToolPresentation,
} from "./t4McpToolPresentation.ts";

describe("resolveT4McpToolPresentation", () => {
  it("recognizes every T4 tool across provider prefixes and completion suffixes", () => {
    for (const tool of T4_MCP_TOOL_NAMES) {
      const presentation = resolveT4McpToolPresentation(tool);
      for (const prefix of [
        "mcp__t4-code__",
        "mcp__t4_code__",
        "mcp__t4code__",
        "T4-code.",
        "t4code.",
        "t4-code-direct.",
        "mcp__t4_code_direct__",
        "t4_code/",
        "t4code:",
        "mcp_t4-code_",
        "N9 ",
        "T4 ",
        "t4-code · ",
      ]) {
        expect(resolveT4McpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveT4McpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
});

describe("resolveT4McpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveT4McpSummaryAction("mcp__t4-code__t4_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveT4McpSummaryAction("t4_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveT4McpSummaryAction("t4_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveT4McpSummaryAction("t4_thread_configure", {})).toBe("thread-configuration");
    expect(resolveT4McpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveT4McpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
