// 职责：T4 Bots 右侧侧聊天框与成员对话框共用的纯逻辑：模型优选、宿主房间匹配、房间活动汇总与默认 Bot 勾选。
// 边界：只依赖 @t4tools/contracts 与 client-runtime 的纯读模型；不发 RPC、不读时钟、不依赖 React。
// 不变量：selectPreferredBotModel 只返回启用且可用的模型，空列表返回 null；pickHostThreadRoom 永远优先宿主编织的 Room；
//         活动计数非负且 total 等于 activeBots + openHandoffs + pendingProposals。
import {
  ProviderInstanceId,
  type ModelSelection,
  type OrchestrationV2ShellSnapshot,
  type ProviderDriverKind,
  type Room,
  type RoomBot,
  type RoomMember,
  type RoomSummary,
  type ScopedThreadRef,
} from "@t4tools/contracts";
import { roomMemberThreadState } from "@t4tools/client-runtime/state/rooms";

export interface BotModelChoice {
  readonly key: string;
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly model: string;
  readonly label: string;
  readonly enabled: boolean;
  readonly isAvailable: boolean;
}

export interface BotModelProviderModel {
  readonly slug: string;
  readonly name: string;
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
      choices.push({
        key: `${entry.instanceId}:${slug}`,
        instanceId: entry.instanceId,
        driverKind: entry.driverKind,
        model: slug,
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

const HINT_DRIVER_KINDS: Readonly<Record<string, ReadonlyArray<string>>> = {
  pi: ["t4", "pi"],
  claude: ["claudeAgent", "claude"],
  codex: ["codex"],
  antigravity: ["antigravity"],
};

const HINT_INSTANCE_IDS: Readonly<Record<string, ReadonlyArray<string>>> = {
  pi: ["t4", "pi"],
  claude: ["claudeAgent", "claude"],
  codex: ["codex"],
  antigravity: ["antigravity"],
};

function choiceMatchesAgentHint(choice: BotModelChoice, hint: string): boolean {
  const drivers = HINT_DRIVER_KINDS[hint] ?? [hint];
  const instances = HINT_INSTANCE_IDS[hint] ?? [hint];
  return drivers.includes(choice.driverKind) || instances.includes(choice.instanceId);
}

function selectionOf(choice: BotModelChoice): ModelSelection {
  return { instanceId: choice.instanceId, model: choice.model };
}

function pickModelFromGroup(
  group: ReadonlyArray<BotModelChoice>,
  defaultModel: ModelSelection | undefined,
): BotModelChoice {
  if (defaultModel !== undefined) {
    const exact = group.find(
      (choice) =>
        choice.instanceId === defaultModel.instanceId && choice.model === defaultModel.model,
    );
    if (exact !== undefined) return exact;
    const sameModel = group.find((choice) => choice.model === defaultModel.model);
    if (sameModel !== undefined) return sameModel;
  }
  return group[0]!;
}

/**
 * 依据 Bot 的 agentHint 在已启用且可用的模型里挑出最佳默认模型；
 * 匹配不到时优先落回 Bot 默认模型或当前回退选择，再落回首个可用模型。
 */
export function selectPreferredBotModel(
  bot: BotModelHint | null | undefined,
  modelChoices: ReadonlyArray<BotModelChoice>,
  fallbackSelection: ModelSelection | null | undefined,
): ModelSelection | null {
  const usable = modelChoices.filter(
    (choice) => choice.enabled && choice.isAvailable && choice.model.trim().length > 0,
  );
  if (usable.length === 0) return null;
  const defaultModel = bot?.defaultModel;
  const hint = bot?.agentHint?.trim().toLowerCase();
  if (hint !== undefined && hint.length > 0) {
    const matching = usable.filter((choice) => choiceMatchesAgentHint(choice, hint));
    if (matching.length > 0) {
      return selectionOf(pickModelFromGroup(matching, defaultModel));
    }
  }
  if (defaultModel !== undefined) {
    const exact = usable.find(
      (choice) =>
        choice.instanceId === defaultModel.instanceId && choice.model === defaultModel.model,
    );
    if (exact !== undefined) return selectionOf(exact);
  }
  if (fallbackSelection !== null && fallbackSelection !== undefined) {
    const exact = usable.find(
      (choice) =>
        choice.instanceId === fallbackSelection.instanceId &&
        choice.model === fallbackSelection.model,
    );
    if (exact !== undefined) return selectionOf(exact);
    const sameInstance = usable.find(
      (choice) => choice.instanceId === fallbackSelection.instanceId,
    );
    if (sameInstance !== undefined) return selectionOf(sameInstance);
  }
  return selectionOf(usable[0]!);
}

export interface HostRoomCandidate {
  readonly room: Pick<Room, "id" | "hostThreadId">;
}

export function pickHostThreadRoom<T extends HostRoomCandidate>(
  rooms: ReadonlyArray<T>,
  threadRef: Pick<ScopedThreadRef, "threadId"> | null | undefined,
  preferredRoomId?: string | null,
): T | null {
  if (rooms.length === 0) return null;
  const hostThreadId = threadRef?.threadId;
  if (hostThreadId !== undefined) {
    const host = rooms.find((summary) => summary.room.hostThreadId === hostThreadId);
    if (host !== undefined) return host;
  }
  if (preferredRoomId !== undefined && preferredRoomId !== null && preferredRoomId.length > 0) {
    const preferred = rooms.find((summary) => summary.room.id === preferredRoomId);
    if (preferred !== undefined) return preferred;
  }
  return rooms[0] ?? null;
}

export interface RoomBotActivitySummary {
  readonly activeBots: number;
  readonly openAsks: number;
  readonly openTells: number;
  readonly openHandoffs: number;
  readonly pendingProposals: number;
  readonly total: number;
}

export interface RoomBotActivityRoom {
  readonly members: ReadonlyArray<Pick<RoomMember, "memberId" | "threadId" | "kind">>;
  readonly state: {
    readonly pending: ReadonlyArray<unknown>;
    readonly openAsks: ReadonlyArray<unknown>;
    readonly openTells?: ReadonlyArray<unknown> | undefined;
  };
}

/** 汇总房间活动：运行中 Bot、未结 openAsks/openTells 与待批提案。 */
export function summarizeRoomBotActivity(
  summary: RoomBotActivityRoom | RoomSummary | null | undefined,
  snapshot?: Pick<OrchestrationV2ShellSnapshot, "threads" | "archivedThreads"> | null,
): RoomBotActivitySummary {
  const members = summary?.members ?? [];
  let activeBots = 0;
  if (snapshot !== undefined && snapshot !== null) {
    for (const member of members) {
      if (member.kind !== "bot") continue;
      if (roomMemberThreadState(snapshot, member)?.active === true) activeBots += 1;
    }
  }
  const state = summary?.state;
  const openAsks = state?.openAsks.length ?? 0;
  const openTells =
    state !== undefined && "openTells" in state && Array.isArray(state.openTells)
      ? state.openTells.length
      : 0;
  const openHandoffs = openAsks + openTells;
  const pendingProposals = summary?.state.pending.length ?? 0;
  return {
    activeBots,
    openAsks,
    openTells,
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

const CORE_T4_BOT_NAMES: ReadonlyArray<string> = ["规划师", "多并行开发者", "规划者和监督者"];

export function defaultSelectedBotIds(
  bots: ReadonlyArray<Pick<RoomBot, "id" | "name" | "sourceDir">>,
): ReadonlySet<string> {
  const selected = new Set<string>();
  for (const name of CORE_T4_BOT_NAMES) {
    const match = bots.find((bot) => bot.name === name || bot.sourceDir === name);
    if (match !== undefined) selected.add(match.id);
  }
  if (selected.size > 0) return selected;
  for (const bot of bots.slice(0, 2)) selected.add(bot.id);
  return selected;
}
