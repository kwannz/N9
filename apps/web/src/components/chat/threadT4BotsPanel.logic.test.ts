// 职责：守护 T4 Bots 侧聊天框纯逻辑（模型优选、宿主房间匹配、房间活动汇总与默认勾选）的属性规约。
// 边界：只构造纯契约数据，不发 RPC、不读时钟、不依赖 React。
// 不变量：优选结果永远属于启用且可用的模型集合；宿主线程房间始终优先；活动计数非负且可加和。
import {
  BotId,
  ProviderDriverKind,
  ProviderInstanceId,
  RoomId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ShellSnapshot,
  type RoomMember,
  type RoomMemberId,
} from "@t4tools/contracts";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  botModelChoices,
  defaultSelectedBotIds,
  pickHostThreadRoom,
  roomBotActivityStatus,
  selectPreferredBotModel,
  summarizeRoomBotActivity,
  type BotModelChoice,
} from "./threadT4BotsPanel.logic";

const driverKinds = ["t4", "pi", "claudeAgent", "codex", "antigravity", "opencode"] as const;
const instanceIds = ["t4", "pi", "claudeAgent", "codex", "antigravity", "relay-1"] as const;
const hints = [undefined, "pi", "claude", "codex", "antigravity", "unknown"] as const;
const modelSlugs = [
  "deepseek-chat",
  "gpt-5.3-codex",
  "claude-sonnet-4-5",
  "gemini-2.5-pro",
] as const;

const choiceArb: fc.Arbitrary<BotModelChoice> = fc
  .tuple(
    fc.constantFrom(...instanceIds),
    fc.constantFrom(...driverKinds),
    fc.constantFrom(...modelSlugs),
    fc.boolean(),
    fc.boolean(),
  )
  .map(([instanceId, driverKind, model, enabled, isAvailable]) => ({
    key: `${instanceId}:${model}`,
    instanceId: ProviderInstanceId.make(instanceId),
    driverKind: ProviderDriverKind.make(driverKind),
    model,
    label: `${instanceId} · ${model}`,
    enabled,
    isAvailable,
  }));

const hintArb: fc.Arbitrary<{ agentHint?: string; defaultModel?: ModelSelection }> = fc
  .tuple(fc.constantFrom(...hints), choiceArb)
  .map(([agentHint, choice]) => {
    const bot: { agentHint?: string; defaultModel?: ModelSelection } = {
      defaultModel: { instanceId: choice.instanceId, model: choice.model },
    };
    if (agentHint !== undefined) bot.agentHint = agentHint;
    return bot;
  });

const matchesHint = (choice: BotModelChoice, hint: string): boolean => {
  if (hint === "pi")
    return ["t4", "pi"].includes(choice.driverKind) || ["t4", "pi"].includes(choice.instanceId);
  if (hint === "claude")
    return (
      ["claudeAgent", "claude"].includes(choice.driverKind) ||
      ["claudeAgent", "claude"].includes(choice.instanceId)
    );
  return choice.driverKind === hint || choice.instanceId === hint;
};

