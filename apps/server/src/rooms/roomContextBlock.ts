// 职责：由落库状态确定性生成房间上下文块（身份、房间、未完成事项、置顶记事、摘要增量与指针），并做字节预算裁剪。
// 边界：纯函数，不读时钟、随机数、数据库或模型输出；调用方传入已落库的房间、成员、账本、记事、置顶与摘要。
// 不变量：同一输入两次生成逐字节相同；固定与增量两部分各不超预算；数据信封整块保留或整块丢弃，正文里的伪信封被转义（I37、I40、I41）。
import {
  ROOM_ACTIVE_TASK_STATUSES,
  type RoomBotNote,
  type RoomDecision,
  type RoomPin,
  type RoomTask,
  type RoomWorkItem,
  type RoomWorkLedger,
} from "@n9tools/contracts";

import budget from "../provider/agentContextBudget.json" with { type: "json" };

export const ROOM_CONTEXT_FIXED_BYTES = budget.roomContextBlockFixedBytes;
export const ROOM_CONTEXT_INCREMENTAL_BYTES = budget.roomContextBlockIncrementalBytes;

export interface RoomContextMember {
  readonly memberId: string;
  readonly name: string;
  /** Bot persona; human members have none. */
  readonly persona?: string;
  readonly kind: "human" | "bot";
  readonly runtimeModeLimit?: string;
}

export interface RoomContextFolder {
  readonly projectId: string;
  readonly name: string;
  readonly home: boolean;
  /** The folder this delivery runs in. */
  readonly current: boolean;
}

export interface RoomContextIdentity {
  readonly roomId: string;
  readonly roomName: string;
  readonly orchestrationMode?: "router" | "group_engine";
  readonly replyPolicy: string;
  readonly handoffLimit: number;
  readonly epoch: number;
  readonly paused: boolean;
  readonly botId: string;
  readonly botName: string;
  readonly persona: string;
  readonly runtimeModeLimit: string;
  readonly members: ReadonlyArray<RoomContextMember>;
  /**
   * The member this block is rendered for. When set, `<unfinished_work>` lists only that member's
   * own items; older callers that render a representative block omit it and keep the room-wide view.
   */
  readonly memberId?: string;
  /** The room's folders, home first; omitted by callers that predate multi-folder rooms. */
  readonly folders?: ReadonlyArray<RoomContextFolder>;
  /** An admin bot may name any folder of the environment, not only the room's. */
  readonly admin?: boolean;
}

/** A server-generated pointer; it must name a message in this room's timeline (I41). */
export interface RoomContextPointer {
  readonly messageId: string;
  readonly author: string;
  readonly kind: string;
  readonly text: string;
}

export interface RoomContextConclusion {
  readonly messageId: string;
  readonly text: string;
}

export interface RoomContextBudget {
  readonly fixedBytes: number;
  readonly incrementalBytes: number;
}

/** The rolling summary slice carried with a delivery; its text already carries data envelopes. */
export interface RoomContextSummary {
  readonly text: string;
  readonly watermark: {
    readonly messageCount: number;
    readonly lastMessageId: string | null;
  };
}

export interface RoomContextBlockInput {
  readonly identity: RoomContextIdentity;
  readonly ledger: RoomWorkLedger;
  readonly notes: ReadonlyArray<RoomBotNote>;
  /** Shared Bot-level memory, kept apart from room-local notes in the incremental budget. */
  readonly botMemoryNotes?: ReadonlyArray<RoomBotNote>;
  /** 旧版死字段，仅为已有调用方的对象字面量兼容；增量块不再渲染独立结论节。 */
  readonly conclusions?: ReadonlyArray<RoomContextConclusion>;
  readonly pointers: ReadonlyArray<RoomContextPointer>;
  /** Room-level pinned notebook; each entry keeps its author in a data envelope (I41). */
  readonly pins?: ReadonlyArray<RoomPin>;
  /** The deterministic rolling summary through its watermark, if one has been generated yet. */
  readonly summary?: RoomContextSummary | null;
  /** Active room tasks (planned/working/waiting_member/waiting_owner/blocked) from the task ledger. */
  readonly activeTasks?: ReadonlyArray<RoomTask>;
  /** Open Needs-you decisions awaiting an answer from the task ledger. */
  readonly openDecisions?: ReadonlyArray<RoomDecision>;
  /** Every message id in the room timeline; pointers or conclusions outside it are dropped. */
  readonly roomMessageIds: ReadonlySet<string>;
  readonly budget?: RoomContextBudget;
}

