import {
  IsoDateTime,
  NonNegativeInt,
  RoomDecisionId,
  RoomId,
  RoomMemberId,
  RoomTaskId,
  TrimmedNonEmptyString,
  type RoomDecision,
} from "@n9tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import {
  RoomDecisionCard,
  type RoomDecisionAnswerPayload,
  type RoomDecisionAnswerResult,
} from "./RoomDecisionCard";
import type { RoomTaskLedgerFailure } from "./roomTaskLedger.logic";

function makeDecision(overrides: Partial<RoomDecision> = {}): RoomDecision {
  return {
    decisionId: RoomDecisionId.make("rdec:1"),
    roomId: RoomId.make("room:1"),
    taskId: RoomTaskId.make("rtask:1"),
    askerMemberId: RoomMemberId.make("rmi:lead"),
    question: TrimmedNonEmptyString.make("Which storage backend should we ship first?"),
    options: [
      TrimmedNonEmptyString.make("SQLite local ledger"),
      TrimmedNonEmptyString.make("External Postgres"),
    ],
    recommendedIndex: NonNegativeInt.make(0),
    status: "open",
    answerText: null,
    selectedOptionIndex: null,
    answeredBy: null,
    answeredAt: null,
    createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

describe("RoomDecisionCard", () => {
  it("highlights the recommended option and submits a selected option combined with free text", async () => {
    const onAnswer = vi.fn(
      async (_payload: RoomDecisionAnswerPayload): Promise<RoomDecisionAnswerResult> => ({
        ok: true,
        error: null,
      }),
    );
    await using _screen = await render(
      <RoomDecisionCard
        decision={makeDecision()}
        linkedTaskTitle="Implement room ledger"
        askerName="Lead Bot"
        onAnswer={onAnswer}
      />,
    );

    const recommendedOption = page.getByRole("button", { name: /SQLite local ledger/ });
    await expect.element(recommendedOption).toHaveAttribute("data-recommended", "true");
    await expect.element(page.getByText("Recommended")).toBeVisible();
    await expect.element(page.getByText("Asked by Lead Bot")).toBeVisible();
    await expect.element(page.getByText("Task: Implement room ledger")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: /External Postgres/ }));
    await userEvent.type(page.getByRole("textbox", { name: "Decision answer" }), "With WAL mode");
    await userEvent.click(page.getByRole("button", { name: "Submit decision" }));

    expect(onAnswer).toHaveBeenCalledWith({
      decisionId: RoomDecisionId.make("rdec:1"),
      selectedOptionIndex: NonNegativeInt.make(1),
      answerText: "With WAL mode",
    });
  });

  it("supports one-click approval of the recommended option and free-text submission", async () => {
    const onAnswer = vi.fn(
      async (_payload: RoomDecisionAnswerPayload): Promise<RoomDecisionAnswerResult> => ({
        ok: true,
        error: null,
      }),
    );
    await using screen = await render(
      <RoomDecisionCard decision={makeDecision()} onAnswer={onAnswer} />,
    );

    await userEvent.click(page.getByRole("button", { name: "Approve recommended" }));
    expect(onAnswer).toHaveBeenCalledWith({
      decisionId: RoomDecisionId.make("rdec:1"),
      selectedOptionIndex: NonNegativeInt.make(0),
    });

    onAnswer.mockClear();
    await screen.rerender(
      <RoomDecisionCard
        decision={makeDecision({
          decisionId: RoomDecisionId.make("rdec:2"),
          options: [],
          recommendedIndex: null,
        })}
        onAnswer={onAnswer}
      />,
    );

    const textarea = page.getByRole("textbox", { name: "Decision answer" });
    await userEvent.type(textarea, "Ship SQLite first and add migration guard");
    await userEvent.click(page.getByRole("button", { name: "Submit decision" }));

    expect(onAnswer).toHaveBeenCalledWith({
      decisionId: RoomDecisionId.make("rdec:2"),
      answerText: "Ship SQLite first and add migration guard",
    });
  });

  it("preserves both selected option and text on error, on { ok: false, error: null }, and on rejection", async () => {
    const failure: RoomTaskLedgerFailure = {
      code: "DECISION_ALREADY_CLOSED",
      message: "Decision is already closed.",
      howToFix: "Refresh decisions before answering.",
      currentVersion: null,
      isVersionConflict: false,
      isArchived: false,
    };
    const onAnswer = vi
      .fn<(_payload: RoomDecisionAnswerPayload) => Promise<RoomDecisionAnswerResult>>()
      .mockResolvedValueOnce({ ok: false, error: failure })
      .mockResolvedValueOnce({ ok: false, error: null })
      .mockRejectedValueOnce(new Error("Network dropped"));

    await using _screen = await render(
      <RoomDecisionCard decision={makeDecision()} onAnswer={onAnswer} />,
    );

    const optionButton = page.getByRole("button", { name: /External Postgres/ });
    const textarea = page.getByRole("textbox", { name: "Decision answer" });
    await userEvent.click(optionButton);
    await userEvent.type(textarea, "Keep my draft");
    await userEvent.click(page.getByRole("button", { name: "Submit decision" }));

    await expect.element(page.getByRole("alert")).toBeVisible();
    await expect.element(page.getByText("Decision is already closed.")).toBeVisible();
    await expect.element(page.getByText("Refresh decisions before answering.")).toBeVisible();
    await expect.element(optionButton).toHaveAttribute("aria-pressed", "true");
    await expect.element(textarea).toHaveValue("Keep my draft");

    // Lock busy ({ ok: false, error: null }) must NOT silently clear the user's draft or selection.
    await userEvent.click(page.getByRole("button", { name: "Submit decision" }));
    await expect.element(optionButton).toHaveAttribute("aria-pressed", "true");
    await expect.element(textarea).toHaveValue("Keep my draft");

    // Unexpected rejection must recover submitting button and keep draft intact.
    await userEvent.click(page.getByRole("button", { name: "Submit decision" }));
    await expect.element(page.getByText("Network dropped")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Submit decision" })).toBeEnabled();
    await expect.element(textarea).toHaveValue("Keep my draft");
  });

  it("handles out-of-range recommendedIndex and duplicate options safely", async () => {
    const onAnswer = vi.fn(
      async (_payload: RoomDecisionAnswerPayload): Promise<RoomDecisionAnswerResult> => ({
        ok: true,
        error: null,
      }),
    );
    await using _screen = await render(
      <RoomDecisionCard
        decision={makeDecision({
          options: [
            TrimmedNonEmptyString.make("Same text"),
            TrimmedNonEmptyString.make("Same text"),
          ],
          recommendedIndex: NonNegativeInt.make(99),
        })}
        onAnswer={onAnswer}
      />,
    );

    expect(page.getByRole("button", { name: "Approve recommended" }).elements()).toHaveLength(0);
    const optionButtons = page.getByRole("button", { name: "Same text" }).elements();
    expect(optionButtons).toHaveLength(2);
    await userEvent.click(optionButtons[1]!);
    await userEvent.click(page.getByRole("button", { name: "Submit decision" }));
    expect(onAnswer).toHaveBeenCalledWith({
      decisionId: RoomDecisionId.make("rdec:1"),
      selectedOptionIndex: NonNegativeInt.make(1),
    });
  });

  it("renders answered summary in read-only mode and omits empty summary box for canceled/expired decisions", async () => {
    const onAnswer = vi.fn(
      async (_payload: RoomDecisionAnswerPayload): Promise<RoomDecisionAnswerResult> => ({
        ok: true,
        error: null,
      }),
    );
    await using screen = await render(
      <RoomDecisionCard
        decision={makeDecision({
          status: "answered",
          selectedOptionIndex: NonNegativeInt.make(0),
          answerText: "SQLite local ledger",
          answeredBy: { kind: "human", name: TrimmedNonEmptyString.make("Owner") },
          answeredAt: IsoDateTime.make("2026-01-01T00:02:00.000Z"),
        })}
        onAnswer={onAnswer}
      />,
    );

    await expect.element(page.getByText("Answered")).toBeVisible();
    await expect.element(page.getByText("Selected: SQLite local ledger")).toBeVisible();
    await expect.element(page.getByText("Answered by Owner")).toBeVisible();
    expect(page.getByRole("button", { name: "Submit decision" }).elements()).toHaveLength(0);
    expect(page.getByRole("textbox", { name: "Decision answer" }).elements()).toHaveLength(0);

    await screen.rerender(
      <RoomDecisionCard
        decision={makeDecision({
          decisionId: RoomDecisionId.make("rdec:canceled"),
          status: "canceled",
        })}
        onAnswer={onAnswer}
      />,
    );
    await expect.element(page.getByText("Canceled")).toBeVisible();
    expect(page.getByTestId("room-decision-summary-rdec:canceled").elements()).toHaveLength(0);

    await screen.rerender(
      <RoomDecisionCard
        decision={makeDecision({
          decisionId: RoomDecisionId.make("rdec:expired"),
          status: "expired",
        })}
        onAnswer={onAnswer}
      />,
    );
    await expect.element(page.getByText("Expired")).toBeVisible();
    expect(page.getByTestId("room-decision-summary-rdec:expired").elements()).toHaveLength(0);
  });
});
