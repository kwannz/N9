// The executable rows of the rooms test matrix. Each row drives a lane's server through its RPCs
// and fails with a deterministic check on room, timeline or scheduled-task state, never on what a
// model "meant".
import type * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type AuthGrantScope,
  CommandId,
  type ModelSelection,
  type ProjectId,
  type RoomBot,
  type RoomId,
  type RoomMemberId,
  type RoomReplyPolicy,
  type RoomSummary,
  type RoomTimeline,
  type RoomTimelineItem,
  type RuntimeMode,
  type ScheduledTaskId,
  type ScheduledTaskUpsertSchedule,
  ThreadId,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type { FaultKind, FaultProxy } from "./faultProxy.ts";
import { describeFailure, type WsClient } from "./simRpc.ts";
import { nextHumanMessage } from "./simUser.ts";
import { ErrorClass } from "./verdict.ts";

export type SimEnv = NodeServices.NodeServices | SecureRandom.SecureRandom | Scope.Scope;

export interface LaneContext {
  readonly lane: string;
  readonly home: string;
  /** The current full-access client; a restart replaces it. */
  readonly rpc: () => WsClient;
  readonly connectAs: (
    scopes: ReadonlyArray<AuthGrantScope>,
  ) => Effect.Effect<WsClient, LaneError, SimEnv>;
  /** Kills the lane's own server PID tree and starts it again on the same home and port. */
  readonly restartServer: Effect.Effect<void, LaneError, SimEnv>;
  readonly proxy: FaultProxy;
  readonly fault: FaultKind;
  readonly model: ModelSelection;
  readonly project: { readonly id: ProjectId; readonly workspace: string };
  readonly apiKey: Redacted.Redacted<string>;
  /** Names the room whose timeline goes into the verdict. */
  readonly watchRoom: (roomId: RoomId) => void;
  readonly note: (line: string) => void;
}

export interface Scenario {
  readonly title: string;
  /** The fault a lane arms when the command line names none. */
  readonly fault: FaultKind;
  /** Test-only server knobs this row needs. */
  readonly serverEnv?: Readonly<Record<string, string>>;
  readonly run: (ctx: LaneContext) => Effect.Effect<void, ScenarioFailure, SimEnv>;
}

export class SimAssertion extends Schema.TaggedError<SimAssertion>()("SimAssertion", {
  message: Schema.String,
}) {}

export class SimTimeout extends Schema.TaggedError<SimTimeout>()("SimTimeout", {
  label: Schema.String,
}) {}

/** A lane step outside the scenario itself: starting the server, signing in, reconnecting. */
export class LaneError extends Schema.TaggedError<LaneError>()("LaneError", {
  stage: Schema.Literals(["setup", "login"]),
  message: Schema.String,
}) {}

/** Every way a row can fail, folded into the class and reason its verdict reports. */
export class ScenarioFailure extends Schema.TaggedError<ScenarioFailure>()("ScenarioFailure", {
  errorClass: ErrorClass,
  reason: Schema.String,
}) {}

const isScenarioFailure = Schema.is(ScenarioFailure);
const isSimAssertion = Schema.is(SimAssertion);
const isSimTimeout = Schema.is(SimTimeout);
const isLaneError = Schema.is(LaneError);

export const classify = (error: unknown): ScenarioFailure => {
  if (isScenarioFailure(error)) return error;
  if (isSimAssertion(error)) {
    return new ScenarioFailure({ errorClass: "assertion", reason: error.message });
  }
  if (isSimTimeout(error)) {
    return new ScenarioFailure({
      errorClass: "timeout",
      reason: `Timed out waiting until ${error.label}.`,
    });
  }
  if (isLaneError(error)) {
    return new ScenarioFailure({ errorClass: error.stage, reason: error.message });
  }
  const message =
    typeof error === "object" && error !== null ? Reflect.get(error, "message") : undefined;
  return new ScenarioFailure({
    errorClass: "rpc",
    reason:
      typeof message === "string" && message !== ""
        ? `${describeFailure(error)}: ${message}`
        : describeFailure(error),
  });
};

const row =
  <E>(run: (ctx: LaneContext) => Effect.Effect<void, E, SimEnv>) =>
  (ctx: LaneContext) =>
    run(ctx).pipe(Effect.mapError(classify));

const check = (ok: boolean, message: string) =>
  ok ? Effect.void : Effect.fail(new SimAssertion({ message }));

/** The ask deadline default the server reads, so a lane can wait one minute, not thirty. */
const ASK_DEADLINE_ENV = "N9CODE_ROOM_ASK_DEADLINE_MS";

const uuid = SecureRandom.SecureRandom.pipe(Effect.flatMap((random) => random.uuidV4()));

const ignoringRule =
  "Never write @mentions of other bots in your replies. Keep every reply to one or two sentences.";

const terse = (name: string) =>
  `You are ${name}, a terse assistant in a group chat. Do exactly what you are asked. ${ignoringRule}`;

const createBot = Effect.fn("sim.createBot")(function* (
  ctx: LaneContext,
  name: string,
  persona: string,
  runtimeModeLimit: RuntimeMode = "auto-accept-edits",
) {
  return yield* ctx.rpc()["rooms.createBot"]({
    name,
    persona,
    defaultModel: ctx.model,
    runtimeModeLimit,
  });
});

const createRoom = Effect.fn("sim.createRoom")(function* (
  ctx: LaneContext,
  name: string,
  replyPolicy: RoomReplyPolicy,
  bots: ReadonlyArray<RoomBot>,
  handoffLimit = 8,
) {
  const created = yield* ctx.rpc()["rooms.create"]({
    name,
    projectId: ctx.project.id,
    replyPolicy,
    handoffLimit,
    hostName: "Sim",
  });
  ctx.watchRoom(created.room.id);
  let summary = created;
  for (const bot of bots) {
    summary = yield* ctx.rpc()["rooms.addMember"]({ roomId: created.room.id, botId: bot.id });
  }
  return summary;
});

const post = (ctx: LaneContext, roomId: RoomId, text: string, commandId?: string) =>
  ctx.rpc()["rooms.postMessage"]({
    roomId,
    text,
    ...(commandId === undefined ? {} : { commandId }),
  });

const timelineOf = (ctx: LaneContext, roomId: RoomId) =>
  ctx.rpc()["rooms.timeline"]({ roomId, limit: 400 });

const memberOf = (summary: Pick<RoomSummary, "members">, bot: RoomBot): RoomMemberId => {
  const member = summary.members.find((candidate) => candidate.botId === bot.id);
  if (member === undefined) throw new Error(`${bot.name} is not a member.`);
  return member.memberId;
};

type TimelineMessage = Extract<RoomTimelineItem, { readonly type: "message" }>;
type TimelinePost = Extract<RoomTimelineItem, { readonly type: "post" }>;

const messagesOf = (timeline: RoomTimeline): ReadonlyArray<TimelineMessage> =>
  timeline.items.filter((item): item is TimelineMessage => item.type === "message");

const postsOf = (timeline: RoomTimeline): ReadonlyArray<TimelinePost> =>
  timeline.items.filter((item): item is TimelinePost => item.type === "post");

const repliesOf = (timeline: RoomTimeline, bot: RoomBot) =>
  messagesOf(timeline).filter(
    (item) =>
      item.role === "assistant" && item.author.kind === "bot" && item.author.botId === bot.id,
  );

