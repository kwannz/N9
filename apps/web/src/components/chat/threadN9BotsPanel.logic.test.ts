// 职责：守护 N9 Bots 侧聊天框纯逻辑（模型优选、宿主房间匹配、房间活动汇总与默认勾选）的属性规约。
// 边界：测试数据严格符合 contracts 的 RoomSummary 契约；不发 RPC、不读时钟、不依赖 React。
// 不变量：优选结果属于启用且可用的模型集合；宿主房间匹配绝不回退无关房间；活动计数非负且可加和。
import {
  BotId,
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RoomId,
  RoomMemberId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ShellSnapshot,
  type Room,
  type RoomMember,
  type RoomPendingDelivery,
  type RoomSummary,
  type ServerProvider,
} from "@n9tools/contracts";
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
  type RoomActivityThreadShell,
} from "./threadN9BotsPanel.logic";

const driverKinds = ["n9", "pi", "claudeAgent", "codex", "antigravity", "opencode"] as const;
const instanceIds = ["n9", "n9-harness", "pi", "claudeAgent", "codex", "relay-1"] as const;
const hints = [undefined, "pi", "claude", "codex", "antigravity", "unknown"] as const;
const modelSlugs = [
  "deepseek-flash",
  "n9-harness/deepseek-flash",
  "gpt-5.3-codex",
  "claude-sonnet-4-5",
  "gemini-2.5-pro",
] as const;

const aliasSlug = fc.constantFrom("deepseek-flash", "n9-harness/deepseek-flash", "alias-one");

