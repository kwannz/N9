import type { AgentFeedbackMode } from "@n9tools/contracts";
import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@n9tools/provider-core/server/runtimeInstructions";

import {
  N9_CODE_BROWSER_TOOL_INSTRUCTIONS,
  N9_CODE_COMPUTER_TOOL_INSTRUCTIONS,
  N9_CODE_DEVICE_TOOL_INSTRUCTIONS,
  n9CodeOrchestrationSections,
} from "@n9tools/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface N9CodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  /** Absent means no. */
  readonly computer?: boolean;
  readonly nativeSubagents?: boolean;
}

const normalizeAvailability = (
  availability: boolean | N9CodeToolAvailability,
): N9CodeToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (tools: N9CodeToolAvailability): string =>
  [
    tools.browser ? N9_CODE_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? N9_CODE_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");

export interface CodexRuntimeInfo {
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | N9CodeToolAvailability = true,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const tools = toolInstructions(availability);
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      n9CodeOrchestrationSections(availability.nativeSubagents, { themeRouting: true }).map(
        (section, index) => [
          `n9_code_orchestration_${String(index + 1).padStart(2, "0")}`,
          { kind: "application" as const, value: section },
        ],
      ),
    ),
    n9_code_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
    },
    ...(tools ? { n9_code_tools: { kind: "application", value: tools } } : {}),
    // Its own entry: beside the browser and device text it could pass the per-entry cap.
    ...(availability.computer === true
      ? {
          n9_code_tools_computer: {
            kind: "application",
            value: N9_CODE_COMPUTER_TOOL_INSTRUCTIONS,
          },
        }
      : {}),
  };
}