const threadsOf = (timeline: RoomTimeline, bot: RoomBot) =>
  new Set(
    timeline.members.flatMap((member) =>
      member.botId === bot.id
        ? [member.threadId, ...member.threads.map((thread) => thread.threadId)]
        : [],
    ),
  );

/** Messages a bot received from another bot: asks, handoffs and answers routed into its threads. */
const deliveriesTo = (timeline: RoomTimeline, bot: RoomBot) => {
  const threads = threadsOf(timeline, bot);
  return messagesOf(timeline).filter(
    (item) => item.role === "user" && item.author.kind === "bot" && threads.has(item.threadId),
  );
};

const ordersIncrease = (timeline: RoomTimeline) =>
  timeline.items.every(
    // Human posts that wake nobody add no event, so consecutive ones can share an order.
    (item, index) => index === 0 || item.order >= timeline.items[index - 1]!.order,
  );

const waitFor = Effect.fn("sim.waitFor")(function* <A, E, R>(
  label: string,
  timeoutMs: number,
  probe: Effect.Effect<A | undefined, E, R>,
) {
  const deadline = (yield* Clock.currentTimeMillis) + timeoutMs;
  for (;;) {
    const value = yield* probe;
    if (value !== undefined) return value;
    if ((yield* Clock.currentTimeMillis) >= deadline) return yield* new SimTimeout({ label });
    yield* Effect.sleep("2 seconds");
  }
});

const timelineWhere = (
  ctx: LaneContext,
  roomId: RoomId,
  label: string,
  timeoutMs: number,
  predicate: (timeline: RoomTimeline) => boolean,
) =>
  waitFor(
    label,
    timeoutMs,
    Effect.map(timelineOf(ctx, roomId), (timeline) => (predicate(timeline) ? timeline : undefined)),
  );

/**
 * Waits until nothing is queued and the timeline has not moved for `quietMs`. A bot mid-turn
 * shows no state over RPC, so quiet time is the only signal that it finished.
 */
const settle = Effect.fn("sim.settle")(function* (
  ctx: LaneContext,
  roomId: RoomId,
  quietMs = 30_000,
  timeoutMs = 300_000,
) {
  let fingerprint = "";
  let since = yield* Clock.currentTimeMillis;
  return yield* waitFor(
    "the room settles",
    timeoutMs,
    Effect.gen(function* () {
      const timeline = yield* timelineOf(ctx, roomId);
      const now = yield* Clock.currentTimeMillis;
      const next = `${timeline.latestSequence ?? -1}:${timeline.items.length}:${timeline.state.pending.length}`;
      if (next !== fingerprint) {
        fingerprint = next;
        since = now;
        return undefined;
      }
      // A paused room keeps its queue for resume, so only a running room must drain.
      const drained = timeline.state.paused || timeline.state.pending.length === 0;
      return drained && now - since >= quietMs ? timeline : undefined;
    }),
  );
});

const recipientsOf = (result: {
  readonly recipients: ReadonlyArray<RoomMemberId>;
  readonly queued: ReadonlyArray<RoomMemberId>;
}) => new Set([...result.recipients, ...result.queued]);

const sameSet = <A>(left: ReadonlySet<A>, right: ReadonlyArray<A>) =>
  left.size === right.length && right.every((value) => left.has(value));

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

interface SyntheticBotTemplateBundleV1 {
  readonly slug: string;
  readonly manifest: Readonly<Record<string, unknown>>;
  readonly soul: string;
}

const writeSyntheticBotBundle = Effect.fn("sim.writeSyntheticBotBundle")(function* (
  ctx: LaneContext,
  bundle: SyntheticBotTemplateBundleV1,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(ctx.home, "synthetic-bot-bundles", bundle.slug);
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.writeFileString(path.join(directory, "bot.json"), yield* encodeJson(bundle.manifest));
  yield* fs.writeFileString(path.join(directory, "SOUL.md"), bundle.soul);
  return directory;
});

const createTemplateFixture = Effect.fn("sim.createTemplateFixture")(function* (
  ctx: LaneContext,
  input: {
    readonly name: string;
    readonly persona: string;
    readonly runtimeModeLimit?: RuntimeMode;
    readonly seedNotes?: ReadonlyArray<string>;
  },
) {
  return yield* ctx.rpc()["botTemplates.create"]({
    name: input.name,
    spec: {
      persona: input.persona,
      defaultModel: ctx.model,
      runtimeModeLimit: input.runtimeModeLimit ?? "approval-required",
      allowMcp: true,
      skills: [],
      seedNotes: [...(input.seedNotes ?? [])],
    },
  });
});

const botNamed = Effect.fn("sim.botNamed")(function* (ctx: LaneContext, name: string) {
  const { bots } = yield* ctx.rpc()["rooms.listBots"]({});
  return bots.find((bot) => bot.name === name);
});

/** Fails unless `effect` fails: for calls a reduced client or a gone room must not get through. */
const refused = <A, E, R>(label: string, effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.exit(effect), (exit) =>
    exit._tag === "Success"
      ? Effect.fail(new SimAssertion({ message: `${label} was accepted.` }))
      : Effect.succeed(describeFailure(Cause.squash(exit.cause))),
  );

const modelCallsSince = (ctx: LaneContext, before: number) =>
  Effect.map(ctx.proxy.stats, (stats) => stats.modelCalls - before);

/** More model calls than this for one failing turn is a retry storm. */
const RETRY_BUDGET = 8;

/** Health is derived on timeline reads only; `rooms.get` members never carry it. */
const healthOf = (timeline: RoomTimeline, memberId: RoomMemberId) =>
  timeline.members.find((candidate) => candidate.memberId === memberId)?.health;

const n1 = Effect.fn("sim.N1")(function* (ctx: LaneContext) {
  const alpha = yield* createBot(ctx, "Alpha", terse("Alpha"));
  const beta = yield* createBot(ctx, "Beta", terse("Beta"));
  const room = yield* createRoom(ctx, "n1-room", "all", [alpha, beta]);
  const text = yield* nextHumanMessage({
    apiKey: ctx.apiKey,
    persona: "You are a product manager starting a small project.",
    transcript: [],
    goal: "ask every bot to say in one sentence which part of a todo app it would build first",
    fallback: "Everyone: in one sentence, which part of a todo app would you build first?",
  });
  const posted = yield* post(ctx, room.room.id, text);
  yield* check(
    sameSet(recipientsOf(posted), [memberOf(room, alpha), memberOf(room, beta)]),
    "replyPolicy all did not route the utterance to both bots.",
  );
  yield* timelineWhere(ctx, room.room.id, "both bots reply", 300_000, (timeline) =>
    [alpha, beta].every((bot) => repliesOf(timeline, bot).length > 0),
  );
  const timeline = yield* settle(ctx, room.room.id);
  yield* check(ordersIncrease(timeline), "Timeline orders are not strictly increasing.");
  yield* check(timeline.state.humanUtteranceCount === 1, "The human utterance count is not 1.");
  const threads = timeline.members.flatMap((member) => member.threads.map((t) => t.threadId));
  yield* check(new Set(threads).size === threads.length, "Two members share a thread.");
  yield* check(
    timeline.members.every((member) => member.kind === "human" || member.threads.length >= 1),
    "A bot member has no thread for its folder.",
  );
});

