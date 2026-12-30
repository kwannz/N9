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
import { RoomDecisionCard, type RoomDecisionAnswerPayload } from "./RoomDecisionCard";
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
  it("highlights the recommended option and submits a selected option", async () => {
    const onAnswer = vi.fn(async (_payload: RoomDecisionAnswerPayload) => null);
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
    await userEvent.click(page.getByRole("button", { name: "Submit decision" }));

    expect(onAnswer).toHaveBeenCalledWith({
      decisionId: RoomDecisionId.make("rdec:1"),
      selectedOptionIndex: NonNegativeInt.make(1),
    });
  });

  it("supports one-click approval of the recommended option and free-text submission", async () => {
    const onAnswer = vi.fn(async (_payload: RoomDecisionAnswerPayload) => null);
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

  it("preserves user input and displays error message when submission fails", async () => {
    const failure: RoomTaskLedgerFailure = {
      code: "DECISION_ALREADY_CLOSED",
      message: "Decision is already closed.",
      howToFix: "Refresh decisions before answering.",
      currentVersion: null,
      isVersionConflict: false,
      isArchived: false,
    };
    const onAnswer = vi.fn(async (_payload: RoomDecisionAnswerPayload) => failure);

    await using _screen = await render(
      <RoomDecisionCard decision={makeDecision()} onAnswer={onAnswer} />,
    );

    const textarea = page.getByRole("textbox", { name: "Decision answer" });
    await userEvent.type(textarea, "Keep my draft");
    await userEvent.click(page.getByRole("button", { name: "Submit decision" }));

    await expect.element(page.getByRole("alert")).toBeVisible();
    await expect.element(page.getByText("Decision is already closed.")).toBeVisible();
    await expect.element(page.getByText("Refresh decisions before answering.")).toBeVisible();
    await expect.element(textarea).toHaveValue("Keep my draft");
  });

  it("renders closed decisions in read-only mode without interactive submit controls", async () => {
    const onAnswer = vi.fn(async (_payload: RoomDecisionAnswerPayload) => null);
    await using _screen = await render(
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
  });
});
