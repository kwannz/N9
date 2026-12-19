// 职责：N9 Bots 右侧侧聊天框与成员对话框共用的纯逻辑：模型优选、宿主房间匹配、房间活动汇总与默认 Bot 勾选。
// 边界：只依赖 @n9tools/contracts 与 client-runtime 的纯读模型；不发 RPC、不读时钟、不依赖 React；模块级 Map 只记当前会话的切房偏好。
// 不变量：selectPreferredBotModel 只返回启用且可用的完整模型项，空列表返回 null；pickHostThreadRoom 绝不回退无关房间；
//         活动计数非负且 total 等于 activeBots + openHandoffs + pendingProposals，只有当前 epoch 的 proposal 计入待批。
import {
  ProviderInstanceId,
  type ModelSelection,
  type OrchestrationV2ShellSnapshot,
  type ProviderDriverKind,
  type Room,
  type RoomMember,
  type RoomPendingDelivery,
  type RoomSummary,
  type ScopedThreadRef,
  type ThreadId,
} from "@n9tools/contracts";
import type { EnvironmentThreadShell } from "@n9tools/client-runtime/state/models";
import { roomMemberThreadIds, roomMemberThreadState } from "@n9tools/client-runtime/state/rooms";

export interface BotModelChoice {
  readonly key: string;
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly model: string;
  readonly aliases?: ReadonlyArray<string> | undefined;
  readonly label: string;
  readonly enabled: boolean;
  readonly isAvailable: boolean;
}

export interface BotModelProviderModel {
  readonly slug: string;
  readonly name: string;
  readonly aliases?: ReadonlyArray<string> | undefined;
  readonly supportsTextGeneration?: boolean | undefined;
}

export interface BotModelProviderEntry {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly isAvailable: boolean;
  readonly models: ReadonlyArray<BotModelProviderModel>;
}

export function botModelChoices(
  entries: ReadonlyArray<BotModelProviderEntry>,
): ReadonlyArray<BotModelChoice> {
  const choices: BotModelChoice[] = [];
  for (const entry of entries) {
    if (!entry.enabled || !entry.isAvailable) continue;
    for (const model of entry.models) {
      if (model.supportsTextGeneration === false) continue;
      const slug = model.slug.trim();
      if (slug.length === 0) continue;
      const aliases = model.aliases
        ?.map((alias) => alias.trim())
        .filter((alias) => alias.length > 0);
      choices.push({
        key: `${entry.instanceId}:${slug}`,
        instanceId: entry.instanceId,
        driverKind: entry.driverKind,
        model: slug,
        ...(aliases && aliases.length > 0 ? { aliases } : {}),
        label: `${entry.displayName} · ${model.name}`,
        enabled: entry.enabled,
        isAvailable: entry.isAvailable,
      });
    }
  }
  return choices;
}

export interface BotModelHint {
  readonly agentHint?: string | undefined;
  readonly defaultModel?: ModelSelection | undefined;
}

const HINT_MATCHES: Readonly<Record<string, ReadonlyArray<string>>> = {
  pi: ["n9", "pi", "n9-harness"],
  claude: ["claudeAgent", "claude"],
  codex: ["codex"],
  antigravity: ["antigravity"],
};

function choiceMatchesAgentHint(choice: BotModelChoice, hint: string): boolean {
  const aliases = HINT_MATCHES[hint] ?? [hint];
  return aliases.includes(choice.driverKind) || aliases.includes(choice.instanceId);
}

const N9_HARNESS_MODEL_PREFIX = "n9-harness/";

function expandModelNames(model: string, aliases: ReadonlyArray<string> = []): ReadonlySet<string> {
  const names = new Set<string>();
  const add = (raw: string) => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return;
    names.add(trimmed);
    const prefixed = trimmed.startsWith(N9_HARNESS_MODEL_PREFIX);
    const bare = prefixed ? trimmed.slice(N9_HARNESS_MODEL_PREFIX.length) : trimmed;
    if (bare.length === 0) return;
    if (prefixed) names.add(bare);
    else names.add(`${N9_HARNESS_MODEL_PREFIX}${bare}`);
  };
  add(model);
  for (const alias of aliases) add(alias);
  return names;
}

function choiceMatchesModel(choice: BotModelChoice, model: string): boolean {
  const target = model.trim();
  if (target.length === 0) return false;
  if (choice.model === target) return true;
  const choiceNames = expandModelNames(choice.model, choice.aliases);
  for (const variant of expandModelNames(target)) {
    if (choiceNames.has(variant)) return true;
  }
  return false;
}

