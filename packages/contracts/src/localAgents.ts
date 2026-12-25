import * as Schema from "effect/Schema";

/**
 * Agent CLIs N9 looks for on the environment's PATH, by the command each vendor installs.
 * Commands without a native driver run through a local ACP instance; `acpArgs` and
 * `acpAgentId` come from that agent's entry in the official ACP Registry.
 */
export const LOCAL_AGENT_CATALOG = [
  { command: "claude", label: "Claude Code", driver: "claudeAgent" },
  { command: "codex", label: "Codex", driver: "codex" },
  {
    command: "cursor-agent",
    label: "Cursor",
    driver: "acpRegistry",
    acpArgs: ["acp"],
    acpAgentId: "cursor",
  },
  { command: "opencode", label: "OpenCode", driver: "opencode" },
  { command: "pi", label: "Pi", driver: "pi" },
  { command: "kiro-cli", label: "Kiro", driver: "kiro" },
  { command: "agy", label: "Antigravity", driver: "antigravity" },
  {
    command: "gemini",
    label: "Gemini CLI",
    driver: "acpRegistry",
    acpArgs: ["--acp"],
    acpAgentId: "gemini",
  },
  {
    command: "droid",
    label: "Factory Droid",
    driver: "acpRegistry",
    acpArgs: ["exec", "--output-format", "acp-daemon"],
    acpAgentId: "factory-droid",
  },
  {
    command: "qwen",
    label: "Qwen Code",
    driver: "acpRegistry",
    acpArgs: ["--acp"],
    acpAgentId: "qwen-code",
  },
  {
    command: "codebuddy",
    label: "WorkBuddy (CodeBuddy)",
    driver: "acpRegistry",
    acpArgs: ["--acp"],
    acpAgentId: "codebuddy-code",
  },
] as const satisfies ReadonlyArray<{
  readonly command: string;
  readonly label: string;
  readonly driver: string;
  readonly acpArgs?: ReadonlyArray<string>;
  readonly acpAgentId?: string;
}>;
export type LocalAgentCatalogEntry = (typeof LOCAL_AGENT_CATALOG)[number];

export const DetectedLocalAgent = Schema.Struct({
  command: Schema.String,
  path: Schema.String,
});
export type DetectedLocalAgent = typeof DetectedLocalAgent.Type;

export const DetectLocalAgentsResult = Schema.Struct({
  agents: Schema.Array(DetectedLocalAgent),
});
export type DetectLocalAgentsResult = typeof DetectLocalAgentsResult.Type;