export interface RoomContextBlock {
  readonly text: string;
  readonly bytes: number;
  readonly fixedText: string;
  readonly fixedBytes: number;
  readonly incrementalText: string;
  readonly incrementalBytes: number;
  /** The identity section alone, carried in `RoomContextBlockPayload`. */
  readonly identityText: string;
  /** FNV-1a of `text`; the appContext entry resends only when this changes. */
  readonly blockHash: string;
  /** Items the incremental budget forced out; they stay in stored state, never in the block. */
  readonly droppedItems: number;
}

const textEncoder = new TextEncoder();

export const utf8Bytes = (text: string): number => textEncoder.encode(text).length;

const FNV_OFFSET_BASIS = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const UINT64_MASK = 0xffffffffffffffffn;

function fnv1a64(text: string): string {
  let hash = FNV_OFFSET_BASIS;
  for (const byte of textEncoder.encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * FNV_PRIME) & UINT64_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}

/** Code-unit order, not locale order, so the same state renders the same bytes everywhere. */
export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Escapes the '<' of anything that could open or close a structural room tag (case-insensitively,
 * with or without a trailing '>'). Escaping only the '<' also defuses an unclosed opener followed
 * by a forged closer; matching whole tags would let the opener swallow the closer.
 */
export function escapeEnvelopeBody(text: string): string {
  return text.replace(
    /<(?=\/?(?:room-(?:data|context)|room_(?:identity|roster|folders|state|summary)|open_decisions|active_tasks))/giu,
    "&lt;",
  );
}

/** A request_secret file path is owner-only state and never enters any member's context. */
const SECRET_FILE_PATH = /secrets[\\/]files[\\/][0-9a-f]{32}/u;
const SECRET_FILE_PATH_GLOBAL = /secrets[\\/]files[\\/][0-9a-f]{32}/gu;

export const containsSecretFilePath = (text: string): boolean => SECRET_FILE_PATH.test(text);

const redactSecretFilePaths = (text: string): string =>
  text.replace(SECRET_FILE_PATH_GLOBAL, "[secret file redacted]");

/** The start of a text too long for its place; secrets go first, so a cut cannot split one. */
export function shortenContextText(text: string, maxBytes: number): string {
  const safe = redactSecretFilePaths(text);
  if (utf8Bytes(safe) <= maxBytes) return safe;
  const kept = new TextDecoder().decode(
    textEncoder.encode(safe.slice(0, maxBytes)).subarray(0, maxBytes),
  );
  return `${kept.replace(/\uFFFD+$/u, "")}… [cut short]`;
}

function escapeAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** Free text interpolated outside an envelope: inert as structure and kept on a single line. */
export function escapeContextText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/[\r\n]+/gu, " ");
}

/** Deterministic data envelope shared by the context block and the rolling summary. */
export function roomDataEnvelope(input: {
  readonly kind: string;
  readonly author: string;
  readonly text: string;
}): string {
  const tag = fnv1a64(`${input.kind}\u0000${input.author}\u0000${input.text}`).slice(0, 16);
  return `<room-data-${tag} author="${escapeAttribute(redactSecretFilePaths(input.author))}" kind="${input.kind}">\n${redactSecretFilePaths(escapeEnvelopeBody(input.text))}\n</room-data-${tag}>`;
}

const memberName = (identity: RoomContextIdentity, memberId: string): string =>
  identity.members.find((member) => member.memberId === memberId)?.name ?? memberId;

