import { AgentFeedbackKind, AgentFeedbackTrace } from "@n9tools/contracts";
import { resolveT4McpToolId } from "@n9tools/shared/t4McpToolPresentation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

// Code points, as the scrubber caps them, so a valid input stays a valid report after redaction.
const FeedbackText = Schema.String.check(Schema.isMaxCodePoints(300));

/** Turns the outline of a requested report covers at least. */
export const FEEDBACK_TRACE_TURNS = 5;

const reportFields = {
  kind: AgentFeedbackKind,
  subject: Schema.String.annotate({ description: "N9 tool name, `t4` command, or `general`." }),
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

/** What `t4_feedback` answers: the report, with only the size of what its trace attached. */
export const FeedbackSubmitResult = Schema.Struct({
  ...reportFields,
  ...storedFields,
  trace: Schema.NullOr(FeedbackTrace.mapFields(Struct.omit(["entries"]))),
});

export const FEEDBACK_AWAITING_APPROVAL_NOTE =
  "The user sees this report in a card and chooses there whether to send it and whether to include the conversation. Nothing is sent until they do, and you will not learn their choice. Do not wait for it or send it another way. Call again only if the user asks to change it; that shows a new card.";

/** What `t4_feedback` answers for a requested report: shown to the user, not yet sent. */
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
// Reports from no turn, such as `t4 feedback`, have no turn to count in.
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

/** The MCP client label `t4 feedback` signs in with, so its reports count as `cli`. */
export const FEEDBACK_CLI_CLIENT_LABEL = "t4 feedback cli";

/** Listed `t4` command paths a report may name. */
const T4_CLI_COMMANDS: ReadonlyArray<string> = [
  "t4",
  "t4 help",
  "t4 serve",
  "t4 app",
  "t4 pair",
  "t4 auth",
  "t4 auth connect-device",
  "t4 auth connect-device approve",
  "t4 auth connect-device list",
  "t4 auth connect-device revoke",
  "t4 auth pairing",
  "t4 auth pairing create",
  "t4 auth pairing list",
  "t4 auth pairing revoke",
  "t4 auth session",
  "t4 auth session issue",
  "t4 auth session list",
  "t4 auth session revoke",
  "t4 environment",
  "t4 environment name",
  "t4 environment link",
  "t4 environment list",
  "t4 environment unlink",
  "t4 browser",
  "t4 browser setup",
  "t4 project",
  "t4 project add",
  "t4 project remove",
  "t4 project rename",
  "t4 thread",
  "t4 thread list",
  "t4 thread start",
  "t4 thread send",
  "t4 thread show",
  "t4 thread configure",
  "t4 feedback",
  "t4 feedback list",
  "t4 workflow",
  "t4 workflow start",
  "t4 workflow list",
  "t4 workflow show",
  "t4 workflow resume",
  "t4 workflow cancel",
  "t4 workflow signal",
  "t4 workflow withdraw",
  "t4 workflow questions",
  "t4 workflow hooks",
  "t4 workflow store",
  "t4 workflow store list",
  "t4 workflow store set",
  "t4 workflow store delete",
  "t4 dynamic-workflow",
  "t4 dynamic-workflow start",
  "t4 dynamic-workflow stop",
  "t4 dynamic-workflow resume",
  "t4 dynamic-workflow show",
  "t4 dynamic-workflow list",
  "t4 up",
  "t4 status",
  "t4 service",
  "t4 service install",
  "t4 service restart",
  "t4 service uninstall",
  "t4 service status",
  "t4 service protect",
  "t4 update",
  "t4 install",
  "t4 uninstall",
  "t4 theme",
  "t4 theme set",
  "t4 theme clear",
  "t4 theme show",
  "t4 trace",
  "t4 trace summary",
  "t4 doctor",
  "t4 policy",
  "t4 policy show",
  "t4 policy check",
  "t4 policy templates",
  "t4 policy settings",
  "t4 triage",
  "t4 connect",
  "t4 connect link",
  "t4 connect login",
  "t4 connect logout",
  "t4 connect publish",
  "t4 connect request",
  "t4 connect request status",
  "t4 connect request cancel",
  "t4 connect status",
  "t4 connect unlink",
];

export type FeedbackInput = typeof FeedbackInput.Type;
export type FeedbackReport = typeof FeedbackReport.Type;

// The shared resolver knows the presented tools; the prefix covers the rest, such as these.
// Codex also registers `t4-code-direct` for N9 tools it keeps out of Code Mode.
const T4_PREFIX = /^(?:mcp[-_]{1,2})?t4[-_]?code(?:[-_]direct)?(?:_{1,2}|[.:/])/iu;

/** The bare name of a registered N9 tool however a provider prefixed it, else undefined. */
export const resolveT4ToolName = (name: string, toolNames: ReadonlyArray<string>) => {
  const tool = resolveT4McpToolId(name) ?? name.replace(T4_PREFIX, "");
  if (toolNames.includes(tool)) return tool;
  // OpenCode 2 prefixes tools with `t4-code-<thread>_`, underscores and all: the longest name wins.
  if (!/^t4-code-/iu.test(name)) return undefined;
  return toolNames
    .filter((candidate) => name.endsWith(`_${candidate}`))
    .toSorted((a, b) => b.length - a.length)[0];
};

/**
 * The stored subject: an N9 tool, a `t4` command, or `general` for anything else. An agent names
 * what it had trouble with, such as a bundled CLI; refusing that loses the report, and storing it
 * would send its free text.
 */
export const resolveFeedbackSubject = (value: string, toolNames: ReadonlyArray<string>) => {
  const subject = value.trim();
  if (T4_CLI_COMMANDS.includes(subject)) return subject;
  return resolveT4ToolName(subject, toolNames) ?? "general";
};