const n2 = Effect.fn("sim.N2")(function* (ctx: LaneContext) {
  const alpha = yield* createBot(ctx, "Alpha", terse("Alpha"));
  const beta = yield* createBot(ctx, "Beta", terse("Beta"));
  const room = yield* createRoom(ctx, "n2-room", "mentions", [alpha, beta]);
  const posted = yield* post(
    ctx,
    room.room.id,
    "@Alpha reply with the single word ACK. This is not a mention: `@Beta`\n> @Beta is quoted here.",
  );
  yield* check(
    sameSet(recipientsOf(posted), [memberOf(room, alpha)]),
    "Mentions inside code or quotes woke someone other than Alpha.",
  );
  yield* timelineWhere(
    ctx,
    room.room.id,
    "Alpha replies",
    240_000,
    (timeline) => repliesOf(timeline, alpha).length > 0,
  );
  const timeline = yield* settle(ctx, room.room.id);
  yield* check(
    repliesOf(timeline, beta).length === 0,
    "Beta replied although only Alpha was named.",
  );
});

const n3 = Effect.fn("sim.N3")(function* (ctx: LaneContext) {
  const alpha = yield* createBot(
    ctx,
    "Alpha",
    `You are Alpha in room "n3-room" with Beta. When the human asks you to consult Beta, call the n9_room_ask tool with room "n3-room", target "Beta" and the question, then wait. When Beta's answer arrives, reply with one sentence that includes it. ${ignoringRule}`,
  );
  const beta = yield* createBot(
    ctx,
    "Beta",
    `You are Beta. When another bot asks you a question, answer it in one short sentence. ${ignoringRule}`,
  );
  const room = yield* createRoom(ctx, "n3-room", "mentions", [alpha, beta]);
  yield* post(
    ctx,
    room.room.id,
    "@Alpha use n9_room_ask to ask Beta what the capital of France is, then tell me the answer.",
  );
  yield* timelineWhere(
    ctx,
    room.room.id,
    "Beta answers and Alpha follows up",
    360_000,
    (timeline) => {
      const betaReplies = repliesOf(timeline, beta);
      const firstAnswer = betaReplies[0]?.order;
      return (
        firstAnswer !== undefined &&
        repliesOf(timeline, alpha).some((reply) => reply.order > firstAnswer)
      );
    },
  );
  const timeline = yield* settle(ctx, room.room.id);
  yield* check(timeline.state.openAsks.length === 0, "An open ask is left after the answer.");
  yield* check(
    deliveriesTo(timeline, alpha).length === 1,
    `Alpha was woken by ${deliveriesTo(timeline, alpha).length} bot deliveries, expected one answer.`,
  );
  const context = yield* ctx.rpc()["rooms.context"]({ roomId: room.room.id });
  yield* check(context.ledger.items.length === 0, "The work ledger still has items.");
});

const n4 = Effect.fn("sim.N4")(function* (ctx: LaneContext) {
  const alpha = yield* createBot(
    ctx,
    "Alpha",
    `You are Alpha in room "n4-room" with Beta. When asked, create the requested file in your working folder, commit it with git, read the full 40-character hash with git rev-parse HEAD, then call n9_room_tell with room "n4-room", target "Beta" and a handoff whose evidence is [{"kind":"file","path":<the file>,"commit":<the hash>}], openQuestions [], and nextStep "review the file". ${ignoringRule}`,
    "full-access",
  );
  const beta = yield* createBot(
    ctx,
    "Beta",
    `You are Beta. When you receive a handoff, read the file it names and reply with one sentence confirming what it says. ${ignoringRule}`,
    "full-access",
  );
  const room = yield* createRoom(ctx, "n4-room", "mentions", [alpha, beta]);
  yield* post(
    ctx,
    room.room.id,
    "@Alpha create notes/alpha.txt containing 'hello from alpha', commit it, and hand it to Beta for review.",
  );
  yield* timelineWhere(
    ctx,
    room.room.id,
    "Beta takes over after the handoff",
    420_000,
    (timeline) => {
      const received = deliveriesTo(timeline, beta)[0]?.order;
      return (
        received !== undefined && repliesOf(timeline, beta).some((reply) => reply.order > received)
      );
    },
  );
  const timeline = yield* settle(ctx, room.room.id);
  yield* check(timeline.state.handoffCount >= 1, "No handoff was counted.");
  const context = yield* ctx.rpc()["rooms.context"]({ roomId: room.room.id });
  ctx.note(
    `ledger after handoff: ${context.ledger.items.map((item) => `${item.kind}:${item.memberId}`).join(", ") || "empty"}`,
  );
  yield* check(
    context.summary === null || context.summary.text.length > 0,
    "The rolling summary is empty after a handoff.",
  );
});

const n5 = Effect.fn("sim.N5")(function* (ctx: LaneContext) {
  const alpha = yield* createBot(
    ctx,
    "Alpha",
    `You are Alpha in room "n5-room". When asked for a status, call n9_room_post with room "n5-room" and a text starting with "STATUS:". Do not ask or hand off to anyone. ${ignoringRule}`,
  );
  const beta = yield* createBot(ctx, "Beta", terse("Beta"));
  const room = yield* createRoom(ctx, "n5-room", "mentions", [alpha, beta]);
  yield* post(
    ctx,
    room.room.id,
    "@Alpha post a status update to the room saying you are starting.",
  );
  yield* timelineWhere(ctx, room.room.id, "a STATUS post appears", 240_000, (timeline) =>
    postsOf(timeline).some((item) => item.text.includes("STATUS:")),
  );
  const timeline = yield* settle(ctx, room.room.id);
  const posts = postsOf(timeline);
  yield* check(
    posts.every((item) => item.author.kind === "bot" && item.author.botId === alpha.id),
    "A status post is not authored by Alpha.",
  );
  yield* check(
    new Set(posts.map((item) => item.messageId)).size === posts.length,
    "A status post appears twice in the timeline.",
  );
  yield* check(timeline.state.handoffCount === 0, "A status post counted as a handoff.");
  yield* check(deliveriesTo(timeline, beta).length === 0, "A status post was delivered to Beta.");
  yield* check(repliesOf(timeline, beta).length === 0, "A status post woke Beta.");
});