function findChoiceForSelection(
  choices: ReadonlyArray<BotModelChoice>,
  selection: ModelSelection | null | undefined,
): BotModelChoice | null {
  if (selection === null || selection === undefined) return null;
  const exact = choices.find(
    (choice) =>
      choice.instanceId === selection.instanceId && choiceMatchesModel(choice, selection.model),
  );
  if (exact !== undefined) return exact;
  return choices.find((choice) => choiceMatchesModel(choice, selection.model)) ?? null;
}

function pickModelFromGroup(
  group: ReadonlyArray<BotModelChoice>,
  defaultModel: ModelSelection | undefined,
): BotModelChoice {
  return findChoiceForSelection(group, defaultModel) ?? group[0]!;
}

/**
 * 依据 Bot 的 agentHint 在已启用且可用的模型里挑出最佳默认模型；
 * 匹配不到时优先落回 Bot 默认模型或当前回退选择，再落回首个可用模型。
 */
export function selectPreferredBotModel(
  bot: BotModelHint | null | undefined,
  modelChoices: ReadonlyArray<BotModelChoice>,
  fallbackSelection: ModelSelection | null | undefined,
): BotModelChoice | null {
  const usable = modelChoices.filter(
    (choice) => choice.enabled && choice.isAvailable && choice.model.trim().length > 0,
  );
  if (usable.length === 0) return null;
  const defaultModel = bot?.defaultModel;
  const hint = bot?.agentHint?.trim().toLowerCase();
  if (hint !== undefined && hint.length > 0) {
    const matching = usable.filter((choice) => choiceMatchesAgentHint(choice, hint));
    if (matching.length > 0) return pickModelFromGroup(matching, defaultModel);
  }
  const defaultChoice = findChoiceForSelection(usable, defaultModel);
  if (defaultChoice !== null) return defaultChoice;
  if (fallbackSelection !== null && fallbackSelection !== undefined) {
    const exact = usable.find(
      (choice) =>
        choice.instanceId === fallbackSelection.instanceId &&
        choiceMatchesModel(choice, fallbackSelection.model),
    );
    if (exact !== undefined) return exact;
    const sameInstance = usable.find(
      (choice) => choice.instanceId === fallbackSelection.instanceId,
    );
    if (sameInstance !== undefined) return sameInstance;
  }
  return usable[0]!;
}

export interface HostRoomCandidate {
  readonly room: Pick<Room, "id" | "hostThreadId">;
  readonly members?:
    | ReadonlyArray<Pick<RoomMember, "threadId"> & { readonly threads?: RoomMember["threads"] }>
    | undefined;
}

const preferredRoomIdByThreadKey = new Map<string, string>();
const displayedRoomMembersByThreadKey = new Map<string, ReadonlyArray<string>>();

/** 记住本线程内用户主动切换的房间；键为 scopedThreadKey，不跨线程污染。 */
export function rememberPreferredRoom(threadKey: string, roomId: string): void {
  preferredRoomIdByThreadKey.set(threadKey, roomId);
}

export function preferredRoomIdForThread(threadKey: string): string | null {
  return preferredRoomIdByThreadKey.get(threadKey) ?? null;
}

/** 记录当前 N9 Bots 面板展示房间的成员线程，供通知抑制做只读判断。 */
export function rememberDisplayedRoomMembers(
  threadKey: string,
  memberThreadIds: ReadonlyArray<string> | null,
): void {
  if (memberThreadIds === null) displayedRoomMembersByThreadKey.delete(threadKey);
  else displayedRoomMembersByThreadKey.set(threadKey, memberThreadIds);
}

export function displayedRoomMembersForThread(threadKey: string): ReadonlyArray<string> | null {
  return displayedRoomMembersByThreadKey.get(threadKey) ?? null;
}

export function pickHostThreadRoom<T extends HostRoomCandidate>(
  rooms: ReadonlyArray<T>,
  threadRef: Pick<ScopedThreadRef, "threadId"> | null | undefined,
  preferredRoomId?: string | null,
): T | null {
  if (rooms.length === 0) return null;
  if (preferredRoomId !== undefined && preferredRoomId !== null && preferredRoomId.length > 0) {
    const preferred = rooms.find((summary) => summary.room.id === preferredRoomId);
    if (preferred !== undefined) return preferred;
  }
  const threadId = threadRef?.threadId;
  if (threadId !== undefined) {
    const host = rooms.find((summary) => summary.room.hostThreadId === threadId);
    if (host !== undefined) return host;
    const member = rooms.find((summary) =>
      summary.members?.some((candidate) => roomMemberThreadIds(candidate).includes(threadId)),
    );
    if (member !== undefined) return member;
  }
  return null;
}

