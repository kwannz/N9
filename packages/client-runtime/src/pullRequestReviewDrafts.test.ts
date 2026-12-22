import { describe, expect, it } from "vite-plus/test";
import {
  clearSubmittedReview,
  decodeReviewDrafts,
  restoreReviewDrafts,
  reviewDraftReplacement,
  type ReviewDraft,
} from "./pullRequestReviewDrafts.ts";
const comment = {
  id: "one",
  path: "renamed.ts",
  oldPath: "old.ts",
  position: { kind: "deleted" as const, oldLine: 9 },
  body: "Keep this",
  headSha: "abc",
  code: "old line",
};
const draft: ReviewDraft = {
  summary: "Review",
  comment: "Separate PR comment",
  comments: [comment],
};
describe("mobile review draft recovery", () => {
  it("clears a submitted snapshot while retaining edits made during the request", () => {
    const current = {
      ...draft,
      summary: "New summary",
      comments: [
        { ...comment, body: "New feedback" },
        { ...comment, id: "two" },
      ],
    };
    expect(clearSubmittedReview(current, draft)).toEqual(current);
    expect(clearSubmittedReview(draft, draft)).toEqual({
      summary: "",
      comment: draft.comment,
      comments: [],
    });
  });

  it("keeps replacing an outdated draft until it is moved to the current head", () => {
    expect(reviewDraftReplacement(draft, null, "one")).toStrictEqual({});
    expect(reviewDraftReplacement(draft, "def", "one")).toStrictEqual({ draftId: "one" });
    expect(reviewDraftReplacement(draft, "abc", "one")).toStrictEqual({
      resetOnReload: { replacingDraftId: undefined },
    });
  });
});

describe("decodeReviewDrafts", () => {
  it("starts empty only when the file is missing", () => {
    expect(decodeReviewDrafts(undefined)).toEqual({});
    const drafts = { key: draft };
    expect(decodeReviewDrafts(JSON.stringify({ version: 1, drafts }))).toEqual(drafts);
  });

  it.each([
    ["truncated JSON", '{"version":1,"drafts":'],
    ["a newer version", '{"version":2,"drafts":{}}'],
    ["a malformed draft", '{"version":1,"drafts":{"key":{"summary":1}}}'],
  ])("throws on %s so saved drafts are not overwritten", (_, raw) => {
    expect(() => decodeReviewDrafts(raw)).toThrow();
  });
});

describe("restoreReviewDrafts", () => {
  const disk = (drafts: string, failing?: "read" | "write") => {
    const files = { drafts, unreadable: undefined as string | undefined };
    const restore = () =>
      restoreReviewDrafts({
        readDrafts: async () => {
          if (failing === "read") throw new Error("read failed");
          return files.drafts;
        },
        readUnreadable: async () => files.unreadable,
        writeUnreadable: async (contents) => {
          if (failing === "write") throw new Error("disk full");
          files.unreadable = contents;
        },
      });
    return { files, restore };
  };

  it("keeps every unreadable file once and starts empty", async () => {
    const { files, restore } = disk('{"version":1,"drafts":');
    await restore();
    expect(await restore()).toEqual({ drafts: {}, unreadable: true });
    files.drafts = '{"version":2,"drafts":{}}';
    await restore();
    expect(files.unreadable).toBe('{"version":1,"drafts":\n{"version":2,"drafts":{}}\n');

    files.drafts = JSON.stringify({ version: 1, drafts: { key: draft } });
    expect(await restore()).toEqual({ drafts: { key: draft }, unreadable: false });
  });

  it.each(["read", "write"] as const)(
    "throws on a failed %s, so nothing is saved",
    async (step) => {
      await expect(disk('{"version":2,"drafts":{}}', step).restore()).rejects.toThrow();
    },
  );
});
