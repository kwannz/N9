import * as Schema from "effect/Schema";

/**
 * Agent CLIs T4 looks for on the environment's PATH, by the command each vendor installs.
 * Commands without a native driver run through a local ACP instance; their arguments come
 * from the official ACP Registry entries (gemini, factory-droid, qwen-code).
 */
export const LOCAL_AGENT_CATALOG = [
  { command: "claude", label: "Claude Code", driver: "claudeAgent" },
  { command: "codex", label: "Codex", driver: "codex" },
  { command: "cursor-agent", label: "Cursor", driver: "cursor" },
  { command: "opencode", label: "OpenCode", driver: "opencode" },
  { command: "pi", label: "Pi", driver: "pi" },
  { command: "kiro-cli", label: "Kiro", driver: "kiro" },
  { command: "agy", label: "Antigravity", driver: "antigravity" },
  { command: "gemini", label: "Gemini CLI", driver: "acpRegistry", acpArgs: ["--acp"] },
  {
    command: "droid",
    label: "Factory Droid",
    driver: "acpRegistry",
    acpArgs: ["exec", "--output-format", "acp-daemon"],
  },
  { command: "qwen", label: "Qwen Code", driver: "acpRegistry", acpArgs: ["--acp"] },
] as const satisfies ReadonlyArray<{
  readonly command: string;
  readonly label: string;
  readonly driver: string;
  readonly acpArgs?: ReadonlyArray<string>;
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