export interface RoomBotActivitySummary {
  readonly activeBots: number;
  readonly openAsks: number;
  readonly openHandoffs: number;
  readonly pendingProposals: number;
  readonly total: number;
}

export interface RoomBotActivityRoom {
  readonly members: ReadonlyArray<
    Pick<RoomMember, "memberId" | "threadId" | "kind"> & {
      readonly threads?: RoomMember["threads"];
    }
  >;
  readonly state: {
    readonly epoch: number;
    readonly pending: ReadonlyArray<
      Pick<RoomPendingDelivery, "status" | "epoch"> & Partial<Pick<RoomPendingDelivery, "kind">>
    >;
    readonly openAsks: ReadonlyArray<unknown>;
  };
}

export interface RoomActivityThreadShell {
  readonly id: ThreadId;
  readonly runtime?: { readonly status: string; readonly activeRunId?: string | null } | null;
  readonly status?: string;
  readonly activeRunId?: string | null;
}

export type RoomActivityThreadSource =
  | Pick<OrchestrationV2ShellSnapshot, "threads" | "archivedThreads">
  | ReadonlyArray<RoomActivityThreadShell | EnvironmentThreadShell>;

const LIVE_ROOM_THREAD_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

function isThreadShellList(
  source: RoomActivityThreadSource,
): source is ReadonlyArray<RoomActivityThreadShell | EnvironmentThreadShell> {
  return Array.isArray(source);
}

function threadShellIsActive(shell: RoomActivityThreadShell | EnvironmentThreadShell): boolean {
  const runtime = "runtime" in shell ? shell.runtime : null;
  const status = runtime?.status ?? ("status" in shell ? shell.status : undefined);
  const activeRunId =
    runtime?.activeRunId ?? ("activeRunId" in shell ? shell.activeRunId : undefined);
  return (
    (status !== undefined && LIVE_ROOM_THREAD_STATUSES.has(status)) ||
    (activeRunId !== undefined && activeRunId !== null)
  );
}

/** 汇总房间活动：运行中 Bot、未结 openAsks 与当前 epoch 的待批提案。 */
export function summarizeRoomBotActivity(
  summary: RoomBotActivityRoom | RoomSummary | null | undefined,
  threadSource?: RoomActivityThreadSource | null,
): RoomBotActivitySummary {
  const members = summary?.members ?? [];
  let activeBots = 0;
  if (threadSource !== undefined && threadSource !== null) {
    if (isThreadShellList(threadSource)) {
      const shellsById = new Map(threadSource.map((shell) => [shell.id, shell]));
      for (const member of members) {
        if (member.kind !== "bot") continue;
        // A bot working in several folders is one busy bot, whichever of its threads runs.
        const busy = roomMemberThreadIds(member).some((threadId) => {
          const shell = shellsById.get(threadId);
          return shell !== undefined && threadShellIsActive(shell);
        });
        if (busy) activeBots += 1;
      }
    } else {
      for (const member of members) {
        if (member.kind !== "bot") continue;
        const busy = roomMemberThreadIds(member).some(
          (threadId) =>
            roomMemberThreadState(threadSource, { ...member, threadId })?.active === true,
        );
        if (busy) activeBots += 1;
      }
    }
  }
  const state = summary?.state;
  const openAsks = state?.openAsks.length ?? 0;
  const pendingProposals =
    state === undefined
      ? 0
      : state.pending.filter((entry) => entry.status === "proposal" && entry.epoch === state.epoch)
          .length;
  // RoomRouteStateSummary has no openTells field; open handoffs mirror open asks to avoid double counts.
  const openHandoffs = openAsks;
  return {
    activeBots,
    openAsks,
    openHandoffs,
    pendingProposals,
    total: activeBots + openHandoffs + pendingProposals,
  };
}

export type RoomBotActivityStatus = "approval" | "running";

export function roomBotActivityStatus(
  activity: RoomBotActivitySummary,
): RoomBotActivityStatus | null {
  if (activity.pendingProposals > 0) return "approval";
  if (activity.activeBots > 0 || activity.openHandoffs > 0) return "running";
  return null;
}

const CORE_N9_BOT_NAMES: ReadonlyArray<string> = ["规划师", "多并行开发者", "规划者和监督者"];

export function defaultSelectedBotIds(
  bots: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly sourceDir?: string | null | undefined;
  }>,
): ReadonlySet<string> {
  const selected = new Set<string>();
  for (const name of CORE_N9_BOT_NAMES) {
    const match = bots.find((bot) => bot.name === name || bot.sourceDir === name);
    if (match !== undefined) selected.add(match.id);
  }
  if (selected.size > 0) return selected;
  for (const bot of bots.slice(0, 2)) selected.add(bot.id);
  return selected;
}
