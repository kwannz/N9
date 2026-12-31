import {
  BotId,
  BotTemplateId,
  BotTemplateVersionNumber,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RoomId,
  RoomMemberId,
  RuntimeRequestId,
  ThreadId,
  type Bot,
  type OrchestrationV2ShellSnapshot,
  type RoomSummary,
  type RoomWorkLedger,
} from "@n9tools/contracts";
import type { EnvironmentProject } from "@n9tools/client-runtime/state/shell";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { botAvatarCornerCutoutStyle, botAvatarToneClass } from "./OrcaBotAvatar";
import { clampSidebarBotsHeight, computeMaxSidebarBotsHeight } from "./OrcaBotsSidebarSplit";
import {
  collectBotAgentDirectories,
  resolveAuthorMember,
  resolveRoomWorkspaceContext,
  surfacesToCloseOnFolderSwitch,
} from "./roomWorkspaceContext.logic";
import { hostFileFallbackCwd, isBlockedHostFilePath } from "../chat/RightPanelSurfaceContent";
import {
  filterWorkbenchItems,
  formatShortRelativeAge,
  groupWorkbenchItems,
  sortWorkbenchSidebarRows,
  workbenchItemGroupOf,
  workbenchItemsNeedingOwner,
  type WorkbenchItem,
  type WorkbenchSidebarRowModel,
} from "./types";
import {
  buildOrcaSidebarRows,
  projectBotWorkbenchData,
  projectGroupWorkbenchData,
} from "./useOrcaWorkbenchData";

const NOW = Date.UTC(2026, 6, 10, 12, 0, 0);
const DAY_MS = 24 * 60 * 60 * 1_000;

function makeItem(overrides: Partial<WorkbenchItem> & { readonly uid: string }): WorkbenchItem {
  return {
    number: 1,
    ownerBotId: "bot:alpha",
    ownerName: "Alpha",
    roomId: null,
    title: "Check build",
    description: null,
    doneMeans: null,
    status: "working",
    chatTitle: "Alpha",
    chatKind: "home",
    question: null,
    wait: null,
    closeNote: null,
    snoozedUntil: null,
    links: [],
    lastEventId: "ev:1",
    othersLastEventId: "ev:1",
    lastActivityAt: NOW - 60_000,
    createdAt: NOW - 120_000,
    updatedAt: NOW - 60_000,
    closedAt: null,
    source: "work_ledger",
    ...overrides,
  };
}

function makeBot(overrides: Partial<Bot> & { readonly botId: string; readonly name: string }): Bot {
  return {
    status: "active",
    templateId: BotTemplateId.make("tpl:1"),
    pinnedVersion: BotTemplateVersionNumber.make(1),
    baseline: {
      persona: "# Heading\nReviews PRs and watches CI.",
      defaultModel: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      },
      runtimeModeLimit: "full-access",
      allowMcp: true,
      skills: [],
      seedNotes: [],
    },
    overrides: {},
    standaloneThreadId: null,
    createdAt: "2026-07-10T10:00:00.000Z",
    updatedAt: "2026-07-10T11:30:00.000Z",
    deletedAt: null,
    ...overrides,
  };
}

function makeRoomSummary(overrides: {
  readonly id: string;
  readonly name: string;
  readonly archivedAt?: string | null;
  readonly paused?: boolean;
  readonly pending?: RoomSummary["state"]["pending"];
  readonly openAsks?: RoomSummary["state"]["openAsks"];
  readonly members?: RoomSummary["members"];
}): RoomSummary {
  const roomId = RoomId.make(overrides.id);
  return {
    room: {
      id: roomId,
      name: overrides.name,
      projectId: ProjectId.make("proj:1"),
      folders: [ProjectId.make("proj:1")],
      hostThreadId: ThreadId.make("thread:host"),
      replyPolicy: "mentions",
      handoffLimit: 8,
      epoch: 1,
      paused: overrides.paused ?? false,
      archivedAt: overrides.archivedAt ?? null,
      createdAt: "2026-07-10T09:00:00.000Z",
      updatedAt: "2026-07-10T11:45:00.000Z",
    },
    members: overrides.members ?? [
      {
        roomId,
        memberId: RoomMemberId.make("mem:alpha"),
        kind: "bot",
        botId: BotId.make("bot:alpha"),
        sourceBotId: BotId.make("bot:alpha"),
        threadId: ThreadId.make("thread:alpha"),
        threads: [],
        name: "Alpha",
        joinedAt: "2026-07-10T09:00:00.000Z",
      },
    ],
    state: {
      roomId,
      epoch: 1,
      lastSequence: 1,
      humanUtteranceCount: 0,
      handoffCount: 0,
      handoffLimit: 8,
      paused: overrides.paused ?? false,
      stopReason: null,
      watermarks: {},
      pending: overrides.pending ?? [],
      openAsks: overrides.openAsks ?? [],
      humanUtterances: [],
    },
  };
}