function renderLedgerItem(
  identity: RoomContextIdentity,
  item: RoomWorkItem,
  roomMessageIds: ReadonlySet<string>,
  summary = item.summary,
): string {
  const owner = memberName(identity, item.memberId);
  const counterpart = memberName(identity, item.counterpartMemberId);
  // The envelope names whoever wrote the summary text: the counterpart's words for a question
  // owed or a handoff received, the reader's own words for a question the reader is waiting on.
  const author = item.kind === "await_answer" ? owner : counterpart;
  const name = escapeContextText(counterpart);
  const label =
    item.kind === "owe_answer"
      ? `owe answer to ${name}`
      : item.kind === "await_answer"
        ? `waiting for ${name}`
        : `received handoff from ${name}`;
  return [
    `- ${label}:`,
    roomDataEnvelope({ kind: item.kind, author, text: summary }),
    // A pending delivery's message is not in the timeline yet, so it carries no pointer.
    ...(roomMessageIds.has(item.workId) ? [`  pointer message ${item.workId}`] : []),
  ].join("\n");
}

function renderNote(identity: RoomContextIdentity, note: RoomBotNote): string {
  return [
    `- note (${note.source}) at ${note.createdAt}:`,
    roomDataEnvelope({ kind: "note", author: identity.botName, text: note.text }),
  ].join("\n");
}

function renderPointer(pointer: RoomContextPointer): string {
  return [
    `- pointer ${pointer.messageId} (${pointer.kind}) by ${escapeContextText(pointer.author)}:`,
    roomDataEnvelope({ kind: "pointer", author: pointer.author, text: pointer.text }),
  ].join("\n");
}

function renderPin(pin: RoomPin): string {
  return [
    `- pin by ${escapeContextText(pin.author.name)} (${pin.author.kind}):`,
    roomDataEnvelope({ kind: "pin", author: pin.author.name, text: pin.text }),
  ].join("\n");
}

function renderActiveTask(identity: RoomContextIdentity, task: RoomTask, short = false): string {
  const owner =
    task.ownerMemberId === null
      ? "unassigned"
      : escapeContextText(memberName(identity, task.ownerMemberId));
  const lease =
    task.leaseOwner === null
      ? ""
      : `; lease=${escapeContextText(memberName(identity, task.leaseOwner))}`;
  const author =
    task.ownerMemberId === null ? identity.roomName : memberName(identity, task.ownerMemberId);
  const bodyLines = [
    `title: ${task.title}`,
    `done_means: ${task.doneMeans}`,
    ...(task.blockerReason !== null && task.blockerReason.trim().length > 0
      ? [`blocker: ${task.blockerReason}`]
      : []),
  ];
  const rawBody = bodyLines.join("\n");
  const body = short ? shortenContextText(rawBody, SHORT_WORK_BYTES) : rawBody;
  return [
    `- task ${escapeContextText(task.taskId)} [${task.status}, v${task.version}, owner=${owner}${lease}]:`,
    roomDataEnvelope({ kind: "task", author, text: body }),
  ].join("\n");
}

function renderOpenDecision(
  identity: RoomContextIdentity,
  decision: RoomDecision,
  short = false,
): string {
  const asker =
    decision.askerMemberId === null
      ? identity.roomName
      : memberName(identity, decision.askerMemberId);
  const taskSuffix = decision.taskId === null ? "" : `, task=${escapeContextText(decision.taskId)}`;
  const optionLines = decision.options.map(
    (option, index) => `${index === decision.recommendedIndex ? "*" : "-"} [${index}] ${option}`,
  );
  const rawBody = [
    `question: ${decision.question}`,
    ...(optionLines.length > 0 ? ["options:", ...optionLines] : []),
  ].join("\n");
  const body = short ? shortenContextText(rawBody, SHORT_WORK_BYTES) : rawBody;
  return [
    `- decision ${escapeContextText(decision.decisionId)} [open, asker=${escapeContextText(asker)}${taskSuffix}]:`,
    roomDataEnvelope({ kind: "decision", author: asker, text: body }),
  ].join("\n");
}