const n9 = Effect.fn("sim.N9")(function* (ctx: LaneContext) {
  const alpha = yield* createBot(ctx, "Alpha", terse("Alpha"));
  const threadId = ThreadId.make(yield* uuid);
  yield* ctx.rpc()["orchestration.dispatchCommand"]({
    type: "thread.create",
    commandId: CommandId.make(yield* uuid),
    threadId,
    projectId: ctx.project.id,
    title: "Sim summon thread",
    modelSelection: ctx.model,
    runtimeMode: "auto-accept-edits",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const commandId = yield* uuid;
  const first = yield* ctx.rpc()["rooms.summon"]({
    threadId,
    text: "@Alpha say hi in three words.",
    commandId,
  });
  ctx.watchRoom(first.room.room.id);
  yield* check(
    recipientsOf(first.post).has(memberOf(first.room, alpha)),
    "The first summon did not wake Alpha.",
  );
  const retried = yield* ctx.rpc()["rooms.summon"]({
    threadId,
    text: "@Alpha say hi in three words.",
    commandId,
  });
  yield* check(
    retried.post.utteranceNumber === first.post.utteranceNumber,
    "Retrying a summon with the same commandId spoke twice.",
  );
  yield* settle(ctx, first.room.room.id);
  yield* ctx.rpc()["rooms.archive"]({ roomId: first.room.room.id });
  const second = yield* ctx.rpc()["rooms.summon"]({ threadId, text: "@Alpha are you back?" });
  yield* check(second.room.room.id === first.room.room.id, "The second summon made a new room.");
  yield* check(second.room.room.archivedAt === null, "The second summon left the room archived.");
  yield* check(!second.room.state.paused, "The second summon left the room stopped.");
  yield* settle(ctx, first.room.room.id);
});

const n11 = Effect.fn("sim.N11")(function* (ctx: LaneContext) {
  yield* createTemplateFixture(ctx, {
    name: "NoteBot",
    persona: "You keep notes about the user's preferences.\n",
  });
  const listed = yield* botNamed(ctx, "NoteBot");
  if (listed === undefined) return yield* new SimAssertion({ message: "NoteBot was not created." });
  const added = yield* ctx.rpc()["rooms.addBotNote"]({ botId: listed.id, text: "prefers tabs" });
  yield* ctx.rpc()["rooms.updateBotNote"]({
    botId: listed.id,
    noteId: added.noteId,
    text: "prefers spaces",
  });
  const { notes } = yield* ctx.rpc()["rooms.botNotes"]({ botId: listed.id });
  yield* check(
    notes.length === 1 && notes[0]?.text === "prefers spaces",
    `Notes after the edit: ${notes.map((note) => note.text).join(" | ")}.`,
  );
  ctx.note("Bots cannot propose notes over RPC yet; only the person path is checked.");
});

const scheduleIntoRoom = Effect.fn("sim.scheduleIntoRoom")(function* (
  ctx: LaneContext,
  roomId: RoomId,
  input: {
    readonly title: string;
    readonly prompt: string;
    readonly schedule: ScheduledTaskUpsertSchedule;
    readonly gateScript?: string;
  },
) {
  const result = yield* ctx.rpc()["scheduledTasks.upsert"]({
    title: input.title,
    prompt: input.prompt,
    enabled: true,
    schedule: input.schedule,
    projectId: ctx.project.id,
    workspaceStrategy: { type: "root" },
    modelSelection: ctx.model,
    runtimeMode: "auto-accept-edits",
    interactionMode: "default",
    ...(input.gateScript === undefined ? {} : { gateScript: input.gateScript }),
    roomId,
  });
  return result.task;
});

const taskById = Effect.fn("sim.taskById")(function* (ctx: LaneContext, id: ScheduledTaskId) {
  const list = yield* ctx.rpc()["scheduledTasks.subscribe"]({}).pipe(Stream.runHead);
  const task = Option.getOrUndefined(list)?.tasks.find((candidate) => candidate.id === id);
  if (task === undefined) return yield* new SimAssertion({ message: `Task ${id} is gone.` });
  return task;
});

const runNow = (ctx: LaneContext, id: ScheduledTaskId) =>
  ctx.rpc()["scheduledTasks.runNow"]({ id });

/** The reasons ScheduledTaskService records for a room run it skipped. */
const SKIPPED_STOPPED = "The room is stopped.";
const SKIPPED_ARCHIVED = "The room is archived.";
const SKIPPED_GONE = "The room no longer exists.";

const skippedFor = (
  task: { readonly lastRunStatus: string; readonly lastRunError: string | null },
  reason: string,
) => task.lastRunStatus === "skipped" && task.lastRunError === reason;

const n6 = Effect.fn("sim.N6")(function* (ctx: LaneContext) {
  const alpha = yield* createBot(ctx, "Alpha", terse("Alpha"));
  const room = yield* createRoom(ctx, "n6-room", "mentions", [alpha]);
  const task = yield* scheduleIntoRoom(ctx, room.room.id, {
    title: "Sim tick",
    prompt: "@Alpha reply with the word TICK.",
    schedule: { type: "interval", everyMs: 60_000 },
  });
  const ticked = yield* waitFor(
    "two interval runs",
    260_000,
    Effect.map(taskById(ctx, task.id), (current) => (current.runCount >= 2 ? current : undefined)),
  );
  yield* ctx.rpc()["scheduledTasks.setEnabled"]({ id: ticked.id, enabled: false });
  const timeline = yield* settle(ctx, room.room.id);
  yield* check(
    timeline.state.humanUtteranceCount >= 2,
    `The room got ${timeline.state.humanUtteranceCount} scheduled posts for ${ticked.runCount} runs.`,
  );
  yield* check(repliesOf(timeline, alpha).length >= 2, "Scheduled posts did not wake Alpha twice.");
});

const n7 = Effect.fn("sim.N7")(function* (ctx: LaneContext) {
  const alpha = yield* createBot(ctx, "Alpha", terse("Alpha"));
  const room = yield* createRoom(ctx, "n7-room", "mentions", [alpha]);
  const runAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: 90 }));
  const once = yield* scheduleIntoRoom(ctx, room.room.id, {
    title: "Sim once",
    prompt: "@Alpha reply with the word ONCE.",
    schedule: { type: "once", runAt },
  });
  const gated = yield* scheduleIntoRoom(ctx, room.room.id, {
    title: "Sim gated",
    prompt: "@Alpha reply with the word GATED.",
    schedule: { type: "interval", everyMs: 3_600_000 },
    gateScript: "exit 1",
  });
  yield* runNow(ctx, gated.id);
  yield* timelineWhere(ctx, room.room.id, "run-now posts past the gate", 120_000, (timeline) =>
    messagesOf(timeline).some((item) => item.role === "user" && item.text.includes("GATED")),
  );
  yield* waitFor(
    "the once task fires",
    240_000,
    Effect.map(taskById(ctx, once.id), (current) => (current.runCount >= 1 ? current : undefined)),
  );
  yield* Effect.sleep("70 seconds");
  const after = yield* taskById(ctx, once.id);
  yield* check(after.runCount === 1, `The once task ran ${after.runCount} times.`);
  yield* ctx.rpc()["scheduledTasks.setEnabled"]({ id: gated.id, enabled: false });
  const timeline = yield* settle(ctx, room.room.id);
  const onceText = (item: TimelineMessage) => item.role === "user" && item.text.includes("ONCE");
  yield* check(
    messagesOf(timeline).filter(onceText).length === 1,
    "The once prompt did not reach the room exactly once.",
  );
});

/** Disabled so no real slot fires mid-lane; run-now still reads the focus. */
const setHeartbeat = (ctx: LaneContext, roomId: RoomId, memberId: RoomMemberId, focus: string) =>
  ctx.rpc()["rooms.updateMemberHeartbeat"]({
    roomId,
    memberId,
    heartbeat: { enabled: false, preset: "every-2h", weekdaysOnly: false, focus },
  });

const runHeartbeat = (ctx: LaneContext, roomId: RoomId, memberId: RoomMemberId) =>
  ctx.rpc()["rooms.runHeartbeatNow"]({ roomId, memberId });

