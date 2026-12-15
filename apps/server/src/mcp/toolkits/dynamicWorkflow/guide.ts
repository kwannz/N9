// 职责：t4_dynamic_workflow 按需返回的作者指南文本（模型可见，随产品分发，不占常驻工具列表）。
// 边界：只描述脚本接口、限制与质量模式；不包含 N9 工具名，脚本在哪个产品里都能跑。
// 不变量：最终一段必须说明“脚本的返回值就是回到线程的结果”；示例脚本必须能通过预检。

/**
 * 作者指南由工具以 `guide: true` 返回，而不是注册成常驻工具或技能：
 * N9 没有技能分发机制，按需返回对所有 provider 一视同仁。
 */
export const DYNAMIC_WORKFLOW_GUIDE = `# Writing a dynamic workflow

A dynamic workflow is one JavaScript file that coordinates subagents for the current task. The
script runs in an isolated interpreter on the server. It fans work out with agent(), keeps the
intermediate values in its own variables, and returns one final value. Nothing a subagent returns
enters your context unless your script puts it there.

Use it when the user asked for a workflow, or when the job is genuinely wide: many independent
items, several rounds of fan-out, or results that are too large to collect by hand. For ordinary
work, keep using your normal tools. A workflow adds a user approval step and a background run.

## Script shape

The first statement is \`meta\`, a pure literal using only strings, numbers, booleans, arrays and
objects:

\`\`\`js
export const meta = {
  name: "route-audit",
  description: "Audit every route handler and propose one fix each",
  whenToUse: "Audits of many route files",
  phases: [{ title: "Read", detail: "one agent per handler" }],
};

const handlers = args.handlers;

const findings = await pipeline(handlers, (handler) =>
  agent(\`Audit \${handler} under src/routes. Report its inputs, failure modes and one concrete fix.\`, {
    label: handler,
    phase: "Read",
    schema: {
      type: "object",
      properties: {
        handler: { type: "string" },
        risk: { type: "string", enum: ["low", "medium", "high"] },
        fix: { type: "string" },
      },
      required: ["handler", "risk", "fix"],
      additionalProperties: false,
    },
  }),
);

const report = findings
  .map((finding) =>
    finding === null
      ? "- skipped: no result"
      : \`- \${finding.handler}: \${finding.risk}; \${finding.fix}\`,
  )
  .join("\\n");

return report;
\`\`\`

Top-level await works. The file is JavaScript, not TypeScript. Do not use \`import\`,
\`require\`, \`eval\`, \`Function\`, timers, the file system, the network or environment variables.

## Interface

- \`agent(prompt, options?)\` starts one subagent and waits for it. Without \`options.schema\` it
  returns the subagent's final text. With a JSON Schema it returns the validated object, retrying a
  malformed answer a few times. A skipped agent or a terminal provider error returns \`null\`.
  - \`label\`: a short display name for this agent.
  - \`phase\`: the \`meta.phases\` title this agent belongs to.
  - \`schema\`: a JSON Schema whose root is an object. Contradictory schemas are rejected before
    any agent starts.
  - \`model\`, \`effort\`: per-agent overrides; unsupported values fall back with a note.
  - \`agentType\`: \`"general-purpose"\` (the default), or the name of a \`.claude/agents/<name>.md\`
    definition in the project. Its body prefixes the agent's instructions. An unknown name fails
    instead of running the default agent.
  - \`isolation: "worktree"\`: run the agent in its own git worktree, cleaned up when it has no
    changes.
  - \`stallMs\`: how long a silent agent may run before it is restarted.
- \`pipeline(items, ...stages)\` sends every item through all stages independently. Each stage
  callback receives \`(previousValue, originalItem, index)\`. There is no barrier between stages.
  An item whose stage throws becomes \`null\` and skips its remaining stages.
- \`parallel(thunks)\` runs all thunks at once and waits for every one. It never rejects; a failed
  thunk's slot is \`null\`.
- \`phase(title)\`: start a new progress group. \`log(message)\`: write one narration line.
- \`args\`: the \`args\` value passed to the tool, unchanged. Use it for paths, lists and options
  instead of hard-coding them in the script.
- \`budget.total\`, \`budget.spent()\`, \`budget.remaining()\`: token budget when the endpoint
  reports usage. \`total\` is \`null\` when it does not; the limit is then not enforced.
- \`workflow(nameOrRef, args)\`: inline another workflow. One level of nesting only. It shares
  concurrency, counters, cancellation and the budget.

## Saved commands

A user can save a finished run as a named command. Project commands live in the nearest existing
\`.claude/workflows/\` folder between the working directory and the repository root; personal ones
in N9's own \`dynamic-workflows/\` folder (\`~/.claude/workflows/\` is read-only, so both sides of a
machine share commands). When the user writes \`/name\` followed by arguments (for example
\`/triage-issues 1024 1025\`), run that saved command instead of writing a new script: pass \`name\`
to the workflow tool and put the rest of the line into \`args\` as structured data, such as
\`{ "issues": [1024, 1025] }\`, not as prose. The approval card shows the resolved source file a
\`name\` or \`scriptPath\` run executes, so a project copy is told apart from a personal one; an
inline \`script\` has no source file. The same command keeps one remembered approval until one byte
of its script changes.

## Default to pipeline

Prefer \`pipeline\` for item-shaped work. Each item moves on as soon as its own stage finishes, so a
slow item does not hold back the others. Use \`parallel\` only when all results are genuinely needed
at the same moment, such as comparing several independent answers before a judge. A barrier is a
cost, not a default.

## Limits

- At most 1000 \`agent()\` calls per run.
- At most 4096 items in one \`parallel\` or \`pipeline\`.
- Default concurrency is min(16, CPU count - 2).
- \`Date.now()\`, \`Math.random()\`, \`new Date()\`, \`Date.parse()\` and \`new Date("...")\` throw: a
  rerun must make the same calls in the same order, and string dates follow the host timezone.
  Build dates from numeric parts (\`new Date(year, month, day)\` is UTC here) or pass a timestamp
  through \`args\`.
- A run that throws, is stopped, or is denied returns nothing useful; write the script so partial
  failure still produces a report.

## Quality patterns

1. Fan out over real items, not over a guessed count. Read the list once (from \`args\` or one
   agent), then map it.
2. Ask for structure. Use \`schema\` whenever the result feeds later stages or is summarized into a
   table; free text is for the final prose only.
3. Label every agent with the item it handles, and put agents in the phase they belong to. The
   user watches progress by label and phase.
4. Handle \`null\`. Collect failures separately and say what was skipped; never let one missing
   item erase the report.
5. Verify the risky findings. A cheap second stage that checks only high-risk items beats
   verifying everything.
6. Keep the final merge deterministic: sort by the original order or by risk, and do the summary
   in plain script code instead of spending another agent.

## The return value is the result

Whatever the script returns is delivered back to this thread as the run's result. A returned string
is shown directly; return the report the user asked for, not a status message or a restatement of
the plan. Prefer a concise, self-contained result, because the caller sees only that value.`;