/** Home first, then the current folder, so trimming the tail never hides either. */
function orderedFolders(identity: RoomContextIdentity): ReadonlyArray<RoomContextFolder> {
  const folders = identity.folders ?? [];
  return [
    ...folders.filter((folder) => folder.home),
    ...folders.filter((folder) => !folder.home && folder.current),
    ...folders.filter((folder) => !folder.home && !folder.current),
  ];
}

function renderFolders(identity: RoomContextIdentity, shown: number): ReadonlyArray<string> {
  const folders = orderedFolders(identity);
  if (folders.length === 0 && identity.admin !== true) return [];
  const listed = folders.slice(0, Math.max(1, shown)).map((folder) => {
    const marks = [
      folder.projectId,
      ...(folder.home ? ["home"] : []),
      ...(folder.current ? ["current"] : []),
    ];
    return `${escapeContextText(folder.name)} (${marks.join(", ")})`;
  });
  const hidden = folders.length - listed.length;
  return [
    "<room_folders>",
    `folders: ${[...listed, ...(hidden > 0 ? [`+${hidden} more`] : [])].join("; ")}`,
    ...(identity.admin === true
      ? ["You are an admin bot: you may name any folder in this environment."]
      : []),
    "</room_folders>",
  ];
}

const ROSTER_PERSONA_SUMMARY_BYTES = 120;

const ROUTER_COLLABORATION_RULES_LINES: ReadonlyArray<string> = [
  "<room_collaboration_rules>",
  "Use n9_room_post to share brief progress updates in the room.",
  "Use n9_room_ask to request an answer from a teammate by name.",
  "Use n9_room_tell to hand off work (workspace_file evidence or empty evidence is allowed).",
  "Do not rely on plain-text @mentions to wake teammates; use room tools or finish your turn.",
  "</room_collaboration_rules>",
];

const GROUP_ENGINE_COLLABORATION_RULES_LINES: ReadonlyArray<string> = [
  "<room_collaboration_rules>",
  "Use n9_room_post to share brief progress updates in the room and n9_room_members to inspect teammates.",
  "When your turn is done, write your concise response and finish your turn so the coordinator or round engine schedules the next step.",
  "Do not rely on plain-text @mentions to wake teammates.",
  "</room_collaboration_rules>",
];

