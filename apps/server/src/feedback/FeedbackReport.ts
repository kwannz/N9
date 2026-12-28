import { AgentFeedbackKind, AgentFeedbackTrace } from "@n9tools/contracts";
import { resolveN9McpToolId } from "@n9tools/shared/n9McpToolPresentation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

// Code points, as the scrubber caps them, so a valid input stays a valid report after redaction.
const FeedbackText = Schema.String.check(Schema.isMaxCodePoints(300));

/** Turns the outline of a requested report covers at least. */
export const FEEDBACK_TRACE_TURNS = 5;

const reportFields = {
  kind: AgentFeedbackKind,
  subject: Schema.String.annotate({ description: "N9 tool name, `n9` command, or `general`." }),
  expected: FeedbackText,
  actual: FeedbackText,
  workaround: FeedbackText.annotate({ description: "What you did instead, or empty." }),
  // Annotate before the default: an annotation after it never reaches the JSON schema.
  userRequested: Schema.Boolean.annotate({ description: "The user asked for this report." }).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
};

export const FeedbackInput = Schema.Struct({
  ...reportFields,
  turns: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
    .annotate({
      description: "How many recent turns, counting this one, the problem spans.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
});

export const FeedbackTrace = AgentFeedbackTrace;
export type FeedbackTrace = AgentFeedbackTrace;

const storedFields = {
  id: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  source: Schema.Literals(["mcp", "cli"]),
  sent: Schema.Boolean,
};

export const FeedbackReport = Schema.Struct({
  ...reportFields,
  ...storedFields,
  trace: Schema.NullOr(FeedbackTrace),
});

/** What `n9_feedback` answers: the report, with only the size of what its trace attached. */
export const FeedbackSubmitResult = Schema.Struct({
  ...reportFields,
  ...storedFields,
  trace: Schema.NullOr(FeedbackTrace.mapFields(Struct.omit(["entries"]))),
});

export const FEEDBACK_AWAITING_APPROVAL_NOTE =
  "The user sees this report in a card and chooses there whether to send it and whether to include the conversation. Nothing is sent until they do, and you will not learn their choice. Do not wait for it or send it another way. Call again only if the user asks to change it; that shows a new card.";

/** What `n9_feedback` answers for a requested report: shown to the user, not yet sent. */
export const FeedbackAwaitingApproval = Schema.Struct({
  status: Schema.Literal("awaiting_approval"),
  note: Schema.String,
});
export type FeedbackAwaitingApproval = typeof FeedbackAwaitingApproval.Type;

export const FEEDBACK_OFF_MESSAGE =
  "Agent feedback is off. Turn it on in N9 under Settings > Labs, then try again.";

export class FeedbackOffError extends Schema.TaggedError<FeedbackOffError>()(
  "FeedbackOffError",
  {},
) {
  override get message() {
    return FEEDBACK_OFF_MESSAGE;
  }
}

export type FeedbackSource = "mcp" | "cli";

// Requested reports count when their card is shown, unprompted ones when stored.
export const MAX_REPORTS_PER_TURN = 3;
// Reports from no turn, such as `n9 feedback`, have no turn to count in.
export const MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR = 10;

// One machine sends a problem (a subject and the failed call it follows) once in this long, so a
// day's reports of a problem count machines. Repeats are kept here and not sent.
export const REPEAT_REPORT_WINDOW_HOURS = 24;

export class FeedbackLimitError extends Schema.TaggedError<FeedbackLimitError>()(
  "FeedbackLimitError",
  { scope: Schema.Literals(["turn", "hour", "cards"]) },
) {
  override get message() {
    switch (this.scope) {
      case "turn":
        return `This turn already sent ${MAX_REPORTS_PER_TURN} agent feedback reports; nothing was sent.`;
      case "cards":
        return `This turn already showed the user ${MAX_REPORTS_PER_TURN} agent feedback reports to approve; nothing was shown.`;
      case "hour":
        return `This machine already sent ${MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR} agent feedback reports outside a turn in the last hour; nothing was sent.`;
    }
  }
}

export class FeedbackNotRequestedError extends Schema.TaggedError<FeedbackNotRequestedError>()(
  "FeedbackNotRequestedError",
  { source: Schema.Literals(["mcp", "cli"]) },
) {
  override get message() {
    return this.source === "cli"
      ? "Agent feedback is set to When I ask: ask your agent in a thread to send it, so you can approve what is sent."
      : "Agent feedback is set to When I ask: send a report only when the user asks for one.";
  }
}

export class FeedbackStorageError extends Schema.TaggedError<FeedbackStorageError>()(
  "FeedbackStorageError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Could not save agent feedback.";
  }
}

/** The MCP client label `n9 feedback` signs in with, so its reports count as `cli`. */
export const FEEDBACK_CLI_CLIENT_LABEL = "n9 feedback cli";

/** Listed `n9` command paths a report may name. */
const N9_CLI_COMMANDS: ReadonlyArray<string> = [
  "n9",
  "n9 help",
  "n9 serve",
  "n9 app",
  "n9 pair",
  "n9 auth",
  "n9 auth connect-device",
  "n9 auth connect-device approve",
  "n9 auth connect-device list",
  "n9 auth connect-device revoke",
  "n9 auth pairing",
  "n9 auth pairing create",
  "n9 auth pairing list",
  "n9 auth pairing revoke",
  "n9 auth session",
  "n9 auth session issue",
  "n9 auth session list",
  "n9 auth session revoke",
  "n9 environment",
  "n9 environment name",
  "n9 environment link",
  "n9 environment list",
  "n9 environment unlink",
  "n9 browser",
  "n9 browser setup",
  "n9 project",
  "n9 project add",
  "n9 project remove",
  "n9 project rename",
  "n9 thread",
  "n9 thread list",
  "n9 thread start",
  "n9 thread send",
  "n9 thread show",
  "n9 thread configure",
  "n9 feedback",
  "n9 feedback list",
  "n9 workflow",
  "n9 workflow start",
  "n9 workflow list",
  "n9 workflow show",
  "n9 workflow resume",
  "n9 workflow cancel",
  "n9 workflow signal",
  "n9 workflow withdraw",
  "n9 workflow questions",
  "n9 workflow hooks",
  "n9 workflow store",
  "n9 workflow store list",
  "n9 workflow store set",
  "n9 workflow store delete",
  "n9 dynamic-workflow",
  "n9 dynamic-workflow start",
  "n9 dynamic-workflow stop",
  "n9 dynamic-workflow resume",
  "n9 dynamic-workflow show",
  "n9 dynamic-workflow list",
  "n9 up",
  "n9 status",
  "n9 service",
  "n9 service install",
  "n9 service restart",
  "n9 service uninstall",
  "n9 service status",
  "n9 service protect",
  "n9 update",
  "n9 install",
  "n9 uninstall",
  "n9 telemetry",
  "n9 theme",
  "n9 theme set",
  "n9 theme clear",
  "n9 theme show",
  "n9 trace",
  "n9 trace summary",
  "n9 doctor",
  "n9 policy",
  "n9 policy show",
  "n9 policy check",
  "n9 policy templates",
  "n9 policy settings",
  "n9 triage",
  "n9 connect",
  "n9 connect link",
  "n9 connect login",
  "n9 connect logout",
  "n9 connect publish",
  "n9 connect request",
  "n9 connect request status",
  "n9 connect request cancel",
  "n9 connect status",
  "n9 connect unlink",
];

export type FeedbackInput = typeof FeedbackInput.Type;
export type FeedbackReport = typeof FeedbackReport.Type;

// The shared resolver knows the presented tools; the prefix covers the rest, such as these.
// Codex also registers `n9-code-direct` for N9 tools it keeps out of Code Mode.
const N9_PREFIX = /^(?:mcp[-_]{1,2})?n9[-_]?code(?:[-_]direct)?(?:_{1,2}|[.:/])/iu;

/** The bare name of a registered N9 tool however a provider prefixed it, else undefined. */
export const resolveN9ToolName = (name: string, toolNames: ReadonlyArray<string>) => {
  const tool = resolveN9McpToolId(name) ?? name.replace(N9_PREFIX, "");
  if (toolNames.includes(tool)) return tool;
  // OpenCode 2 prefixes tools with `n9-code-<thread>_`, underscores and all: the longest name wins.
  if (!/^n9-code-/iu.test(name)) return undefined;
  return toolNames
    .filter((candidate) => name.endsWith(`_${candidate}`))
    .toSorted((a, b) => b.length - a.length)[0];
};

/**
 * The stored subject: an N9 tool, an `n9` command, or `general` for anything else. An agent names
 * what it had trouble with, such as a bundled CLI; refusing that loses the report, and storing it
 * would send its free text.
 */
export const resolveFeedbackSubject = (value: string, toolNames: ReadonlyArray<string>) => {
  const subject = value.trim();
  if (N9_CLI_COMMANDS.includes(subject)) return subject;
  return resolveN9ToolName(subject, toolNames) ?? "general";
};