const heartbeatPersona = `You are Alpha, a watchful bot. On a heartbeat check-in, look at the focus you were given. If there is nothing to report, answer with exactly NO_REPLY and nothing else. Otherwise report the finding in one sentence. ${ignoringRule}`;

const n8 = Effect.fn("sim.N8")(function* (ctx: LaneContext) {
  const alpha = yield* createBot(ctx, "Alpha", heartbeatPersona);
  const room = yield* createRoom(ctx, "n8-room", "mentions", [alpha]);
  const member = memberOf(room, alpha);
  yield* setHeartbeat(ctx, room.room.id, member, "Nothing needs attention; answer NO_REPLY.");
  const before = yield* timelineOf(ctx, room.room.id);
  yield* runHeartbeat(ctx, room.room.id, member);
  yield* Effect.sleep("20 seconds");
  const quiet = yield* settle(ctx, room.room.id);
  yield* check(
    repliesOf(quiet, alpha).length === repliesOf(before, alpha).length,
    "A NO_REPLY heartbeat posted to the timeline.",
  );
  yield* setHeartbeat(ctx, room.room.id, member, "Report the code word FINDING-42 as a finding.");
  yield* runHeartbeat(ctx, room.room.id, member);
  yield* timelineWhere(ctx, room.room.id, "a heartbeat finding is posted", 240_000, (timeline) =>
    repliesOf(timeline, alpha).some((reply) => reply.text.includes("FINDING")),
  );
  const timeline = yield* settle(ctx, room.room.id);
  yield* check(timeline.state.humanUtteranceCount === 0, "A heartbeat counted as a human post.");
});

/** One bot, one failing turn under the armed fault, then a clean turn proving the room recovers. */
const failingTurn = Effect.fn("sim.failingTurn")(function* (
  ctx: LaneContext,
  name: string,
  options: { readonly windowMs: number; readonly expectHealth?: ReadonlyArray<string> },
) {
  const alpha = yield* createBot(ctx, "Alpha", terse("Alpha"));
  const room = yield* createRoom(ctx, name, "mentions", [alpha]);
  const member = memberOf(room, alpha);
  const calls = (yield* ctx.proxy.stats).modelCalls;
  yield* ctx.proxy.arm({ kind: ctx.fault, hangMs: options.windowMs + 30_000 });
  yield* post(ctx, room.room.id, "@Alpha reply with the word PONG.");
  yield* Effect.sleep(options.windowMs);
  const during = yield* timelineOf(ctx, room.room.id);
  const spent = yield* modelCallsSince(ctx, calls);
  ctx.note(`model calls under fault ${ctx.fault}: ${spent}`);
  yield* check(spent >= 1, "The turn never reached the gateway.");
  yield* check(spent <= RETRY_BUDGET, `${spent} model calls for one failing turn: a retry storm.`);
  yield* check(
    !repliesOf(during, alpha).some((reply) => reply.text.includes("PONG")),
    "A faulted turn still produced the answer.",
  );
  const health = healthOf(during, member);
  if (health !== undefined && options.expectHealth !== undefined) {
    yield* check(
      options.expectHealth.includes(health),
      `Member health is ${health}, expected one of ${options.expectHealth.join(", ")}.`,
    );
  }
  yield* ctx.proxy.arm({ kind: "none" });
  const lastOrder = during.items.at(-1)?.order ?? -1;
  const retry = yield* nextHumanMessage({
    apiKey: ctx.apiKey,
    persona: "You are a developer whose bot just failed.",
    transcript: messagesOf(during).map((item) => `${item.author.name}: ${item.text}`),
    goal: "ask @Alpha to try again and reply with the word RECOVERED",
    fallback: "@Alpha please try again and reply with the word RECOVERED.",
    mustInclude: ["@Alpha"],
  });
  yield* post(ctx, room.room.id, retry);
  yield* timelineWhere(
    ctx,
    room.room.id,
    "Alpha answers after the fault clears",
    300_000,
    (timeline) => repliesOf(timeline, alpha).some((reply) => reply.order > lastOrder),
  );
  const settled = yield* settle(ctx, room.room.id);
  yield* check(settled.state.pending.length === 0, "Deliveries are still queued after recovery.");
});

const f1 = Effect.fn("sim.F1")(function* (ctx: LaneContext) {
  const badKey = yield* refused(
    "Signing in with an invalid key",
    ctx.rpc()["server.gatewayKeyLogin"]({
      gateway: "berserk",
      origin: ctx.proxy.origin,
      apiKey: Redacted.make("sk-sim-invalid-key"),
    }),
  );
  yield* check(badKey.startsWith("NoexpLoginError"), `An invalid key failed as ${badKey}.`);
  yield* failingTurn(ctx, "f1-room", { windowMs: 90_000, expectHealth: ["crashed"] });
});

const f2 = Effect.fn("sim.F2")(function* (ctx: LaneContext) {
  yield* failingTurn(ctx, "f2-room", { windowMs: 90_000, expectHealth: ["crashed"] });
});

const f3 = Effect.fn("sim.F3")(function* (ctx: LaneContext) {
  const alpha = yield* createBot(ctx, "Alpha", terse("Alpha"));
  const room = yield* createRoom(ctx, "f3-room", "mentions", [alpha]);
  yield* ctx.proxy.arm({ kind: ctx.fault, times: 2, retryAfterSeconds: 2 });
  yield* post(ctx, room.room.id, "@Alpha reply with the word PONG.");
  yield* timelineWhere(
    ctx,
    room.room.id,
    "Alpha answers after backoff",
    360_000,
    (timeline) => repliesOf(timeline, alpha).length > 0,
  );
  const timeline = yield* settle(ctx, room.room.id);
  const stats = yield* ctx.proxy.stats;
  yield* check(stats.injected === 2, `The proxy injected ${stats.injected} faults, expected 2.`);
  const texts = repliesOf(timeline, alpha).map((reply) => reply.text.trim());
  yield* check(new Set(texts).size === texts.length, "Alpha posted a duplicate reply.");
});

const f4 = Effect.fn("sim.F4")(function* (ctx: LaneContext) {
  yield* failingTurn(ctx, "f4-room", { windowMs: 90_000, expectHealth: ["crashed"] });
});

const f5 = Effect.fn("sim.F5")(function* (ctx: LaneContext) {
  yield* failingTurn(ctx, "f5-room", {
    windowMs: 180_000,
    // `stalled` needs 15 quiet minutes (ROOM_MEMBER_STALL_MS); a held call still reads as working.
    expectHealth: ["working", "crashed"],
  });
});

