import type { PullRequestReviewCommentDraft } from "@n9tools/contracts";
import * as Schema from "effect/Schema";
import { PullRequestReviewCommentDraft as CommentSchema } from "@n9tools/contracts";

export type PendingReviewComment = PullRequestReviewCommentDraft & {
  readonly id: string;
  readonly headSha: string;
  readonly code: string;
};
export type ReviewDraft = {
  readonly summary: string;
  readonly comment: string;
  readonly comments: readonly PendingReviewComment[];
};
export const EMPTY_REVIEW_DRAFT: ReviewDraft = { summary: "", comment: "", comments: [] };

export function reviewDraftReplacement(draft: ReviewDraft, headSha: string | null, id?: string) {
  if (!id || headSha === null) return {};
  return draft.comments.some((comment) => comment.id === id && comment.headSha !== headSha)
    ? { draftId: id }
    : { resetOnReload: { replacingDraftId: undefined } };
}

export function pullRequestReviewKey(params: {
  readonly environmentId: string;
  readonly projectId: string;
  readonly host?: string | undefined;
  readonly repository: string;
  readonly number: number;
}) {
  return JSON.stringify([
    params.environmentId,
    params.projectId,
    params.host ?? "",
    params.repository,
    params.number,
  ]);
}

/** Whether `key`, from `pullRequestReviewKey`, names a pull request of this environment. */
export function isReviewDraftOfEnvironment(key: string, environmentId: string): boolean {
  return key.startsWith(`[${JSON.stringify(environmentId)},`);
}

const ReviewDraftDocument = Schema.Struct({
  version: Schema.Literal(1),
  drafts: Schema.Record(
    Schema.String,
    Schema.Struct({
      summary: Schema.String,
      comment: Schema.String,
      comments: Schema.Array(
        Schema.Struct({
          ...CommentSchema.fields,
          id: Schema.String,
          headSha: Schema.String,
          code: Schema.String,
        }),
      ),
    }),
  ),
});
const decodeDocument = Schema.decodeUnknownSync(Schema.fromJsonString(ReviewDraftDocument));

/** A missing file starts empty; one that does not decode throws, so callers copy it before saving. */
export function decodeReviewDrafts(raw: string | undefined): Readonly<Record<string, ReviewDraft>> {
  return raw === undefined ? {} : decodeDocument(raw).drafts;
}
/**
 * The drafts to start from. A file that does not decode is first copied aside, because the next
 * save replaces it; a failed read or copy throws, so callers must not save after one.
 */
export async function restoreReviewDrafts(files: {
  readonly readDrafts: () => Promise<string | undefined>;
  readonly readUnreadable: () => Promise<string | undefined>;
  readonly writeUnreadable: (contents: string) => Promise<void>;
}): Promise<{
  readonly drafts: Readonly<Record<string, ReviewDraft>>;
  readonly unreadable: boolean;
}> {
  const raw = await files.readDrafts();
  try {
    return { drafts: decodeReviewDrafts(raw), unreadable: false };
  } catch {
    const kept = (await files.readUnreadable()) ?? "";
    if (raw !== undefined && !kept.includes(raw)) await files.writeUnreadable(`${kept}${raw}\n`);
    return { drafts: {}, unreadable: true };
  }
}
export function clearSubmittedReview(current: ReviewDraft, submitted: ReviewDraft): ReviewDraft {
  return {
    ...current,
    summary: current.summary === submitted.summary ? "" : current.summary,
    comments: current.comments.filter(
      (comment) =>
        !submitted.comments.some(
          (saved) =>
            saved.id === comment.id &&
            saved.body === comment.body &&
            saved.headSha === comment.headSha &&
            saved.path === comment.path &&
            saved.oldPath === comment.oldPath &&
            saved.code === comment.code &&
            samePosition(saved.position, comment.position),
        ),
    ),
  };
}

function samePosition(
  left: PendingReviewComment["position"],
  right: PendingReviewComment["position"],
) {
  if (left.kind === "added" && right.kind === "added") return left.newLine === right.newLine;
  if (left.kind === "deleted" && right.kind === "deleted") return left.oldLine === right.oldLine;
  return (
    left.kind === "context" &&
    right.kind === "context" &&
    left.oldLine === right.oldLine &&
    left.newLine === right.newLine &&
    left.side === right.side
  );
}
