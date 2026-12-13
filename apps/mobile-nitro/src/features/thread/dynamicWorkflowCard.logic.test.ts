/**
 * 职责：守护 workflow 审批卡纯逻辑的全称规约：折叠不丢阶段、按钮门控、interrogate 摘要格式。
 * 边界：只测纯函数；不挂载组件、不连环境，文案以英文种子断言。
 * 核心不变量：visible 是原列表前缀且与 hiddenCount 守恒；无权限或未展示时按钮不可点；计数恒非负。
 */
import type { RuntimeSubagentStatus } from "@t4tools/client-runtime/state/subagentRuntime";
import * as fc from "fast-check";
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  APPROVAL_PHASE_LIMIT,
  approvalButtonsFor,
  formatInterrogateSummary,
  interrogateVendorCount,
  isAwaitingWorkflowApproval,
  shouldUseWorkflowStopUndo,
  splitApprovalPhases,
} from "./dynamicWorkflowCard.logic";

const phase = (title: string) => ({ title });

const STATUSES = [
  "pending",
  "running",
  "waiting",
  "idle",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
] as const satisfies ReadonlyArray<RuntimeSubagentStatus>;

describe("shouldUseWorkflowStopUndo", () => {
  it("arms the undo bar exactly for a live app-owned run with a run id and no manual pause", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.oneof(fc.constant(null), fc.constant(undefined), fc.string()),
        fc.constantFrom(...STATUSES),
        fc.boolean(),
        (appOwned, runId, status, paused) => {
          const undo = shouldUseWorkflowStopUndo({
            origin: appOwned ? "app_owned" : "provider_native",
            runId,
            status,
            paused,
          });
          expect(undo).toBe(
            appOwned &&
              runId !== null &&
              runId !== undefined &&
              runId.length > 0 &&
              status === "running" &&
              !paused,
          );
        },
      ),
    );
  });

  it("leaves waiting, awaiting approval and manually paused runs to the direct stop", () => {
    const base = { origin: "app_owned" as const, runId: "run-1" };
    expect(shouldUseWorkflowStopUndo({ ...base, status: "waiting" })).toBe(false);
    expect(shouldUseWorkflowStopUndo({ ...base, status: "running", paused: true })).toBe(false);
    expect(shouldUseWorkflowStopUndo({ ...base, runId: "", status: "running" })).toBe(false);
    expect(
      shouldUseWorkflowStopUndo({ origin: "provider_native", runId: "run-1", status: "running" }),
    ).toBe(false);
    expect(shouldUseWorkflowStopUndo({ ...base, status: "running", paused: false })).toBe(true);
  });
});

describe("isAwaitingWorkflowApproval", () => {
  it("requires app_owned, waiting, unpaused, the awaiting marker and a run id", () => {
    fc.assert(
      fc.property(fc.boolean(), fc.boolean(), fc.boolean(), (appOwned, paused, hasRunId) => {
        const awaiting = isAwaitingWorkflowApproval(
          {
            origin: appOwned ? "app_owned" : "provider_native",
            status: "waiting",
            progress: "awaiting approval",
          },
          { workflow: { paused, runHandles: hasRunId ? { runId: "run-1" } : null } },
        );
        expect(awaiting).toBe(appOwned && !paused && hasRunId);
      }),
    );
  });

  it("rejects a run that is not the coordinator's waiting approval", () => {
    const group = { workflow: { runHandles: { runId: "run-1" } } };
    expect(
      isAwaitingWorkflowApproval(
        { origin: "app_owned", status: "running", progress: "awaiting approval" },
        group,
      ),
    ).toBe(false);
    expect(
      isAwaitingWorkflowApproval(
        { origin: "app_owned", status: "waiting", progress: "planning" },
        group,
      ),
    ).toBe(false);
    expect(isAwaitingWorkflowApproval({ origin: "app_owned", status: "waiting" }, group)).toBe(
      false,
    );
  });
});