describe("selectPreferredBotModel", () => {
  it("∀ 模型表与 Bot：只返回启用且可用的模型，空表返回 null", () => {
    fc.assert(
      fc.property(
        fc.array(choiceArb, { maxLength: 12 }),
        hintArb,
        fc.option(choiceArb, { nil: null }),
        (choices, bot, fallbackChoice) => {
          const fallback = fallbackChoice
            ? { instanceId: fallbackChoice.instanceId, model: fallbackChoice.model }
            : null;
          const result = selectPreferredBotModel(bot, choices, fallback);
          const usable = choices.filter(
            (choice) => choice.enabled && choice.isAvailable && choice.model.trim().length > 0,
          );
          if (usable.length === 0) {
            expect(result).toBeNull();
            return;
          }
          expect(result).not.toBeNull();
          expect(
            usable.some(
              (choice) =>
                choice.instanceId === result?.instanceId && choice.model === result?.model,
            ),
          ).toBe(true);
          expect(selectPreferredBotModel(bot, [], fallback)).toBeNull();
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ 模型表：agentHint 有可用匹配时优先选择该提供方，并优先精确匹配默认模型", () => {
    fc.assert(
      fc.property(
        fc.array(choiceArb, { maxLength: 12 }),
        fc.constantFrom("pi", "claude", "codex", "antigravity"),
        (choices, hint) => {
          const usable = choices.filter((choice) => choice.enabled && choice.isAvailable);
          const matching = usable.filter((choice) => matchesHint(choice, hint));
          if (matching.length === 0) return;
          const target = matching[0]!;
          const bot = {
            agentHint: hint,
            defaultModel: { instanceId: target.instanceId, model: target.model },
          };
          const result = selectPreferredBotModel(bot, choices, null);
          expect(result).toEqual({ instanceId: target.instanceId, model: target.model });
          expect(matching.some((choice) => matchesHint(choice, hint))).toBe(true);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("botModelChoices 只展平启用且可用、支持文本生成的模型", () => {
    const choices = botModelChoices([
      {
        instanceId: ProviderInstanceId.make("t4"),
        driverKind: ProviderDriverKind.make("t4"),
        displayName: "T4 Harness",
        enabled: true,
        isAvailable: true,
        models: [
          { slug: "deepseek-chat", name: "DeepSeek Chat" },
          { slug: "embed", name: "Embed", supportsTextGeneration: false },
        ],
      },
      {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driverKind: ProviderDriverKind.make("claudeAgent"),
        displayName: "Claude",
        enabled: false,
        isAvailable: true,
        models: [{ slug: "claude-sonnet-4-5", name: "Sonnet" }],
      },
    ]);
    expect(choices.map((choice) => choice.key)).toEqual(["t4:deepseek-chat"]);
  });

  it("无匹配时回退到可用模型，未知 agentHint 落回首个可用项", () => {
    const choices: Array<BotModelChoice> = [
      {
        key: "opencode:model-a",
        instanceId: ProviderInstanceId.make("opencode"),
        driverKind: ProviderDriverKind.make("opencode"),
        model: "model-a",
        label: "OpenCode · Model A",
        enabled: true,
        isAvailable: true,
      },
    ];
    expect(
      selectPreferredBotModel(
        {
          agentHint: "claude",
          defaultModel: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "x" },
        },
        choices,
        null,
      ),
    ).toEqual({ instanceId: ProviderInstanceId.make("opencode"), model: "model-a" });
    expect(
      selectPreferredBotModel(
        { agentHint: "unknown" },
        [
          {
            ...choices[0]!,
            key: "t4:first",
            instanceId: ProviderInstanceId.make("t4"),
            model: "first",
          },
          choices[0]!,
        ],
        { instanceId: ProviderInstanceId.make("t4"), model: "first" },
      ),
    ).toEqual({ instanceId: ProviderInstanceId.make("t4"), model: "first" });
  });
});

const roomCandidateArb = fc
  .record({
    id: fc.stringMatching(/^[A-Za-z0-9]{1,8}$/),
    hostThreadId: fc.constantFrom("thread-A", "thread-B", "thread-C"),
  })
  .map((room) => ({
    room: {
      id: RoomId.make(room.id),
      hostThreadId: ThreadId.make(room.hostThreadId),
    },
  }));

describe("pickHostThreadRoom", () => {
  it("∀ 房间列表：存在宿主线程房间时永远返回宿主线程房间", () => {
    fc.assert(
      fc.property(
        fc.array(roomCandidateArb, { maxLength: 10 }),
        fc.constantFrom("thread-A", "thread-B", "thread-C"),
        (rooms, threadId) => {
          const hostRooms = rooms.filter((entry) => entry.room.hostThreadId === threadId);
          const result = pickHostThreadRoom(rooms, { threadId: ThreadId.make(threadId) }, "other");
          if (hostRooms.length > 0) {
            expect(result?.room.hostThreadId).toBe(threadId);
          } else if (rooms.length === 0) {
            expect(result).toBeNull();
          } else {
            expect(result?.room.hostThreadId).not.toBe(threadId);
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it("无宿主房间时按 preferredRoomId 切换，否则回退首个", () => {
    const rooms = [
      { room: { id: RoomId.make("A"), hostThreadId: ThreadId.make("other") } },
      { room: { id: RoomId.make("B"), hostThreadId: ThreadId.make("other-2") } },
    ];
    expect(pickHostThreadRoom(rooms, null, "B")?.room.id).toBe("B");
    expect(pickHostThreadRoom(rooms, null, "missing")?.room.id).toBe("A");
    expect(pickHostThreadRoom([], null, "B")).toBeNull();
  });
});

const memberArb: fc.Arbitrary<Pick<RoomMember, "memberId" | "threadId" | "kind">> = fc
  .tuple(fc.integer({ min: 0, max: 9 }), fc.boolean())
  .map(([index, isBot]) => ({
    memberId: `member-${index}` as RoomMemberId,
    threadId: ThreadId.make(`thread-${index}`),
    kind: isBot ? "bot" : "human",
  }));

const activityArb = fc.record({
  members: fc.array(memberArb, { maxLength: 8 }),
  pending: fc.array(fc.constant("pending"), { maxLength: 5 }),
  openAsks: fc.array(fc.constant("ask"), { maxLength: 5 }),
  openTells: fc.array(fc.constant("tell"), { maxLength: 5 }),
  activeMemberIndexes: fc.array(fc.integer({ min: -1, max: 7 }), { maxLength: 8 }),
});

const snapshotOf = (
  members: ReadonlyArray<Pick<RoomMember, "threadId">>,
  activeIndexes: ReadonlyArray<number>,
): Pick<OrchestrationV2ShellSnapshot, "threads" | "archivedThreads"> => {
  const active = new Set(activeIndexes);
  return {
    threads: members.map(
      (member, index) =>
        ({
          id: member.threadId,
          status: active.has(index) ? "running" : "idle",
          activeRunId: null,
          itemCount: 0,
          visibleItemCount: 0,
          pendingRuntimeRequest: null,
          hasActionableProposedPlan: false,
        }) as unknown as OrchestrationV2ShellSnapshot["threads"][number],
    ),
    archivedThreads: [],
  };
};

describe("summarizeRoomBotActivity", () => {
  it("∀ 房间与快照：计数非负、total 等于三项之和，且活跃 Bot 只统计 bot 成员", () => {
    fc.assert(
      fc.property(activityArb, (input) => {
        const snapshot = snapshotOf(input.members, input.activeMemberIndexes);
        const summary = {
          members: input.members,
          state: {
            pending: input.pending,
            openAsks: input.openAsks,
            openTells: input.openTells,
          },
        };
        const result = summarizeRoomBotActivity(summary, snapshot);
        expect(result.activeBots).toBeGreaterThanOrEqual(0);
        expect(result.openAsks).toBeGreaterThanOrEqual(0);
        expect(result.openTells).toBeGreaterThanOrEqual(0);
        expect(result.openHandoffs).toBe(result.openAsks + result.openTells);
        expect(result.pendingProposals).toBe(input.pending.length);
        expect(result.total).toBe(
          result.activeBots + result.openHandoffs + result.pendingProposals,
        );
        expect(result.activeBots).toBeLessThanOrEqual(
          input.members.filter((member) => member.kind === "bot").length,
        );
      }),
      { numRuns: 200 },
    );
  });

  it("∀ 输入：追加未决项或待批提案只会单调增加对应计数", () => {
    fc.assert(
      fc.property(activityArb, (input) => {
        const baseSummary = {
          members: input.members,
          state: {
            pending: input.pending,
            openAsks: input.openAsks,
            openTells: input.openTells,
          },
        };
        const snapshot = snapshotOf(input.members, input.activeMemberIndexes);
        const before = summarizeRoomBotActivity(baseSummary, snapshot);
        const after = summarizeRoomBotActivity(
          {
            members: input.members,
            state: {
              pending: [...input.pending, "extra-pending"],
              openAsks: [...input.openAsks, "extra-ask"],
              openTells: [...input.openTells, "extra-tell"],
            },
          },
          snapshot,
        );
        expect(after.pendingProposals).toBe(before.pendingProposals + 1);
        expect(after.openAsks).toBe(before.openAsks + 1);
        expect(after.openTells).toBe(before.openTells + 1);
        expect(after.openHandoffs).toBe(before.openHandoffs + 2);
        expect(after.total).toBe(before.total + 3);
      }),
      { numRuns: 150 },
    );
  });

  it("推导标签状态与 null 房间", () => {
    expect(roomBotActivityStatus(summarizeRoomBotActivity(null))).toBeNull();
    expect(
      roomBotActivityStatus({
        activeBots: 0,
        openAsks: 0,
        openTells: 0,
        openHandoffs: 0,
        pendingProposals: 1,
        total: 1,
      }),
    ).toBe("approval");
    expect(
      roomBotActivityStatus({
        activeBots: 1,
        openAsks: 0,
        openTells: 0,
        openHandoffs: 0,
        pendingProposals: 0,
        total: 1,
      }),
    ).toBe("running");
  });

  it("默认勾选核心协作 Bot，缺失时回退前两个", () => {
    const names = ["规划师", "多并行开发者", "规划者和监督者", "leon"];
    const bots = names.map((name, index) => ({
      id: BotId.make(`bot-${index}`),
      name,
      sourceDir: `dir-${index}`,
    }));
    expect([...defaultSelectedBotIds(bots)]).toEqual(["bot-0", "bot-1", "bot-2"]);
    const other = [
      { id: BotId.make("a"), name: "leo", sourceDir: "leo" },
      { id: BotId.make("b"), name: "leon", sourceDir: "leon" },
      { id: BotId.make("c"), name: "bug", sourceDir: "bug" },
    ];
    expect([...defaultSelectedBotIds(other)]).toEqual(["a", "b"]);
  });
});
