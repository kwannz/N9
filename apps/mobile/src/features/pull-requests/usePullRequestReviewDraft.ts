import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-react-native";
import { useEffect } from "react";
import { AppState } from "react-native";
import * as Atom from "effect/reactivity/Atom";
import { appAtomRegistry } from "../../state/atom-registry";
import { writeFileAtomically } from "../../lib/atomic-file";
import { SerializedAsyncQueue } from "../../lib/serialized-async-queue";
import {
  EMPTY_REVIEW_DRAFT,
  pullRequestReviewKey,
  restoreReviewDrafts,
  type ReviewDraft,
} from "@n9tools/client-runtime/pull-request-review-drafts";
import type { PullRequestParams } from "./usePullRequestDiff";
import { m } from "../../i18n/messages";

const state = Atom.make<{
  drafts: Record<string, ReviewDraft>;
  ready: boolean;
  error: string | null;
}>({ drafts: {}, ready: false, error: null }).pipe(Atom.keepAlive);
const queue = new SerializedAsyncQueue();
let loading: Promise<void> | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let savedDrafts: Record<string, ReviewDraft> | null = null;
const UNREADABLE_DRAFTS_FILE = "drafts.unreadable.json";
async function draftFile(name = "drafts.json") {
  const { Directory, File, Paths } = await import("expo-file-system");
  const directory = new Directory(Paths.document, "pull-request-drafts");
  directory.create({ idempotent: true, intermediates: true });
  return new File(directory, name);
}
async function readDraftFile(name?: string) {
  const file = await draftFile(name);
  return file.exists ? await file.text() : undefined;
}
function load() {
  if (loading) return loading;
  loading = (async () => {
    try {
      const { drafts, unreadable } = await restoreReviewDrafts({
        readDrafts: () => readDraftFile(),
        readUnreadable: () => readDraftFile(UNREADABLE_DRAFTS_FILE),
        writeUnreadable: async (contents) =>
          writeFileAtomically(await draftFile(UNREADABLE_DRAFTS_FILE), contents),
      });
      savedDrafts = drafts;
      const error = unreadable
        ? m(msg("Saved review drafts could not be read. A copy was kept on this device."))
        : null;
      appAtomRegistry.set(state, { drafts, ready: true, error });
    } catch {
      appAtomRegistry.set(state, {
        ...appAtomRegistry.get(state),
        error: m(msg("Could not restore review drafts. Reopen this screen to retry.")),
      });
      loading = null;
    }
  })();
  return loading;
}
async function persist() {
  if (timer) clearTimeout(timer);
  timer = null;
  return queue.run(async () => {
    const current = appAtomRegistry.get(state);
    if (!current.ready) return false;
    if (current.drafts === savedDrafts) return true;
    try {
      const drafts = Object.fromEntries(
        Object.entries(current.drafts).filter(
          ([, draft]) => draft.summary || draft.comment || draft.comments.length,
        ),
      );
      await writeFileAtomically(await draftFile(), JSON.stringify({ version: 1, drafts }));
      savedDrafts = current.drafts;
      if (appAtomRegistry.get(state).error)
        appAtomRegistry.set(state, { ...appAtomRegistry.get(state), error: null });
      return true;
    } catch {
      appAtomRegistry.set(state, {
        ...appAtomRegistry.get(state),
        error: m(msg("Drafts are kept in this session, but could not be saved on this device.")),
      });
      return false;
    }
  });
}
export function usePullRequestReviewDraft(params: PullRequestParams) {
  const snapshot = useAtomValue(state);
  const key = pullRequestReviewKey(params);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- loads review drafts from disk and persists them when AppState leaves active and on unmount
  useEffect(() => {
    void load();
    const listener = AppState.addEventListener("change", (phase) => {
      if (phase !== "active") void persist();
    });
    return () => {
      listener.remove();
      void persist();
    };
  }, []);
  const update = (transform: (current: ReviewDraft) => ReviewDraft) => {
    const current = appAtomRegistry.get(state);
    if (!current.ready) return;
    appAtomRegistry.set(state, {
      ...current,
      drafts: { ...current.drafts, [key]: transform(current.drafts[key] ?? EMPTY_REVIEW_DRAFT) },
    });
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void persist(), 200);
  };
  return {
    draft: snapshot.drafts[key] ?? EMPTY_REVIEW_DRAFT,
    ready: snapshot.ready,
    error: snapshot.error,
    update,
    flush: persist,
  };
}