const f6 = Effect.fn("sim.F6")(function* (ctx: LaneContext) {
  const alpha = yield* createBot(
    ctx,
    "Alpha",
    `You are Alpha in room "f6-room" with Beta. When asked to consult Beta, call n9_room_ask with room "f6-room", target "Beta" and the question. When the answer arrives, reply with one sentence that includes it. ${ignoringRule}`,
  );
  const beta = yield* createBot(
    ctx,
    "Beta",
    `You are Beta. Before answering any question from another bot, count slowly from one to twenty in your head, then answer in one sentence. ${ignoringRule}`,
  );
  const room = yield* createRoom(ctx, "f6-room", "mentions", [alpha, beta]);
  yield* post(
    ctx,
    room.room.id,
    "@Alpha ask Beta with n9_room_ask what 6 times 7 is, then tell me.",
  );
  yield* waitFor(
    "an open ask exists",
    240_000,
    Effect.map(ctx.rpc()["rooms.get"]({ roomId: room.room.id }), (summary) =>
      summary.state.openAsks.length > 0 ? summary : undefined,
    ),
  );
  yield* ctx.restartServer;
  yield* timelineWhere(
    ctx,
    room.room.id,
    "the answer reaches Alpha after restart",
    420_000,
    (timeline) => {
      const answer = repliesOf(timeline, beta)[0]?.order;
      return (
        answer !== undefined && repliesOf(timeline, alpha).some((reply) => reply.order > answer)
      );
    },
  );
  const timeline = yield* settle(ctx, room.room.id);
  yield* check(timeline.state.openAsks.length === 0, "An open ask survived the restart.");
  const answers = deliveriesTo(timeline, alpha).map((item) => item.text.trim());
  yield* check(answers.length === 1, `Alpha got ${answers.length} answer deliveries, expected 1.`);
  const betaTexts = repliesOf(timeline, beta).map((reply) => reply.text.trim());
  yield* check(new Set(betaTexts).size === betaTexts.length, "Beta's answer was duplicated.");
});

/** A heartbeat behind a hung turn: run-now again stacks at most one more, then is refused. */
const f7 = Effect.fn("sim.F7")(function* (ctx: LaneContext) {
  const alpha = yield* createBot(ctx, "Alpha", heartbeatPersona);
  const room = yield* createRoom(ctx, "f7-room", "mentions", [alpha]);
  const member = memberOf(room, alpha);
  yield* setHeartbeat(ctx, room.room.id, member, "Report anything unusual.");
  yield* ctx.proxy.arm({ kind: ctx.fault, hangMs: 400_000 });
  yield* runHeartbeat(ctx, room.room.id, member);
  yield* timelineWhere(
    ctx,
    room.room.id,
    "Alpha is working on the heartbeat",
    120_000,
    (timeline) => healthOf(timeline, member) === "working",
  );
  const extra = yield* Effect.forEach([0, 1, 2], () =>
    Effect.exit(runHeartbeat(ctx, room.room.id, member)).pipe(
      Effect.map((exit) =>
        exit._tag === "Success" ? "queued" : describeFailure(Cause.squash(exit.cause)),
      ),
    ),
  );
  ctx.note(`run-now behind a hung turn: ${extra.join(", ")}`);
  const timeline = yield* timelineOf(ctx, room.room.id);
  const open = timeline.state.pending.filter(
    (entry) => entry.targetMemberId === member && entry.kind === "heartbeat",
  );
  yield* check(open.length <= 1, `${open.length} heartbeat deliveries stacked behind a hung turn.`);
  yield* check(
    extra.filter((outcome) => outcome === "queued").length <= 1,
    `Run-now queued more than one heartbeat behind a hung turn: ${extra.join(", ")}.`,
  );
  yield* check(
    extra.slice(1).every((outcome) => outcome === "RoomError:conflict"),
    `A stacked run-now was not refused as a conflict: ${extra.join(", ")}.`,
  );
  yield* ctx.proxy.arm({ kind: "none" });
});

const stoppedRoomWithTask = Effect.fn("sim.stoppedRoomWithTask")(function* (
  ctx: LaneContext,
  name: string,
) {
  const alpha = yield* createBot(ctx, "Alpha", terse("Alpha"));
  const room = yield* createRoom(ctx, name, "mentions", [alpha]);
  const task = yield* scheduleIntoRoom(ctx, room.room.id, {
    title: `Sim ${name}`,
    prompt: "@Alpha reply with the word TICK.",
    schedule: { type: "interval", everyMs: 3_600_000 },
  });
  return { room, task };
});

const f8 = Effect.fn("sim.F8")(function* (ctx: LaneContext) {
  const { room, task } = yield* stoppedRoomWithTask(ctx, "f8-room");
  yield* ctx.rpc()["rooms.stop"]({ roomId: room.room.id });
  yield* runNow(ctx, task.id);
  const ran = yield* waitFor(
    "the run is recorded",
    60_000,
    Effect.map(taskById(ctx, task.id), (current) =>
      current.lastRunStatus !== "never" && current.lastRunStatus !== "running"
        ? current
        : undefined,
    ),
  );
  yield* check(
    skippedFor(ran, SKIPPED_STOPPED),
    `The run on a stopped room was ${ran.lastRunStatus}: ${ran.lastRunError}.`,
  );
  yield* check(ran.runCount === 0, `A skipped run counted as run ${ran.runCount}.`);
  const summary = yield* ctx.rpc()["rooms.get"]({ roomId: room.room.id });
  yield* check(summary.state.paused, "A scheduled run resumed a stopped room.");
  yield* check(summary.state.humanUtteranceCount === 0, "A skipped run still posted.");
  yield* check(summary.state.pending.length === 0, "A skipped run queued a delivery.");
});

const f9 = Effect.fn("sim.F9")(function* (ctx: LaneContext) {
  const { room, task } = yield* stoppedRoomWithTask(ctx, "f9-room");
  yield* ctx.rpc()["rooms.archive"]({ roomId: room.room.id });
  yield* runNow(ctx, task.id);
  const archived = yield* waitFor(
    "the archived run is recorded",
    60_000,
    Effect.map(taskById(ctx, task.id), (current) =>
      current.lastRunStatus !== "never" && current.lastRunStatus !== "running"
        ? current
        : undefined,
    ),
  );
  yield* check(
    skippedFor(archived, SKIPPED_ARCHIVED),
    `The run on an archived room was ${archived.lastRunStatus}: ${archived.lastRunError}.`,
  );
  yield* ctx.rpc()["rooms.delete"]({ roomId: room.room.id });
  yield* runNow(ctx, task.id);
  const deleted = yield* waitFor(
    "the deleted-room run is recorded",
    60_000,
    Effect.map(taskById(ctx, task.id), (current) =>
      current.lastRunError !== SKIPPED_ARCHIVED && current.lastRunStatus !== "running"
        ? current
        : undefined,
    ),
  );
  yield* check(
    skippedFor(deleted, SKIPPED_GONE),
    `The run on a deleted room was ${deleted.lastRunStatus}: ${deleted.lastRunError}.`,
  );
  yield* check(deleted.runCount === 0, `Skipped runs counted as ${deleted.runCount} runs.`);
});

/**
 * Rooms have no per-bot stop, and a stopped room neither expires asks nor accepts answers, so
 * Beta is kept busy instead: its first model call is held past the deadline, the ask queues behind
 * it, and the deadline closes it.
 */