describe("splitApprovalPhases", () => {
  it("folds any list into a prefix without dropping a phase", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string(), { maxLength: 24 }),
        fc.boolean(),
        fc.integer({ min: -4, max: 12 }),
        (titles, expanded, limit) => {
          const phases = titles.map(phase);
          const window = splitApprovalPhases(phases, expanded, limit);
          const shown = Math.max(1, Math.floor(limit));
          expect(window.visible.length + window.hiddenCount).toBe(phases.length);
          expect(window.hiddenCount).toBeGreaterThanOrEqual(0);
          expect(window.visible).toEqual(phases.slice(0, window.visible.length));
          if (expanded) {
            expect(window.hiddenCount).toBe(0);
          } else {
            expect(window.visible.length).toBeLessThanOrEqual(shown);
          }
        },
      ),
    );
  });

  it("shows three phases and folds the rest until expanded", () => {
    const phases = [phase("plan"), phase("build"), phase("review"), phase("ship")];
    expect(splitApprovalPhases(phases, false)).toEqual({
      visible: phases.slice(0, APPROVAL_PHASE_LIMIT),
      hiddenCount: 1,
    });
    expect(splitApprovalPhases(phases, true)).toEqual({ visible: phases, hiddenCount: 0 });
    expect(splitApprovalPhases(phases.slice(0, 2), false)).toEqual({
      visible: phases.slice(0, 2),
      hiddenCount: 0,
    });
  });
});

describe("approvalButtonsFor", () => {
  it("gates every button on both its own visibility and permission", () => {
    fc.assert(
      fc.property(fc.boolean(), fc.boolean(), fc.boolean(), (canRemember, canApprove, canDeny) => {
        const buttons = approvalButtonsFor({ canRemember }, { approve: canApprove, deny: canDeny });
        expect(buttons.showOnce && buttons.showDeny).toBe(true);
        expect(buttons.showAlways).toBe(canRemember);
        expect(buttons.canOnce).toBe(canApprove);
        expect(buttons.canAlways).toBe(canRemember && canApprove);
        expect(buttons.canDeny).toBe(canDeny);
        if (!buttons.showAlways) expect(buttons.canAlways).toBe(false);
        if (buttons.canAlways) expect(buttons.canOnce).toBe(true);
      }),
    );
  });

  it("never offers Always for an inline script that cannot be remembered", () => {
    expect(approvalButtonsFor({ canRemember: false }, { approve: true, deny: true })).toEqual({
      showOnce: true,
      showAlways: false,
      showDeny: true,
      canOnce: true,
      canAlways: false,
      canDeny: true,
    });
  });
});

describe("formatInterrogateSummary", () => {
  it("counts seats, distinct vendors, survived and dropped from any seats", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ maxLength: 8 }), { maxLength: 12 }),
        fc.integer({ min: -5, max: 60 }),
        fc.integer({ min: -5, max: 60 }),
        (vendors, survived, dropped) => {
          const seats = vendors.map((vendor) => ({ vendor }));
          const summary = formatInterrogateSummary({ seats, survived, dropped }, mFallback);
          const expectedVendors = interrogateVendorCount(seats);
          expect(expectedVendors).toBeGreaterThanOrEqual(0);
          expect(expectedVendors).toBeLessThanOrEqual(seats.length);
          expect(summary).toBe(
            `${seats.length} seats · ${expectedVendors} vendors · ${Math.max(0, survived)} survived · ${Math.max(0, dropped)} dropped`,
          );
          expect(summary).not.toContain("-");
        },
      ),
    );
  });

  it("counts one vendor once however its name is cased or padded", () => {
    expect(
      formatInterrogateSummary(
        {
          seats: [{ vendor: "Codex" }, { vendor: " codex " }, { vendor: "Claude" }],
          survived: 4,
          dropped: 2,
        },
        mFallback,
      ),
    ).toBe("3 seats · 2 vendors · 4 survived · 2 dropped");
    expect(formatInterrogateSummary({ seats: [], survived: 0, dropped: 0 }, mFallback)).toBe(
      "0 seats · 0 vendors · 0 survived · 0 dropped",
    );
  });
});