describe("bot-workbench pure logic", () => {
  it("groups items across all 7 Orca buckets and counts active needs_you items", () => {
    const items: WorkbenchItem[] = [
      makeItem({ uid: "a", number: 1, status: "needs_you", lastActivityAt: NOW - 30_000 }),
      makeItem({ uid: "b", number: 2, status: "working", lastActivityAt: NOW - 60_000 }),
      makeItem({ uid: "c", number: 3, status: "waiting", lastActivityAt: NOW - 90_000 }),
      makeItem({ uid: "d", number: 4, status: "planned", lastActivityAt: NOW - 120_000 }),
      makeItem({
        uid: "e",
        number: 5,
        status: "needs_you",
        snoozedUntil: NOW + DAY_MS,
        lastActivityAt: NOW - 10_000,
      }),
      makeItem({
        uid: "f",
        number: 6,
        status: "needs_you",
        lastActivityAt: NOW - 10 * DAY_MS,
      }),
      makeItem({ uid: "g", number: 7, status: "done", closedAt: NOW - 5_000 }),
      makeItem({ uid: "h", number: 8, status: "canceled", closedAt: NOW - 2_000 }),
    ];

    expect(workbenchItemGroupOf(items[4]!, 7, NOW)).toBe("snoozed");
    expect(workbenchItemGroupOf(items[5]!, 7, NOW)).toBe("stale");
    expect(workbenchItemsNeedingOwner(items, 7, NOW)).toBe(1);

    const grouped = groupWorkbenchItems(items, 7, NOW);
    expect(grouped.needs_you.map((i) => i.uid)).toEqual(["a"]);
    expect(grouped.working.map((i) => i.uid)).toEqual(["b"]);
    expect(grouped.waiting.map((i) => i.uid)).toEqual(["c"]);
    expect(grouped.planned.map((i) => i.uid)).toEqual(["d"]);
    expect(grouped.snoozed.map((i) => i.uid)).toEqual(["e"]);
    expect(grouped.stale.map((i) => i.uid)).toEqual(["f"]);
    expect(grouped.closed.map((i) => i.uid)).toEqual(["h", "g"]);
  });

  it("filters items by needsYou (excluding snoozed/stale) and member botIds", () => {
    const items = [
      makeItem({
        uid: "1",
        ownerBotId: "bot:alpha",
        status: "needs_you",
        lastActivityAt: NOW - 1_000,
      }),
      makeItem({
        uid: "2",
        ownerBotId: "bot:beta",
        status: "needs_you",
        lastActivityAt: NOW - 1_000,
      }),
      makeItem({ uid: "3", ownerBotId: "bot:alpha", status: "working" }),
      makeItem({
        uid: "4",
        ownerBotId: "bot:alpha",
        status: "needs_you",
        snoozedUntil: NOW + DAY_MS,
      }),
      makeItem({
        uid: "5",
        ownerBotId: "bot:alpha",
        status: "needs_you",
        lastActivityAt: NOW - 10 * DAY_MS,
      }),
    ];
    expect(
      filterWorkbenchItems(
        items,
        { botIds: ["bot:alpha"], needsYou: true },
        { staleDays: 7, now: NOW },
      ).map((i) => i.uid),
    ).toEqual(["1"]);
    expect(
      filterWorkbenchItems(items, { botIds: ["bot:beta"], needsYou: false }).map((i) => i.uid),
    ).toEqual(["2"]);
  });

  it("computes and clamps sidebar split height and resolves room workspace three-state matrix", () => {
    // 720px sidebar with 200px of fixed siblings reserves 120px for Projects -> max 400px.
    const maxSplit = computeMaxSidebarBotsHeight({
      parentHeight: 720,
      fixedSiblingsHeight: 200,
    });
    expect(maxSplit).toBe(400);
    expect(clampSidebarBotsHeight(-50, maxSplit)).toBe(88);
    expect(clampSidebarBotsHeight(99999, maxSplit)).toBe(400);
    expect(clampSidebarBotsHeight(Number.NaN, maxSplit)).toBe(88);

    const envId = EnvironmentId.make("env:1");
    const projA = {
      environmentId: envId,
      id: ProjectId.make("proj:1"),
      title: "App",
      workspaceRoot: "/work/app",
      scripts: [],
    } as unknown as EnvironmentProject;
    const projB = {
      environmentId: envId,
      id: ProjectId.make("proj:2"),
      title: "Docs",
      workspaceRoot: "/work/docs",
      scripts: [],
    } as unknown as EnvironmentProject;

    // 1. Bound single-project room
    const boundSummary = makeRoomSummary({ id: "room:bound", name: "Bound" });
    const boundCtx = resolveRoomWorkspaceContext({
      environmentId: envId,
      summary: {
        ...boundSummary,
        room: { ...boundSummary.room, projectBinding: "project", hasHostThread: true },
      },
      projects: [projA, projB],
      snapshot: null,
    });
    expect(boundCtx.mode).toBe("bound");
    expect(boundCtx.activeWorkspaceRoot).toBe("/work/app");
    expect(boundCtx.filesAvailable).toBe(true);
    expect(boundCtx.diffAvailable).toBe(true);
    expect(boundCtx.terminalAvailable).toBe(true);

    // 2. Legacy multi-folder room with folder switching
    const legacyMultiSummary: RoomSummary = {
      ...boundSummary,
      room: {
        ...boundSummary.room,
        projectBinding: "legacy",
        hasHostThread: false,
        folders: [projA.id, projB.id],
      },
    };
    const multiSnapshot = {
      threads: [
        {
          id: ThreadId.make("thread:alpha"),
          projectId: projA.id,
          worktreePath: null,
        },
      ],
      archivedThreads: [],
    } as unknown as OrchestrationV2ShellSnapshot;
    const multiOnA = resolveRoomWorkspaceContext({
      environmentId: envId,
      summary: legacyMultiSummary,
      projects: [projA, projB],
      snapshot: multiSnapshot,
      selectedProjectId: projA.id,
    });
    expect(multiOnA.mode).toBe("legacy-multi-folder");
    expect(multiOnA.activeWorkspaceRoot).toBe("/work/app");
    expect(multiOnA.filesAvailable).toBe(true);
    expect(multiOnA.terminalAvailable).toBe(true);
    expect(multiOnA.diffAvailable).toBe(true);

    const multiOnB = resolveRoomWorkspaceContext({
      environmentId: envId,
      summary: legacyMultiSummary,
      projects: [projA, projB],
      snapshot: multiSnapshot,
      selectedProjectId: projB.id,
    });
    expect(multiOnB.activeWorkspaceRoot).toBe("/work/docs");
    expect(multiOnB.diffAvailable).toBe(false);
    expect(multiOnB.diffDisabledReason).toContain("Bind this legacy room");

    // 3. Legacy zero-folder room
    const zeroSummary: RoomSummary = {
      ...boundSummary,
      room: {
        ...boundSummary.room,
        projectBinding: "legacy",
        hasHostThread: false,
        isZeroFolder: true,
        folders: [],
      },
    };
    const zeroCtx = resolveRoomWorkspaceContext({
      environmentId: envId,
      summary: zeroSummary,
      projects: [projA, projB],
      snapshot: null,
    });
    expect(zeroCtx.mode).toBe("legacy-zero-folder");
    expect(zeroCtx.activeWorkspaceRoot).toBeUndefined();
    expect(zeroCtx.filesAvailable).toBe(false);
    expect(zeroCtx.diffAvailable).toBe(false);
    expect(zeroCtx.terminalAvailable).toBe(false);
    expect(zeroCtx.terminalDisabledReason).toContain("Bind this room");
  });

  it("builds and sorts unified sidebar rows for active bots and groups", () => {
    const alpha = makeBot({ botId: "bot:alpha", name: "Alpha" });
    const beta = makeBot({ botId: "bot:beta", name: "Beta" });
    const deleted = makeBot({ botId: "bot:gone", name: "Deleted", status: "deleted" });
    const activeRoom = makeRoomSummary({ id: "room:1", name: "Release Squad" });
    const pausedRoom = makeRoomSummary({
      id: "room:2",
      name: "Paused Room",
      paused: true,
      members: [
        {
          roomId: RoomId.make("room:2"),
          memberId: RoomMemberId.make("mem:beta"),
          kind: "bot",
          botId: BotId.make("bot:beta"),
          sourceBotId: BotId.make("bot:beta"),
          threadId: ThreadId.make("thread:beta-idle"),
          threads: [],
          name: "Beta",
          joinedAt: "2026-07-10T09:00:00.000Z",
        },
      ],
    });
    const archivedRoom = makeRoomSummary({
      id: "room:3",
      name: "Archived Room",
      archivedAt: "2026-07-01T00:00:00.000Z",
    });

    const rows = buildOrcaSidebarRows({
      bots: [alpha, beta, deleted],
      rooms: [activeRoom, pausedRoom, archivedRoom],
      live: new Map([["thread:alpha", "attention"]]),
      fallbackNow: NOW,
    });

    expect(rows.map((r) => r.key)).toEqual([
      "group:room:1",
      "bot:bot:alpha",
      "bot:bot:beta",
      "group:room:2",
    ]);
    expect(rows[0]?.memberAvatars?.map((m) => m.name)).toEqual(["Alpha"]);
    expect(rows[1]?.status).toBe("attention");
    expect(rows[3]?.status).toBe("paused");
  });

  it("sorts sidebar rows by attention > working > idle > paused and formats relative age", () => {
    const sample: WorkbenchSidebarRowModel[] = [
      {
        key: "bot:idle",
        kind: "bot",
        id: "idle",
        name: "Idle",
        avatar: null,
        status: "idle",
        needsYouCount: 0,
        unread: false,
        previewLine: "",
        ageAt: NOW - 5_000,
      },
      {
        key: "bot:attn",
        kind: "bot",
        id: "attn",
        name: "Attn",
        avatar: null,
        status: "attention",
        needsYouCount: 1,
        unread: true,
        previewLine: "",
        ageAt: NOW - 600_000,
      },
      {
        key: "group:work",
        kind: "group",
        id: "work",
        name: "Work",
        avatar: null,
        status: "working",
        needsYouCount: 0,
        unread: false,
        previewLine: "",
        ageAt: NOW - 120_000,
      },
    ];
    expect(sortWorkbenchSidebarRows(sample).map((r) => r.key)).toEqual([
      "bot:attn",
      "group:work",
      "bot:idle",
    ]);
    expect(formatShortRelativeAge(NOW - 30_000, NOW)).toBe("now");
    expect(formatShortRelativeAge(NOW - 5 * 60_000, NOW)).toBe("5m");
    expect(formatShortRelativeAge(NOW - 3 * 3600_000, NOW)).toBe("3h");
    expect(formatShortRelativeAge(NOW - 4 * DAY_MS, NOW)).toBe("4d");
    expect(botAvatarToneClass("bot:alpha")).toBe(botAvatarToneClass("bot:alpha"));
    expect(botAvatarCornerCutoutStyle(false)).toBeUndefined();
    expect(botAvatarCornerCutoutStyle(true)?.maskImage).toContain("radial-gradient");
  });

  it("deduplicates threads with pendingRuntimeRequest and respects dismissedProposals", () => {
    const threadId = ThreadId.make("thread:alpha");
    const summary = makeRoomSummary({
      id: "room:1",
      name: "Core",
      pending: [
        {
          deliveryId: MessageId.make("del:1"),
          sequence: 1,
          sourceKey: "src:1",
          sourceMessageId: MessageId.make("msg:1"),
          targetMemberId: RoomMemberId.make("mem:alpha"),
          kind: "tell",
          text: "Ship release candidate?",
          author: { kind: "bot", botId: BotId.make("bot:beta"), name: "Beta" },
          runtimeModeCeiling: "full-access",
          status: "proposal",
          epoch: 1,
          createdAt: "2026-07-10T11:50:00.000Z",
        },
      ],
    });
    const ledger: RoomWorkLedger = {
      items: [
        {
          kind: "owe_answer",
          memberId: RoomMemberId.make("mem:alpha"),
          counterpartMemberId: RoomMemberId.make("mem:alpha"),
          workId: "w:1",
          summary: "Confirm migration plan",
          createdAt: "2026-07-10T11:55:00.000Z",
        },
        {
          kind: "await_answer",
          memberId: RoomMemberId.make("mem:alpha"),
          counterpartMemberId: RoomMemberId.make("mem:alpha"),
          workId: "w:2",
          summary: "Waiting for CI run",
          createdAt: "2026-07-10T11:40:00.000Z",
        },
        {
          kind: "received_handoff",
          memberId: RoomMemberId.make("mem:alpha"),
          counterpartMemberId: RoomMemberId.make("mem:alpha"),
          workId: "w:3",
          summary: "Review patch",
          createdAt: "2026-07-10T11:30:00.000Z",
        },
      ],
    };

    const threadWithApproval = {
      id: threadId,
      title: "Approve shell command",
      status: "running",
      activityRunStatus: "waiting",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req:1"),
        kind: "command",
        createdAt: DateTime.makeUnsafe(NOW - 10_000),
      },
      createdAt: DateTime.makeUnsafe(NOW - 60_000),
      updatedAt: DateTime.makeUnsafe(NOW - 10_000),
    } as unknown as OrchestrationV2ShellSnapshot["threads"][number];

    const snapshot = {
      threads: [threadWithApproval],
      archivedThreads: [],
    } as unknown as OrchestrationV2ShellSnapshot;

    const groupProjected = projectGroupWorkbenchData({
      summary,
      ledger,
      snapshot,
      now: NOW,
    });
    expect(groupProjected.asks.map((a) => a.key)).toEqual([
      "proposal:del:1",
      `thread-req:${threadId}`,
    ]);
    // Thread waiting on pendingRuntimeRequest must NOT duplicate into items or inflate workingCount.
    expect(groupProjected.workingCount).toBe(0);
    expect(groupProjected.items.map((item) => item.status)).toEqual([
      "needs_you",
      "waiting",
      "working",
    ]);

    const groupWithDismissed = projectGroupWorkbenchData({
      summary,
      ledger,
      snapshot,
      dismissedProposals: new Set(["del:1"]),
      now: NOW,
    });
    expect(groupWithDismissed.asks.map((a) => a.key)).toEqual([`thread-req:${threadId}`]);

    const bot = makeBot({ botId: "bot:alpha", name: "Alpha", standaloneThreadId: threadId });
    const botProjected = projectBotWorkbenchData({
      bot,
      rooms: [summary],
      snapshot,
      now: NOW,
    });
    expect(botProjected.asks.map((a) => a.key)).toEqual([
      `thread-req:${threadId}`,
      "proposal:room:1:del:1",
    ]);
    expect(botProjected.workingCount).toBe(0);
    expect(botProjected.items).toHaveLength(0);
  });

  it("computes non-empty host file fallback cwd and blocks unsafe SMB paths", () => {
    expect(hostFileFallbackCwd("/work/report.md")).toBe("/work");
    expect(hostFileFallbackCwd("/report.md")).toBe("/");
    expect(hostFileFallbackCwd("/")).toBe("/");
    expect(hostFileFallbackCwd("C:\\work\\report.md")).toBe("C:\\work");
    expect(hostFileFallbackCwd("C:\\report.md")).toBe("C:\\");
    expect(hostFileFallbackCwd("C:/report.md")).toBe("C:/");
    expect(hostFileFallbackCwd("~/docs/notes.md")).toBe("~/docs");
    expect(hostFileFallbackCwd("~/notes.md")).toBe("~/");
    expect(hostFileFallbackCwd("\\\\wsl.localhost\\Ubuntu\\home\\a.md")).toBe(
      "\\\\wsl.localhost\\Ubuntu\\home",
    );
    expect(isBlockedHostFilePath("\\\\evil\\share\\a.txt")).toBe(true);
    expect(isBlockedHostFilePath("//evil/share/a.txt")).toBe(true);
    expect(isBlockedHostFilePath("\\\\wsl.localhost\\Ubuntu\\home\\a.md")).toBe(false);
    expect(isBlockedHostFilePath("/work/report.md")).toBe(false);
  });

  it("closes mismatched relative file tabs and unavailable diff tabs on multi-folder switch", () => {
    const surfaces = [
      { id: "workbench-home", kind: "workbench-home" },
      { id: "files", kind: "files" },
      {
        id: "file:src/app.ts",
        kind: "file",
        relativePath: "src/app.ts",
        revealLine: null,
        revealRequestId: 0,
      },
      {
        id: "file:/abs/report.md",
        kind: "file",
        relativePath: "/abs/report.md",
        revealLine: null,
        revealRequestId: 0,
      },
      { id: "diff", kind: "diff" },
    ] as const;

    expect(surfacesToCloseOnFolderSwitch(surfaces, false)).toEqual(["file:src/app.ts", "diff"]);
    expect(surfacesToCloseOnFolderSwitch(surfaces, true)).toEqual(["file:src/app.ts"]);
  });

  it("resolves author members safely without misattributing duplicate names and collects bot agent directories", () => {
    const envId = EnvironmentId.make("env:1");
    const roomId = RoomId.make("room:dup");
    const botA = {
      roomId,
      memberId: RoomMemberId.make("m:1"),
      kind: "bot" as const,
      botId: BotId.make("bot:1"),
      sourceBotId: BotId.make("bot:1"),
      status: "active" as const,
      threadId: ThreadId.make("thread:1"),
      threads: [],
      name: "Reviewer",
      joinedAt: "2026-07-10T09:00:00.000Z",
    };
    const botB = {
      ...botA,
      memberId: RoomMemberId.make("m:2"),
      botId: BotId.make("bot:2"),
      sourceBotId: BotId.make("bot:2"),
      threadId: ThreadId.make("thread:2"),
    };
    const uniqueBot = {
      ...botA,
      memberId: RoomMemberId.make("m:3"),
      botId: BotId.make("bot:3"),
      sourceBotId: BotId.make("bot:3"),
      name: "Solo",
    };

    // Duplicate active bot names return undefined when author botId does not match any member.
    expect(
      resolveAuthorMember({ kind: "bot", botId: BotId.make("bot:unknown"), name: "Reviewer" }, [
        botA,
        botB,
        uniqueBot,
      ]),
    ).toBeUndefined();
    // Unique active bot name resolves cleanly.
    expect(
      resolveAuthorMember({ kind: "bot", botId: BotId.make("bot:unknown"), name: "Solo" }, [
        botA,
        botB,
        uniqueBot,
      ])?.memberId,
    ).toBe(uniqueBot.memberId);
    // Removed bot is skipped so the remaining active bot with that name matches uniquely.
    expect(
      resolveAuthorMember({ kind: "bot", botId: BotId.make("bot:unknown"), name: "Reviewer" }, [
        { ...botA, status: "removed" },
        botB,
      ])?.memberId,
    ).toBe(botB.memberId);

    const projA = {
      environmentId: envId,
      id: ProjectId.make("proj:1"),
      title: "App",
      workspaceRoot: "/work/app",
      scripts: [],
    } as unknown as EnvironmentProject;
    const projB = {
      environmentId: envId,
      id: ProjectId.make("proj:2"),
      title: "Docs",
      workspaceRoot: "/work/docs",
      scripts: [],
    } as unknown as EnvironmentProject;
    const activeRoom = makeRoomSummary({ id: "room:active", name: "Active" });
    const archivedRoom = makeRoomSummary({ id: "room:archived", name: "Archived" });
    const dirs = collectBotAgentDirectories({
      environmentId: envId,
      botId: "bot:alpha",
      botCwd: "/work/standalone",
      rooms: [
        {
          ...activeRoom,
          room: {
            ...activeRoom.room,
            projectBinding: "project",
            projectId: projA.id,
            folders: [projA.id],
          },
        },
        {
          ...archivedRoom,
          room: {
            ...archivedRoom.room,
            projectBinding: "project",
            projectId: projB.id,
            folders: [projB.id],
            archivedAt: "2026-07-10T10:00:00.000Z",
          },
        },
      ],
      projects: [projA, projB],
      snapshot: null,
    });
    expect(dirs).toEqual(["/work/standalone", "/work/app"]);
  });
});