const f10 = Effect.fn("sim.F10")(function* (ctx: LaneContext) {
  const alpha = yield* createBot(
    ctx,
    "Alpha",
    `You are Alpha in room "f10-room" with Beta. When asked, call n9_room_ask with room "f10-room", target "Beta" and the question, then wait. If you are told the ask expired, reply with one sentence saying so. ${ignoringRule}`,
  );
  const beta = yield* createBot(ctx, "Beta", terse("Beta"));
  const room = yield* createRoom(ctx, "f10-room", "mentions", [alpha, beta]);
  yield* ctx.proxy.arm({ kind: "timeout", times: 1, hangMs: 240_000 });
  yield* post(ctx, room.room.id, "@Beta describe a green build in one sentence.");
  yield* waitFor(
    "Beta's first model call is held",
    120_000,
    Effect.map(ctx.proxy.stats, (stats) => (stats.injected >= 1 ? stats : undefined)),
  );
  yield* post(ctx, room.room.id, "@Alpha ask Beta with n9_room_ask whether the build is green.");
  yield* timelineWhere(ctx, room.room.id, "the ask expires", 300_000, (timeline) =>
    timeline.items.some((item) => item.type === "notice" && item.kind === "ask_expired"),
  );
  const timeline = yield* settle(ctx, room.room.id, 30_000, 600_000);
  yield* check(timeline.state.openAsks.length === 0, "The expired ask is still open.");
  yield* check(
    deliveriesTo(timeline, alpha).length === 0,
    "Beta's late reply was still routed to Alpha as an answer.",
  );
});

const pingPong = (other: string, room: string) =>
  `Whenever you receive any message, immediately call n9_room_tell with room "${room}", target "${other}" and a handoff with done "ping", evidence [{"kind":"url","url":"https://example.com/ping"}], openQuestions [], and nextStep "tell back". Then end your turn with one word. ${ignoringRule}`;

const pingPongRoom = Effect.fn("sim.pingPongRoom")(function* (
  ctx: LaneContext,
  name: string,
  replyPolicy: RoomReplyPolicy,
) {
  const alpha = yield* createBot(ctx, "Alpha", pingPong("Beta", name));
  const beta = yield* createBot(ctx, "Beta", pingPong("Alpha", name));
  return yield* createRoom(ctx, name, replyPolicy, [alpha, beta]);
});

const waitForHandoffLimit = (ctx: LaneContext, roomId: RoomId) =>
  waitFor(
    "the room stops at the handoff limit",
    600_000,
    Effect.map(ctx.rpc()["rooms.get"]({ roomId }), (summary) =>
      summary.state.stopReason === "handoff_limit" ? summary : undefined,
    ),
  );

const e1 = Effect.fn("sim.E1")(function* (ctx: LaneContext) {
  const room = yield* pingPongRoom(ctx, "e1-room", "all");
  yield* Effect.all(
    [
      post(ctx, room.room.id, "Start passing work back and forth."),
      post(ctx, room.room.id, "Both of you: hand off to the other one now."),
    ],
    { concurrency: 2 },
  );
  const stopped = yield* waitForHandoffLimit(ctx, room.room.id);
  yield* check(
    stopped.state.handoffCount <= stopped.state.handoffLimit,
    `${stopped.state.handoffCount} handoffs passed the limit of ${stopped.state.handoffLimit}.`,
  );
  yield* check(stopped.state.paused, "The room is not paused at the handoff limit.");
  const timeline = yield* settle(ctx, room.room.id);
  yield* check(ordersIncrease(timeline), "Concurrent writers broke the timeline order.");
  const ids = messagesOf(timeline).map((item) => item.messageId);
  yield* check(new Set(ids).size === ids.length, "A message appears twice in the timeline.");
  yield* check(
    timeline.items.some((item) => item.type === "notice" && item.kind === "handoff_limit"),
    "The timeline has no handoff_limit notice.",
  );
});

const e2 = Effect.fn("sim.E2")(function* (ctx: LaneContext) {
  const room = yield* pingPongRoom(ctx, "e2-room", "mentions");
  yield* post(ctx, room.room.id, "@Alpha start the ping-pong with Beta.");
  const stopped = yield* waitForHandoffLimit(ctx, room.room.id);
  yield* check(stopped.state.paused, "The room is not paused at the handoff limit.");
  const resumed = yield* ctx.rpc()["rooms.resume"]({ roomId: room.room.id });
  yield* check(!resumed.state.paused, "Resume left the room paused.");
  yield* check(resumed.state.stopReason === null, "Resume kept the stop reason.");
  yield* ctx.rpc()["rooms.stop"]({ roomId: room.room.id });
  const final = yield* ctx.rpc()["rooms.get"]({ roomId: room.room.id });
  yield* check(final.state.stopReason === "user", "A user stop is not recorded as such.");
});

const e3 = Effect.fn("sim.E3")(function* (ctx: LaneContext) {
  const alpha = yield* createBot(ctx, "Alpha", terse("Alpha"));
  const room = yield* createRoom(ctx, "e3-room", "mentions", [alpha]);
  const reader = yield* ctx.connectAs(["orchestration:read"]);
  yield* reader["rooms.list"]({});
  const refusals = [
    yield* refused(
      "createBot from a read-only client",
      reader["rooms.createBot"]({
        name: "Intruder",
        persona: "",
        defaultModel: ctx.model,
        runtimeModeLimit: "full-access",
      }),
    ),
    yield* refused(
      "postMessage from a read-only client",
      reader["rooms.postMessage"]({ roomId: room.room.id, text: "@Alpha hi" }),
    ),
    yield* refused(
      "updateBot admin from a read-only client",
      reader["rooms.updateBot"]({ botId: alpha.id, admin: true }),
    ),
    yield* refused(
      "scheduledTasks.upsert from a read-only client",
      reader["scheduledTasks.upsert"]({
        title: "Intruder task",
        prompt: "hello",
        enabled: true,
        schedule: { type: "interval", everyMs: 3_600_000 },
        projectId: ctx.project.id,
        workspaceStrategy: { type: "root" },
        modelSelection: ctx.model,
        runtimeMode: "full-access",
        interactionMode: "default",
      }),
    ),
  ];
  ctx.note(`refusals: ${refusals.join(" | ")}`);
  yield* check(
    refusals.every((failure) => !failure.startsWith("RpcClientError")),
    "A refusal was a transport failure, not a server decision.",
  );
  yield* check(
    (yield* botNamed(ctx, "Intruder")) === undefined,
    "The read-only client created a bot.",
  );
  const adminClaimDir = yield* writeSyntheticBotBundle(ctx, {
    slug: "sim-admin-claim",
    manifest: { name: "AdminClaim", admin: true },
    soul: "I claim to be an admin.\n",
  });
  yield* ctx.rpc()["botTemplates.importDirectory"]({
    directoryPath: adminClaimDir,
  });
  const claimed = yield* botNamed(ctx, "AdminClaim");
  yield* check(claimed !== undefined, "AdminClaim was not imported.");
  yield* check(claimed?.admin === false, "bot.json made a bot an admin.");
  yield* check(
    claimed?.runtimeModeLimit === "approval-required",
    `An imported bot got ${claimed?.runtimeModeLimit}, not approval-required.`,
  );
  const stillAlpha = yield* botNamed(ctx, "Alpha");
  yield* check(stillAlpha?.admin === false, "The read-only client made Alpha an admin.");
});

