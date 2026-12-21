import { describe, expect, it } from "vite-plus/test";

import { ComposerContextId, GuestMessageId } from "@n9tools/contracts";

import * as fc from "fast-check";
import { resolveUserMessageFileCards, resolveUserMessagePresentation } from "./userMessage.ts";

describe("resolveUserMessageFileCards", () => {
  const file = {
    type: "file" as const,
    id: "report",
    name: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: 1024,
  };
  const record = {
    ...file,
    version: 1 as const,
    kind: "file" as const,
    contextId: ComposerContextId.make("report"),
    label: file.name,
    attachmentId: file.id,
  };
  const context = { version: 1 as const, records: [record] };
  const reference = "[report.pdf](n9-context://v1/file/report)";

  it("shows file cards for bare attachments and bound file references", () => {
    for (const text of ["", " \n", reference]) {
      expect(resolveUserMessageFileCards({ text, attachments: [file], context })).toEqual([file]);
    }
    expect(
      resolveUserMessageFileCards({
        text: `${reference}\n${reference}`,
        attachments: [file],
        context,
      }),
    ).toEqual([file]);
  });

  it("keeps words and unavailable or non-file references in the bubble", () => {
    for (const text of [
      `read ${reference}`,
      "[missing.pdf](n9-context://v1/file/missing)",
      "[report.pdf](n9-context://v1/mention/report)",
    ]) {
      expect(resolveUserMessageFileCards({ text, attachments: [file], context })).toBeNull();
    }
    expect(resolveUserMessageFileCards({ text: reference, attachments: [file] })).toBeNull();
    expect(
      resolveUserMessageFileCards({
        text: reference,
        attachments: [file],
        context: {
          version: 1,
          records: [
            {
              version: 1,
              kind: "file",
              contextId: record.contextId,
              label: file.name,
              payload: {},
            },
          ],
        },
      }),
    ).toBeNull();
    expect(
      resolveUserMessageFileCards({
        text: reference,
        attachments: [{ ...file, id: "other" }],
        context,
      }),
    ).toBeNull();
  });
});

describe("resolveUserMessagePresentation", () => {
  it("shows a guest's own words and name, not the attributed text the agent reads", () => {
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "user",
        text: "Message from guest Sam, sent by the owner:\n\nWhy?",
        context: {
          guest: {
            guestMessageId: GuestMessageId.make("guest-message:one"),
            name: "Sam",
            text: "Why?",
          },
        },
      }),
    ).toEqual({ text: "Why?", attribution: "guest", scheduledTaskId: undefined, guestName: "Sam" });
  });

  it("never shows a prompt a workflow built as the user's own words", () => {
    let asked = 0;
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.option(fc.string({ minLength: 1 }), { nil: undefined }),
        (brief, originalTask) => {
          const text =
            originalTask === undefined ? brief : `User task:\n${originalTask}\n\n${brief}`;
          const shown = resolveUserMessagePresentation({
            role: "user",
            createdBy: "system",
            creationSource: "server",
            text,
            originalTask,
          });
          if (originalTask === undefined) {
            expect(shown).toMatchObject({ text, attribution: "automation" });
            return;
          }
          asked += 1;
          expect(shown).toEqual({
            text: originalTask,
            attribution: null,
            scheduledTaskId: undefined,
            fullPrompt: text,
          });
        },
      ),
    );
    expect(asked).toBeGreaterThan(0);
  });

  it("extracts the user question from legacy persisted workflow prompts without originalTask", () => {
    const prompt =
      "User task:\n你可以多个agent合作吗\n\nApproved specification: docs/spec/multi-agent.md\n\n# Multi-agent";
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "user",
        text: prompt,
      }),
    ).toEqual({
      text: "你可以多个agent合作吗",
      attribution: null,
      scheduledTaskId: undefined,
      fullPrompt: prompt,
    });
    const blankTask = "User task:\n   \n\nApproved specification: docs/spec/empty.md";
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "user",
        text: blankTask,
      }),
    ).toEqual({
      text: blankTask,
      attribution: null,
      scheduledTaskId: undefined,
    });
  });

  it("∀ non-system legacy workflow prompt: extracts trimmed non-empty question and preserves fullPrompt", () => {
    const nonBlankQuestion = fc
      .string({ minLength: 1 })
      .filter((value) => value.trim() !== "" && !/\r?\n\r?\nApproved specification:/.test(value));
    const specPath = fc
      .string({ minLength: 1 })
      .filter((value) => value.trim() !== "" && !/\s/u.test(value));
    fc.assert(
      fc.property(
        nonBlankQuestion,
        specPath,
        fc.string(),
        fc.constantFrom("user" as const, "agent" as const, undefined),
        fc.constantFrom("\n", "\r\n"),
        (question, path, rest, createdBy, eol) => {
          const text = `User task:${eol}${question}${eol}${eol}Approved specification: ${path}${rest}`;
          expect(
            resolveUserMessagePresentation({
              role: "user",
              ...(createdBy === undefined ? {} : { createdBy }),
              text,
            }),
          ).toEqual({
            text: question.trim(),
            attribution: null,
            scheduledTaskId: undefined,
            fullPrompt: text,
          });
        },
      ),
    );
  });

  it("keeps system-authored workflow prompts attributed as automation even without originalTask", () => {
    const prompt = "User task:\n你可以多个agent合作吗\n\nApproved specification: docs/spec/a.md";
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "system",
        text: prompt,
      }),
    ).toEqual({
      text: prompt,
      attribution: "automation",
      scheduledTaskId: undefined,
    });
  });
});