const choiceArb: fc.Arbitrary<BotModelChoice> = fc
  .tuple(
    fc.constantFrom(...instanceIds),
    fc.constantFrom(...driverKinds),
    fc.constantFrom(...modelSlugs),
    fc.array(aliasSlug, { maxLength: 2 }),
    fc.boolean(),
    fc.boolean(),
  )
  .map(([instanceId, driverKind, model, aliases, enabled, isAvailable]) => ({
    key: `${instanceId}:${model}`,
    instanceId: ProviderInstanceId.make(instanceId),
    driverKind: ProviderDriverKind.make(driverKind),
    model,
    ...(aliases.length > 0 ? { aliases } : {}),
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
    return (
      ["n9", "pi", "n9-harness"].includes(choice.driverKind) ||
      ["n9", "pi", "n9-harness"].includes(choice.instanceId)
    );
  if (hint === "claude")
    return (
      ["claudeAgent", "claude"].includes(choice.driverKind) ||
      ["claudeAgent", "claude"].includes(choice.instanceId)
    );
  return choice.driverKind === hint || choice.instanceId === hint;
};

describe("selectPreferredBotModel", () => {
  it("∀ 模型表与 Bot：只返回启用且可用的完整模型项，空表返回 null", () => {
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
          expect(usable).toContain(result);
          expect(selectPreferredBotModel(bot, [], fallback)).toBeNull();
        },
      ),
      { numRuns: 200 },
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
          expect(result).toEqual(target);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("同时匹配 n9-harness/ 前缀、裸 slug 与模型 aliases", () => {
    const entries = [
      {
        instanceId: ProviderInstanceId.make("n9-harness"),
        driverKind: ProviderDriverKind.make("n9"),
        displayName: "N9 Harness",
        enabled: true,
        isAvailable: true,
        models: [
          {
            slug: "n9-harness/deepseek-flash",
            name: "DeepSeek Flash",
            aliases: ["deepseek-flash"],
          },
          { slug: "other-model", name: "Other", aliases: ["shared-alias"] },
        ],
      },
    ];
    const choices = botModelChoices(entries);
    expect(choices[0]?.aliases).toEqual(["deepseek-flash"]);
    expect(
      selectPreferredBotModel(
        {
          defaultModel: {
            instanceId: ProviderInstanceId.make("n9-harness"),
            model: "deepseek-flash",
          },
        },
        choices,
        null,
      ),
    ).toEqual(choices[0]);
    expect(
      selectPreferredBotModel(
        {
          agentHint: "pi",
          defaultModel: {
            instanceId: ProviderInstanceId.make("n9-harness"),
            model: "n9-harness/deepseek-flash",
          },
        },
        choices,
        null,
      ),
    ).toEqual(choices[0]);
    expect(
      selectPreferredBotModel(
        { defaultModel: { instanceId: ProviderInstanceId.make("other"), model: "shared-alias" } },
        choices,
        null,
      ),
    ).toEqual(choices[1]);
  });

  it("Bot 模型选项尊重 hiddenModels、modelOrder 并排除图像模型", () => {
    const providers = [
      {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Claude",
        enabled: true,
        installed: true,
        status: "ready",
        availability: "available",
        auth: { status: "authenticated" },
        models: [
          { slug: "claude-opus-5-5", name: "Opus", isCustom: false, capabilities: null },
          { slug: "deepseek-v4.1-flash", name: "DeepSeek", isCustom: true, capabilities: null },
          { slug: "gpt-image-1", name: "Image", isCustom: true, capabilities: null },
          {
            slug: "legacy-model",
            name: "Legacy",
            isCustom: false,
            isLegacy: true,
            capabilities: null,
          },
          { slug: "embedding-model", name: "Embed", isCustom: false, capabilities: null },
        ],
      },
    ] as unknown as ReadonlyArray<ServerProvider>;
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        ...DEFAULT_SERVER_SETTINGS.providerInstances,
        [ProviderInstanceId.make("claudeAgent")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          config: {},
        },
      },
      providerModelPreferences: {
        ...DEFAULT_SERVER_SETTINGS.providerModelPreferences,
        [ProviderInstanceId.make("claudeAgent")]: {
          hiddenModels: ["claude-opus-5-5"],
          modelOrder: ["deepseek-v4.1-flash", "claude-opus-5-5"],
        },
      },
    };

    expect(botModelChoices(providers, settings).map((choice) => choice.key)).toEqual([
      "claudeAgent:deepseek-v4.1-flash",
    ]);
  });

  it("botModelChoices 只展平启用且可用、支持文本生成的模型", () => {
    const choices = botModelChoices([
      {
        instanceId: ProviderInstanceId.make("n9"),
        driverKind: ProviderDriverKind.make("n9"),
        displayName: "N9 Harness",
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
    expect(choices.map((choice) => choice.key)).toEqual(["n9:deepseek-chat"]);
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
    ).toEqual(choices[0]);
    expect(
      selectPreferredBotModel(
        { agentHint: "unknown" },
        [
          {
            ...choices[0]!,
            key: "n9:first",
            instanceId: ProviderInstanceId.make("n9"),
            model: "first",
          },
          choices[0]!,
        ],
        { instanceId: ProviderInstanceId.make("n9"), model: "first" },
      ),
    ).toMatchObject({ instanceId: ProviderInstanceId.make("n9"), model: "first" });
  });
});

const roomCandidateArb = fc
  .record({
    id: fc.stringMatching(/^[A-Za-z0-9]{1,8}$/),
    hostThreadId: fc.constantFrom("thread-A", "thread-B", "thread-C"),
    memberThreadIds: fc.array(fc.constantFrom("thread-A", "thread-B", "thread-C"), {
      maxLength: 3,
    }),
  })
  .map((room) => ({
    room: {
      id: RoomId.make(room.id),
      hostThreadId: ThreadId.make(room.hostThreadId),
    },
    members: room.memberThreadIds.map((threadId, index) => ({
      memberId: RoomMemberId.make(`member-${index}`),
      threadId: ThreadId.make(threadId),
    })),
  }));

describe("pickHostThreadRoom", () => {
  it("∀ 房间列表：只返回显式命中 preferred、宿主或成员关系的房间，绝不回退无关 rooms[0]", () => {
    fc.assert(
      fc.property(
        fc.array(roomCandidateArb, { maxLength: 10 }),
        fc.constantFrom("thread-A", "thread-B", "thread-C", "thread-Z"),
        fc.option(fc.stringMatching(/^[A-Za-z0-9]{1,8}$/), { nil: null }),
        (rooms, threadId, preferredRoomId) => {
          const result = pickHostThreadRoom(
            rooms,
            { threadId: ThreadId.make(threadId) },
            preferredRoomId,
          );
          if (rooms.length === 0) {
            expect(result).toBeNull();
            return;
          }
          const preferred = rooms.find((entry) => entry.room.id === preferredRoomId) ?? null;
          const host = rooms.find((entry) => entry.room.hostThreadId === threadId) ?? null;
          const member =
            rooms.find((entry) =>
              entry.members.some((candidate) => candidate.threadId === threadId),
            ) ?? null;
          const expected = preferred ?? host ?? member;
          expect(result).toBe(expected);
          if (result !== null) {
            const matches =
              result.room.id === preferredRoomId ||
              result.room.hostThreadId === threadId ||
              result.members.some((candidate) => candidate.threadId === threadId);
            expect(matches).toBe(true);
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it("按 preferred 记住本线程切房，缺失时不污染无关线程", () => {
    const rooms = [
      { room: { id: RoomId.make("A"), hostThreadId: ThreadId.make("other") }, members: [] },
      {
        room: { id: RoomId.make("B"), hostThreadId: ThreadId.make("other-2") },
        members: [
          {
            memberId: RoomMemberId.make("m1"),
            threadId: ThreadId.make("thread-member"),
          },
        ],
      },
    ];
    expect(pickHostThreadRoom(rooms, { threadId: ThreadId.make("fresh") }, "B")?.room.id).toBe("B");
    expect(pickHostThreadRoom(rooms, { threadId: ThreadId.make("fresh") }, "missing")).toBeNull();
    expect(pickHostThreadRoom(rooms, { threadId: ThreadId.make("thread-member") })?.room.id).toBe(
      "B",
    );
    expect(pickHostThreadRoom(rooms, { threadId: ThreadId.make("fresh") })).toBeNull();
    expect(pickHostThreadRoom([], null, "B")).toBeNull();
  });
});

const roomId = RoomId.make("room:test");
const joinedAt = "2026-01-01T00:00:00.000Z";

const makeRoom = (input: {
  readonly hostThreadId: string;
  readonly epoch: number;
  readonly handoffLimit: number;
}): Room => ({
  id: roomId,
  name: "Test room",
  projectId: ProjectId.make("project-test"),
  folders: [],
  hostThreadId: ThreadId.make(input.hostThreadId),
  replyPolicy: "mentions",
  handoffLimit: input.handoffLimit,
  epoch: input.epoch,
  paused: false,
  archivedAt: null,
  createdAt: joinedAt,
  updatedAt: joinedAt,
});

const makeMember = (input: {
  readonly index: number | string;
  readonly kind: "human" | "bot";
  readonly threadId: string;
}): RoomMember => ({
  roomId,
  memberId: RoomMemberId.make(`member-${input.index}`),
  kind: input.kind,
  botId: input.kind === "bot" ? BotId.make(`bot-${input.index}`) : null,
  threadId: ThreadId.make(input.threadId),
  name: input.kind === "bot" ? `bot-${input.index}` : "Host",
  threads: [],
  joinedAt,
});

const makePending = (input: {
  readonly index: number;
  readonly status: RoomPendingDelivery["status"];
  readonly epoch: number;
  readonly kind: RoomPendingDelivery["kind"];
  readonly targetMemberId: RoomMemberId;
}): RoomPendingDelivery => ({
  deliveryId: MessageId.make(`delivery-${input.index}`),
  sequence: input.index + 1,
  sourceKey: `source-${input.index}`,
  sourceMessageId: MessageId.make(`source-${input.index}`),
  targetMemberId: input.targetMemberId,
  kind: input.kind,
  text: "message",
  author: { kind: "bot", botId: BotId.make("bot-1"), name: "bot-1" },
  senderMemberId: RoomMemberId.make("member-1"),
  runtimeModeCeiling: null,
  status: input.status,
  epoch: input.epoch,
  createdAt: joinedAt,
});

const makeSummary = (input: {
  readonly members: ReadonlyArray<RoomMember>;
  readonly epoch: number;
  readonly pending: ReadonlyArray<RoomPendingDelivery>;
  readonly openAsks: ReadonlyArray<RoomSummary["state"]["openAsks"][number]>;
}): RoomSummary => ({
  room: makeRoom({
    hostThreadId:
      input.members.find((member) => member.kind === "human")?.threadId ?? "thread:host",
    epoch: input.epoch,
    handoffLimit: 8,
  }),
  members: input.members,
  state: {
    roomId,
    epoch: input.epoch,
    lastSequence: input.pending.length,
    humanUtteranceCount: 0,
    handoffCount: 0,
    handoffLimit: 8,
    paused: false,
    stopReason: null,
    watermarks: {},
    pending: input.pending,
    openAsks: input.openAsks,
    humanUtterances: [],
  },
});

const memberArb: fc.Arbitrary<RoomMember> = fc.tuple(fc.uuid(), fc.boolean()).map(([id, isBot]) =>
  makeMember({
    index: id,
    kind: isBot ? "bot" : "human",
    threadId: `thread-${id}`,
  }),
);

const pendingArb = fc
  .tuple(
    fc.integer({ min: 0, max: 9 }),
    fc.constantFrom("pending", "proposal"),
    fc.integer({ min: 0, max: 2 }),
    fc.constantFrom("human", "ask", "tell", "answer"),
  )
  .map(([index, status, epoch, kind]) =>
    makePending({
      index,
      status,
      epoch,
      kind,
      targetMemberId: RoomMemberId.make("member-1"),
    }),
  );

const snapshotOf = (
  members: ReadonlyArray<RoomMember>,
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

const threadShellsOf = (
  members: ReadonlyArray<RoomMember>,
  activeIndexes: ReadonlyArray<number>,
): ReadonlyArray<RoomActivityThreadShell> => {
  const active = new Set(activeIndexes);
  return members.map((member, index) => ({
    id: member.threadId,
    runtime: {
      status: active.has(index) ? "running" : "idle",
      activeRunId: active.has(index) ? "run-1" : null,
    },
  }));
};

describe("summarizeRoomBotActivity", () => {
  const activityArb = fc.record({
    members: fc.array(memberArb, { maxLength: 8 }),
    epoch: fc.integer({ min: 0, max: 2 }),
    pending: fc.array(pendingArb, { maxLength: 8 }),
    openAsks: fc.array(
      fc.constant({
        askId: "ask-1",
        askerMemberId: RoomMemberId.make("member-1"),
        targetMemberId: RoomMemberId.make("member-2"),
        epoch: 0,
        sourceMessageId: MessageId.make("source-1"),
        question: "q",
        createdAt: joinedAt,
      }),
      { maxLength: 4 },
    ),
    activeMemberIndexes: fc.array(fc.integer({ min: -1, max: 7 }), { maxLength: 8 }),
  });

  it("∀ 符合契约的 RoomSummary：仅统计当前 epoch proposal，pending 不触发 approval", () => {
    fc.assert(
      fc.property(activityArb, (input) => {
        const summary = makeSummary(input);
        const snapshot = snapshotOf(input.members, input.activeMemberIndexes);
        const shells = threadShellsOf(input.members, input.activeMemberIndexes);
        const result = summarizeRoomBotActivity(summary, snapshot);
        const fromShells = summarizeRoomBotActivity(summary, shells);
        const expectedProposals = input.pending.filter(
          (entry) => entry.status === "proposal" && entry.epoch === input.epoch,
        ).length;
        expect(fromShells.activeBots).toBe(result.activeBots);
        expect(result.activeBots).toBeGreaterThanOrEqual(0);
        expect(result.openAsks).toBe(input.openAsks.length);
        expect(result.openHandoffs).toBe(result.openAsks);
        expect(result.pendingProposals).toBe(expectedProposals);
        expect(result.total).toBe(
          result.activeBots + result.openHandoffs + result.pendingProposals,
        );
        expect(result.activeBots).toBeLessThanOrEqual(
          input.members.filter((member) => member.kind === "bot").length,
        );
        const status = roomBotActivityStatus(result);
        if (result.pendingProposals > 0) expect(status).toBe("approval");
        else if (result.activeBots > 0 || result.openHandoffs > 0) expect(status).toBe("running");
        else expect(status).toBeNull();
      }),
      { numRuns: 200 },
    );
  });

  it("∀ 输入：追加普通 pending 不改变审批计数，追加过期 proposal 不计入", () => {
    fc.assert(
      fc.property(activityArb, (input) => {
        const summary = makeSummary(input);
        const snapshot = snapshotOf(input.members, input.activeMemberIndexes);
        const before = summarizeRoomBotActivity(summary, snapshot);
        const target = RoomMemberId.make("member-target");
        const afterPending = summarizeRoomBotActivity(
          makeSummary({
            ...input,
            pending: [
              ...input.pending,
              makePending({
                index: 20,
                status: "pending",
                epoch: input.epoch,
                kind: "ask",
                targetMemberId: target,
              }),
            ],
          }),
          snapshot,
        );
        expect(afterPending.pendingProposals).toBe(before.pendingProposals);
        expect(afterPending.total).toBe(before.total);
        const afterStaleProposal = summarizeRoomBotActivity(
          makeSummary({
            ...input,
            pending: [
              ...input.pending,
              makePending({
                index: 21,
                status: "proposal",
                epoch: input.epoch + 1,
                kind: "ask",
                targetMemberId: target,
              }),
            ],
          }),
          snapshot,
        );
        expect(afterStaleProposal.pendingProposals).toBe(before.pendingProposals);
        expect(afterStaleProposal.total).toBe(before.total);
        const afterProposal = summarizeRoomBotActivity(
          makeSummary({
            ...input,
            pending: [
              ...input.pending,
              makePending({
                index: 22,
                status: "proposal",
                epoch: input.epoch,
                kind: "ask",
                targetMemberId: target,
              }),
            ],
          }),
          snapshot,
        );
        expect(afterProposal.pendingProposals).toBe(before.pendingProposals + 1);
        expect(afterProposal.total).toBe(before.total + 1);
      }),
      { numRuns: 200 },
    );
  });

  it("空房间返回零计数，且 proposal ask 不会与 openAsks 重复计数", () => {
    expect(roomBotActivityStatus(summarizeRoomBotActivity(null))).toBeNull();
    const members = [
      makeMember({ index: 0, kind: "human", threadId: "thread:host" }),
      makeMember({ index: 1, kind: "bot", threadId: "thread:bot" }),
    ];
    const summary = makeSummary({
      members,
      epoch: 2,
      pending: [
        makePending({
          index: 0,
          status: "pending",
          epoch: 2,
          kind: "ask",
          targetMemberId: members[1]!.memberId,
        }),
        makePending({
          index: 1,
          status: "proposal",
          epoch: 2,
          kind: "ask",
          targetMemberId: members[1]!.memberId,
        }),
      ],
      openAsks: [
        {
          askId: "ask-open",
          askerMemberId: members[0]!.memberId,
          targetMemberId: members[1]!.memberId,
          epoch: 2,
          sourceMessageId: MessageId.make("source-open"),
          question: "open",
          createdAt: joinedAt,
        },
      ],
    });
    const result = summarizeRoomBotActivity(summary, null);
    expect(result).toEqual({
      activeBots: 0,
      openAsks: 1,
      openHandoffs: 1,
      pendingProposals: 1,
      total: 2,
    });
    expect(roomBotActivityStatus(result)).toBe("approval");
  });

  it("counts a bot busy in any of its folder threads once", () => {
    const home = ThreadId.make("thread:bot-home");
    const api = ThreadId.make("thread:bot-api");
    const bot = {
      ...makeMember({ index: 1, kind: "bot", threadId: "thread:bot-home" }),
      threads: [
        { projectId: ProjectId.make("project-test"), threadId: home },
        { projectId: ProjectId.make("project-api"), threadId: api },
      ],
    };
    const summary = makeSummary({ members: [bot], epoch: 0, pending: [], openAsks: [] });
    const shells = [
      { id: home, runtime: { status: "idle", activeRunId: null } },
      { id: api, runtime: { status: "running", activeRunId: "run-1" } },
    ];
    expect(summarizeRoomBotActivity(summary, shells).activeBots).toBe(1);
    expect(
      pickHostThreadRoom([{ room: summary.room, members: [bot] }], { threadId: api })?.room.id,
    ).toBe(summary.room.id);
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