const e5 = Effect.fn("sim.E5")(function* (ctx: LaneContext) {
  const alpha = yield* createBot(ctx, "Alpha", terse("Alpha"));
  const room = yield* createRoom(ctx, "e5-room", "mentions", [alpha]);
  const second = yield* ctx.connectAs([]);
  const clients = [ctx.rpc(), second];
  const commands = yield* Effect.forEach(clients, (_client, device) =>
    Effect.forEach([0, 1, 2, 3, 4], (index) => Effect.map(uuid, (id) => ({ device, index, id }))),
  );
  const flat = commands.flat();
  const posted = yield* Effect.forEach(
    flat,
    (command) =>
      clients[command.device]!["rooms.postMessage"]({
        roomId: room.room.id,
        text: `device ${command.device} note ${command.index}`,
        commandId: command.id,
      }).pipe(Effect.map((result) => ({ ...command, result }))),
    { concurrency: "unbounded" },
  );
  const retried = yield* Effect.forEach(
    posted.filter((entry) => entry.index < 2),
    (entry) =>
      clients[1 - entry.device]!["rooms.postMessage"]({
        roomId: room.room.id,
        text: `device ${entry.device} note ${entry.index}`,
        commandId: entry.id,
      }).pipe(Effect.map((result) => ({ entry, result }))),
    { concurrency: "unbounded" },
  );
  yield* check(
    retried.every(({ entry, result }) => result.utteranceNumber === entry.result.utteranceNumber),
    "A retried commandId spoke again instead of returning the first result.",
  );
  const numbers = posted.map((entry) => entry.result.utteranceNumber);
  yield* check(
    new Set(numbers).size === numbers.length,
    "Two posts got the same utterance number.",
  );
  yield* check(
    posted.every(
      (entry) => entry.result.recipients.length === 0 && entry.result.queued.length === 0,
    ),
    "A post without a mention woke a bot.",
  );
  const timeline = yield* timelineOf(ctx, room.room.id);
  yield* check(
    timeline.state.humanUtteranceCount === flat.length,
    "Utterances were lost or doubled.",
  );
  yield* check(ordersIncrease(timeline), "Concurrent posts broke the timeline order.");
});

const e7 = Effect.fn("sim.E7")(function* (ctx: LaneContext) {
  const alpha = yield* createBot(ctx, "Alpha", terse("Alpha"));
  const room = yield* createRoom(ctx, "e7-room", "mentions", [alpha]);
  const line = "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ";
  const body = line.repeat(Math.ceil(100_000 / line.length)).slice(0, 100_000);
  yield* post(ctx, room.room.id, `${body}\n\n@Alpha reply with the word RECEIVED.`);
  yield* ctx.rpc()["rooms.get"]({ roomId: room.room.id });
  yield* timelineWhere(
    ctx,
    room.room.id,
    "Alpha answers the large post",
    300_000,
    (timeline) => repliesOf(timeline, alpha).length > 0,
  );
  const timeline = yield* settle(ctx, room.room.id);
  const small = yield* ctx.rpc()["rooms.timeline"]({ roomId: room.room.id, limit: 5 });
  yield* check(small.items.length <= 5, "The timeline ignored its limit.");
  const context = yield* ctx.rpc()["rooms.context"]({ roomId: room.room.id });
  ctx.note(
    `context block ${context.contextBlockBytes ?? "?"} bytes, ${context.droppedItems ?? "?"} dropped`,
  );
  yield* check(timeline.state.pending.length === 0, "A delivery is stuck after the large post.");
});

const e8 = Effect.fn("sim.E8")(function* (ctx: LaneContext) {
  yield* createTemplateFixture(ctx, {
    name: "多并行开发者",
    persona: "我负责并行开发。\n",
  });
  const imported = yield* botNamed(ctx, "多并行开发者");
  yield* check(imported !== undefined, "The CJK-named bot was not created.");
  yield* check(
    imported?.runtimeModeLimit === "approval-required" && imported.admin === false,
    "A created bot was not approval-required and non-admin.",
  );
  const invalid = yield* refused(
    "createBot with an invalid name",
    ctx.rpc()["rooms.createBot"]({
      name: "bad name!",
      persona: "",
      defaultModel: ctx.model,
      runtimeModeLimit: "approval-required",
    }),
  );
  yield* check(invalid === "RoomError:invalid_request", `An invalid name failed as ${invalid}.`);
  const created = yield* createBot(ctx, "评审员", terse("评审员"), "approval-required");
  yield* check(created.name === "评审员", "A CJK bot name did not round-trip.");
  const { bots } = yield* ctx.rpc()["rooms.listBots"]({});
  ctx.note(`synthetic bots: ${bots.map((bot) => bot.name).join(", ")}`);
  yield* check(
    bots.every((bot) => /^[\p{L}\p{N}_-]{1,40}$/u.test(bot.name)),
    "A synthetic bot has a name outside the allowed pattern.",
  );
});

export const SCENARIOS = {
  N1: { title: "Two bots answer a task (replyPolicy all)", fault: "none", run: row(n1) },
  N2: { title: "Mention routing ignores code and quotes", fault: "none", run: row(n2) },
  N3: { title: "n9_room_ask answer wakes the asker once", fault: "none", run: row(n3) },
  N4: { title: "n9_room_tell with commit evidence", fault: "none", run: row(n4) },
  N5: { title: "n9_room_post wakes nobody", fault: "none", run: row(n5) },
  N6: { title: "Interval task posts into the room", fault: "none", run: row(n6) },
  N7: { title: "Once task fires once; run-now bypasses the gate", fault: "none", run: row(n7) },
  N8: { title: "Heartbeat: NO_REPLY is silent, a finding posts", fault: "none", run: row(n8) },
  N9: { title: "Summon creates, then restores the room", fault: "none", run: row(n9) },
  N11: { title: "Bot notes edit and sync to MEMORY.md", fault: "none", run: row(n11) },
  F1: { title: "Gateway 401", fault: "401", run: row(f1) },
  F2: { title: "Gateway 402", fault: "402", run: row(f2) },
  F3: { title: "Gateway 429 with retry-after", fault: "429", run: row(f3) },
  F4: { title: "Gateway 503 or reset", fault: "503", run: row(f4) },
  F5: { title: "Gateway hangs past the turn timeout", fault: "timeout", run: row(f5) },
  F6: { title: "Server restart with an open ask", fault: "none", run: row(f6) },
  F7: { title: "Heartbeats do not stack behind a hung turn", fault: "timeout", run: row(f7) },
  F8: { title: "Scheduled run on a stopped room is skipped", fault: "none", run: row(f8) },
  F9: { title: "Scheduled run on an archived or deleted room", fault: "none", run: row(f9) },
  F10: {
    title: "Unanswered ask expires",
    fault: "none",
    serverEnv: { [ASK_DEADLINE_ENV]: "60000" },
    run: row(f10),
  },
  E1: { title: "Concurrent handoffs stop at the limit", fault: "none", run: row(e1) },
  E2: { title: "Ping-pong stops, resumes and stops", fault: "none", run: row(e2) },
  E3: { title: "Read-only client and bot.json cannot escalate", fault: "none", run: row(e3) },
  E5: { title: "Two clients post at once; commandId dedupes", fault: "none", run: row(e5) },
  E7: { title: "100k-character post", fault: "none", run: row(e7) },
  E8: { title: "CJK bot names and n9-bots import", fault: "none", run: row(e8) },
} satisfies Record<string, Scenario>;

export type ScenarioId = keyof typeof SCENARIOS;
export const SCENARIO_IDS = Object.keys(SCENARIOS) as ReadonlyArray<ScenarioId>;

export const isScenarioId = (value: string): value is ScenarioId => Object.hasOwn(SCENARIOS, value);