/** Extracts the first meaningful line of a bot's persona for the teammate roster (max 120 bytes). */
function firstPersonaSummary(persona: string | undefined): string | null {
  if (persona === undefined) return null;
  for (const rawLine of persona.split(/\r?\n/u)) {
    const cleaned = rawLine
      .trim()
      .replace(/^(?:#{1,6}\s+|[-*•>]\s+)/u, "")
      .trim();
    if (cleaned.length > 0) {
      return shortenContextText(cleaned, ROSTER_PERSONA_SUMMARY_BYTES);
    }
  }
  return null;
}

function renderFixed(
  identity: RoomContextIdentity,
  shownFolders = identity.folders?.length ?? 0,
  shownMembers = identity.members.length,
  includeCollaborationRules = true,
): string {
  const roster = identity.members
    .toSorted(
      (left, right) =>
        compareText(left.name, right.name) || compareText(left.memberId, right.memberId),
    )
    .slice(0, shownMembers)
    .map((member) => {
      const limit =
        member.kind === "bot" && member.runtimeModeLimit !== undefined
          ? `, mode limit ${member.runtimeModeLimit}`
          : "";
      const summary = member.kind === "bot" ? firstPersonaSummary(member.persona) : null;
      const suffix = summary === null ? "" : `: ${escapeContextText(summary)}`;
      return `- ${escapeContextText(member.name)} (${member.memberId}, ${member.kind}${limit})${suffix}`;
    });
  return [
    "<room_context>",
    "<room_identity>",
    `room: ${escapeContextText(identity.roomName)} (${identity.roomId})`,
    `reply policy: ${identity.replyPolicy}; handoff limit: ${identity.handoffLimit}; epoch: ${identity.epoch}; paused: ${identity.paused}`,
    `you: ${escapeContextText(identity.botName)} (${identity.botId}); mode limit: ${identity.runtimeModeLimit}`,
    "persona:",
    roomDataEnvelope({ kind: "persona", author: identity.botName, text: identity.persona }),
    "</room_identity>",
    "<room_roster>",
    ...roster,
    ...(roster.length < identity.members.length
      ? [`- +${identity.members.length - roster.length} more; n9_room_members lists everyone`]
      : []),
    "</room_roster>",
    ...(includeCollaborationRules
      ? identity.orchestrationMode === "group_engine"
        ? GROUP_ENGINE_COLLABORATION_RULES_LINES
        : ROUTER_COLLABORATION_RULES_LINES
      : []),
    ...renderFolders(identity, shownFolders),
    "</room_context>",
  ].join("\n");
}

type IncrementalSection =
  | "open_decisions"
  | "active_tasks"
  | "unfinished"
  | "pins"
  | "notes"
  | "bot_memory"
  | "pointers"
  | "summary";

interface IncrementalUnit {
  readonly section: IncrementalSection;
  readonly priority: number;
  readonly text: string;
  /** Used when the whole text does not fit. */
  readonly short?: string;
}

const SHORT_WORK_BYTES = 800;

/** Render order is fixed; priority only decides what survives the byte budget (summary early). */
const INCREMENTAL_SECTIONS: ReadonlyArray<readonly [IncrementalSection, string, string]> = [
  ["open_decisions", "<open_decisions>", "</open_decisions>"],
  ["active_tasks", "<active_tasks>", "</active_tasks>"],
  ["unfinished", "<unfinished_work>", "</unfinished_work>"],
  ["pins", "<room_pins>", "</room_pins>"],
  ["notes", "<bot_notes>", "</bot_notes>"],
  ["bot_memory", "<bot_memory>", "</bot_memory>"],
  ["pointers", "<pointers>", "</pointers>"],
  ["summary", "<room_summary_delta>", "</room_summary_delta>"],
];

function incrementalUnits(input: RoomContextBlockInput): ReadonlyArray<IncrementalUnit> {
  const { identity, ledger } = input;
  const openDecisions = (input.openDecisions ?? [])
    .filter((decision) => decision.status === "open")
    .toSorted(
      (left, right) =>
        compareText(left.createdAt, right.createdAt) ||
        compareText(left.decisionId, right.decisionId),
    )
    .map((decision) => ({
      section: "open_decisions" as const,
      priority: 0,
      text: renderOpenDecision(identity, decision, false),
      short: renderOpenDecision(identity, decision, true),
    }));
  const activeTasks = (input.activeTasks ?? [])
    .filter((task) => ROOM_ACTIVE_TASK_STATUSES.has(task.status))
    .toSorted(
      (left, right) =>
        compareText(left.createdAt, right.createdAt) || compareText(left.taskId, right.taskId),
    )
    .map((task) => ({
      section: "active_tasks" as const,
      priority: 1,
      text: renderActiveTask(identity, task, false),
      short: renderActiveTask(identity, task, true),
    }));
  // The ledger is room-wide; a rendered block must only claim the reader's own unfinished work.
  const ownItems =
    identity.memberId === undefined
      ? ledger.items
      : ledger.items.filter((item) => item.memberId === identity.memberId);
  const unfinished = ownItems
    .toSorted(
      (left, right) =>
        compareText(left.createdAt, right.createdAt) ||
        compareText(left.workId, right.workId) ||
        compareText(left.kind, right.kind),
    )
    .map((item) => ({
      section: "unfinished" as const,
      priority: 0,
      text: renderLedgerItem(identity, item, input.roomMessageIds),
      short: renderLedgerItem(
        identity,
        item,
        input.roomMessageIds,
        shortenContextText(item.summary, SHORT_WORK_BYTES),
      ),
    }));
  const summary: ReadonlyArray<IncrementalUnit> =
    input.summary == null || input.summary.text === ""
      ? []
      : [{ section: "summary", priority: 1, text: input.summary.text }];
  const pins = (input.pins ?? [])
    .toSorted(
      (left, right) =>
        compareText(left.createdAt, right.createdAt) || compareText(left.pinId, right.pinId),
    )
    .map((pin) => ({ section: "pins" as const, priority: 2, text: renderPin(pin) }));
  const notes = input.notes
    .toSorted(
      (left, right) =>
        compareText(left.createdAt, right.createdAt) || compareText(left.noteId, right.noteId),
    )
    .map((note) => ({ section: "notes" as const, priority: 3, text: renderNote(identity, note) }));
  const botMemory = (input.botMemoryNotes ?? [])
    .toSorted(
      (left, right) =>
        compareText(left.createdAt, right.createdAt) || compareText(left.noteId, right.noteId),
    )
    .map((note) => ({
      section: "bot_memory" as const,
      priority: 4,
      text: renderNote(identity, note),
    }));
  const pointers = input.pointers
    .filter((pointer) => input.roomMessageIds.has(pointer.messageId))
    .toSorted((left, right) => compareText(left.messageId, right.messageId))
    .map((pointer) => ({
      section: "pointers" as const,
      priority: 5,
      text: renderPointer(pointer),
    }));
  return [
    ...openDecisions,
    ...activeTasks,
    ...unfinished,
    ...summary,
    ...pins,
    ...notes,
    ...botMemory,
    ...pointers,
  ];
}

function renderIncremental(units: ReadonlyArray<IncrementalUnit>, droppedItems: number): string {
  if (units.length === 0) return "";
  const parts: Array<string> = ["<room_state>"];
  for (const [section, open, close] of INCREMENTAL_SECTIONS) {
    const own = units.filter((unit) => unit.section === section);
    if (own.length === 0) continue;
    parts.push(open, ...own.map((unit) => unit.text), close);
  }
  if (droppedItems > 0) parts.push(`<omitted>${droppedItems} earlier items omitted</omitted>`);
  parts.push("</room_state>");
  return parts.join("\n");
}

/**
 * Keeps whole units only, in priority order, until the incremental budget is full. Unit costs are
 * precomputed so selecting from many notes and work items stays linear, not a re-render per unit.
 */
function selectUnits(
  units: ReadonlyArray<IncrementalUnit>,
  maxBytes: number,
): { units: ReadonlyArray<IncrementalUnit>; dropped: number } {
  if (utf8Bytes(renderIncremental(units, 0)) <= maxBytes) {
    return { units, dropped: 0 };
  }
  const selected: Array<IncrementalUnit> = [];
  let used = utf8Bytes(renderIncremental([], 0));
  let dropped = 0;
  const ordered = units
    .map((unit, index) => ({ unit, index }))
    .toSorted((left, right) => left.unit.priority - right.unit.priority || left.index - right.index)
    .map((entry) => entry.unit);
  for (const unit of ordered) {
    const fitting = [unit.text, unit.short].find(
      (text) => text !== undefined && used + utf8Bytes(text) + 1 <= maxBytes,
    );
    if (fitting === undefined) {
      dropped += 1;
      continue;
    }
    selected.push({ ...unit, text: fitting });
    used += utf8Bytes(fitting) + 1;
  }
  // The omission marker costs bytes; drop the lowest-priority kept units until it fits.
  let rendered = renderIncremental(selected, dropped);
  while (utf8Bytes(rendered) > maxBytes && selected.length > 0) {
    selected.pop();
    dropped += 1;
    rendered = renderIncremental(selected, dropped);
  }
  return { units: selected, dropped };
}

/** Members still listed by name when a crowded room and a long persona compete for the budget. */
const ROSTER_MIN_SHOWN = 8;

function renderFixedWithinBudget(input: RoomContextIdentity, maxBytes: number): string {
  // No more of the persona than this can fit, and every attempt below hashes all of it.
  const identity = { ...input, persona: input.persona.slice(0, maxBytes) };
  const full = renderFixed(identity);
  if (utf8Bytes(full) <= maxBytes) return full;
  // A long folder list gives way first, down to the home and current folders plus a "+N more" tail.
  let shown = identity.folders?.length ?? 0;
  const minimumShown = Math.max(
    1,
    (identity.folders ?? []).filter((folder) => folder.home || folder.current).length,
  );
  while (shown > minimumShown) {
    shown -= 1;
    const candidate = renderFixed(identity, shown);
    if (utf8Bytes(candidate) <= maxBytes) return candidate;
  }
  // Then the member list: who the bot is matters more than naming everyone it could ask for.
  let members = identity.members.length;
  while (members > ROSTER_MIN_SHOWN) {
    members -= 1;
    const candidate = renderFixed(identity, shown, members);
    if (utf8Bytes(candidate) <= maxBytes) return candidate;
  }
  // Persona is free text; cut it at a character boundary before wrapping so the envelope stays whole.
  const persona = identity.persona;
  let keep = persona.length;
  while (keep > 0) {
    const candidate = renderFixed({ ...identity, persona: persona.slice(0, keep) }, shown, members);
    if (utf8Bytes(candidate) <= maxBytes) return candidate;
    keep -= Math.max(1, Math.floor((utf8Bytes(candidate) - maxBytes) / 4));
  }
  const minimal = renderFixed({ ...identity, persona: "", members: [] }, shown, 0, true);
  if (utf8Bytes(minimal) <= maxBytes) return minimal;
  const bare = renderFixed({ ...identity, persona: "", members: [] }, shown, 0, false);
  // An absurd budget below even the skeleton yields no block rather than a split envelope.
  return utf8Bytes(bare) <= maxBytes ? bare : "";
}

/** The frozen identity slice of the fixed part, inclusive of its wrapper tags. */
function identitySection(fixedText: string): string {
  const start = fixedText.indexOf("<room_identity>");
  const end = fixedText.indexOf("</room_identity>");
  return start < 0 || end < 0 ? "" : fixedText.slice(start, end + "</room_identity>".length);
}

export function renderRoomContextBlock(input: RoomContextBlockInput): RoomContextBlock {
  const limits = input.budget ?? {
    fixedBytes: ROOM_CONTEXT_FIXED_BYTES,
    incrementalBytes: ROOM_CONTEXT_INCREMENTAL_BYTES,
  };
  const fixedText = renderFixedWithinBudget(input.identity, limits.fixedBytes);
  const allUnits = incrementalUnits(input);
  const { units, dropped } = selectUnits(allUnits, limits.incrementalBytes);
  const candidateIncremental = renderIncremental(units, dropped);
  // Even the section skeleton can exceed an absurd budget; then no incremental part is sent.
  const incrementalText =
    utf8Bytes(candidateIncremental) <= limits.incrementalBytes ? candidateIncremental : "";
  const text = incrementalText === "" ? fixedText : `${fixedText}\n\n${incrementalText}`;
  return {
    text,
    bytes: utf8Bytes(text),
    fixedText,
    fixedBytes: utf8Bytes(fixedText),
    incrementalText,
    incrementalBytes: utf8Bytes(incrementalText),
    identityText: identitySection(fixedText),
    blockHash: fnv1a64(text),
    droppedItems: dropped,
  };
}

/** Drivers known to consume the thread-level appContext channel (Claude, Codex, ACP). */
const ROOM_CONTEXT_APPCONTEXT_DRIVERS: ReadonlySet<string> = new Set([
  "claudeAgent",
  "codex",
  "acp",
  "acpRegistry",
]);

export type RoomContextChannel = "appContext" | "inline";

export function roomContextChannel(driver: string): RoomContextChannel {
  return ROOM_CONTEXT_APPCONTEXT_DRIVERS.has(driver) ? "appContext" : "inline";
}

export interface RoomContextDelivery {
  readonly channel: RoomContextChannel;
  readonly key: string;
  readonly text: string;
}

/**
 * The two channels carry the same text; only the carrier differs. The inline carrier prepends the
 * block to the delivery, while appContext sends it as a keyed note.
 */
export function roomContextDelivery(
  channel: RoomContextChannel,
  block: Pick<RoomContextBlock, "text"> & { readonly roomId: string },
): RoomContextDelivery {
  return {
    channel,
    key: `room_context_${block.roomId.replace(/[^\w.-]/gu, "_")}`,
    text: block.text,
  };
}
